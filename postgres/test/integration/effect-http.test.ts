// @drizzle-team/postgres/effect/http and /effect/neon-http: DrizzlePostgresHttpClient on each HTTP backend. The fake
// gateway runs every request on the local cluster and answers with the statements' own wire frames, which is what
// the gateway forwards, so it needs no gateway. The live gateway runs with PG_HTTP_GATEWAY_URL and
// PG_CONNECTION_STRING, as integration-tests' postgres-http.test.ts does (`bash compose/dockers.sh up postgres
// postgres-http-gateway`), and Neon with NEON_HTTP_URL, as neon-http.test.ts does.
import { beforeAll, describe, expect, test } from 'bun:test';
import { Config, ConfigProvider, Effect, Exit, Layer, Redacted, Result } from 'effect';
import type { Connection } from '../../src/core.ts';
import { DrizzlePostgresHttpClient as Gateway } from '../../src/effect/http.ts';
import { DrizzlePostgresHttpClient as Neon } from '../../src/effect/neon-http.ts';
import { HttpClient } from '../../src/http.ts';
import { NeonHttpClient } from '../../src/neon-http.ts';
import { SETTINGS, type Settings, SETTINGS_SQL } from '../common/decode-settings.ts';
import { PgError, testConnect } from '../helpers/db.ts';
import { LOCAL_CONFIG } from '../helpers/db.ts';
import { fakeGateway as fakeGatewayOver } from '../helpers/fakes.ts';
import { neonHttpConfig } from '../helpers/neon.ts';
import { httpDriver, neonHttpDriver } from '../helpers/services.ts';
import { frame } from '../helpers/wire.ts';

type Service = Gateway.DrizzlePostgresHttpClient;

const errorFrame = (code: string, message: string) =>
	frame('E', Buffer.from(`SERROR\0VERROR\0C${code}\0M${message}\0\0`));

// The gateway protocol over the local cluster: POST a statement, a batch or a pipeline; the body is the wire stream
const fakeGateway = (): typeof fetch =>
	(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const request = JSON.parse(init?.body as string) as {
			sql?: string;
			params?: unknown[];
			mode?: 'batch' | 'pipeline';
			queries?: { sql: string; params?: unknown[] }[];
		};
		const statements = request.queries ?? [{ sql: request.sql!, params: request.params }];
		const conn = await testConnect();
		const parts: Buffer[] = [];
		try {
			if (request.mode === 'batch') await conn.query('begin');
			let aborted = false;
			for (const s of statements) {
				if (aborted) {
					parts.push(errorFrame('25P02', 'current transaction is aborted'));
					continue;
				}
				try {
					for (const f of await conn.query(s.sql, s.params ?? [], { mode: 'wire' })) parts.push(Buffer.from(f));
				} catch (e) {
					if (!(e instanceof PgError)) throw e;
					parts.push(errorFrame(e.code ?? 'XX000', e.message));
					if (request.mode === 'batch') aborted = true;
				}
			}
			if (request.mode === 'batch') await conn.query(aborted ? 'rollback' : 'commit');
		} finally {
			await conn.end();
		}
		return new Response(new Uint8Array(Buffer.concat(parts)), {
			headers: { 'Content-Type': 'application/vnd.minipg.pgwire' },
		});
	}) as typeof fetch;

/** fetch to the live gateway, which picks its upstream database from this header */
const gatewayUpstream = (): typeof fetch =>
	((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		headers.set('Neon-Connection-String', process.env.PG_CONNECTION_STRING!);
		return fetch(input, { ...init, headers });
	}) as typeof fetch;

const backends: [string, () => Layer.Layer<Service, unknown>][] = [
	['the gateway protocol', () => Gateway.layer({ url: 'https://gateway.test/query', fetch: fakeGateway() })],
];
if (process.env.PG_HTTP_GATEWAY_URL && process.env.PG_CONNECTION_STRING) {
	backends.push([
		'a live gateway',
		() => Gateway.layer({ url: process.env.PG_HTTP_GATEWAY_URL!, fetch: gatewayUpstream() }),
	]);
}
if (process.env.NEON_HTTP_URL) {
	backends.push(['Neon HTTP', () => {
		const { url, ...rest } = neonHttpConfig(process.env.NEON_HTTP_URL!);
		return Neon.layer({ url: Redacted.make(url), ...rest });
	}]);
}

