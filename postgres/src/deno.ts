// Drizzle Postgres for Deno — `import { connect, createPool } from '@drizzle-team/postgres/deno'`.
// Also what the ROOT entry resolves to under the `deno` export condition (package.json), so it
// exposes the whole public API: its own connect/createPool plus everything in ./api.ts.
// Same driver, Deno's TCP transport: Deno.connect (plus Deno.startTls for the SSLRequest upgrade —
// never connectTls, see below) gives WHATWG streams, bridged to the Node Duplex the core uses.
// (node:stream + node:crypto come from Deno's Node-compat layer.)
import type { Duplex } from 'node:stream';
import type * as tls from 'node:tls';
import { Connection as CoreConnection } from './connection.ts';
import { connect as coreConnect, createPool as corePool } from './core.ts';
import { Pool as CorePool, type PoolKind } from './pool.ts';
import { replication as coreReplication, type ReplicationConfig, type ReplicationConnection } from './replication.ts';
import { constructWith, withTransport } from './transport.ts';
import type { ConnectConfig, ConnectionTypeConfig, PoolConfig, Transport, TransportTarget } from './types.ts';
import { refuseChannelBinding } from './url.ts';
import { duplexFromWeb, negotiateSslRequest, sendCancelRequest } from './webstream.ts';

// A connected Deno.Conn, plaintext or upgraded to TLS. The query connection and the cancel connection
// both open one, and both do the SSLRequest exchange first. A failed step, or `signal` (the connection giving up on
// the attempt), closes the conn.
async function openConnection(c: TransportTarget, signal?: AbortSignal) {
	if (typeof Deno === 'undefined' || !Deno) {
		throw new Error(
			'@drizzle-team/postgres/deno: the Deno global is not available (run under Deno, or use @drizzle-team/postgres/node)',
		);
	}
	refuseSsl(c.ssl, '@drizzle-team/postgres/deno');
	const conn = await (c.path
		? Deno.connect({ transport: 'unix', path: c.path })
		: Deno.connect({ hostname: c.address ?? c.host, port: c.port }));
	const close = () => {
		try {
			conn.close();
		} catch { /* already closed */ }
	};
	if (signal?.aborted) {
		close();
		throw signal.reason;
	}
	// unix socket (?host=/var/run/postgresql) — never TLS, same as the node transport
	if (c.path || !c.ssl) return conn;
	signal?.addEventListener('abort', close, { once: true });
	try {
		const sslObj = typeof c.ssl === 'object' ? (c.ssl as { ca?: unknown; servername?: string }) : undefined;
		const caCerts = certList(sslObj?.ca);
		// Deno verifies the certificate against this name; honor an explicit ssl.servername exactly as the
		// node transport does (needed when dialing by IP a cert issued for a hostname).
		const tlsHost = sslObj?.servername ?? c.host;
		// Postgres has NO implicit TLS: Deno.connectTls would send a ClientHello where the server expects a
		// startup packet. Do the SSLRequest dance first, then upgrade the SAME socket (as @drizzle-team/postgres/cf
		// does).
		await negotiateSslRequest(conn.readable, conn.writable);
		return await Deno.startTls(conn, caCerts ? { hostname: tlsHost, caCerts } : { hostname: tlsHost });
	} catch (e) {
		close();
		throw e;
	} finally {
		signal?.removeEventListener('abort', close);
	}
}

/** Dials and cancels through Deno.connect. */
export const denoTransport = {
	// annotated: inferred, the declarations name the type by `import("stream")`, not `node:stream`
	connect: async (
		c: TransportTarget,
		signal?: AbortSignal,
	): Promise<Duplex & { remoteAddress: string | undefined }> => {
		const conn = await openConnection(c, signal);
		return Object.assign(duplexFromWeb(conn.readable, conn.writable, () => conn.close()), {
			remoteAddress: conn.remoteAddr.hostname,
		});
	},
	cancel: async (c: TransportTarget, key: { pid: number; secret: number }, isQueryRunning: () => boolean) => {
		const conn = await openConnection(c);
		try {
			await sendCancelRequest(conn.readable, conn.writable, key, isQueryRunning);
		} finally {
			try {
				conn.close();
			} catch { /* already closed */ }
		}
	},
} satisfies Transport;

