// @drizzle-team/postgres/effect/http and /effect/neon-http: DrizzlePostgresHttpClient (the gateway's) and
// DrizzlePostgresNeonHttpClient on each HTTP backend. The fake
// gateway runs every request on the local cluster and answers with the statements' own wire frames, which is what
// the gateway forwards, so it needs no gateway. The live gateway runs with PG_HTTP_GATEWAY_URL and
// PG_CONNECTION_STRING, as integration-tests' postgres-http.test.ts does (`bash compose/dockers.sh up postgres
// postgres-http-gateway`), and Neon with NEON_HTTP_URL, as neon-http.test.ts does.
import { beforeAll, describe, expect, expectTypeOf, test } from 'bun:test';
import { Cause, Config, ConfigProvider, Effect, Exit, Layer, Redacted, Result, Tracer } from 'effect';
import * as Reactivity from 'effect/reactivity/Reactivity';
import * as Client from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import * as Statement from 'effect/sql/Statement';
import type { Connection, QueryResult } from '../../src/core.ts';
import { DrizzlePostgresHttpClient as Gateway } from '../../src/effect/http.ts';
import { DrizzlePostgresNeonHttpClient as Neon } from '../../src/effect/neon-http.ts';
import { makeCompiler } from '../../src/effect/shared.ts';
import { HttpClient } from '../../src/http.ts';
import { NeonHttpClient } from '../../src/neon-http.ts';
import { SETTINGS, type Settings, SETTINGS_SQL } from '../common/decode-settings.ts';
import { PgError, testConnect } from '../helpers/db.ts';
import { LOCAL_CONFIG } from '../helpers/db.ts';
import { fakeGateway as fakeGatewayOver } from '../helpers/fakes.ts';
import { neonHttpConfig } from '../helpers/neon.ts';
import { httpDriver, neonHttpDriver } from '../helpers/services.ts';
import { frame } from '../helpers/wire.ts';

type GatewayService = Gateway.DrizzlePostgresHttpClient;
/** What the gateway's service and Neon's share: the tests below that run on both take either as it */
type Service = Pick<GatewayService, 'query' | 'batch' | 'parallel'>;
type Run<S> = <A, E>(f: (client: S) => Effect.Effect<A, E, Client.SqlClient>) => Promise<A>;
interface Backend {
	run: Run<Service>;
	/** The gateway's service, which alone has `pipeline` */
	gateway?: Run<GatewayService>;
}

const gatewayRun = (layer: () => Layer.Layer<GatewayService | Client.SqlClient, unknown>): Run<GatewayService> => (f) =>
	Effect.runPromise(Effect.provide(Effect.flatMap(Effect.service(Gateway.DrizzlePostgresHttpClient), f), layer()));
const neonRun = (
	layer: () => Layer.Layer<Neon.DrizzlePostgresNeonHttpClient | Client.SqlClient, unknown>,
): Run<Service> =>
(f) =>
	Effect.runPromise(Effect.provide(Effect.flatMap(Effect.service(Neon.DrizzlePostgresNeonHttpClient), f), layer()));
const gatewayBackend = (layer: () => Layer.Layer<GatewayService | Client.SqlClient, unknown>): Backend => {
	const run = gatewayRun(layer);
	return { run, gateway: run };
};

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

const backends: [string, Backend][] = [
	[
		'the gateway protocol',
		gatewayBackend(() => Gateway.layer({ url: 'https://gateway.test/query', fetch: fakeGateway() })),
	],
];
if (process.env.PG_HTTP_GATEWAY_URL && process.env.PG_CONNECTION_STRING) {
	backends.push([
		'a live gateway',
		gatewayBackend(() => Gateway.layer({ url: process.env.PG_HTTP_GATEWAY_URL!, fetch: gatewayUpstream() })),
	]);
}
if (process.env.NEON_HTTP_URL) {
	backends.push(['Neon HTTP', {
		run: neonRun(() => {
			const { url, ...rest } = neonHttpConfig(process.env.NEON_HTTP_URL!);
			return Neon.layer({ url: Redacted.make(url), ...rest });
		}),
	}]);
}