describe.each(backends)('DrizzlePostgresHttpClient over %s', (_name, layer) => {
	const T = `effect_http_${process.pid}`;
	const run = <A, E>(f: (client: Service) => Effect.Effect<A, E>) =>
		Effect.runPromise(Effect.provide(Effect.flatMap(Effect.service(Gateway.DrizzlePostgresHttpClient), f), layer()));
	const reset = () =>
		run((c) =>
			Effect.andThen(
				c.query(`drop table if exists ${T}`),
				c.query(`create table ${T} (id int primary key, name text)`),
			)
		);
	const ids = () =>
		run((c) => Effect.map(c.query(`select id from ${T} order by id`), (r) => r.rows.map((row) => row[0])));

	test('query returns rows in the mode asked for', async () => {
		const [arrays, objects] = await run((c) =>
			Effect.all([c.query('select $1::int as n', [1]), c.query('select $1::text as t', ['a'], { mode: 'object' })])
		);
		expect(arrays.rows).toEqual([[1]]);
		expect(objects.rows).toEqual([{ t: 'a' }]);
	}, 20000);

	test('batch commits every statement, or none of them', async () => {
		await reset();
		const results = await run((c) =>
			c.batch([{ sql: `insert into ${T} values (1, 'a')` }, { sql: `select count(*)::int from ${T}` }])
		);
		expect(results[1]!.rows).toEqual([[1]]);
		const failed = await run((c) =>
			Effect.exit(c.batch([{ sql: `insert into ${T} values (2, 'b')` }, { sql: `insert into ${T} values (1, 'dup')` }]))
		);
		expect(Exit.isFailure(failed)).toBe(true);
		expect(await ids()).toEqual([1]);
	}, 20000);

	test('pipeline gives each statement its own outcome, and each commits on its own', async () => {
		await reset();
		const outcomes = await run((c) =>
			c.pipeline([
				{ sql: `insert into ${T} values (1, 'a')` },
				{ sql: 'select 1/0' },
				{ sql: `insert into ${T} values (2, 'b')` },
			])
		);
		expect(outcomes.map(Result.isSuccess)).toEqual([true, false, true]);
		const failure = outcomes[1]!;
		expect(Result.isFailure(failure) && failure.failure._tag).toBe('SqlError');
		expect(await ids()).toEqual([1, 2]);
	}, 20000);
});

// Each decode setting on the layer gives the rows @drizzle-team/postgres/node gives with it, over the same database.
// Without a live service, each backend's fake answers from the local cluster (test/helpers/fakes.ts).
const decodeBackends: [string, (o: Settings) => Layer.Layer<Service, unknown>, (o: Settings) => Promise<Connection>][] =
	[];
{
	const http = httpDriver();
	const neon = neonHttpDriver();
	decodeBackends.push([
		http.real ? 'a live gateway' : 'the gateway protocol',
		(o) =>
			Gateway.layer({
				url: process.env.PG_HTTP_GATEWAY_URL ?? 'https://gateway.test/query',
				fetch: http.real ? gatewayUpstream() : fakeGatewayOver(LOCAL_CONFIG),
				...o,
			}),
		http.reference!,
	]);
	// the local proxy's database is made by the driver's setup
	beforeAll(() => neon.setup?.());
	decodeBackends.push([
		'Neon HTTP',
		(o) => {
			const { url, ...rest } = neonHttpConfig(neon.url!);
			return Neon.layer({ url: Redacted.make(url), ...rest, ...o });
		},
		neon.reference!,
	]);
}

describe.each(decodeBackends)('decode settings over %s', (_name, layer, reference) => {
	for (const [label, o] of Object.entries(SETTINGS)) {
		test(`${label}: the rows node gives`, async () => {
			const r = await reference(o);
			let expected: unknown[];
			try {
				expected = (await r.query(SETTINGS_SQL, [], { mode: 'object' })).rows;
			} finally {
				await r.end();
			}
			const got = await Effect.runPromise(
				Effect.provide(
					Effect.flatMap(
						Effect.service(Gateway.DrizzlePostgresHttpClient),
						(c) => c.query(SETTINGS_SQL, [], { mode: 'object' }),
					),
					layer(o),
				),
			);
			expect(got.rows as unknown[]).toEqual(expected);
		});
	}
});

// A declared type wraps its placeholder alone: the gateway declares it in Parse, Neon gets `($1::type)` in the SQL
describe.each(decodeBackends)('declared params over %s', (_name, layer) => {
	test('a declared array param can be subscripted and sliced, in query and batch', async () => {
		const got = await Effect.runPromise(
			Effect.provide(
				Effect.flatMap(Effect.service(Gateway.DrizzlePostgresHttpClient), (c) =>
					Effect.all([
						c.query('select $1[2] as a, $1[2:3] as b', [[10, 20, 30]], { paramTypes: ['int4[]'], mode: 'object' }),
						c.batch([{ sql: 'select $1[2] as a, $1[2:3] as b', params: [[10, 20, 30]], paramTypes: ['int4[]'] }]),
					])),
				layer({}),
			),
		);
		expect(got[0].rows).toEqual([{ a: 20, b: [20, 30] }]);
		expect(got[1][0]!.rows).toEqual([[20, [20, 30]]]);
	});
});

