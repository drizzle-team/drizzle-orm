// Drizzle Postgres for Cloudflare Workers — `import { connect, createPool } from '@drizzle-team/postgres/cf'`.
// Also what the ROOT entry resolves to under the `workerd` export condition (package.json), so it
// exposes the whole public API: its own connect/createPool plus everything in ./api.ts.
// Uses Cloudflare's raw-TCP `connect()` from 'cloudflare:sockets'. Requires the `nodejs_compat`
// compatibility flag (for Buffer, node:crypto, node:stream). TLS uses Postgres' STARTTLS dance:
// plaintext SSLRequest -> 'S' -> startTls() (Postgres has no implicit TLS; see negotiateSslRequest).
import { connect as cfConnect } from 'cloudflare:sockets';
import type { Duplex } from 'node:stream';
import { registerDefaultTransport } from './connection.ts';
import { connect as coreConnect, type Connection, createPool as corePool, type Pool } from './core.ts';
import type { ConnectConfig, PoolConfig, Transport, TransportTarget } from './types.ts';
import { refuseChannelBinding } from './url.ts';
import { duplexFromWeb, negotiateSslRequest, sendCancelRequest } from './webstream.ts';
export { negotiateSslRequest };

// A connected socket, plaintext or upgraded to TLS. The query connection and the cancel connection
// both open one, and both do the SSLRequest exchange first.
async function openSocket(c: TransportTarget) {
	refuseTarget(c);
	const tls = !!c.ssl;
	const socket = cfConnect({ hostname: c.host, port: c.port }, {
		secureTransport: tls ? 'starttls' : 'off',
		allowHalfOpen: false,
	});
	await socket.opened; // TCP established (plaintext either way; TLS is negotiated below on request)
	if (!tls) return socket;
	await negotiateSslRequest(socket.readable, socket.writable);
	// NB cloudflare:sockets verifies the server cert whenever TLS is on, so sslmode=require
	// (encrypt-without-verify elsewhere) effectively behaves like verify-full here. No
	// expectedServerHostname: workerd rejects the option; SNI defaults to the connect() hostname.
	const secure = socket.startTls();
	// workerd reports a handshake failure (an untrusted certificate, for example) in one of two ways,
	// depending on its version: `opened` rejects with a generic "internal error", or `closed` settles
	// while `opened` stays pending forever. Race them, and name the TLS step in both cases.
	const handshakeFailed = (e: unknown): never => {
		throw new Error(`@drizzle-team/postgres/cf: TLS handshake failed during startTls — ${(e as Error)?.message ?? e}`, {
			cause: e,
		});
	};
	await Promise.race([
		secure.opened.catch(handshakeFailed),
		secure.closed.then(
			() => {
				throw new Error(
					'@drizzle-team/postgres/cf: TLS handshake failed — connection closed during startTls (untrusted certificate?)',
				);
			},
			handshakeFailed,
		),
	]);
	return secure;
}

/** Dials and cancels through cloudflare:sockets. */
export const cfTransport = {
	// annotated: inferred, the declarations name the type by `import("stream")`, not `node:stream`
	connect: async (c: TransportTarget): Promise<Duplex> => {
		const socket = await openSocket(c);
		return duplexFromWeb(socket.readable, socket.writable);
	},
	cancel: async (c: TransportTarget, key: { pid: number; secret: number }, isQueryRunning: () => boolean) => {
		const socket = await openSocket(c);
		try {
			await sendCancelRequest(socket.readable, socket.writable, key, isQueryRunning);
		} finally {
			socket.close().catch(() => {/* already closed */});
		}
	},
} satisfies Transport;
// Replication dials only through the registered transport.
registerDefaultTransport(cfTransport.connect, cfTransport.cancel);

const NO_BINDING =
	'the cloudflare:sockets Socket in workerd exposes no certificate API (only close/closed/opened/readable/startTls/writable)';

export type CfSsl = Exclude<ConnectConfig['ssl'], object>;
export type CfConnectConfig = Omit<ConnectConfig, 'path' | 'transport' | 'ssl'> & { ssl?: CfSsl };
export type CfPoolConfig = Omit<PoolConfig, 'path' | 'transport' | 'ssl'> & { ssl?: CfSsl };

function refuseTarget(c: Pick<ConnectConfig, 'path' | 'ssl'>): void {
	const reason = c.path
		? '`path`: cloudflare:sockets has no unix-domain sockets; connect by host and port'
		: typeof c.ssl === 'object' && c.ssl !== null
		? "`ssl` options can't apply: cloudflare:sockets takes no TLS options, and verifies the server certificate whenever TLS is on. Pass `ssl: true`."
		: undefined;
	if (reason !== undefined) {
		throw Object.assign(new TypeError(`@drizzle-team/postgres/cf: ${reason}`), { fatal: true });
	}
}

/** Open and authenticate a single connection over Cloudflare Workers (cloudflare:sockets). Accepts a config or a `postgres://…` connection
 *  string. */
export async function connect(config: string | CfConnectConfig = {}): Promise<Connection<{ pooled: false }>> {
	const c: ConnectConfig = typeof config === 'string' ? { url: config } : config;
	return coreConnect({ ...refuseChannelBinding(c, 'cf', NO_BINDING), transport: cfTransport });
}
/** Create a lazy connection pool over Cloudflare Workers (cloudflare:sockets). Accepts a config or a `postgres://…` connection string. */
export function createPool(config: string | CfPoolConfig = {}): Pool {
	const c: PoolConfig = typeof config === 'string' ? { url: config } : config;
	return corePool({ ...refuseChannelBinding(c, 'cf', NO_BINDING), transport: cfTransport });
}
export * from './api.ts'; // the rest of the public API (everything but connect/createPool)