describe.each(backends)('HTTP service over %s', (_name, { run, gateway }) => {
	const T = `effect_http_${process.pid}`;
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
		// Neon's HTTP API has no non-atomic multi-statement request: its service has no `pipeline`
		if (!gateway) {
			expect(await run((c) => Effect.succeed('pipeline' in c))).toBe(false);
			return;
		}
		await reset();
		const outcomes = await gateway((c) =>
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

	test("query takes the client's overloads: readonly params, every mode", async () => {
		const params = [1] as const;
		const [objects, buffers] = await run((c) =>
			Effect.all([
				c.query('select $1::int as n', params, { shape: { n: 'int4' } }),
				c.query('select $1::text as t', ['ab'], { mode: 'buffer' }),
			])
		);
		expectTypeOf(objects).toEqualTypeOf<QueryResult<Record<string, unknown>>>();
		expectTypeOf(buffers).toEqualTypeOf<QueryResult<(Buffer | null)[]>>();
		expect(objects.rows).toEqual([{ n: 1 }]);
		expect(Buffer.from(buffers.rows[0]![0]!).toString()).toBe('ab');
	}, 20000);

	test("batch takes `query` Effects and objects, each result typed as its statement's", async () => {
		await reset();
		const [inserted, count] = await run((c) =>
			c.batch([
				c.query(`insert into ${T} values (1, 'a') returning id`, [], { mode: 'object' }),
				{ sql: `select count(*)::int as n from ${T}`, mode: 'object' },
			])
		);
		expectTypeOf(inserted).toEqualTypeOf<QueryResult<Record<string, unknown>>>();
		expect([inserted.rows, count.rows]).toEqual([[{ id: 1 }], [{ n: 1 }]]);
		expect(await ids()).toEqual([1]);
	}, 20000);

	test('batch, pipeline and parallel take no lazy query of the async client', async () => {
		const client = new HttpClient({ url: 'https://gateway.test/query' });
		await run((c) =>
			Effect.sync(() => {
				// @ts-expect-error - a lazy query of the async client is no Effect
				const _ = () => c.batch([client.query('select 1')]);
				// @ts-expect-error - nor for parallel
				const __ = () => c.parallel([client.query('select 1')]);
			})
		);
	});

	test('a lazy query of the async client, given anyway, runs with its own options', async () => {
		const client = new HttpClient({ url: 'https://gateway.test/query' });
		const lazy = () => client.query('select 1 as n', [], { mode: 'object' }) as never;
		const [batched, settled] = await run((c) => Effect.all([c.batch([lazy()]), c.parallel([lazy()])]));
		expect((batched[0] as QueryResult<unknown>).rows).toEqual([{ n: 1 }]);
		expect(Result.isSuccess(settled[0]!) && (settled[0].success as QueryResult<unknown>).rows).toEqual([{ n: 1 }]);
	});

	test("another service's `query` Effect runs in this service's batch and parallel", async () => {
		const other = await Effect.runPromise(
			Gateway.fromClient(new HttpClient({ url: 'https://gateway.test/query' })).pipe(Effect.provide(Reactivity.layer)),
		);
		const query = () => other.query('select 1 as n', [], { mode: 'object' });
		const [batched, settled] = await run((c) => Effect.all([c.batch([query()]), c.parallel([query()])]));
		expect(batched[0].rows).toEqual([{ n: 1 }]);
		expect(Result.isSuccess(settled[0]!) && settled[0].success.rows).toEqual([{ n: 1 }]);
	});

	test("another SqlClient's Statements run in this service's batch and parallel, giving their rows", async () => {
		const upper = <A extends object>(rows: ReadonlyArray<A>) =>
			rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase(), v]))) as never;
		// a constructor with no connection: its Statements run only where a set sends them
		const sql = Statement.make(Effect.die('no connection'), makeCompiler(), [], upper);
		const [batched, settled] = await run((c) =>
			Effect.all([
				c.batch([sql`select ${1}::int as n`, c.query('select 2 as n', [], { mode: 'object' })]),
				c.parallel([sql`select 3 as n`]),
			])
		);
		expect(batched[0]).toEqual([{ N: 1 }]);
		expect(batched[1].rows).toEqual([{ n: 2 }]);
		expect(Result.isSuccess(settled[0]!) && settled[0].success).toEqual([{ N: 3 }]);
	});

	test("a `query` with its own authToken fails the batch: the request's applies", async () => {
		const exit = await run((c) => Effect.exit(c.batch([c.query('select 1', [], { authToken: 'x' })])));
		expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
			message: expect.stringMatching(/sets authToken, which applies to the whole request/),
		});
	});

	test('query and batch get spans made as Effect makes the spans of sql statements', async () => {
		const spans: Tracer.NativeSpan[] = [];
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options);
				spans.push(span);
				return span;
			},
		});
		await run((c) =>
			Effect.andThen(c.query('select 1'), c.batch([c.query('select 1'), { sql: 'select 2' }])).pipe(
				Effect.withTracer(tracer),
			)
		);
		const [query, batch] = spans;
		// the server the client's url names, as a wire client's spans name the server its pool dials
		const address = query!.attributes.get('server.address');
		const port = query!.attributes.get('server.port');
		expect([address, port]).toEqual([expect.any(String), expect.any(Number)]);
		const target = `${address}:${port}`;
		expect([query!.name, query!.kind, query!.attributes.get('effect.sql.method')]).toEqual([
			target,
			'client',
			'execute',
		]);
		expect(query!.attributes.get('db.query.text')).toBe('select 1');
		expect([
			batch!.name,
			batch!.attributes.get('effect.sql.method'),
			batch!.attributes.get('db.operation.name'),
			batch!.attributes.get('db.operation.batch.size'),
			batch!.attributes.get('db.query.text'),
		]).toEqual([`BATCH ${target}`, 'executeBatch', 'BATCH', 2, 'select 1; select 2']);
	});

	test("pipeline and parallel take `query` Effects and objects, each outcome typed as its statement's", async () => {
		await reset();
		const outcomes = [
			await run((c) => c.parallel([c.query('select 1 as n', [], { mode: 'object' }), { sql: 'select 1/0' }])),
		];
		if (gateway) {
			outcomes.push(
				await gateway((c) => c.pipeline([c.query('select 1 as n', [], { mode: 'object' }), { sql: 'select 1/0' }])),
			);
		}
		for (const [rows, failed] of outcomes) {
			expectTypeOf(rows).toEqualTypeOf<Result.Result<QueryResult<Record<string, unknown>>, SqlError>>();
			expect(Result.isSuccess(rows) && rows.success.rows).toEqual([{ n: 1 }]);
			expect(Result.isFailure(failed)).toBe(true);
		}
	}, 20000);

	test('parallel runs each statement in its own request, each committing on its own', async () => {
		await reset();
		const outcomes = await run((c) =>
			c.parallel([
				{ sql: `insert into ${T} values (1, 'a')` },
				{ sql: `insert into ${T} values (1, 'dup')` },
				{ sql: `insert into ${T} values (2, 'b')` },
			])
		);
		expect(outcomes.filter(Result.isSuccess).length).toBeGreaterThanOrEqual(2);
		expect(await ids()).toEqual([1, 2]);
	}, 20000);
});

