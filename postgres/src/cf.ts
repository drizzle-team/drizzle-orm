// Drizzle Postgres for Cloudflare Workers — `import { connect, createPool } from '@drizzle-team/postgres/cf'`.
// Also what the ROOT entry resolves to under the `workerd` export condition (package.json), so it
// exposes the whole public API: its own connect/createPool plus everything in ./api.ts.
// Uses Cloudflare's raw-TCP `connect()` from 'cloudflare:sockets'. Requires the `nodejs_compat`
// compatibility flag (for Buffer, node:crypto, node:stream). TLS uses Postgres' STARTTLS dance:
// plaintext SSLRequest -> 'S' -> startTls() (Postgres has no implicit TLS; see negotiateSslRequest).
import { connect as cfConnect } from 'cloudflare:sockets';
import type { Duplex } from 'node:stream';
import { Connection as CoreConnection } from './connection.ts';
import { connect as coreConnect, createPool as corePool } from './core.ts';
import { Pool as CorePool, type PoolKind } from './pool.ts';
import { replication as coreReplication, type ReplicationConfig, type ReplicationConnection } from './replication.ts';
import { constructWith, withTransport } from './transport.ts';
import type { ConnectConfig, ConnectionTypeConfig, PoolConfig, Transport, TransportTarget } from './types.ts';
import { refuseChannelBinding } from './url.ts';
import { duplexFromWeb, negotiateSslRequest, sendCancelRequest } from './webstream.ts';
export { negotiateSslRequest };

// A connected socket, plaintext or upgraded to TLS. The query connection and the cancel connection
// both open one, and both do the SSLRequest exchange first. A failed step, or `signal` (the connection giving up on
// the attempt), closes the socket: an open one keeps the Worker or Durable Object active.
async function openSocket(c: TransportTarget, signal?: AbortSignal) {
	refuseTarget(c);
	if (signal?.aborted) throw signal.reason;
	const tls = !!c.ssl;
	let socket = cfConnect({ hostname: c.host, port: c.port }, {
		secureTransport: tls ? 'starttls' : 'off',
		allowHalfOpen: false,
	});
	const close = () => void socket.close().catch(() => {/* already closed */});
	signal?.addEventListener('abort', close, { once: true });
	try {
		await socket.opened; // TCP established (plaintext either way; TLS is negotiated below on request)
		if (!tls) return socket;
		await negotiateSslRequest(socket.readable, socket.writable);
		// NB cloudflare:sockets verifies the server cert whenever TLS is on, so sslmode=require
		// (encrypt-without-verify elsewhere) effectively behaves like verify-full here. No
		// expectedServerHostname: workerd rejects the option; SNI defaults to the connect() hostname.
		const secure = socket = socket.startTls();
		// workerd reports a handshake failure (an untrusted certificate, for example) in one of two ways,
		// depending on its version: `opened` rejects with a generic "internal error", or `closed` settles
		// while `opened` stays pending forever. Race them, and name the TLS step in both cases.
		const handshakeFailed = (e: unknown): never => {
			throw new Error(
				`@drizzle-team/postgres/cf: TLS handshake failed during startTls — ${(e as Error)?.message ?? e}`,
				{
					cause: e,
				},
			);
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
	} catch (e) {
		close();
		throw e;
	} finally {
		signal?.removeEventListener('abort', close);
	}
}

/** Dials and cancels through cloudflare:sockets. */
export const cfTransport = {
	// annotated: inferred, the declarations name the type by `import("stream")`, not `node:stream`
	connect: async (c: TransportTarget, signal?: AbortSignal): Promise<Duplex> => {
		const socket = await openSocket(c, signal);
		return duplexFromWeb(socket.readable, socket.writable, () => socket.close());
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
	return coreConnect(withTransportOf(config));
}
/** Create a lazy connection pool over Cloudflare Workers (cloudflare:sockets). Accepts a config or a `postgres://…` connection string. */
export function createPool(config: string | CfPoolConfig = {}): Pool {
	return corePool(withTransportOf(config));
}
/** Open a replication connection over Cloudflare Workers (cloudflare:sockets). Accepts a config or a `postgres://…` connection string. */
export function replication(config: string | ReplicationConfig = {}): Promise<ReplicationConnection> {
	return coreReplication(withTransport(config, cfTransport));
}
// the config of what this entry creates: its transport, and no channel binding, which it can't do
function withTransportOf<C extends ConnectConfig>(config: string | C): C {
	const c = (typeof config === 'string' ? { url: config } : config) as C;
	return { ...refuseChannelBinding(c, 'cf', NO_BINDING), transport: cfTransport };
}
/** A connection that dials through cloudflare:sockets, as connect()'s does. Like the driver's Connection, it takes
 *  no connection string */
export const Connection: typeof CoreConnection = constructWith(
	CoreConnection,
	(c: ConnectConfig | string) => typeof c === 'string' ? c : withTransportOf(c),
);
export type Connection<Config extends ConnectionTypeConfig = ConnectionTypeConfig> = CoreConnection<Config>;
/** A pool that dials through cloudflare:sockets, as createPool()'s does */
export const Pool: typeof CorePool = constructWith(CorePool, withTransportOf);
// oxlint-disable-next-line typescript/no-empty-object-type -- `{}`: a server, as Pool's default
export type Pool<Kind extends PoolKind = {}> = CorePool<Kind>;
export * from './api.ts'; // the rest of the public API
