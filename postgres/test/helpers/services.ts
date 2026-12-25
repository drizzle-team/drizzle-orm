// The service drivers under test: the real service when its env is set and SKIP_EXTERNAL_DB_TESTS is not, else a fake of
// it over the local cluster (test/helpers/fakes.ts). The Neon drivers have no fake: without their env they run
// through Neon's own proxy from compose/neon.yml (`bash compose/dockers.sh up neon`), which the fakes only imitated.
//   neon-ws    NEON_WS_URL                                 (Neon itself; else compose/neon.yml)
//   http       PG_HTTP_GATEWAY_URL + PG_CONNECTION_STRING  (compose/postgres-http-gateway.yml; the database it forwards to)
//   neon-http  NEON_HTTP_URL                               (Neon itself; else compose/neon.yml)
//   aurora     AURORA_RESOURCE_ARN + AURORA_SECRET_ARN     (+ AURORA_DATA_API_ENDPOINT for compose/aws-data-api.yml)
import * as auroraEntry from '../../src/aurora.ts';
import type { AuroraClient, AuroraConfig } from '../../src/aurora.ts';
import * as httpEntry from '../../src/http.ts';
import { connect, type ConnectConfig, type Connection, type Pool } from '../../src/index.ts';
import * as neonHttpEntry from '../../src/neon-http.ts';
import * as neonWsEntry from '../../src/neon-ws.ts';
import { type Driver, targetOf } from '../common/context.ts';
import { FIXTURES, LOCAL_CONFIG, TEST_TIMEOUT, VARIANT } from './db.ts';
import { fakeDataApi, fakeGateway } from './fakes.ts';
import { LOCAL_NEON_DIRECT, LOCAL_NEON_URL, neonHttpConfig, neonWsConfig, prepareLocalNeon } from './neon.ts';

/** The value of an env var naming a real service, unless SKIP_EXTERNAL_DB_TESTS is set */
const external = (...names: string[]): string | undefined => {
	if (process.env.SKIP_EXTERNAL_DB_TESTS) return undefined;
	const values = names.map((n) => process.env[n]);
	return values.every(Boolean) ? values[0] : undefined;
};

/** The local cluster's url */
export const LOCAL_URL =
	`postgres://${LOCAL_CONFIG.user}:${LOCAL_CONFIG.password}@${LOCAL_CONFIG.host}:${LOCAL_CONFIG.port}/${LOCAL_CONFIG.database}`;

/** A node connection to `target` with `o`, in UTC: a driver's parity reference */
export const referenceTo = (target: ConnectConfig | string | undefined) =>
	target === undefined
		? undefined
		: (o: Partial<ConnectConfig> = {}) =>
			connect({
				...(typeof target === 'string' ? { url: target } : target),
				decode: VARIANT,
				...o,
				options: '-c TimeZone=UTC',
			} as ConnectConfig);

/** A driver, whether it runs against the real service, and whether that is the service's local stand-in */
export type ServiceDriver = Driver & { real: boolean; local?: boolean };

/** The driver, seeding the real service's database before the tests */
const seeded = <D extends ServiceDriver>(d: D): D => (d.real ? Object.assign(d, { setup: () => seedFixtures(d) }) : d);

/** The Neon url under test: NEON_<kind>_URL, else this worker's database behind the local proxy */
const neonUrl = (name: string): { url: string; local: boolean } => {
	const url = external(name);
	return url ? { url, local: false } : { url: LOCAL_NEON_URL, local: true };
};

/** A Neon url's endpoint without its pooler: `ep-x-pooler.region…` -> `ep-x.region…`. Behind the pooler (PgBouncer in
 *  transaction mode) a client has no server session of its own: other clients' SET and temp objects, prepared
 *  statements and backends are shared, pipelining is off by design, and `options` is refused, so the shared tests run
 *  on the endpoint itself. What the pooler does is test/integration/neon-pooler.test.ts's, on the url as given. */
export const unpooled = (url: string): string => {
	const u = new URL(url);
	u.hostname = u.hostname.replace(/-pooler\./, '.');
	return u.toString();
};

/** The driver against Neon: seeded, and behind the local proxy its database made first */
const neonSeeded = <D extends ServiceDriver>(d: D, local: boolean): D =>
	Object.assign(d, {
		setup: async () => {
			if (local) await prepareLocalNeon();
			await seedFixtures(d);
		},
	});