// ssl.ca as Deno's caCerts (PEM strings). Accepts the node shapes: one PEM, a Buffer, or an array.
function certList(ca: unknown): string[] | undefined {
	if (ca == null) return undefined;
	const one = (v: unknown): string => (typeof v === 'string' ? v : new TextDecoder().decode(v as Uint8Array));
	return (Array.isArray(ca) ? ca : [ca]).map(one);
}

const NO_BINDING =
	'Deno.TlsConn exposes only handshake(), and node:tls under Deno returns a certificate with no raw DER';
export type DenoSsl =
	| Exclude<ConnectConfig['ssl'], object>
	| {
		ca?: tls.ConnectionOptions['ca'];
		servername?: string;
	};

export type DenoConnectConfig = Omit<ConnectConfig, 'transport' | 'ssl'> & { ssl?: DenoSsl };
export type DenoPoolConfig = Omit<PoolConfig, 'transport' | 'ssl'> & { ssl?: DenoSsl };

// `rejectUnauthorized: true` is what Deno.startTls does anyway
const SSL_OPTIONS = new Set(['ca', 'servername', 'rejectUnauthorized']);
// The `ssl` options Deno.startTls can't take. The entries' types leave them out, but a `transport: denoTransport`
// passed to the core entry takes a full ConnectConfig. `fatal`, so a pool fails at once.
function refuseSsl(ssl: ConnectConfig['ssl'], entry: string): void {
	if (typeof ssl !== 'object' || ssl === null) return;
	const other = Object.keys(ssl).filter((k) =>
		!SSL_OPTIONS.has(k) && (ssl as Record<string, unknown>)[k] !== undefined
	);
	const reason = other.length > 0
		? `\`ssl\` ${
			other.map((k) => `\`${k}\``).join(', ')
		} can't apply: Deno.startTls takes only \`ca\` and \`servername\`.`
		: ssl.rejectUnauthorized === false
		? "`ssl.rejectUnauthorized: false` can't apply: Deno.startTls always verifies the server certificate. Pass `ca` to trust another CA."
		: undefined;
	if (reason !== undefined) throw Object.assign(new TypeError(`${entry}: ${reason}`), { fatal: true });
}

/** Open and authenticate a single connection over Deno (Deno.connect). Accepts a config or a `postgres://…` connection
 *  string. */
export async function connect(config: string | DenoConnectConfig = {}): Promise<Connection<{ pooled: false }>> {
	return coreConnect(withTransportOf(config));
}
/** Create a lazy connection pool over Deno (Deno.connect). Accepts a config or a `postgres://…` connection string. */
export function createPool(config: string | DenoPoolConfig = {}): Pool {
	return corePool(withTransportOf(config));
}
/** Open a replication connection over Deno (Deno.connect). Accepts a config or a `postgres://…` connection string. */
export function replication(config: string | ReplicationConfig = {}): Promise<ReplicationConnection> {
	return coreReplication(withTransport(config, denoTransport));
}
// the config of what this entry creates: its transport, and no channel binding, which it can't do
function withTransportOf<C extends ConnectConfig>(config: string | C): C {
	const c = (typeof config === 'string' ? { url: config } : config) as C;
	return { ...refuseChannelBinding(c, 'deno', NO_BINDING), transport: denoTransport };
}
/** A connection that dials through Deno.connect, as connect()'s does. Like the driver's Connection, it takes
 *  no connection string */
export const Connection: typeof CoreConnection = constructWith(
	CoreConnection,
	(c: ConnectConfig | string) => typeof c === 'string' ? c : withTransportOf(c),
);
export type Connection<Config extends ConnectionTypeConfig = ConnectionTypeConfig> = CoreConnection<Config>;
/** A pool that dials through Deno.connect, as createPool()'s does */
export const Pool: typeof CorePool = constructWith(CorePool, withTransportOf);
// oxlint-disable-next-line typescript/no-empty-object-type -- `{}`: a server, as Pool's default
export type Pool<Kind extends PoolKind = {}> = CorePool<Kind>;
export * from './api.ts'; // the rest of the public API
