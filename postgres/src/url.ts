// Connection-string (postgres:// | postgresql://) parsing. Uses the WHATWG URL (universal — no node dep)
// so it works on every runtime. Turns a libpq-style URI into a partial ConnectConfig; `resolveUrl` then
// layers the parsed values UNDER any explicit config fields (explicit always wins) and strips `url`.
import type { ConnectConfig } from './types.ts';

// Mask the password in a connection string so it can't leak into error messages / logs.
const redactUrl = (url: string): string => url.replace(/(:\/\/[^:/?#@\s]*:)[^@/?#\s]*(@)/, '$1***$2');

// decodeURIComponent, but a malformed percent-escape (e.g. a literal "%" in a password) becomes a
// helpful error instead of the opaque "URI malformed" — this is the "needs re-encoding" case.
function decodePart(s: string, what: string, url: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		throw new Error(
			`@drizzle/postgres: the ${what} in connection string ${
				redactUrl(url)
			} has an invalid percent-escape — write a literal "%" as "%25" and percent-encode other reserved characters`,
		);
	}
}

function urlFlag(value: string, param: string): boolean {
	if (value === 'true') return true;
	if (value === 'false') return false;
	throw new Error(`@drizzle/postgres: invalid ${param} value ${JSON.stringify(value)} (expected \`true\` | \`false\`)`);
}

/** Parse `postgres://user:pass@host:port/db?sslmode=…` into a partial config. Supports the userinfo,
 *  host/port, database, and the `sslmode`/`application_name`/`connect_timeout`/`options`/`channel_binding`/
 *  `pooler`/`pgbouncer`/`prepare` params, plus a unix-socket `?host=/path`. Percent-encoded userinfo/database
 *  are decoded; IPv6 brackets are stripped. */
export function parseConnectionString(url: string): Partial<ConnectConfig> {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		if (!/^postgres(?:ql)?:\/\//i.test(url.trim())) {
			throw new Error(
				`@drizzle/postgres: invalid connection string — it must start with "postgres://" or "postgresql://" (received: ${
					redactUrl(url)
				})`,
			);
		}
		// scheme is fine but the rest is malformed — almost always a bad port or an un-encoded credential char
		throw new Error(
			`@drizzle/postgres: could not parse connection string ${
				redactUrl(url)
			} — check the host/port, and percent-encode any reserved characters in the username/password ("@"→"%40", ":"→"%3A", "/"→"%2F")`,
		);
	}
	if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
		throw new Error(
			`@drizzle/postgres: unsupported connection string scheme "${u.protocol}" — it must start with "postgres://" or "postgresql://" (received: ${
				redactUrl(url)
			})`,
		);
	}
	const out: Partial<ConnectConfig> = {};
	const q = u.searchParams;
	if (u.username) out.user = decodePart(u.username, 'username', url);
	if (u.password) out.password = decodePart(u.password, 'password', url);
	const unix = q.get('host'); // ?host=/var/run/postgresql -> unix socket (takes precedence over any TCP host)
	if (unix && unix.startsWith('/')) out.path = unix;
	else if (u.hostname) out.host = u.hostname.replace(/^\[|\]$/g, ''); // strip IPv6 [..] for net.connect
	if (u.port) out.port = Number(u.port);
	const db = u.pathname.replace(/^\//, '');
	if (db) out.database = decodePart(db, 'database', url);
	const appName = q.get('application_name');
	if (appName) out.applicationName = appName;
	const ct = q.get('connect_timeout');
	if (ct) out.connectTimeout = Number(ct) * 1000; // libpq: seconds -> ms
	const options = q.get('options');
	if (options) out.options = options; // '-c key=val …' startup options (URLSearchParams already percent-decoded)
	const cb = q.get('channel_binding');
	if (cb) {
		if (cb !== 'disable' && cb !== 'prefer' && cb !== 'require') {
			throw new Error(
				`@drizzle/postgres: invalid channel_binding value ${
					JSON.stringify(cb)
				} (expected \`disable\` | \`prefer\` | \`require\`)`,
			);
		}
		out.channelBinding = cb;
	}
	// Pooled connections: `pgbouncer=true` is Prisma's and Supabase's flag for a transaction-mode PgBouncer, and
	// `pooler` names the config field; either sets `pooler` (which turns named statements, pipelining and the
	// shared pool off, ADR 0019). `prepare` sets `prepare` alone.
	const pooler = q.get('pooler') ?? q.get('pgbouncer');
	if (pooler !== null) out.pooler = urlFlag(pooler, q.get('pooler') !== null ? 'pooler' : 'pgbouncer');
	const prepare = q.get('prepare');
	if (prepare !== null) out.prepare = urlFlag(prepare, 'prepare');
	const sslmode = q.get('sslmode') ?? q.get('ssl');
	if (sslmode) {
		if (sslmode === 'disable') out.ssl = false;
		else if (sslmode === 'verify-ca') out.ssl = 'verify-ca';
		else if (sslmode === 'verify-full') out.ssl = 'verify-full';
		else out.ssl = 'require'; // allow | prefer | require | true -> encrypt (no hostname verification)
	}
	return out;
}

export function urlOf(config: { url?: string | undefined; connectionString?: string | undefined }): string | undefined {
	const { url, connectionString } = config;
	if (url !== undefined && connectionString !== undefined) {
		throw new TypeError(
			'@drizzle-team/postgres: `url` and `connectionString` name the same setting. Pass one of them.',
		);
	}
	return url || connectionString || undefined;
}

/** If `config.url` (or `connectionString`) is set, use the parsed connection string as DEFAULTS beneath the
 *  explicit fields, then drop both keys. Idempotent (no connection string -> returned unchanged). Explicit config
 *  always overrides url-derived. */
export function resolveUrl<T extends ConnectConfig>(config: T): T {
	const url = urlOf(config);
	if (!url) return config;
	const out = { ...parseConnectionString(url) } as Record<string, unknown>;
	// Own symbol keys too: compat layers pass internal flags that way (RESULT_FIELDS).
	for (const k of Reflect.ownKeys(config)) {
		if (k === 'url' || k === 'connectionString') continue;
		const v = (config as Record<PropertyKey, unknown>)[k];
		if (v !== undefined) (out as Record<PropertyKey, unknown>)[k] = v; // explicit (defined) fields win over url-derived
	}
	return out as unknown as T;
}

/** An env variable, or `undefined` where there is no `process` (browsers, workerd without nodejs_compat). */
export function envVar(name: string): string | undefined {
	return typeof process !== 'undefined' ? process.env?.[name] : undefined;
}

/** The server a (url-resolved) config connects to: its fields, else `PGHOST`/`PGPORT`, else libpq's defaults.
 *  The one place every entry reads them from, so pooler detection and the dial agree. */
export function hostPortOf(config: Pick<ConnectConfig, 'host' | 'port'>): { host: string; port: number } {
	const host = config.host || envVar('PGHOST') || 'localhost';
	// The DNS error would repeat the host, and with it any password inside. So the host is not echoed.
	if (host.includes('@')) {
		throw new Error(
			'@drizzle/postgres: the host contains "@", so it looks like a connection URL or includes credentials. Pass a connection URL as `url`, and credentials as `user` and `password`.',
		);
	}
	return { host, port: config.port || Number(envVar('PGPORT')) || 5432 };
}

/** Everything a (url-resolved) config logs in with, defaulted as libpq does: `PG*` env variables, then the
 *  OS user (from the env, so no node:os) for the user, and the user for the database. */
export function targetOf(
	config: Pick<ConnectConfig, 'host' | 'port' | 'user' | 'password' | 'database'>,
): { host: string; port: number; user: string; password: string; database: string } {
	const user = config.user || envVar('PGUSER') || envVar('USER') || envVar('USERNAME') || envVar('LOGNAME')
		|| 'postgres';
	return {
		...hostPortOf(config),
		user,
		password: config.password ?? envVar('PGPASSWORD') ?? '',
		database: config.database || envVar('PGDATABASE') || user,
	};
}

/** `target` as a connection string: written over `url`'s parts, so the url's parameters stay, or a new one.
 *  `parseConnectionString` reads it back as `target`. */
export function formatConnectionString(target: ReturnType<typeof targetOf>, url?: string): string {
	const u = new URL(url ?? 'postgresql://localhost');
	// the setters leave `%` as is, so a literal one would read back as an escape: encode the values first
	u.username = encodeURIComponent(target.user);
	u.password = encodeURIComponent(target.password);
	// the setter ignores a bare IPv6 address: it takes one in brackets
	u.hostname = target.host.includes(':') ? `[${target.host}]` : target.host;
	u.port = String(target.port);
	u.pathname = '/' + encodeURIComponent(target.database);
	return u.toString();
}

/** Refuse `channel_binding=require` on a config with no TLS. Only that case is decidable up front: a custom
 *  `socket` owns its TLS and may expose the certificate, so scramForChannel decides it at auth time. */
export function requireTlsForBinding(config: ConnectConfig): void {
	if (config.channelBinding === 'require' && !config.socket && (!config.ssl || config.ssl === 'disable')) {
		throw new Error(
			'@drizzle/postgres: channel_binding=require needs TLS — the binding is a property of the TLS channel. Enable `ssl`, or use `channel_binding=prefer` to connect unbound.',
		);
	}
}

/** The channel_binding stance a config resolves to, from the field or from inside its connection string. */
function effectiveChannelBinding(config: ConnectConfig): ConnectConfig['channelBinding'] {
	const url = urlOf(config);
	return config.channelBinding ?? (url ? parseConnectionString(url).channelBinding : undefined);
}

/** Drop `channel_binding=require` down to `'prefer'`. SCRAM channel binding hashes the server
 *  certificate, and behind Neon's WebSocket proxy there is no certificate to hash — the proxy terminates
 *  TLS and speaks plaintext to the compute, so the server never offers SCRAM-SHA-256-PLUS. Neon also
 *  prints `?sslmode=require&channel_binding=require` on every connection string it issues, so treating it
 *  as fatal would reject the provider's own default URL.
 *
 *  This is exactly what Neon's own drivers do: `@neondatabase/serverless` always selects plain
 *  `SCRAM-SHA-256` and hardcodes the gs2 header `n,,` (`c=biws`), and never reads `channel_binding` out of
 *  the connection string at all. Relaxed, @drizzle-team/postgres/neon-ws puts the identical bytes on the wire.
 *
 *  Only for the Neon entries — a general-purpose transport that cannot bind should say so; see
 *  `refuseChannelBinding`. `disable`/`prefer` pass through untouched. */
// The return type widens `channelBinding` back to the union: with `T` preserved as-is, a caller passing
// a literal `'require'` would be told the result is still `'require'` — the one thing it cannot be.
export function relaxChannelBinding<T extends ConnectConfig>(
	config: T,
): Omit<T, 'channelBinding'> & Pick<ConnectConfig, 'channelBinding'> {
	return effectiveChannelBinding(config) === 'require' ? { ...config, channelBinding: 'prefer' } : config;
}

/** Refuse `channel_binding=require` on a transport that cannot compute tls-server-end-point, naming the
 *  runtime limit that makes it impossible. Unlike the Neon entries — which point at one provider whose own
 *  drivers ignore the parameter — @drizzle-team/postgres/cf and @drizzle-team/postgres/deno dial any Postgres, so a caller who asked for
 *  binding gets told it cannot happen rather than being silently downgraded.
 *
 *  Thrown from the entry function, before a Pool exists, so it surfaces immediately; `fatal` keeps the
 *  breaker from treating it as an outage on any path that does reach a pool. */
export function refuseChannelBinding<T extends ConnectConfig>(config: T, entry: string, limit: string): T {
	if (effectiveChannelBinding(config) !== 'require') return config;
	throw Object.assign(
		new Error(
			`postgres/${entry}: channel_binding=require cannot be honoured — ${limit}, so SCRAM's tls-server-end-point cannot be computed. `
				+ 'Use `channel_binding=prefer` (or drop the parameter) to connect unbound, or `@drizzle-team/postgres/node` for a bound connection.',
		),
		{ fatal: true },
	);
}