// Each decode setting on the layer gives the rows @drizzle-team/postgres/node gives with it, over the same database.
// Without a live service, each backend's fake answers from the local cluster (test/helpers/fakes.ts).
const decodeBackends: [string, (o: Settings) => Run<Service>, (o: Settings) => Promise<Connection>][] = [];
{
	const http = httpDriver();
	const neon = neonHttpDriver();
	decodeBackends.push([
		http.real ? 'a live gateway' : 'the gateway protocol',
		(o) =>
			gatewayRun(() =>
				Gateway.layer({
					url: process.env.PG_HTTP_GATEWAY_URL ?? 'https://gateway.test/query',
					fetch: http.real ? gatewayUpstream() : fakeGatewayOver(LOCAL_CONFIG),
					...o,
				})
			),
		http.reference!,
	]);
	// the local proxy's database is made by the driver's setup
	beforeAll(() => neon.setup?.());
	decodeBackends.push([
		'Neon HTTP',
		(o) =>
			neonRun(() => {
				const { url, ...rest } = neonHttpConfig(neon.url!);
				return Neon.layer({ url: Redacted.make(url), ...rest, ...o });
			}),
		neon.reference!,
	]);
}

describe.each(decodeBackends)('decode settings over %s', (_name, runWith, reference) => {
	for (const [label, o] of Object.entries(SETTINGS)) {
		test(`${label}: the rows node gives`, async () => {
			const r = await reference(o);
			let expected: unknown[];
			try {
				expected = (await r.query(SETTINGS_SQL, [], { mode: 'object' })).rows;
			} finally {
				await r.end();
			}
			const got = await runWith(o)((c) => c.query(SETTINGS_SQL, [], { mode: 'object' }));
			expect(got.rows as unknown[]).toEqual(expected);
		});
	}
});