// A request's authToken reaches it on query, batch and pipeline, in place of the client's, on both backends
describe('authToken per request', () => {
	const recording = () => {
		const tokens: (string | null)[] = [];
		const fetch = (async (_url: unknown, init?: RequestInit) => {
			tokens.push(new Headers(init?.headers).get('Authorization'));
			throw new Error('recorded');
		}) as unknown as typeof globalThis.fetch;
		return { tokens, fetch };
	};
	const layers: [string, (fetch: typeof globalThis.fetch) => Layer.Layer<Service, unknown>][] = [
		[
			'gateway',
			(fetch) => Gateway.layer({ url: 'https://gateway.test/query', authToken: Redacted.make('client'), fetch }),
		],
		['Neon HTTP', (fetch) =>
			Neon.layer({
				url: Redacted.make('postgres://u:p@ep-x.eu-central-1.aws.neon.tech/db'),
				authToken: Redacted.make('client'),
				fetch,
			})],
	];
	for (const [label, layer] of layers) {
		test(`${label}: query, batch and pipeline send the request's token`, async () => {
			const { tokens, fetch } = recording();
			const statements = [{ sql: 'select 1' }];
			await Effect.runPromise(Effect.provide(
				Effect.flatMap(Effect.service(Gateway.DrizzlePostgresHttpClient), (c) =>
					Effect.all([
						Effect.exit(c.query('select 1', [], { authToken: 'query' })),
						Effect.exit(c.batch(statements, { authToken: async () => 'batch' })),
						Effect.exit(c.pipeline(statements, { authToken: () => 'pipeline' })),
						Effect.exit(c.query('select 1')),
					])),
				layer(fetch),
			));
			expect(tokens).toEqual(['Bearer query', 'Bearer batch', 'Bearer pipeline', 'Bearer client']);
		});
	}
});

// The constructors besides `layer`: over a client the caller created (fromClient, layerFromClient), and with the
// settings read from Effect Config (layerConfig). Each gives a service that runs statements on the same backend.
describe('DrizzlePostgresHttpClient constructors', () => {
	const neon = neonHttpDriver();
	beforeAll(() => neon.setup?.());
	const select = Effect.flatMap(
		Effect.service(Gateway.DrizzlePostgresHttpClient),
		(c) => c.query('select $1::int as n', [7], { mode: 'object' }),
	);
	const rowsOf = async (layer: Layer.Layer<Service, unknown>) =>
		(await Effect.runPromise(Effect.provide(select, layer))).rows;

	test('gateway: fromClient and layerFromClient use the given client', async () => {
		let requests = 0;
		const inner = fakeGatewayOver(LOCAL_CONFIG);
		const fetch = ((...a: Parameters<typeof globalThis.fetch>) => (requests++, inner(...a))) as typeof globalThis.fetch;
		const client = new HttpClient({ url: 'https://gateway.test/query', fetch });
		const viaFrom = await Effect.runPromise(
			Gateway.fromClient(client).query('select $1::int as n', [7], { mode: 'object' }),
		);
		expect(viaFrom.rows).toEqual([{ n: 7 }]);
		expect(await rowsOf(Gateway.layerFromClient(client))).toEqual([{ n: 7 }]);
		expect(requests).toBe(2);
	});

	test('gateway: layerConfig reads its settings, the token Redacted, from a ConfigProvider', async () => {
		const auth: (string | null)[] = [];
		const inner = fakeGatewayOver(LOCAL_CONFIG);
		const fetch = ((input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
			auth.push(new Headers(init?.headers).get('authorization'));
			return inner(input, init);
		}) as typeof globalThis.fetch;
		const layer = Gateway.layerConfig({
			url: Config.String('GATEWAY_URL'),
			authToken: Config.Redacted('GATEWAY_TOKEN'),
			fetch: Config.succeed(fetch),
		}).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
			GATEWAY_URL: 'https://gateway.test/query',
			GATEWAY_TOKEN: 'secret-token',
		}))));
		expect(await rowsOf(layer)).toEqual([{ n: 7 }]);
		expect(auth).toEqual(['Bearer secret-token']);
	});

	test('gateway: layerConfig with a setting missing fails to build, naming it', async () => {
		const layer = Gateway.layerConfig({ url: Config.String('GATEWAY_URL') }).pipe(
			Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
		);
		const exit = await Effect.runPromise(Effect.exit(Effect.provide(select, layer)));
		expect(Exit.isFailure(exit)).toBe(true);
		expect(String(Exit.isFailure(exit) && exit.cause)).toMatch(/GATEWAY_URL/);
	});

	test('Neon HTTP: fromClient, layerFromClient and layerConfig', async () => {
		const { url, ...rest } = neonHttpConfig(neon.url!);
		const client = new NeonHttpClient({ url, ...rest });
		const viaFrom = await Effect.runPromise(
			Neon.fromClient(client).query('select $1::int as n', [7], { mode: 'object' }),
		);
		expect(viaFrom.rows).toEqual([{ n: 7 }]);
		expect(await rowsOf(Neon.layerFromClient(client))).toEqual([{ n: 7 }]);
		const layer = Neon.layerConfig({
			url: Config.Redacted('NEON_URL'),
			...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, Config.succeed(v)])),
		}).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ NEON_URL: url }))));
		expect(await rowsOf(layer)).toEqual([{ n: 7 }]);
	}, 20000);
});