/** The entry with the local proxy's endpoint options under every config it takes: a connection string alone names
 *  the host, and the local proxy answers on a port and path of its own (test/helpers/neon.ts) */
function withEndpoint<E extends object>(entry: E, extra: object): E {
	const wrap = (fn: (config: unknown) => unknown) => (config: unknown) =>
		fn(typeof config === 'string' ? { ...extra, url: config } : { ...extra, ...(config as object) });
	return new Proxy(entry, {
		get: (target, key) => {
			const v = (target as Record<PropertyKey, unknown>)[key];
			return typeof v === 'function' && (key === 'connect' || key === 'createPool' || key === 'client')
				? wrap(v as (config: unknown) => unknown)
				: v;
		},
	});
}

/** What decides how a value is decoded: the stateless clients take these, and no server settings */
const CLIENT_KEYS = ['decode', 'temporal', 'int8', 'textValues', 'jsonBigints', 'types', 'plugins'];
const clientOptions = (o: object) => Object.fromEntries(Object.entries(o).filter(([k]) => CLIENT_KEYS.includes(k)));

/** A stateless client handed out as a connection and as a pool: the shared tests that need more are skipped */
const asConnection = <T>(client: T) => client as unknown as Connection<{ pooled: false }>;
const asPool = <T>(client: T) => client as unknown as Pool;

export function neonWsDriver(): ServiceDriver {
	const { url: given, local } = neonUrl('NEON_WS_URL');
	const url = unpooled(given);
	const base = neonWsConfig(url);
	const { url: _, ...endpoint } = base;
	return neonSeeded({
		connect: (o = {}) => neonWsEntry.connect({ ...base, decode: VARIANT, ...o } as never),
		pool: (o = {}) => neonWsEntry.createPool({ ...base, decode: VARIANT, ...o } as never),
		config: { url },
		url,
		reference: referenceTo(local ? LOCAL_NEON_DIRECT : url),
		entry: withEndpoint(neonWsEntry, endpoint),
		decode: VARIANT,
		timeout: local ? TEST_TIMEOUT : Math.max(TEST_TIMEOUT, 30000),
		lacks: ['fixture-roles'],
		// the session goes to the WebSocket proxy, whatever port the url names
		unreachable: { wsProxy: () => '127.0.0.1:59999/v2', secure: false } as never,
		real: true,
		local,
	}, local);
}

export function httpDriver(): ServiceDriver {
	const url = external('PG_HTTP_GATEWAY_URL', 'PG_CONNECTION_STRING');
	const fetch = url
		? ((input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
			// the gateway picks its upstream database from this header
			const headers = new Headers(init?.headers);
			headers.set('Neon-Connection-String', process.env.PG_CONNECTION_STRING!);
			return globalThis.fetch(input, { ...init, headers });
		}) as typeof globalThis.fetch
		: fakeGateway(LOCAL_CONFIG);
	const client = (o: object = {}) =>
		httpEntry.client({ url: url ?? 'https://gateway.test/query', fetch, decode: VARIANT, ...clientOptions(o) });
	return seeded({
		connect: async (o) => asConnection(client(o)),
		pool: (o) => asPool(client(o)),
		config: {},
		reference: referenceTo(url ? process.env.PG_CONNECTION_STRING : LOCAL_CONFIG),
		target: targetOf(url ? { url: process.env.PG_CONNECTION_STRING } : LOCAL_CONFIG),
		entry: httpEntry,
		decode: VARIANT,
		timeout: TEST_TIMEOUT,
		lacks: ['fifo'],
		real: !!url,
	});
}

export function neonHttpDriver(): ServiceDriver {
	const { url, local } = neonUrl('NEON_HTTP_URL');
	const base = neonHttpConfig(url);
	const { url: _, ...endpoint } = base;
	const client = (o: object = {}) => neonHttpEntry.client({ ...base, decode: VARIANT, ...clientOptions(o) });
	return neonSeeded({
		connect: async (o) => asConnection(client(o)),
		pool: (o) => asPool(client(o)),
		config: { url },
		url,
		reference: referenceTo(local ? LOCAL_NEON_DIRECT : url),
		entry: withEndpoint(neonHttpEntry, endpoint),
		decode: VARIANT,
		timeout: local ? TEST_TIMEOUT : Math.max(TEST_TIMEOUT, 30000),
		lacks: ['copy', 'fifo', 'fixture-roles'],
		real: true,
		local,
	}, local);
}