// A declared type wraps its placeholder alone: the gateway declares it in Parse, Neon gets `($1::type)` in the SQL
describe.each(decodeBackends)('declared params over %s', (_name, runWith) => {
	test('a declared array param can be subscripted and sliced, in query and batch', async () => {
		const got = await runWith({})((c) =>
			Effect.all([
				c.query('select $1[2] as a, $1[2:3] as b', [[10, 20, 30]], { paramTypes: ['int4[]'], mode: 'object' }),
				c.batch([{ sql: 'select $1[2] as a, $1[2:3] as b', params: [[10, 20, 30]], paramTypes: ['int4[]'] }]),
			])
		);
		expect(got[0].rows).toEqual([{ a: 20, b: [20, 30] }]);
		expect(got[1][0]!.rows).toEqual([[20, [20, 30]]]);
	});
});

// A request's authToken reaches it on query, batch, parallel and the gateway's pipeline, in place of the client's, on both
// backends
describe('authToken per request', () => {
	const recording = () => {
		const tokens: (string | null)[] = [];
		const fetch = (async (_url: unknown, init?: RequestInit) => {
			tokens.push(new Headers(init?.headers).get('Authorization'));
			throw new Error('recorded');
		}) as unknown as typeof globalThis.fetch;
		return { tokens, fetch };
	};
	const statements = [{ sql: 'select 1' }];
	const common = (c: Service) =>
		Effect.all([
			Effect.exit(c.query('select 1', [], { authToken: 'query' })),
			Effect.exit(c.batch(statements, { authToken: async () => 'batch' })),
			Effect.exit(c.parallel(statements, { authToken: () => 'parallel' })),
		]);

	test("gateway: query, batch, parallel and pipeline send the request's token", async () => {
		const { tokens, fetch } = recording();
		await gatewayRun(() =>
			Gateway.layer({ url: 'https://gateway.test/query', authToken: Redacted.make('client'), fetch })
		)((c) =>
			Effect.andThen(
				common(c),
				Effect.all([
					Effect.exit(c.pipeline(statements, { authToken: () => 'pipeline' })),
					Effect.exit(c.query('select 1')),
				]),
			)
		);
		expect(tokens).toEqual(['Bearer query', 'Bearer batch', 'Bearer parallel', 'Bearer pipeline', 'Bearer client']);
	});

	test("Neon HTTP: query, batch and parallel send the request's token", async () => {
		const { tokens, fetch } = recording();
		await neonRun(() =>
			Neon.layer({
				url: Redacted.make('postgres://u:p@ep-x.eu-central-1.aws.neon.tech/db'),
				authToken: Redacted.make('client'),
				fetch,
			})
		)((c) => Effect.andThen(common(c), Effect.exit(c.query('select 1'))));
		expect(tokens).toEqual(['Bearer query', 'Bearer batch', 'Bearer parallel', 'Bearer client']);
	});
});

