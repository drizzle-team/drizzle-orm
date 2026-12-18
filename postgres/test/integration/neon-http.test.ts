// @drizzle-team/postgres/neon-http: the shared driver tests over Neon's SQL-over-HTTP endpoint, Neon itself at
// NEON_HTTP_URL when it is set, else Neon's own proxy from compose/neon.yml (test/helpers/neon.ts), and the client's
// own API: atomic batch transactions, the stateless transaction-control
// guard, the column plan and param encoding. HTTP has no cross-request session, so temp tables don't persist: tests
// use uniquely-named real tables.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect, createPool as neonClient, PgError } from '../../src/neon-http.ts';
import type { NeonHttpConfig } from '../../src/neon-http.ts';
import type { NeonHttpClient } from '../../src/neon-http.ts';
import { runCommonTests } from '../common/index.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
import { neonHttpDriver } from '../helpers/services.ts';
import { skipTests } from './skips/neon-http.ts';

const driver = neonHttpDriver();
const TBL = `postgres_http_test_${Math.random().toString(36).slice(2, 8)}`;

runCommonTests(driver, {
	runner: bunRunner,
	skipTests: [
		...skipTests,
		// the local proxy is an older build than Neon's: it refuses 65535 parameters itself, where Neon passes them on
		...(driver.local
			? [
				'query/parameters > parameter count, mismatch & limit > boundary: exactly 65535 params reaches the server (08P01 count mismatch vs `select 1`)',
			]
			: []),
	],
	addTests: () => {
		describe('atomic batch transactions', () => {
			let db: NeonHttpClient;
			beforeAll(async () => {
				db = (await driver.connect()) as unknown as NeonHttpClient;
			});
			afterAll(async () => {
				await db?.query(`drop table if exists ${TBL}`).catch(() => {});
				await db?.end();
			});

			test('atomic transaction batch returns results in order', async () => {
				const res = await db.transaction([
					{ sql: 'select $1::int as a', params: [1], mode: 'object' },
					{ sql: `select 'x' as s, $1::int8 as big`, params: ['42'], mode: 'object' },
				]);
				expect(res.length).toBe(2);
				expect(res[0]!.rows[0] as unknown as Record<string, unknown>).toEqual({ a: 1 });
				expect((res[1]!.rows[0] as unknown as Record<string, unknown>).big).toBe(42n);
			});

			test('transaction is atomic: an error rolls the whole batch back', async () => {
				await db.query(`drop table if exists ${TBL}`);
				await db.query(`create table ${TBL}(id int)`);
				await expect(db.transaction([
					{ sql: `insert into ${TBL} values (1)` },
					{ sql: `insert into ${TBL} values (not_a_column)` }, // errors -> rollback
				])).rejects.toBeInstanceOf(PgError);
				const n = await db.query(`select count(*)::int as n from ${TBL}`, [], { mode: 'object' });
				expect((n.rows[0] as { n: number }).n).toBe(0);
			});

			test('interactive transaction(fn) is rejected with a clear message', async () => {
				// @ts-expect-error — fn form is intentionally unsupported over stateless HTTP
				await expect(db.transaction(async () => {})).rejects.toThrow(/not available over stateless HTTP/);
			});

			// HTTP has no startup message to pin DateStyle, so a session that changes it gets the decoders' error.
			test('a non-ISO DateStyle fails date columns with a clear error; temporal string returns the text', async () => {
				const sql = "select '2024-02-03 12:34:56.789+00'::timestamptz as v";
				const german = [{ sql: "set local time zone 'UTC'" }, { sql: "set local datestyle = 'German'" }];
				await expect(db.transaction([...german, { sql }])).rejects.toThrow(
					'cannot decode "03.02.2024 12:34:56.789 UTC" as a date or timestamp',
				);
				const text = (await driver.connect({ temporal: 'string' })) as unknown as NeonHttpClient;
				try {
					const r = await text.transaction([...german, { sql }]);
					expect(r[2]!.rows).toEqual([['03.02.2024 12:34:56.789 UTC']]);
				} finally {
					await text.end();
				}
				expect(((await db.query(sql)).rows[0] as Date[])[0]!.toISOString()).toBe('2024-02-03T12:34:56.789Z');
			});
		});

		// Offline (no NEON_HTTP_URL needed): the guard throws BEFORE any fetch. The stub fetch throws a
		// sentinel, so a rejection with 'reached-fetch' PROVES a statement passed the guard.
		describe('stateless transaction-control guard', () => {
			const stub = (async () => {
				throw new Error('reached-fetch');
			}) as unknown as typeof fetch;
			const client = () => connect({ host: 'ep.example.invalid', fetch: stub });

			test('query() rejects tx-control SQL loudly; savepoint/rollback-to/lookalikes pass the guard', async () => {
				const db = await client();
				for (
					const sql of [
						'begin',
						'  BEGIN;',
						'Start  Transaction',
						'commit',
						'END',
						'rollback',
						'abort',
						"prepare transaction 'x'",
					]
				) {
					const err = await db.query(sql).then(() => null, (e: unknown) => e as Error);
					expect(err?.message).toMatch(/does NOTHING over stateless HTTP/);
				}
				for (
					const sql of [
						'savepoint sp1',
						'rollback to savepoint sp1',
						'select 1',
						'select commitfee from t',
						'ending_balance()',
					]
				) {
					const err = await db.query(sql).then(() => null, (e: unknown) => e as Error);
					expect(err?.message).toBe('reached-fetch'); // passed the guard, hit the (stub) network
				}
			});

			test('transaction([...]) rejects a nested tx-control item but allows savepoints (the batch IS one tx)', async () => {
				const db = await client();
				const err = await db.transaction([{ sql: 'select 1' }, { sql: 'commit' }]).then(
					() => null,
					(e: unknown) => e as Error,
				);
				expect(err?.message).toMatch(/silently break its atomicity/);
				const ok = await db.transaction([{ sql: 'savepoint s' }, { sql: 'rollback to savepoint s' }]).then(
					() => null,
					(e: unknown) => e as Error,
				);
				expect(ok?.message).toBe('reached-fetch');
			});
		});

		// Offline (no NEON_HTTP_URL needed): a stubbed Neon JSON response drives the decode path directly.
		// decodeSingleRaw scans the raw bytes for "fields": then "rows:" — keep that key order.
		function neonStub(
			fields: { name: string; dataTypeID: number }[],
			rows: (string | null)[][],
			cfg: Partial<NeonHttpConfig> = {},
		) {
			const calls: { body: { params?: unknown[] } }[] = [];
			const fetchImpl = (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
				calls.push({ body: JSON.parse(init!.body as string) });
				return new Response(JSON.stringify({ command: 'SELECT', rowCount: rows.length, fields, rows }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				});
			}) as typeof fetch;
			return {
				db: neonClient({ url: 'postgres://u:p@ep-x.region.aws.neon.tech/db', fetch: fetchImpl, ...cfg }),
				calls,
			};
		}

		describe('@drizzle-team/postgres/neon-http: column plan + param encoding (offline)', () => {
			test('@drizzle-team/postgres/neon-http: unknown columns resolve from fields[].dataTypeID', async () => {
				const { db } = neonStub(
					[{ name: 'count', dataTypeID: 23 }, { name: 'j', dataTypeID: 3802 }, { name: 'tags', dataTypeID: 1009 }],
					[['2', '{"k":1}', '{a,b}']],
				);
				const r = await db.query('select …', [], { shape: { count: 'unknown', j: 'unknown', tags: 'unknown' } });
				expect(r.rows[0]).toEqual({ count: 2, j: { k: 1 }, tags: ['a', 'b'] });
			});

			test('@drizzle-team/postgres/neon-http: parallel sends one request per statement and settles every one', async () => {
				const calls: string[] = [];
				const fetchImpl = (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
					const { query } = JSON.parse(init!.body as string) as { query: string };
					calls.push(query);
					if (query === 'bad') throw new TypeError('network down');
					const fields = [{ name: query, dataTypeID: 23 }];
					return new Response(JSON.stringify({ command: 'SELECT', rowCount: 1, fields, rows: [['7']] }), {
						status: 200,
						headers: { 'Content-Type': 'application/json' },
					});
				}) as typeof fetch;
				const db = neonClient({ url: 'postgres://u:p@ep-x.region.aws.neon.tech/db', fetch: fetchImpl });
				const rs = await db.parallel([{ sql: 'a', mode: 'object' }, { sql: 'bad' }, { sql: 'c', mode: 'object' }]);
				expect(calls.sort()).toEqual(['a', 'bad', 'c']);
				expect(rs.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
				expect((rs[0] as PromiseFulfilledResult<{ rows: unknown[] }>).value.rows).toEqual([{ a: 7 }]);
				expect(((rs[1] as PromiseRejectedResult).reason as Error).message).toBe('network down');
				expect((rs[2] as PromiseFulfilledResult<{ rows: unknown[] }>).value.rows).toEqual([{ c: 7 }]);
			});

			test('@drizzle-team/postgres/neon-http: transaction snapshot rides first, its result is dropped', async () => {
				const sent: { headers: Record<string, string>; queries: { query: string }[] }[] = [];
				const fetchImpl = (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
					const { queries } = JSON.parse(init!.body as string) as { queries: { query: string }[] };
					sent.push({ headers: init!.headers as Record<string, string>, queries });
					const results = queries.map((q, i) => ({
						command: i === 0 ? 'SET' : 'SELECT',
						rowCount: i === 0 ? null : 1,
						fields: i === 0 ? [] : [{ name: 'n', dataTypeID: 23 }],
						rows: i === 0 ? [] : [[String(i)]],
					}));
					return new Response(JSON.stringify({ results }), {
						status: 200,
						headers: { 'Content-Type': 'application/json' },
					});
				}) as typeof fetch;
				const db = neonClient({ url: 'postgres://u:p@ep-x.region.aws.neon.tech/db', fetch: fetchImpl });
				const rs = await db.transaction([{ sql: 'select 1 as n', mode: 'object' }, {
					sql: 'select 2 as n',
					mode: 'object',
				}], {
					snapshot: "00000003-0000001B-1'",
					isolation: 'repeatable read',
				});
				expect(rs.map((r) => r.rows) as unknown).toEqual([[{ n: 1 }], [{ n: 2 }]]);
				expect(sent[0]!.queries.map((q) => q.query)).toEqual([
					"set transaction snapshot '00000003-0000001B-1'''",
					'select 1 as n',
					'select 2 as n',
				]);
				expect(sent[0]!.headers['Neon-Batch-Isolation-Level']).toBe('RepeatableRead');
			});

			test('@drizzle-team/postgres/neon-http: array params are array literals', async () => {
				const { db, calls } = neonStub([{ name: 'n', dataTypeID: 23 }], [['1']]);
				await db.query('select $1', [['abc', 'def']]);
				expect(calls[0]!.body.params).toEqual(['{"abc","def"}']);
			});
		});

		// Like @drizzle-team/postgres/neon-ws, this entry is RELAXED about `channel_binding` — and here it is not even a policy
		// choice: there is no SASL exchange over SQL-over-HTTP at all. The connection string is forwarded verbatim
		// in the Neon-Connection-String header, so the parameter is Neon's to interpret at its own endpoint,
		// exactly as @neondatabase/serverless's HTTP client does. (@drizzle-team/postgres/cf and @drizzle-team/postgres/deno REFUSE `require`,
		// because those speak the wire protocol and would otherwise silently authenticate unbound.)
		describe('channel_binding on the HTTP entry (offline)', () => {
			const NEON_URL = 'postgresql://u:p@ep-test.region.aws.neon.tech/verceldb?sslmode=require&channel_binding=require';
			const capture = () => {
				const seen: { url?: string; headers?: Record<string, string> } = {};
				const f = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
					seen.url = String(url);
					seen.headers = Object.fromEntries(new Headers(init?.headers as Record<string, string>).entries());
					return new Response(
						JSON.stringify({ command: 'SELECT', rowCount: 1, fields: [{ name: 'n', dataTypeID: 23 }], rows: [['1']] }),
						{ status: 200, headers: { 'Content-Type': 'application/json' } },
					);
				}) as unknown as typeof fetch;
				return { seen, f };
			};

			test('a provider URL with channel_binding=require is accepted, not refused', async () => {
				const { seen, f } = capture();
				const r = await neonClient({ url: NEON_URL, fetch: f }).query('select 1', [], { mode: 'object' });
				expect(r.rows[0]).toEqual({ n: 1 });
				expect(seen.url).toBe('https://api.region.aws.neon.tech/sql'); // reached Neon's SQL endpoint
			});

			test('the parameter is forwarded VERBATIM — Drizzle Postgres does not rewrite or strip it', async () => {
				const { seen, f } = capture();
				await neonClient({ url: NEON_URL, fetch: f }).query('select 1', []);
				// Neon's endpoint decides what the parameter means, not us. (The header carries the resolved port, 5432 here.)
				const sent = new globalThis.URL(seen.headers!['neon-connection-string']!);
				expect(sent.search).toBe(new globalThis.URL(NEON_URL).search);
				expect(sent.searchParams.get('channel_binding')).toBe('require');
			});

			test('connect() accepts it too', async () => {
				const { f } = capture();
				const c = await connect({ url: NEON_URL, fetch: f } as NeonHttpConfig);
				expect((await c.query('select 1', [], { mode: 'object' })).rows[0]).toEqual({ n: 1 });
			});
		});
	},
});