/** `$n` placeholders as the Data API's `:pn`, outside literals and quoted identifiers: the aurora entry passes the SQL
 *  through as written, and the shared tests write `$n` */
export function dollarToNamed(sql: string): string {
	let out = '';
	for (let i = 0; i < sql.length;) {
		const ch = sql[i]!;
		if (ch === "'" || ch === '"') {
			const end = sql.indexOf(ch, i + 1);
			out += sql.slice(i, end < 0 ? sql.length : end + 1);
			i = end < 0 ? sql.length : end + 1;
		} else if (ch === '$' && /\d/.test(sql[i + 1] ?? '') && !/[\w$]/.test(sql[i - 1] ?? '')) {
			const n = /^\d+/.exec(sql.slice(i + 1))![0];
			out += `:p${n}`;
			i += 1 + n.length;
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

/** The client, its query, execute and batch SQL written with `$n`, its transactions' clients too */
function withDollarParams(client: AuroraClient): AuroraClient {
	return new Proxy(client, {
		get(target, key, receiver) {
			const value = Reflect.get(target, key, receiver);
			if (key === 'query' || key === 'execute' || key === 'batch') {
				return (sql: string, ...rest: unknown[]) => (value as Function).call(target, dollarToNamed(sql), ...rest);
			}
			if (key === 'begin' || key === 'transaction') {
				return (...args: unknown[]) => {
					const fn = args.pop() as (tx: AuroraClient) => unknown;
					return (value as Function).call(target, ...args, (tx: AuroraClient) => fn(withDollarParams(tx)));
				};
			}
			if (key === 'openTransaction') {
				return async () => withDollarParams(await (value as Function).call(target));
			}
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}

export function auroraDriver(): ServiceDriver {
	const arn = external('AURORA_RESOURCE_ARN', 'AURORA_SECRET_ARN');
	const fake = arn ? undefined : fakeDataApi(LOCAL_CONFIG);
	const hasEnvCreds = !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
	const base: AuroraConfig = arn
		? {
			resourceArn: process.env.AURORA_RESOURCE_ARN!,
			secretArn: process.env.AURORA_SECRET_ARN!,
			database: process.env.AURORA_DATABASE || undefined,
			endpoint: process.env.AURORA_DATA_API_ENDPOINT || undefined,
			// real AWS reads AWS_* from env; the emulator ignores signing, so supply dummies when none are set
			credentials: hasEnvCreds ? undefined : { accessKeyId: 'localtest', secretAccessKey: 'localtest' },
		}
		: {
			resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:fake',
			secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:fake',
			credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET' },
			endpoint: 'https://rds-data.test',
			fetch: fake,
		};
	const client = (o: object = {}) =>
		withDollarParams(auroraEntry.client({ ...base, decode: VARIANT, ...clientOptions(o) } as AuroraConfig));
	return seeded({
		connect: async (o) => asConnection(client(o)),
		pool: (o) => asPool(client(o)),
		config: {},
		// the database behind the Data API, when it is reachable: AURORA_PG_URL
		reference: referenceTo(arn ? process.env.AURORA_PG_URL || undefined : LOCAL_CONFIG),
		target: targetOf(arn ? { url: process.env.AURORA_PG_URL } : LOCAL_CONFIG),
		entry: auroraEntry,
		decode: VARIANT,
		timeout: arn ? Math.max(TEST_TIMEOUT, 30000) : TEST_TIMEOUT,
		// the Data API sends an error as one text: the server's message with its SQLSTATE appended
		lacks: ['error-fields', 'fifo', 'float-text'],
		real: !!arn,
		teardown: async () => fake?.end(),
	});
}

/** Gives a real service's database the fixture table a test database starts with (test/helpers/db.ts FIXTURES) */
export async function seedFixtures(driver: Driver): Promise<void> {
	const c = await driver.connect();
	try {
		const exists = await c.query(`select to_regclass('public.t') is not null as e`, [], { mode: 'object' });
		// cascade: behind a transaction pooler (Neon's -pooler hosts) a test's temp view on t outlives the test, on
		// the server session the pooler keeps open
		if ((exists.rows[0] as { e: boolean }).e) await c.query('drop table t cascade');
		for (const statement of FIXTURES) await c.query(statement);
	} finally {
		await c.end();
	}
}