// The constructors besides `layer`: over a client the caller created (fromClient, layerFromClient), and with the
// settings read from Effect Config (layerConfig). Each gives a service that runs statements on the same backend.
describe('HTTP service constructors', () => {
	const neon = neonHttpDriver();
	beforeAll(() => neon.setup?.());
	const select = (c: Service) => c.query('select $1::int as n', [7], { mode: 'object' });
	const rowsOf = async (layer: Layer.Layer<GatewayService | Client.SqlClient, unknown>) =>
		(await gatewayRun(() => layer)(select)).rows;
	const neonRowsOf = async (layer: Layer.Layer<Neon.DrizzlePostgresNeonHttpClient | Client.SqlClient, unknown>) =>
		(await neonRun(() => layer)(select)).rows;

	test('gateway: fromClient and layerFromClient use the given client', async () => {
		let requests = 0;
		const inner = fakeGatewayOver(LOCAL_CONFIG);
		const fetch = ((...a: Parameters<typeof globalThis.fetch>) => (requests++, inner(...a))) as typeof globalThis.fetch;
		const client = new HttpClient({ url: 'https://gateway.test/query', fetch });
		const viaFrom = await Effect.runPromise(
			Effect.flatMap(Gateway.fromClient(client), select).pipe(Effect.provide(Reactivity.layer)),
		);
		expect(viaFrom.rows).toEqual([{ n: 7 }]);
		expect(await rowsOf(Gateway.layerFromClient(client))).toEqual([{ n: 7 }]);
		expect(requests).toBe(2);
	});

	test("the name transforms apply to Statements, as SqlClient's do, and not to `query`", async () => {
		const client = new HttpClient({ url: 'https://gateway.test/query', fetch: fakeGatewayOver(LOCAL_CONFIG) });
		const camel = (s: string) => s.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
		const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
		const out = await gatewayRun(() =>
			Gateway.layerFromClient(client, { transformResultNames: camel, transformQueryNames: snake })
		)((c) =>
			Effect.gen(function*() {
				const sql = yield* Client.SqlClient;
				return {
					transformed: yield* sql`select 1::int as ${sql('fooBar')}`,
					untransformed: yield* sql.withoutTransforms()`select 1::int as ${sql('fooBar')}`,
					query: (yield* c.query('select 1::int as foo_bar', [], { mode: 'object' })).rows,
				};
			})
		);
		expect(out).toEqual({ transformed: [{ fooBar: 1 }], untransformed: [{ fooBar: 1 }], query: [{ foo_bar: 1 }] });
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
		const exit = await Effect.runPromise(
			Effect.exit(Effect.provide(Effect.flatMap(Effect.service(Gateway.DrizzlePostgresHttpClient), select), layer)),
		);
		expect(Exit.isFailure(exit)).toBe(true);
		expect(String(Exit.isFailure(exit) && exit.cause)).toMatch(/GATEWAY_URL/);
	});

	test('Neon HTTP: fromClient, layerFromClient and layerConfig', async () => {
		const { url, ...rest } = neonHttpConfig(neon.url!);
		const client = new NeonHttpClient({ url, ...rest });
		const viaFrom = await Effect.runPromise(
			Effect.flatMap(Neon.fromClient(client), select).pipe(Effect.provide(Reactivity.layer)),
		);
		expect(viaFrom.rows).toEqual([{ n: 7 }]);
		expect(await neonRowsOf(Neon.layerFromClient(client))).toEqual([{ n: 7 }]);
		const layer = Neon.layerConfig({
			url: Config.Redacted('NEON_URL'),
			...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, Config.succeed(v)])),
		}).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ NEON_URL: url }))));
		expect(await neonRowsOf(layer)).toEqual([{ n: 7 }]);
	}, 20000);
});
