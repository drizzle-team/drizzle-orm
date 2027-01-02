// The shared driver tests, in the order they run: each former module's tests run under a describe of its name (a skip
// list entry can name one). A driver's file runs them with runCommonTests.
import fc from 'fast-check';
import { createHash, randomBytes } from 'node:crypto';
import type net from 'node:net';
import { scram } from '../../src/auth.ts';
import {
	Collect,
	CollectNullable,
	type Connection,
	defineType,
	isConnectFailed,
	Json,
	JsonArray,
	Jsonb,
	JsonbArray,
	Nullable,
	PgError,
	type Pool,
	type QueryResult,
	rawParams,
	Shape,
	type ShapeEntries,
	Transform,
} from '../../src/core.ts';
import { BINARY_FAST, buildDecoders, type CodegenCol, decoderFor, defaultDecoders } from '../../src/decode.ts';
import { arrayLiteral, type EncodedParam, encodeParam } from '../../src/encode.ts';
import { parseErrorFields, PgError as PgErrorClass } from '../../src/errors.ts';
import { box2d, box3d, geometry } from '../../src/geometry.ts';
import { client } from '../../src/http.ts';
import type * as json from '../../src/json.ts';
import { LazyQuery } from '../../src/lazy-query.ts';
import type { Plugin } from '../../src/plugin.ts';
import { parseDataRow, Parser, parseRowDescription, type RawMessage, W } from '../../src/protocol.ts';
import { ShapeMismatchError } from '../../src/shape-compat.ts';
import { type ParamType, shapeCols, type ShapeSpec, type TypeSpec } from '../../src/spec.ts';
import { collector, otel, sentry } from '../../src/telemetry.ts';
import { type Driver, type Suite, suiteFor, type SuiteOptions } from './context.ts';
import { floatsByValue as floatsByValueOf, SETTINGS, type Settings, SETTINGS_SQL } from './decode-settings.ts';

function tests(suite: Suite): void {
	suite.describe('entry', () => {
		// The entry's exported API: plain SQL strings with positional $N params, no DSL, pub-sub or COPY factory.
		const { driver, expect, test } = suite;

		test('no sql`` template tag or sql() helper, no simple-query API, no listen/notify/subscribe/copy factory', () => {
			const mod = driver.entry;
			expect('sql' in mod).toBe(false);
			for (
				const absent of [
					'sql',
					'simple',
					'simpleQuery',
					'listen',
					'notify',
					'subscribe',
					'copyTo',
					'copyFrom',
					'unsafe',
					'begin',
					'file',
				]
			) {
				expect(mod[absent]).toBeUndefined();
			}
			// a stateless entry's client holds no connection or pool: its one factory is `client`
			expect(typeof (mod.connect ?? mod.client)).toBe('function');
			expect(typeof mod.PgError).toBe('function');
			expect(typeof mod.defaultDecoders).toBe('object'); // a Map of decoders
		});

		test('a wire entry exports Connection and Pool', () => {
			const mod = driver.entry;
			expect(typeof mod.Connection).toBe('function');
			expect(typeof mod.Pool).toBe('function');
		});
	});

	suite.describe('url', () => {
		// Connecting by connection string, through the entry's own connect/createPool: each entry resolves the url for its own
		// transport, so a transport that read the raw config instead would dial localhost:5432 and fail here.
		const { afterEach, driver, expect, test } = suite;

		type Entry = { connect(config: unknown): Promise<Connection>; createPool(config: unknown): Pool };
		// a stateless entry's one factory, `client`, stands for both: its client holds no connection or pool
		const entry = (): Entry => {
			const mod = driver.entry as Partial<Entry> & { client?: (config: unknown) => never };
			return mod.client ? { connect: async (c) => mod.client!(c), createPool: mod.client } : mod as Entry;
		};
		/** The driver's url, and the user and database it names */
		const target = () => {
			if (driver.url === undefined) throw new Error('the driver has no url: list these tests in its skipTests');
			const u = new URL(driver.url);
			return {
				url: driver.url,
				user: decodeURIComponent(u.username),
				database: decodeURIComponent(u.pathname.slice(1)),
			};
		};
		/** The url with `?name=value` set */
		const withParam = (url: string, name: string, value: string) => {
			const u = new URL(url);
			u.searchParams.set(name, value);
			return u.toString();
		};

		let open: Array<{ end: () => Promise<unknown> }> = [];
		afterEach(async () => {
			for (const c of open) await c.end().catch(() => {});
			open = [];
		});
		const opened = <T extends { end: () => Promise<unknown> }>(c: T): T => {
			open.push(c);
			return c;
		};
		const who = 'select current_user as u, current_database() as db';

		test('connect(url string) dials the server, user and database the string names', async () => {
			const { url, user, database } = target();
			const db = opened(await entry().connect(url));
			const r = await db.query(`select 1 as n, current_user as u, current_database() as db`, [], { mode: 'object' });
			expect(r.rows[0]).toEqual({ n: 1, u: user, db: database });
		});

		test('connect({ url }) resolves host/port/user/database out of the url', async () => {
			const { url, user, database } = target();
			const db = opened(await entry().connect({ url }));
			const r = await db.query(who, [], { mode: 'object' });
			expect(r.rows[0]).toEqual({ u: user, db: database });
		});

		/** Runs `body` with PGHOST/PGPORT naming a dead endpoint, so only the url can reach the server */
		const withDeadEnv = async <T>(body: () => Promise<T>): Promise<T> => {
			const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
			const saved = { PGHOST: env.PGHOST, PGPORT: env.PGPORT };
			env.PGHOST = '127.0.0.1';
			env.PGPORT = '1';
			try {
				return await body();
			} finally {
				for (const [k, v] of Object.entries(saved)) {
					if (v === undefined) delete env[k];
					else env[k] = v;
				}
			}
		};

		// https://github.com/drizzle-team/drizzle-orm/issues/6713
		test('connectionString is read as url alias, by connect and createPool, over PG* env', async () => {
			const { url, database } = target();
			await withDeadEnv(async () => {
				const db = opened(await entry().connect({ connectionString: url, connectTimeout: 3000 }));
				const r = await db.query('select current_database() as db', [], { mode: 'object' });
				expect(r.rows).toEqual([{ db: database }]);
				const pool = opened(entry().createPool({ connectionString: url, connectTimeout: 3000, reconnect: false }));
				const p = await pool.query('select current_database() as db', [], { mode: 'object' });
				expect(p.rows as unknown[]).toEqual([{ db: database }]);
			});
		});

		test('explicit config fields override the url', async () => {
			const { url } = target();
			// an unreachable host in the url, overridden by explicit fields: must connect
			const bad = new URL(url);
			bad.hostname = 'nope.invalid';
			bad.port = '1';
			const db = opened(
				await entry().connect({ url: bad.toString(), host: new URL(url).hostname, port: Number(new URL(url).port) }),
			);
			const r = await db.query('select 1 as ok', [], { mode: 'object' });
			expect(r.rows[0]).toEqual({ ok: 1 });
		});

		test('url query parameters reach the startup packet (application_name)', async () => {
			const db = opened(await entry().connect(withParam(target().url, 'application_name', 'postgres_url_test')));
			const r = await db.query('select application_name as a from pg_stat_activity where pid = pg_backend_pid()', [], {
				mode: 'object',
			});
			expect(r.rows[0]).toEqual({ a: 'postgres_url_test' });
		});

		test('?options= in a connection string round-trips (percent-encoded)', async () => {
			const db = opened(await entry().connect(withParam(target().url, 'options', '-c search_path=r4url')));
			const r = await db.query('show search_path', [], { mode: 'object' });
			expect(r.rows[0]).toEqual({ search_path: 'r4url' });
		});

		test('createPool(url string)', async () => {
			const { url, user, database } = target();
			const pool = opened(entry().createPool(url));
			const r = await pool.query(
				`select 3 as n, current_user as u, current_database() as db, (select count(*) from t) as rows`,
				[],
				{ mode: 'object' },
			);
			// the fixture table's three rows, counted as int8 -> BigInt, as on every entry
			expect(r.rows[0] as unknown).toEqual({ n: 3, u: user, db: database, rows: 3n });
		});

		test('createPool({ url, max }): url and pool options together', async () => {
			const pool = opened(entry().createPool({ url: target().url, max: 2 }));
			expect(pool.options.idleTimeoutMillis).toBe(0);
			const r = await pool.query('select 4 as n', [], { mode: 'object' });
			expect(r.rows[0] as unknown).toEqual({ n: 4 });
		});
	});

	suite.describe('basics', () => {
		// What every driver does the same way: connect, run a query with params, decode the core types, report errors, run a
		// transaction. Each entry's file used to carry its own copy of these; they are merged here.
		const { describe, expect, test, testConnect, testPool } = suite;

		let c: Connection;
		suite.beforeAll(async () => {
			c = await testConnect();
		});
		suite.afterAll(async () => {
			await c?.end();
		});
		const name = (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 8)}`;

		describe('connection', () => {
			test('connects, authenticates and reports server params', () => {
				expect(c.state).toBe('ready');
				expect(c.serverParams.server_version).toBeTruthy();
			});
		});

		describe('queries and decoding', () => {
			test('scalars, params, and core type decoders', async () => {
				const r = await c.query('select 1 as n, $1::text as t, (2 * 1.5)::float8 as f, true as b', ['hi'], {
					mode: 'object',
				});
				expect(r.rows[0]).toEqual({ n: 1, t: 'hi', f: 3, b: true });
				expect(r.columns).toEqual(['n', 't', 'f', 'b']);
				expect(r.command).toBe('SELECT');
				expect(r.rowCount).toBe(1);
			});

			test('precision-safe defaults: int8->BigInt, numeric->string, json(b)->object, timestamptz->Date, bytea->Buffer, null', async () => {
				const r = await c.query(
					'select $1::int8 as big, 1234567890123::int8 as lit, $2::numeric as num, $3::json as j, $3::jsonb as jb, now()::timestamptz as ts, $4::bytea as blob, null::text as nul',
					['9223372036854775807', '10.50', JSON.stringify({ a: 1 }), '\\xdeadbeef'],
					{ mode: 'object' },
				);
				const row = r.rows[0] as Record<string, unknown>;
				expect(row.big).toBe(9223372036854775807n);
				expect(row.lit).toBe(1234567890123n);
				expect(row.num).toBe('10.50');
				expect(row.j).toEqual({ a: 1 });
				expect(row.jb).toEqual({ a: 1 });
				expect(row.ts).toBeInstanceOf(Date);
				expect(Buffer.isBuffer(row.blob) && (row.blob as Buffer).toString('hex')).toBe('deadbeef');
				expect(row.nul).toBeNull();
			});

			test('int8 past 2^53 is exact, scalar and array', async () => {
				const r = await c.query('select 1000000000000000001::int8 as big, array[9007199254740993]::int8[] as arr', [], {
					mode: 'object',
				});
				expect(r.rows[0]).toEqual({ big: 1000000000000000001n, arr: [9007199254740993n] });
			});

			test('array mode (default), multi-row, and escaped text/jsonb', async () => {
				const r = await c.query(
					`select g, 'a,b"c\\d' as tricky, json_build_object('k', g) as j from generate_series(1,3) g`,
				);
				expect(r.rows.length).toBe(3);
				expect((r.rows[0] as unknown[])[0]).toBe(1);
				expect((r.rows[0] as unknown[])[1]).toBe('a,b"c\\d');
				expect((r.rows[2] as unknown[])[2]).toEqual({ k: 3 });
			});

			test('array columns decode, multi-dimensional and empty ones too', async () => {
				const r = await c.query(
					`select array['a','b"c']::text[] as t, array[1,2]::int4[] as i, array[[1,2],[3,4]]::int4[] as m, array[true,false] as b, '{}'::int4[] as z`,
					[],
					{ mode: 'object' },
				);
				expect(r.rows[0]).toEqual({ t: ['a', 'b"c'], i: [1, 2], m: [[1, 2], [3, 4]], b: [true, false], z: [] });
			});

			test('JS array params bind as PG array literals', async () => {
				const r = await c.query(`select array['abc','def'] @> $1 as c, array[1,2] && $2 as o, $3::text[] as echo`, [
					['abc', 'def'],
					[2, 3],
					['x,y', 'z"'],
				], { mode: 'object' });
				expect(r.rows[0]).toEqual({ c: true, o: true, echo: ['x,y', 'z"'] });
			});

			test('a large result arrives whole: 1000 rows, first and last in place, bigints exact', async () => {
				const r = await c.query('select g, (g::int8 * 1000000007) as big from generate_series(1, 1000) g', [], {
					mode: 'object',
				});
				expect(r.rows.length).toBe(1000);
				expect(r.rows[0]).toEqual({ g: 1, big: 1000000007n });
				expect(r.rows[999]).toEqual({ g: 1000, big: 1000000007000n });
			});

			test('buffer mode returns raw text cells as Buffers', async () => {
				const r = await c.query('select 1::int4 as x', [], { mode: 'buffer' });
				const cell = (r.rows[0] as unknown[])[0];
				expect(Buffer.isBuffer(cell)).toBe(true);
				expect(String(cell)).toBe('1');
			});

			test("temporal:'string' timestamptz/timetz carry the UTC offset", async () => {
				const s = await testConnect({ temporal: 'string', options: '-c TimeZone=UTC' });
				try {
					const r = await s.query(
						`select '2022-01-01 00:00:00.123456-02'::timestamptz as tstz, array['2022-01-01 00:00:00-02']::timestamptz[] as arr, '10:00:00+02'::timetz as ttz`,
						[],
						{ mode: 'object' },
					);
					expect(r.rows[0]).toEqual({
						tstz: '2022-01-01 02:00:00.123456+00',
						arr: ['2022-01-01 02:00:00+00'],
						ttz: '10:00:00+02',
					});
				} finally {
					await s.end();
				}
			});

			test('errors surface as PgError with SQLSTATE', async () => {
				let err: unknown;
				try {
					await c.query('select * from a_table_that_does_not_exist');
				} catch (e) {
					err = e;
				}
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('42P01');
				// the connection is still usable
				expect((await c.query('select 1 as ok', [], { mode: 'object' })).rows[0]).toEqual({ ok: 1 });
			});
		});

		describe('tables', () => {
			test('DML rowCount and command, and an insert/select round trip', async () => {
				const t = name('basics_dml');
				await c.query(`create table ${t} (id bigint primary key, name text, amount numeric)`);
				try {
					const ins = await c.query(`insert into ${t} (id, name, amount) values ($1, $2, $3)`, [1n, 'alice', '99.99']);
					expect(ins.rowCount).toBe(1);
					expect(ins.command).toBe('INSERT');
					const sel = await c.query(`select id, name, amount from ${t} where id = $1`, [1n], { mode: 'object' });
					expect(sel.rows[0]).toEqual({ id: 1n, name: 'alice', amount: '99.99' });
				} finally {
					await c.query(`drop table ${t}`);
				}
			});

			test('serial / identity columns decode as their integer types', async () => {
				const t = name('basics_serial');
				await c.query(
					`create table ${t} (id serial, big bigserial, small smallserial, ident int generated always as identity)`,
				);
				try {
					await c.query(`insert into ${t} default values`);
					expect((await c.query(`select * from ${t}`, [], { mode: 'object' })).rows[0]).toEqual({
						id: 1,
						big: 1n,
						small: 1,
						ident: 1,
					});
				} finally {
					await c.query(`drop table ${t}`);
				}
			});
		});

		describe('statements', () => {
			test('a named statement is parsed once and reused, its rows and types the same on every run', async () => {
				const s = await testConnect();
				try {
					const sql =
						`select $1::int4 i, 9007199254740993::int8 b, 'café'::text t, '2024-02-03 12:34:56+00'::timestamptz ts,
						'{"a":[1,2]}'::jsonb j, array[1,null,3]::int4[] arr, null::text n`;
					for (let i = 0; i < 3; i++) { // Parse once, then Bind/Execute (binary results from the second run)
						const r = await s.query(sql, [i], { name: 'basics_types', mode: 'object', debug: true });
						expect(r.debug?.reusedPreparedStatement).toBe(i > 0);
						expect(r.rows).toEqual([{
							i,
							b: 9007199254740993n,
							t: 'café',
							ts: new Date('2024-02-03T12:34:56Z'),
							j: { a: [1, 2] },
							arr: [1, null, 3],
							n: null,
						}]);
					}
					const prepared = await s.query(`select count(*)::int as n from pg_prepared_statements`, [], {
						mode: 'object',
					});
					expect(prepared.rows[0]).toEqual({ n: 1 });
				} finally {
					await s.end();
				}
			});

			test('async iteration (stream)', async () => {
				let seen = 0;
				for await (const _row of c.stream('select g from generate_series(1, 250) g')) seen++;
				expect(seen).toBe(250);
			});
		});

		describe('transactions', () => {
			test('a connection transaction commits, and rolls back on a throw', async () => {
				await c.begin(async (tx) => {
					await tx.query('create temp table basics_tx (id serial primary key, name text not null) on commit drop');
					await tx.query('insert into basics_tx (name) values ($1), ($2)', ['alice', 'bob']);
					const sel = await tx.query('select count(*)::int as n from basics_tx', [], { mode: 'object' });
					expect((sel.rows[0] as { n: number }).n).toBe(2);
				});
				// separate transaction so the ON COMMIT DROP temp table is gone; use a fresh temp table for rollback
				await expect(c.begin(async (tx) => {
					await tx.query('create temp table basics_rb (id int) on commit drop');
					await tx.query('insert into basics_rb values (1)');
					throw new Error('boom');
				})).rejects.toThrow('boom');
				// connection is usable after a rolled-back transaction
				const ok = await c.query('select 1 as ok', [], { mode: 'object' });
				expect((ok.rows[0] as { ok: number }).ok).toBe(1);
			});

			test('a pool transaction commits, and rolls back on a throw', async () => {
				const t = name('basics_pool_tx');
				const pool = testPool();
				try {
					await pool.query(`create table ${t} (id int)`);
					await pool.transaction(async (tx) => {
						await tx.query(`insert into ${t} values (1)`);
					});
					await expect(pool.transaction(async (tx) => {
						await tx.query(`insert into ${t} values (2)`);
						throw new Error('roll back');
					})).rejects.toThrow('roll back');
					expect((await pool.query(`select id from ${t}`)).rows as unknown).toEqual([[1]]);
				} finally {
					await pool.query(`drop table if exists ${t}`);
					await pool.end();
				}
			});

			test('`tx` rejects statements once its callback has settled', async () => {
				const t = name('basics_tx_ended');
				const pool = testPool({ max: 1 });
				const ended = /the transaction has ended/;
				try {
					await pool.query(`create table ${t} (id int)`);
					// a statement of a branch that outlives the rollback
					let late: Promise<unknown> | undefined;
					await expect(pool.transaction(async (tx) => {
						late = new Promise((r) => setTimeout(r, 50)).then(() => tx.execute(`insert into ${t} values (1)`));
						throw new Error('roll back');
					})).rejects.toThrow('roll back');
					await expect(late).rejects.toThrow(ended);
					// `tx` kept past its callback, while another transaction holds the connection
					let kept: { query(sql: string): PromiseLike<unknown> } | undefined;
					await pool.transaction(async (tx) => {
						kept = tx;
					});
					await pool.transaction(async (tx) => {
						await expect(Promise.resolve(kept!.query(`insert into ${t} values (2)`))).rejects.toThrow(ended);
						await tx.query(`insert into ${t} values (3)`);
					});
					// a lazy query built in the callback and run after it, and a nested transaction's `tx`
					let lazy: PromiseLike<unknown> | undefined;
					await pool.transaction(async (tx) => {
						lazy = tx.query(`insert into ${t} values (4)`);
						let inner: { query(sql: string): PromiseLike<unknown> } | undefined;
						await tx.transaction(async (sp) => {
							inner = sp;
						});
						await expect(Promise.resolve(inner!.query(`insert into ${t} values (5)`))).rejects.toThrow(ended);
						await tx.query(`insert into ${t} values (6)`);
					});
					await expect(Promise.resolve(lazy)).rejects.toThrow(ended);
					expect((await pool.query(`select id from ${t} order by id`)).rows as unknown).toEqual([[3], [6]]);
				} finally {
					await pool.query(`drop table if exists ${t}`);
					await pool.end();
				}
			});

			test('`tx` streams throw once its callback has settled', async () => {
				const pool = testPool({ max: 1 });
				try {
					let kept: { stream(sql: string): unknown } | undefined;
					await pool.transaction(async (tx) => {
						kept = tx;
					});
					expect(() => kept!.stream('select 1')).toThrow(/the transaction has ended/);
				} finally {
					await pool.end();
				}
			});
		});

		describe('pool', () => {
			test('query, parallel fan-out, and transaction; end() closes every connection', async () => {
				const pool = testPool();
				try {
					const r = await pool.query('select 42 as answer', [], { mode: 'object' });
					expect((r.rows[0] as unknown as { answer: number }).answer).toBe(42);

					const many = await Promise.all(
						[1, 2, 3].map((i) => pool.query('select $1::int as i', [i], { mode: 'object' })),
					);
					expect(many.map((m) => (m.rows[0] as unknown as { i: number }).i)).toEqual([1, 2, 3]);

					const tx = await pool.begin(async (client) =>
						(await client.query('select 7 as x', [], { mode: 'object' })).rows[0]
					);
					expect((tx as { x: number }).x).toBe(7);
				} finally {
					await pool.end();
					expect(pool.size).toBe(0);
				}
			});

			test('a burst is pipelined, and an error fails only its own query', async () => {
				const pool = testPool();
				try {
					const rs = await Promise.allSettled(
						Array.from(
							{ length: 200 },
							(_, i) => pool.query(i === 77 ? 'select 1/0' : 'select $1::int4 v', i === 77 ? [] : [i]),
						),
					);
					expect(rs.filter((r) => r.status === 'rejected').map((r) => (r.reason as PgError).code)).toEqual(['22012']);
					expect(rs.flatMap((r, i) => (r.status === 'fulfilled' ? [(r.value.rows[0] as unknown[])[0] === i] : []))).not
						.toContain(
							false,
						);
				} finally {
					await pool.end();
				}
			});
		});
	});

	suite.describe('abort-shared', () => {
		// pool.query with a signal and `cancel: false`: an abortable query that still shares a connection with other
		// queries. Requires `bun run test:setup`.
		//
		// A Postgres CancelRequest names a backend, not a query: it stops whatever that backend runs when it arrives. On a
		// shared connection that can be another caller's query, so a query that may be cancelled on the server gets a
		// connection to itself. With `cancel: false` the abort never reaches the server: a query that has not been sent is
		// removed and never runs, and one that has been sent runs to the end with its result dropped. That is what makes
		// it safe to pipeline. Effect's own Postgres driver does the same with `multiplex: true`.
		const { TEST_TIMEOUT, afterAll, beforeAll, describe, expect, test, testPool } = suite;

		const T = `abort_shared_${process.pid}`;
		const admin = testPool({ max: 1 });

		beforeAll(async () => {
			await admin.execute(`drop table if exists ${T}`);
			await admin.execute(`create table ${T}(tag text not null)`);
		});
		afterAll(async () => {
			await admin.execute(`drop table if exists ${T}`);
			await admin.end();
		});

		const tags = async (tag: string): Promise<number> => {
			const r = await admin.query(`select count(*)::int4 from ${T} where tag = $1`, [tag]);
			return (r.rows[0] as unknown as number[])[0]!;
		};
		// An insert that takes `seconds` on the server before it writes its row
		const slowInsert = (seconds: number) => `insert into ${T}(tag) select $1 from pg_sleep(${seconds})`;
		const settle = (p: Promise<unknown>) =>
			p.then(() => ({ ok: true as const }), (e: unknown) => ({ ok: false as const, error: e as Error }));
		const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

		describe('pool.query({ signal, cancel: false })', () => {
			test('shares the connection: it stays checked in while the query runs', async () => {
				const pool = testPool({ max: 1 });
				try {
					await pool.execute('select 1'); // open the connection
					const controller = new AbortController();
					const running = pool.execute('select pg_sleep(0.3)', [], { signal: controller.signal, cancel: false });
					await sleep(50);
					expect(pool.idleCount).toBe(1);
					await running;

					// with a server-side cancel the query gets the connection to itself
					const exclusive = pool.execute('select pg_sleep(0.3)', [], { signal: controller.signal });
					await sleep(50);
					expect(pool.idleCount).toBe(0);
					await exclusive;
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test(
				'aborted after it was sent: rejects at once, runs to the end on the server, and other queries are untouched',
				async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.execute('select 1');
						const controller = new AbortController();
						const t0 = performance.now();
						const aborted = settle(
							pool.execute(slowInsert(0.4), ['sent'], { signal: controller.signal, cancel: false }),
						);
						// pipelined behind it on the same connection
						const behind = pool.execute(`select 'behind' as v`, [], { mode: 'object' });
						await sleep(100);
						controller.abort();

						const result = await aborted;
						expect(result.ok).toBe(false);
						expect(result.ok ? undefined : result.error.name).toBe('AbortError');
						expect(performance.now() - t0).toBeLessThan(300);
						// no CancelRequest went out: the query behind it is not canceled in its place
						expect((await behind).rows as unknown[]).toEqual([{ v: 'behind' }]);
						await sleep(400);
						expect(await tags('sent')).toBe(1);
					} finally {
						await pool.end();
					}
				},
				TEST_TIMEOUT,
			);

			test('aborted before it was sent: never runs on the server', async () => {
				// depth 2: a third query waits in the connection's queue until one of the first two is done
				const pool = testPool({ max: 1, pipeline: { depth: 2 } });
				try {
					await pool.execute('select 1');
					const first = pool.execute('select pg_sleep(0.3)');
					const second = pool.execute('select pg_sleep(0.3)');
					const controller = new AbortController();
					const queued = settle(pool.execute(slowInsert(0), ['queued'], { signal: controller.signal, cancel: false }));
					await sleep(50);
					controller.abort();

					const result = await queued;
					expect(result.ok ? undefined : result.error.name).toBe('AbortError');
					await Promise.all([first, second]);
					await pool.execute('select 1');
					expect(await tags('queued')).toBe(0);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('aborted while it waits for a connection: rejects at once and never runs', async () => {
				const pool = testPool({ max: 1 });
				try {
					const held = await pool.acquire(); // the only connection, checked out
					const controller = new AbortController();
					const waiting = settle(
						pool.execute(slowInsert(0), ['waiting'], { signal: controller.signal, cancel: false }),
					);
					await sleep(50);
					expect(pool.waiting).toBe(1);
					controller.abort();

					const result = await waiting;
					expect(result.ok ? undefined : result.error.name).toBe('AbortError');
					expect(pool.waiting).toBe(0);
					pool.release(held);
					await pool.execute('select 1');
					expect(await tags('waiting')).toBe(0);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('a signal that is already aborted never sends the query', async () => {
				const pool = testPool({ max: 1 });
				try {
					const result = await settle(
						pool.execute(slowInsert(0), ['pre'], { signal: AbortSignal.abort(), cancel: false }),
					);
					expect(result.ok).toBe(false);
					await pool.execute('select 1');
					expect(await tags('pre')).toBe(0);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('a timeout behaves like an abort', async () => {
				const pool = testPool({ max: 1 });
				try {
					await pool.execute('select 1');
					const result = await settle(pool.execute(slowInsert(0.3), ['timeout'], { timeout: 50, cancel: false }));
					expect(result.ok).toBe(false);
					expect(pool.idleCount).toBe(1); // it shared the connection
					await sleep(400);
					expect(await tags('timeout')).toBe(1); // ran to the end on the server
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('without `cancel: false` an abort still cancels the query on the server', async () => {
				const pool = testPool({ max: 1 });
				try {
					await pool.execute('select 1');
					const controller = new AbortController();
					const aborted = settle(pool.execute(slowInsert(0.4), ['canceled'], { signal: controller.signal }));
					await sleep(100);
					controller.abort();
					expect((await aborted).ok).toBe(false);
					await sleep(400);
					expect(await tags('canceled')).toBe(0);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test(
				'on a pool that does not pipeline, the query has its own connection and is canceled on the server',
				async () => {
					const pool = testPool({ max: 1, pipeline: false });
					try {
						await pool.execute('select 1');
						const controller = new AbortController();
						const aborted = settle(
							pool.execute(slowInsert(0.4), ['unshared'], { signal: controller.signal, cancel: false }),
						);
						await sleep(100);
						controller.abort();
						expect((await aborted).ok).toBe(false);
						await sleep(400);
						expect(await tags('unshared')).toBe(0);
					} finally {
						await pool.end();
					}
				},
				TEST_TIMEOUT,
			);
		});
	});

	suite.describe('auth', () => {
		// Authentication tests for the Drizzle Postgres driver.
		//   * The pure md5Password()/scram() golden vectors live in test/unit/auth.test.ts; scram() checks here
		//     only need a server-first, built below.
		//   * INTEGRATION tests log in over each real wire-protocol method against the
		//     live cluster (postgres+scramuser over SCRAM, md5user over MD5) and assert
		//     that wrong passwords reject cleanly. A server without those roles ('fixture-roles': Neon) logs in as
		//     the driver's own user over SCRAM, and skips MD5.
		// Grounded in src/auth.ts and src/connection.ts#auth. READ-ONLY: only `select`
		// round-trips run against the shared cluster; no DDL/writes.
		const { caught, describe, expect, lacks, serverPid, TARGET, test, testConnect, testPool } = suite;
		const fixtureRoles = !lacks('fixture-roles');
		/** A role that logs in over SCRAM, and one whose wrong password is refused */
		const scramUser = fixtureRoles
			? { user: 'scramuser', password: 'scrampw' }
			: { user: TARGET.user, password: TARGET.password };
		const otherUser = fixtureRoles ? 'md5user' : TARGET.user;
		// Pull the client nonce out of a clientFirst message: "n,,n=*,r=<nonce>".
		const nonceOf = (clientFirst: string) => clientFirst.slice(clientFirst.indexOf('r=') + 2);

		// Build a syntactically valid server-first using the client's own nonce.
		function makeServerFirst(
			clientNonce: string,
			salt: Buffer,
			iterations: number,
			extraNonce = 'SRV0123456789',
		): string {
			return `r=${clientNonce}${extraNonce},s=${salt.toString('base64')},i=${iterations}`;
		}

		describe('integration — each auth method logs in (read-only)', () => {
			test('SCRAM: postgres (default) authenticates; select 1 and current_user round-trip', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select 1 as one, current_user as who');
					const row = r.rows[0] as unknown[];
					expect(row[0]).toBe(1);
					expect(row[1]).toBe(TARGET.user);
				} finally {
					await c.end();
				}
			});

			test('SCRAM: scramuser authenticates; select 1 and current_user round-trip', async () => {
				const c = await testConnect(scramUser);
				try {
					const r = await c.query('select 1 as one, current_user as who');
					const row = r.rows[0] as unknown[];
					expect(row[0]).toBe(1);
					expect(row[1]).toBe(scramUser.user);
				} finally {
					await c.end();
				}
			});

			test('MD5: md5user authenticates; select 1 and current_user round-trip', async () => {
				if (!fixtureRoles) return;
				const c = await testConnect({ user: 'md5user', password: 'md5pw' });
				try {
					const r = await c.query('select 1 as one, current_user as who');
					const row = r.rows[0] as unknown[];
					expect(row[0]).toBe(1);
					expect(row[1]).toBe('md5user');
				} finally {
					await c.end();
				}
			});

			test('50 parallel SCRAM connections all authenticate (no shared SASL state leak)', async () => {
				const conns = await Promise.all(
					Array.from({ length: 50 }, () => testConnect(scramUser)),
				);
				try {
					const results = await Promise.all(conns.map((c) => c.query('select 1')));
					for (const r of results) expect((r.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await Promise.all(conns.map((c) => c.end()));
				}
			}, 30000);
		});

		describe('integration — wrong / missing password rejects cleanly (28P01)', () => {
			test('SCRAM wrong password -> connect rejects with PgError 28P01', async () => {
				const err = await caught(() => testConnect({ user: scramUser.user, password: 'definitely-wrong' }));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('28P01');
			});

			test('MD5 wrong password -> connect rejects with PgError 28P01', async () => {
				const err = await caught(() => testConnect({ user: otherUser, password: 'definitely-wrong' }));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('28P01');
			});

			test('missing password (defaults to "") for a password-requiring role -> 28P01, not a hang', async () => {
				const err = await caught(() => testConnect({ user: scramUser.user, password: '' }));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('28P01');
			}, 15000);

			test('wrong password via pool surfaces as a rejection to the caller (no unhandled error)', async () => {
				const pool = testPool({ user: otherUser, password: 'definitely-wrong', max: 1 });
				try {
					const err = await caught(() => pool.query('select 1'));
					expect(err).toBeInstanceOf(Error);
					expect((err as PgError).code).toBe('28P01');
				} finally {
					await pool.end();
				}
			});
		});

		describe('chaos — own backend killed mid-session rejects in-flight, never hangs', () => {
			test('pg_terminate_backend on a victim settles its next query as an error', async () => {
				const victim = await testConnect(scramUser);
				const killer = await testConnect();
				try {
					// the server's own pid: behind a proxy (Neon) the BackendKeyData pid is the proxy's
					const pid = await serverPid(victim);
					await killer.query('select pg_terminate_backend($1)', [pid]);
					const err = await caught(() => victim.query('select 1'));
					expect(err).toBeInstanceOf(Error);
				} finally {
					await victim.end();
					await killer.end();
				}
			}, 15000);
		});

		// ---- Roadmap / out-of-scope (pending specs; no failing assertions) ----
		describe('roadmap (pending)', () => {
			// Driver only checks i>0 && i<=100000; it accepts the spec-unsafe i=1 today.
			test('SCRAM iteration floor (i>=4096) should be enforced', () => {
				// note: documents today's ACTUAL behavior — i=1 is currently ACCEPTED.
				const salt = Buffer.from([3, 3, 3, 3, 3, 3, 3, 3]);
				const s = scram('pw');
				const n = nonceOf(s.clientFirst);
				expect(() => s.continue(makeServerFirst(n, salt, 1))).not.toThrow();
			});
			test.todo('SCRAM channel binding (-PLUS / tls-server-end-point)', () => {});
			test.todo('dynamic/async function-valued password or user', () => {});
			test.todo('.pgpass / PGPASSFILE credential file lookup', () => {});
			test.todo('client-cert / IAM-token / GSSAPI auth', () => {});
		});
	});

	suite.describe('binary-golden', () => {
		// GOLDEN end-to-end test for the ORM binary flow (Connection.queryTyped, inline variant). Requests
		// PostgreSQL BINARY result format per column from the LIVE server and decodes with the binary path,
		// proving our binary decoders match PG's actual wire format (float8 IEEE-754, int8/timestamptz int64,
		// uuid 16 bytes, bytea raw, bool 1 byte, jsonb version header). Cross-checked against the text path.
		// Requires the local cluster (`bun run test:setup`).
		const { afterAll, beforeAll, describe, expect, test, testConnect } = suite;

		let c: Connection;
		beforeAll(async () => {
			c = await testConnect();
		});
		afterAll(async () => {
			await c?.end();
		});

		const SQL = `select 1::int4 as id, (-2)::int2 as s, 4294967295::oid as o, true as ok,
	  3.5::float4 as f4, 3.141592653589793::float8 as f8,
	  9223372036854775807::int8 as big, 12345.6789::numeric as amt,
	  '2021-06-02 12:34:56.789+00'::timestamptz as ts, '2021-06-02'::date as d,
	  'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid as u, '\\xdeadbeef'::bytea as by,
	  'café 😀'::text as name, '{"a":1,"b":[2,3]}'::jsonb as meta`;

		// column plan (order matches the SELECT). Everything binary except numeric (kept text).
		const COLS: CodegenCol[] = [
			{ name: 'id', oid: 23, format: 'binary' },
			{ name: 's', oid: 21, format: 'binary' },
			{ name: 'o', oid: 26, format: 'binary' },
			{ name: 'ok', oid: 16, format: 'binary' },
			{ name: 'f4', oid: 700, format: 'binary' },
			{ name: 'f8', oid: 701, format: 'binary' },
			{ name: 'big', oid: 20, format: 'binary' }, // -> BigInt (default)
			{ name: 'amt', oid: 1700, format: 'text' }, // numeric stays text (no binary decoder)
			{ name: 'ts', oid: 1184, format: 'binary', js: 'ms' },
			{ name: 'd', oid: 1082, format: 'binary', js: 'ms' },
			{ name: 'u', oid: 2950, format: 'binary' },
			{ name: 'by', oid: 17, format: 'binary' },
			{ name: 'name', oid: 25, format: 'binary' }, // binary text == utf8 bytes
			{ name: 'meta', oid: 3802, format: 'text' }, // jsonb via text (binary gives no benefit)
		];

		describe('binary result format from real PG -> queryTyped', () => {
			test('decodes every binary type to the expected value', async () => {
				const r = await c.queryTyped(SQL, [], COLS, { mode: 'object' });
				const row = r.rows[0] as unknown as Record<string, unknown>;
				expect(row.id).toBe(1);
				expect(row.s).toBe(-2);
				expect(row.o).toBe(4294967295);
				expect(row.ok).toBe(true);
				expect(row.f4).toBe(3.5);
				expect(row.f8).toBe(3.141592653589793); // float8 binary == exact IEEE value
				expect(row.big).toBe(9223372036854775807n); // int8 -> BigInt
				expect(row.amt).toBe('12345.6789'); // numeric via text
				expect(row.ts).toBe(Date.UTC(2021, 5, 2, 12, 34, 56, 789)); // int64 µs since 2000 -> epoch ms
				expect(row.d).toBe(Date.UTC(2021, 5, 2)); // int32 days since 2000 -> epoch ms
				expect(row.u).toBe('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11');
				expect((row.by as Buffer).toString('hex')).toBe('deadbeef');
				expect(row.name).toBe('café 😀');
				expect(row.meta).toEqual({ a: 1, b: [2, 3] });
			});

			test('binary values agree with the text path for the same query', async () => {
				const bin = (await c.queryTyped(SQL, [], COLS, { mode: 'object' })).rows[0] as unknown as Record<
					string,
					unknown
				>;
				const txt = (await c.query(SQL, [], { mode: 'object' })).rows[0] as unknown as Record<string, unknown>;
				// scalar types the text path also produces directly
				expect(bin.id).toBe(txt.id);
				expect(bin.s).toBe(txt.s);
				expect(bin.ok).toBe(txt.ok);
				expect(bin.f8).toBe(txt.f8); // both exact
				expect(bin.big).toBe(txt.big); // both exact string
				expect(bin.amt).toBe(txt.amt); // both text
				expect(bin.u).toBe(txt.u);
				expect(bin.name).toBe(txt.name);
				expect(bin.meta).toEqual(txt.meta);
				// timestamptz: text is a string, binary is epoch ms — compare instants
				expect(bin.ts).toBe(new Date(txt.ts as string).getTime());
			});

			test('NULLs survive the binary path', async () => {
				const r = await c.queryTyped('select null::float8 as f, null::int8 as i, null::timestamptz as t', [], [
					{ name: 'f', oid: 701, format: 'binary' },
					{ name: 'i', oid: 20, format: 'binary' },
					{ name: 't', oid: 1184, format: 'binary', js: 'ms' },
				], { mode: 'object' });
				expect(r.rows[0] as unknown).toEqual({ f: null, i: null, t: null });
			});

			test('multiple rows + array mode', async () => {
				const r = await c.queryTyped('select g::int4, (g*1.5)::float8 from generate_series(1,3) g', [], [{
					name: 'g',
					oid: 23,
					format: 'binary',
				}, { name: 'f', oid: 701, format: 'binary' }], { mode: 'array' });
				expect(r.rows as unknown as number[][]).toEqual([[1, 1.5], [2, 3], [3, 4.5]]);
			});
		});
	});

	suite.describe('binary-params', () => {
		// Binary param encoding (prepared reuse + declared paramTypes) and the pipelined
		// named-statement burst fix (42P05). Requires `bun run test:setup`.
		const { TEST_TIMEOUT, caught, describe, expect, test, testPool, withConn } = suite;

		const K = `bp_${process.pid}`;

		describe('binary params on prepared reuse', () => {
			test('text (first + unnamed) and binary (reused) executions store IDENTICAL values', async () => {
				await withConn(async (c) => {
					await c.query(
						`create temp table ${K}_t(src text, i2 int2, i4 int4, i8 int8, f8 float8, b bool, ts timestamptz, tsn timestamp)`,
					);
					const sql = `insert into ${K}_t values ($1,$2,$3,$4,$5,$6,$7,$8)`;
					const row = (
						src: string,
					) => [
						src,
						-123,
						-2147483648,
						Number.MAX_SAFE_INTEGER,
						1234.5625,
						true,
						new Date('2026-07-05T12:34:56.789Z'),
						new Date('2400-06-15T07:08:09.123Z'),
					];
					await c.query(sql, row('text')); // unnamed: always text
					const name = `${K}_ins`;
					await c.query(sql, row('text'), { name }); // first named execution: text (OIDs unknown yet)
					await c.query(sql, row('binary'), { name }); // reuse: fast types go binary
					await c.query(sql, row('binary'), { name });
					// if text and binary encodings ever disagreed, distinct would be > 1
					const r = await c.query(`select count(*)::int4, count(distinct (i2,i4,i8,f8,b,ts,tsn))::int4 from ${K}_t`);
					expect((r.rows[0] as unknown[])[0]).toBe(4);
					expect((r.rows[0] as unknown[])[1]).toBe(1);
				});
			}, TEST_TIMEOUT);

			test('bigint beyond 2^53 rides binary int8 exactly', async () => {
				await withConn(async (c) => {
					const name = `${K}_big`;
					const sql = 'select ($1)::text as v';
					const first = await c.query(sql, [9223372036854775807n], { name });
					const reused = await c.query(sql, [9223372036854775807n], { name });
					expect((first.rows[0] as unknown[])[0]).toBe('9223372036854775807');
					expect((reused.rows[0] as unknown[])[0]).toBe('9223372036854775807');
				});
			}, TEST_TIMEOUT);

			test('out-of-range value on reuse still raises the server 22003 (per-value text fallback)', async () => {
				await withConn(async (c) => {
					const name = `${K}_rng`;
					const sql = 'select $1::int4 as v';
					await c.query(sql, [1], { name });
					const e = (await caught(() => c.query(sql, [2 ** 40], { name }))) as PgError;
					expect(e.code).toBe('22003');
					const ok = await c.query(sql, [7], { name }); // connection/statement still healthy
					expect((ok.rows[0] as unknown[])[0]).toBe(7);
				});
			}, TEST_TIMEOUT);

			test('binaryParams: false keeps every execution text', async () => {
				await withConn(async (c) => {
					const name = `${K}_off`;
					const sql = 'select ($1)::text as v';
					await c.query(sql, [5], { name });
					const r = await c.query(sql, [5], { name });
					expect((r.rows[0] as unknown[])[0]).toBe('5');
				}, { binaryParams: false });
			}, TEST_TIMEOUT);
		});

		describe('declared paramTypes: no round trip needed', () => {
			test('OIDs are pinned in Parse (pg_typeof sees the declared type, unnamed statement)', async () => {
				await withConn(async (c) => {
					const r = await c.query('select pg_typeof($1)::text as t', [42], { paramTypes: ['int8'] });
					expect((r.rows[0] as unknown[])[0]).toBe('bigint');
				});
			}, TEST_TIMEOUT);

			test(
				'FIRST unnamed execution goes binary (float8 -0 sign survives, which text String(-0)="0" loses)',
				async () => {
					await withConn(async (c) => {
						const bin = await c.query('select ($1)::text as v', [-0], { paramTypes: ['float8'] });
						expect((bin.rows[0] as unknown[])[0]).toBe('-0'); // binary IEEE double keeps the sign bit
						const txt = await c.query('select ($1::float8)::text as v', [-0]); // no declared types -> text param
						expect((txt.rows[0] as unknown[])[0]).toBe('0');
					});
				},
				TEST_TIMEOUT,
			);

			test('works with a named statement from the first execution and stays correct on reuse', async () => {
				await withConn(async (c) => {
					const PT = ['int8', 'timestamptz'] as const;
					const name = `${K}_pt`;
					const d = new Date('2026-01-02T03:04:05.678Z');
					const sql = "select ($1)::text as a, to_char($2 at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS') as b";
					for (let i = 0; i < 3; i++) {
						const r = await c.query(sql, [123456789012345, d], { name, paramTypes: PT });
						expect((r.rows[0] as unknown[])[0]).toBe('123456789012345');
						expect((r.rows[0] as unknown[])[1]).toBe('2026-01-02 03:04:05.678');
					}
				});
			}, TEST_TIMEOUT);
		});

		describe('pipelined named-statement burst (42P05 regression)', () => {
			test('N concurrent FIRST uses of one name all succeed with one Parse', async () => {
				await withConn(async (c) => {
					const name = `${K}_burst`;
					const ps = Array.from({ length: 50 }, (_, i) => c.query('select ($1)::int4 as v', [i], { name }));
					const rs = await Promise.all(ps);
					rs.forEach((r, i) => expect((r.rows[0] as unknown[])[0]).toBe(i));
					const pp = await c.query('select count(*)::int4 from pg_prepared_statements where name = $1', [name]);
					expect((pp.rows[0] as unknown[])[0]).toBe(1);
				});
			}, TEST_TIMEOUT);

			test('burst whose Parse fails: every task settles, the name is reusable afterwards', async () => {
				await withConn(async (c) => {
					const name = `${K}_bad`;
					const errs = await Promise.all(
						Array.from({ length: 10 }, () => caught(() => c.query('select frum public.t', [], { name }))),
					);
					for (const e of errs) expect((e as PgError).code).toBe('42601');
					const ok = await c.query('select 1 as one', [], { name }); // stale-flagged -> Close+re-Parse
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				});
			}, TEST_TIMEOUT);

			test('same name, two different SQLs interleaved in one burst', async () => {
				await withConn(async (c) => {
					const name = `${K}_mix`;
					const a = Array.from({ length: 5 }, (_, i) => c.query('select ($1)::int4 as v', [i], { name }));
					const b = Array.from({ length: 5 }, (_, i) => c.query('select ($1)::int4 + 100 as v', [i], { name }));
					const rs = await Promise.all([...a, ...b]);
					rs.slice(0, 5).forEach((r, i) => expect((r.rows[0] as unknown[])[0]).toBe(i));
					rs.slice(5).forEach((r, i) => expect((r.rows[0] as unknown[])[0]).toBe(100 + i));
				});
			}, TEST_TIMEOUT);

			test('pool.batch with a shared named statement (the real-world shape that used to die)', async () => {
				const pool = testPool({ max: 1 });
				try {
					const qs = Array.from(
						{ length: 20 },
						(_, i) => pool.query('select ($1)::int4 as v', [i], { name: `${K}_pb` }),
					);
					const rs = await pool.batch(qs);
					rs.forEach((r, i) => expect((r.rows[0] as unknown as unknown[])[0]).toBe(i));
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('bulk-insert', () => {
		// bulkInsert (unnest + binary array params) end-to-end, plus array params on plain queries.
		// Requires `bun run test:setup`.
		const { TEST_TIMEOUT, caught, describe, expect, test, testPool, withConn } = suite;

		const K = `im_${process.pid}`;
		const COLS = { id: 'int8', name: 'text', qty: 'int4', price: 'float8', ok: 'bool', at: 'timestamptz' } as const;
		const DDL = (t: string) =>
			`create temp table ${t}(id int8, name text, qty int4, price float8, ok bool, at timestamptz)`;

		const mkRow = (i: number): unknown[] => [
			i + 1,
			`n_${i} "q" \\s`,
			i % 100,
			i + 0.25,
			i % 2 === 0,
			new Date(Date.UTC(2026, 0, 1) + i * 1000),
		];

		describe('bulkInsert', () => {
			test('roundtrip vs per-row text inserts: identical stored values', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_a`));
					const rows = Array.from({ length: 500 }, (_, i) => mkRow(i));
					const r = await c.bulkInsert(`${K}_a`, COLS, rows);
					expect(r.rowCount).toBe(500);
					for (const row of rows.slice(0, 50)) {
						await c.query(`insert into ${K}_a values ($1,$2,$3,$4,$5,$6)`, row as unknown[]);
					}
					const chk = await c.query(
						`select count(*)::int4, count(distinct (id,name,qty,price,ok,at))::int4 from ${K}_a`,
					);
					expect((chk.rows[0] as unknown as unknown[])[0]).toBe(550);
					expect((chk.rows[0] as unknown as unknown[])[1]).toBe(500); // the 50 re-inserted rows matched exactly
				});
			}, TEST_TIMEOUT);

			test('record rows, NULL cells, returning, empty batch', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_b`));
					const recs = [
						{ id: 1, name: null, qty: 5, price: 0.5, ok: true, at: new Date('2026-02-03T04:05:06.007Z') },
						{ id: 2, name: 'x', qty: null, price: null, ok: null, at: null },
					];
					const r = await c.bulkInsert(`${K}_b`, COLS, recs, { returning: 'id, name' });
					expect(r.rowCount).toBe(2);
					expect(r.rows.map((x) => (x as unknown[])[0])).toEqual([1n, 2n]); // int8 decodes as BigInt by default
					expect((r.rows[1] as unknown as unknown[])[1]).toBe('x');
					const empty = await c.bulkInsert(`${K}_b`, COLS, []);
					expect(empty.rowCount).toBe(0);
					const nulls = await c.query(`select name, qty, price, ok, at from ${K}_b where id = 2`);
					expect((nulls.rows[0] as unknown as unknown[]).slice(1)).toEqual([null, null, null, null]);
				});
			}, TEST_TIMEOUT);

			test('repeat calls reuse ONE prepared statement (auto-named)', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_c`));
					await c.bulkInsert(`${K}_c`, COLS, [mkRow(0)]);
					await c.bulkInsert(`${K}_c`, COLS, [mkRow(1), mkRow(2)]);
					await c.bulkInsert(`${K}_c`, COLS, Array.from({ length: 100 }, (_, i) => mkRow(i + 3)));
					const pp = await c.query("select count(*)::int4 from pg_prepared_statements where name like '\\_im%'");
					expect((pp.rows[0] as unknown as unknown[])[0]).toBe(1);
					const n = await c.query(`select count(*)::int4 from ${K}_c`);
					expect((n.rows[0] as unknown as unknown[])[0]).toBe(103);
				});
			}, TEST_TIMEOUT);

			test('quoted identifiers (table + column needing escapes)', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table "${K} weird""tbl"("select" int4, "a b" text)`);
					const r = await c.bulkInsert(`${K} weird"tbl`, { select: 'int4', 'a b': 'text' } as never, [[1, 'x'], [
						2,
						'y',
					]]);
					expect(r.rowCount).toBe(2);
				});
			}, TEST_TIMEOUT);

			test('auto-chunking: 25k rows -> pipelined chunk statements, ONE prepared name, ordered returning', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_ck`));
					const rows = Array.from({ length: 25_000 }, (_, i) => mkRow(i));
					const r = await c.bulkInsert(`${K}_ck`, COLS, rows, { returning: 'id' });
					expect(r.rowCount).toBe(25_000);
					expect(r.rows.length).toBe(25_000);
					expect((r.rows[0] as unknown as unknown[])[0]).toBe(1n);
					expect((r.rows[24_999] as unknown as unknown[])[0]).toBe(25_000n); // chunk results merged in input order
					const pp = await c.query("select count(*)::int4 from pg_prepared_statements where name like '\\_im%'");
					expect((pp.rows[0] as unknown as unknown[])[0]).toBe(1); // partial last chunk reused the same statement
				});
			}, TEST_TIMEOUT);

			test('chunked call is ATOMIC: a failure in a later chunk rolls back every chunk', async () => {
				await withConn(async (c) => {
					await c.query(
						`create temp table ${K}_at(id int8 primary key, name text, qty int4, price float8, ok bool, at timestamptz)`,
					);
					const rows = Array.from({ length: 250 }, (_, i) => mkRow(i));
					rows[200] = mkRow(0); // duplicate PK lands in the third chunk (chunk: 100)
					const e = (await caught(() => c.bulkInsert(`${K}_at`, COLS, rows, { chunk: 100 }))) as PgError;
					expect(e.code).toBe('23505');
					const n = await c.query(`select count(*)::int4 from ${K}_at`);
					expect((n.rows[0] as unknown as unknown[])[0]).toBe(0); // chunks 1+2 rolled back too
				});
			}, TEST_TIMEOUT);

			test('chunked inside an OUTER transaction: no nested BEGIN; outer rollback discards it', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_ot`));
					const rows = Array.from({ length: 300 }, (_, i) => mkRow(i));
					const e = await caught(() =>
						c.begin(async (tx) => {
							const r = await tx.bulkInsert(`${K}_ot`, COLS, rows, { chunk: 100 });
							expect(r.rowCount).toBe(300);
							throw new Error('force rollback');
						})
					);
					expect(String((e as Error).message)).toContain('force rollback');
					const n = await c.query(`select count(*)::int4 from ${K}_ot`);
					expect((n.rows[0] as unknown as unknown[])[0]).toBe(0);
				});
			}, TEST_TIMEOUT);

			test('atomic:false (WAL-friendly): failure keeps prior chunks and reports insertedRows', async () => {
				await withConn(async (c) => {
					await c.query(
						`create temp table ${K}_wf(id int8 primary key, name text, qty int4, price float8, ok bool, at timestamptz)`,
					);
					const rows = Array.from({ length: 250 }, (_, i) => mkRow(i));
					rows[205] = mkRow(3); // duplicate PK in the 3rd chunk
					const e = (await caught(() => c.bulkInsert(`${K}_wf`, COLS, rows, { chunk: 100, atomic: false }))) as
						& PgError
						& {
							insertedRows?: number;
						};
					expect(e.code).toBe('23505');
					expect(e.insertedRows).toBe(200); // chunks 1+2 committed and stay
					const n = await c.query(`select count(*)::int4 from ${K}_wf`);
					expect((n.rows[0] as unknown as unknown[])[0]).toBe(200);
				});
			}, TEST_TIMEOUT);

			test(
				'atomic:false that succeeds: chunks commit one by one, the result joins their returning rows in order',
				async () => {
					await withConn(async (c) => {
						await c.query(DDL(`${K}_wok`));
						const rows = Array.from({ length: 250 }, (_, i) => mkRow(i));
						const r = await c.bulkInsert(`${K}_wok`, COLS, rows, { chunk: 100, atomic: false, returning: 'id' });
						expect(r.command).toBe('INSERT');
						expect(r.rowCount).toBe(250);
						expect((r.rows as unknown as [bigint][]).map(([id]) => Number(id))).toEqual(rows.map((row) => row[0]));
						expect(c.inTransaction).toBe(false);
					});
				},
				TEST_TIMEOUT,
			);

			test('atomic:false inside an open transaction rejects loudly', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_wtx`));
					const rows = Array.from({ length: 30 }, (_, i) => mkRow(i));
					const e = await caught(() =>
						// @ts-expect-error - a transaction's connection takes no `atomic: false`: the runtime check, for an untyped caller
						c.begin((tx) => tx.bulkInsert(`${K}_wtx`, COLS, rows, { chunk: 10, atomic: false }))
					);
					expect(String((e as Error).message)).toContain('atomic:false inside an open transaction');
				});
			}, TEST_TIMEOUT);

			describe('onConflict', () => {
				const UP = { id: 'int8', name: 'text', qty: 'int4' } as const;
				const upDDL = (t: string) =>
					`create temp table ${t}(id int8 primary key, name text, qty int4 not null default 7)`;
				const rowsOf = async (c: Parameters<Parameters<typeof withConn>[0]>[0], t: string) =>
					(await c.query(`select id, name, qty from ${t} order by id`)).rows.map((r) =>
						(r as unknown as unknown[]).map((v) => (typeof v === 'bigint' ? Number(v) : v))
					);

				for (const defaults of [true, false]) {
					const path = defaults ? 'values' : 'unnest'; // lowercase: the table names are quoted by bulkInsert
					test(`${path}: do update, its params numbered before the rows', in every chunk`, async () => {
						await withConn(async (c) => {
							await c.query(upDDL(`${K}_u${path}`));
							await c.query(`insert into ${K}_u${path} values (1, 'old', 1), (3, 'old', 3)`);
							const rows = [[1, 'a', 10], [2, 'b', 20], [3, 'c', 30], [4, 'd', 40], [5, 'e', 50]];
							const r = await c.bulkInsert(`${K}_u${path}`, UP, rows, {
								defaults,
								chunk: 2,
								onConflict: {
									sql: '("id") do update set "name" = excluded."name" || $1, "qty" = excluded."qty" + $2',
									params: ['!', 1],
									key: ['id'],
								},
							});
							expect(r.rowCount).toBe(5);
							expect(await rowsOf(c, `${K}_u${path}`)).toEqual([
								[1, 'a!', 11],
								[2, 'b', 20],
								[3, 'c!', 31],
								[4, 'd', 40],
								[5, 'e', 50],
							]);
						});
					}, TEST_TIMEOUT);

					test(`${path}: a key twice keeps the last row, where it stood; a null key is never merged`, async () => {
						await withConn(async (c) => {
							await c.query(`create temp table ${K}_d${path}(id int8 unique, name text, qty int4)`);
							const rows = [[1, 'first', 1], [null, 'x', 2], [2, 'b', 3], [1, 'last', 4], [null, 'y', 5]];
							const r = await c.bulkInsert(`${K}_d${path}`, UP, rows, {
								defaults,
								returning: 'name',
								onConflict: { sql: '("id") do update set "name" = excluded."name"', key: ['id'] },
							});
							expect((r.rows as unknown as [string][]).map(([n]) => n)).toEqual(['x', 'b', 'last', 'y']);
							// without the key the statement updates row 1 twice
							const e = await caught(() =>
								c.bulkInsert(`${K}_d${path}`, UP, rows, {
									defaults,
									onConflict: { sql: '("id") do update set "name" = excluded."name"' },
								})
							);
							expect(String((e as Error).message)).toContain('cannot affect row a second time');
						});
					}, TEST_TIMEOUT);
				}

				test('VALUES: do nothing, with a cell left to its default', async () => {
					await withConn(async (c) => {
						await c.query(upDDL(`${K}_n`));
						await c.query(`insert into ${K}_n values (1, 'old', 1)`);
						const r = await c.bulkInsert(`${K}_n`, UP, [[1, 'new', 5], { id: 2, name: 'two' }], {
							defaults: true,
							onConflict: { sql: 'do nothing' },
						});
						expect(r.rowCount).toBe(1);
						expect(await rowsOf(c, `${K}_n`)).toEqual([[1, 'old', 1], [2, 'two', 7]]);
					});
				}, TEST_TIMEOUT);

				test('a key column that is not in columns rejects', async () => {
					await withConn(async (c) => {
						const e = await caught(() =>
							c.bulkInsert(`${K}_nk`, UP, [[1, 'a', 1]], { onConflict: { sql: 'do nothing', key: ['code'] } })
						);
						expect(String((e as Error).message)).toContain('onConflict key column "code" is not in columns');
					});
				}, TEST_TIMEOUT);
			});

			test('pool.bulkInsert', async () => {
				const pool = testPool({ max: 2 });
				try {
					await pool.execute(
						`create table ${K}_p(id int8, name text, qty int4, price float8, ok bool, at timestamptz)`,
					);
					const r = await pool.bulkInsert(`${K}_p`, COLS, Array.from({ length: 50 }, (_, i) => mkRow(i)));
					expect(r.rowCount).toBe(50);
				} finally {
					await pool.execute(`drop table if exists ${K}_p`);
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});

		describe('a chunked atomic bulk write next to other statements on its connection', () => {
			// The bulk call's own transaction goes out in one piece, so concurrent statements on the connection stay out of it
			const DDL_PK = (t: string) => `create temp table ${t}(id int8 primary key, name text)`;
			const PK_COLS = { id: 'int8', name: 'text' } as const;
			const numbered = (n: number) => Array.from({ length: n }, (_, i) => [i, `n${i}`]);

			test('its rollback keeps the other statements, and their failure does not abort it', async () => {
				await withConn(async (c) => {
					await c.query(DDL_PK(`${K}_iso`));
					const [bulk, other] = await Promise.allSettled([
						c.bulkInsert(`${K}_iso`, PK_COLS, [...numbered(50), [7, 'duplicate']], { chunk: 10 }),
						c.query(`insert into ${K}_iso values (1000, 'other')`),
					]);
					expect([bulk.status, other.status]).toEqual(['rejected', 'fulfilled']);
					expect((await c.query(`select id from ${K}_iso`)).rows).toEqual([[1000n]]);

					const [kept, failed] = await Promise.allSettled([
						c.bulkInsert(`${K}_iso`, PK_COLS, numbered(50), { chunk: 10 }),
						c.query('select 1/0'),
					]);
					expect([kept.status, failed.status]).toEqual(['fulfilled', 'rejected']);
					expect((await c.query(`select count(*)::int from ${K}_iso`)).rows).toEqual([[51]]);
				});
			}, TEST_TIMEOUT);

			test('the same holds for a chunked copyMany', async () => {
				await withConn(async (c) => {
					await c.query(DDL_PK(`${K}_isocopy`));
					const [copy, other] = await Promise.allSettled([
						c.copyMany(`${K}_isocopy`, PK_COLS, [...numbered(50), [7, 'duplicate']], { chunk: 10 }),
						c.query(`insert into ${K}_isocopy values (1000, 'other')`),
					]);
					expect([copy.status, other.status]).toEqual(['rejected', 'fulfilled']);
					expect((await c.query(`select id from ${K}_isocopy`)).rows).toEqual([[1000n]]);
				});
			}, TEST_TIMEOUT);
		});

		describe('bulkInsert defaults:true', () => {
			const DCOLS = { id: 'int8', name: 'text', status: 'text', n: 'int4', at: 'timestamptz' } as const;
			const DDDL = (t: string) =>
				`create temp table ${t}(
	    id int8 primary key, name text not null,
	    status text default 'pending', n int4 not null default 7, at timestamptz default now())`;

			test('without defaults:true, an undefined cell still becomes NULL (opt-in)', async () => {
				await withConn(async (c) => {
					await c.query(DDDL(`${K}_d0`));
					// n is NOT NULL with a default; the unnest path sends undefined as NULL -> 23502
					const e = (await caught(() => c.bulkInsert(`${K}_d0`, DCOLS, [{ id: 1, name: 'a' }]))) as PgError;
					expect(e.code).toBe('23502');
				});
			}, TEST_TIMEOUT);

			test('undefined→DEFAULT, null→NULL, NOT NULL+default column no longer crashes', async () => {
				await withConn(async (c) => {
					await c.query(DDDL(`${K}_d1`));
					const rows = [
						{ id: 1, name: 'a' }, // status/n/at undefined -> DEFAULT
						{ id: 2, name: 'b', status: null, n: 3 }, // explicit null -> NULL; at -> DEFAULT
						{ id: 3, name: 'c', status: 'x', n: 9, at: new Date('2020-01-01T00:00:00Z') },
					];
					const r = await c.bulkInsert(`${K}_d1`, DCOLS, rows, { defaults: true });
					expect(r.rowCount).toBe(3);
					const got = await c.query(
						`select id, status, n, (at >= date '2024-01-01') as recent from ${K}_d1 order by id`,
						[],
						{ mode: 'object' },
					);
					expect(got.rows[0]).toMatchObject({ status: 'pending', n: 7, recent: true }); // all three defaults applied
					expect(got.rows[1]).toMatchObject({ status: null, n: 3, recent: true }); // null preserved, at still defaulted
					expect(got.rows[2]).toMatchObject({ status: 'x', n: 9, recent: false }); // provided values pass through
				});
			}, TEST_TIMEOUT);

			test('per-row volatile default: each DEFAULT cell gets its own nextval', async () => {
				await withConn(async (c) => {
					await c.query(`create temp sequence ${K}_seq`);
					await c.query(`create temp table ${K}_d2(id int8 primary key, tok int8 default nextval('${K}_seq'))`);
					const rows = Array.from({ length: 20 }, (_, i) => ({ id: i + 1 })); // tok undefined -> DEFAULT on every row
					await c.bulkInsert(`${K}_d2`, { id: 'int8', tok: 'int8' }, rows, { defaults: true });
					const d = await c.query(`select count(distinct tok)::int4 from ${K}_d2`);
					expect((d.rows[0] as unknown as unknown[])[0]).toBe(20); // 20 distinct sequence values, not one shared value
				});
			}, TEST_TIMEOUT);

			test('chunked: returning stays ordered', async () => {
				await withConn(async (c) => {
					await c.query(DDDL(`${K}_d3`));
					const rows = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, name: `r${i}` })); // same DEFAULT pattern, exact multiple of chunk
					const r = await c.bulkInsert(`${K}_d3`, DCOLS, rows, { defaults: true, chunk: 100, returning: 'id' });
					expect(r.rowCount).toBe(300);
					expect((r.rows[0] as unknown as unknown[])[0]).toBe(1n);
					expect((r.rows[299] as unknown as unknown[])[0]).toBe(300n); // chunk results merged in input order
				});
			}, TEST_TIMEOUT);

			// The text of a `defaults: true` statement holds which cells are DEFAULT and how many rows the chunk has, so the
			// number of distinct texts has no bound: rows that leave out different columns, or batches of different sizes,
			// give a new one almost every call. If each text got a statement name, each would stay prepared on the server
			// (and in the connection's own maps) until the connection closes, and a long-lived pooled connection would grow
			// without limit: 6,000 distinct 64-row statements measured 387 MB of backend memory. The three tests below guard
			// the rules that keep that from happening (Connection.valuesStatement): a text is named only once it repeats,
			// and the named ones stay within a memory budget, the least recently used closed on the server.
			const named = async (c: { query: (sql: string) => PromiseLike<{ rows: unknown[] }> }) => {
				const r = await c.query("select count(*)::int4 from pg_prepared_statements where name like '\\_iv%'");
				return (r.rows[0] as unknown[])[0] as number;
			};

			test('a text that does not repeat leaves no prepared statement behind', async () => {
				await withConn(async (c) => {
					await c.query(DDDL(`${K}_d5`));
					let id = 0;
					for (let size = 1; size <= 12; size++) {
						// a different batch size each call, and a different set of DEFAULT cells in each row
						const rows = Array.from({ length: size }, (_, i) => ({
							id: ++id,
							name: `r${id}`,
							status: (i + size) % 2 ? 's' : undefined,
							n: (i + size) % 3 ? 1 : undefined,
						}));
						await c.bulkInsert(`${K}_d5`, DCOLS, rows, { defaults: true });
					}

					expect(await named(c)).toBe(0);
					const count = await c.query(`select count(*)::int4 from ${K}_d5`);
					expect((count.rows[0] as unknown as unknown[])[0]).toBe(id);
				});
			}, TEST_TIMEOUT);

			test('a text that repeats is prepared once, from its second use', async () => {
				await withConn(async (c) => {
					await c.query(DDDL(`${K}_d6`));
					let id = 0;
					const insert = () =>
						c.bulkInsert(`${K}_d6`, DCOLS, Array.from({ length: 10 }, () => ({ id: ++id, name: 'r' })), {
							defaults: true,
						});

					await insert();
					expect(await named(c)).toBe(0);
					await insert();
					expect(await named(c)).toBe(1);
					// chunks of one call share the statement too
					await c.bulkInsert(`${K}_d6`, DCOLS, Array.from({ length: 50 }, () => ({ id: ++id, name: 'r' })), {
						defaults: true,
						chunk: 10,
					});
					expect(await named(c)).toBe(1);
				});
			}, TEST_TIMEOUT);

			test(
				'repeating texts stay within the memory budget: the least recently used are closed on the server',
				async () => {
					await withConn(async (c) => {
						await c.query(DDDL(`${K}_d7`));
						// 40 different texts of about 15 KB each, every one of them repeating. The budget has room for about 20
						let id = 0;
						const insert = (pattern: number) =>
							c.bulkInsert(
								`${K}_d7`,
								DCOLS,
								Array.from({ length: 400 }, (_, i) => ({
									id: ++id,
									name: 'r',
									status: i < 6 && (pattern >> i) & 1 ? 's' : undefined,
								})),
								{ defaults: true, chunk: 400 },
							);
						const round = async () => {
							for (let pattern = 0; pattern < 40; pattern++) await insert(pattern);
						};

						await round();
						expect(await named(c)).toBe(0);
						await round();
						const afterSecond = await named(c);
						expect(afterSecond).toBeGreaterThan(5);
						expect(afterSecond).toBeLessThan(40);
						await round();
						await round();
						// the server holds what the budget allows, however long this goes on
						expect(await named(c)).toBeLessThanOrEqual(afterSecond);

						const count = await c.query(`select count(*)::int4 from ${K}_d7`);
						expect((count.rows[0] as unknown as unknown[])[0]).toBe(id);
					});
				},
				30_000,
			);

			test('array rows work, and pool.bulkInsert forwards the option', async () => {
				const pool = testPool({ max: 2 });
				try {
					await pool.execute(
						`create table ${K}_d4(id int8 primary key, name text not null, status text default 'pending', n int4 not null default 7)`,
					);
					const rows = Array.from({ length: 10 }, (_, i) => [i + 1, `a_${i}`, undefined, undefined]); // status+n -> DEFAULT
					const r = await pool.bulkInsert(`${K}_d4`, { id: 'int8', name: 'text', status: 'text', n: 'int4' }, rows, {
						defaults: true,
					});
					expect(r.rowCount).toBe(10);
					const chk = await pool.query(`select count(*)::int4 from ${K}_d4 where status = 'pending' and n = 7`, [], {
						mode: 'array',
					});
					expect((chk.rows[0] as unknown as unknown[])[0]).toBe(10);
				} finally {
					await pool.execute(`drop table if exists ${K}_d4`);
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});

		describe('array params on plain queries', () => {
			test('declared array param, first unnamed execution', async () => {
				await withConn(async (c) => {
					const r = await c.query('select ($1)::text as v, array_length($1, 1) as n', [[10, null, 30]], {
						paramTypes: ['int8[]'],
					});
					expect((r.rows[0] as unknown as unknown[])[0]).toBe('{10,NULL,30}');
				});
			}, TEST_TIMEOUT);

			test('text[] roundtrips exotic strings without literal escaping bugs', async () => {
				await withConn(async (c) => {
					const weird = ['a"b', 'c\\d', '{e,f}', 'NULL', '', 'ünïcode ⚡', 'tab\there'];
					const r = await c.query('select unnest($1) as v', [weird], { paramTypes: ['text[]'] });
					expect(r.rows.map((x) => (x as unknown[])[0])).toEqual(weird);
				});
			}, TEST_TIMEOUT);

			test('mismatched element falls back to literal and the server validates', async () => {
				await withConn(async (c) => {
					const r = await c.query('select ($1)::text as v', [[1, 2.5, 3]], { paramTypes: ['float8[]'] });
					expect((r.rows[0] as unknown as unknown[])[0]).toBe('{1,2.5,3}');
				});
			}, TEST_TIMEOUT);

			test('a JS array into jsonb: DECLARE jsonb (untyped array is now a PG literal, Option A)', async () => {
				await withConn(async (c) => {
					const r = await c.query('select ($1)::text as v', [[1, { a: 2 }]], { paramTypes: ['jsonb'] });
					expect((r.rows[0] as unknown as unknown[])[0]).toBe('[1, {"a": 2}]'); // declared jsonb -> JSON.stringify, not a '{…}' literal
				});
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('bulk-update', () => {
		// bulkUpdate (unnest-join by key + binary array params + adaptive chunking + atomic modes).
		// Requires `bun run test:setup`.
		const { TEST_TIMEOUT, caught, describe, expect, test, testPool, withConn } = suite;

		const K = `bu_${process.pid}`;
		const COLS = { id: 'int8', name: 'text', qty: 'int4', price: 'float8' } as const;
		const DDL = (t: string) => `create temp table ${t}(id int8 primary key, name text, qty int4, price float8)`;
		const seed = (n: number) =>
			Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `orig_${i}`, qty: i, price: i + 0.5 }));

		describe('bulkUpdate', () => {
			test('updates matched rows, leaves others untouched; rowCount = matches', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_a`));
					await c.bulkInsert(`${K}_a`, COLS, seed(1000));
					const upd = Array.from(
						{ length: 300 },
						(_, i) => ({ id: i * 3 + 1, name: `upd_${i}`, qty: 100000 + i, price: 0.25 }),
					);
					const r = await c.bulkUpdate(`${K}_a`, COLS, upd, { by: 'id' });
					expect(r.command).toBe('UPDATE');
					expect(r.rowCount).toBe(300);
					const chk = await c.query(
						`select (count(*) filter (where qty >= 100000))::int4, (count(*) filter (where name like 'orig%'))::int4 from ${K}_a`,
					);
					expect((chk.rows[0] as unknown[])[0]).toBe(300);
					expect((chk.rows[0] as unknown[])[1]).toBe(700);
					const one = await c.query(`select name, qty, price from ${K}_a where id = 4`);
					expect(one.rows[0]).toEqual(['upd_1', 100001, 0.25] as never);
				});
			}, TEST_TIMEOUT);

			test('array rows, SET to NULL, unmatched keys lower rowCount', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_b`));
					await c.bulkInsert(`${K}_b`, COLS, seed(10));
					const r = await c.bulkUpdate(`${K}_b`, COLS, [
						[1, null, 7, null], // set name/price to NULL
						[999999, 'ghost', 0, 0], // matches nothing
					], { by: 'id' });
					expect(r.rowCount).toBe(1);
					const got = await c.query(`select name, qty, price from ${K}_b where id = 1`);
					expect(got.rows[0]).toEqual([null, 7, null] as never);
				});
			}, TEST_TIMEOUT);

			test('composite key (by: [a, b])', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_ck(tenant int4, id int4, v text, primary key (tenant, id))`);
					await c.query(`insert into ${K}_ck select t, i, 'o' from generate_series(1,3) t, generate_series(1,5) i`);
					const r = await c.bulkUpdate(`${K}_ck`, { tenant: 'int4', id: 'int4', v: 'text' }, [
						{ tenant: 1, id: 2, v: 'x' },
						{ tenant: 3, id: 4, v: 'y' },
					], { by: ['tenant', 'id'] });
					expect(r.rowCount).toBe(2);
					const chk = await c.query(`select count(*)::int4 from ${K}_ck where v <> 'o'`);
					expect((chk.rows[0] as unknown[])[0]).toBe(2);
				});
			}, TEST_TIMEOUT);

			test('returning works; duplicate input keys update the target once (indeterminate winner)', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_d`));
					await c.bulkInsert(`${K}_d`, COLS, seed(5));
					const r = await c.bulkUpdate(`${K}_d`, COLS, [
						{ id: 2, name: 'first', qty: 1, price: 1 },
						{ id: 2, name: 'second', qty: 2, price: 2 }, // same key twice
					], { by: 'id', returning: 'id, name' });
					expect(r.rowCount).toBe(1); // target row counted once
					expect(r.rows.length).toBe(1);
					expect(['first', 'second']).toContain((r.rows[0] as unknown as string[])[1]!); // winner is indeterminate
				});
			}, TEST_TIMEOUT);

			test('chunked atomic default: failing chunk rolls back all chunks', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_at(id int8 primary key, name text not null, qty int4, price float8)`);
					await c.bulkInsert(`${K}_at`, COLS, seed(300));
					const upd = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, name: `u_${i}`, qty: 0, price: 0 }));
					(upd[250] as Record<string, unknown>).name = null; // violates NOT NULL in the 3rd chunk
					const e = (await caught(() => c.bulkUpdate(`${K}_at`, COLS, upd, { by: 'id', chunk: 100 }))) as PgError;
					expect(e.code).toBe('23502');
					const n = await c.query(`select count(*)::int4 from ${K}_at where name like 'u\\_%'`);
					expect((n.rows[0] as unknown[])[0]).toBe(0); // chunks 1+2 rolled back too
				});
			}, TEST_TIMEOUT);

			test('atomic:false: prior chunks stay, error carries updatedRows', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_wf(id int8 primary key, name text not null, qty int4, price float8)`);
					await c.bulkInsert(`${K}_wf`, COLS, seed(300));
					const upd = Array.from({ length: 300 }, (_, i) => ({ id: i + 1, name: `u_${i}`, qty: 0, price: 0 }));
					(upd[250] as Record<string, unknown>).name = null;
					const e = (await caught(() => c.bulkUpdate(`${K}_wf`, COLS, upd, { by: 'id', chunk: 100, atomic: false }))) as
						& PgError
						& { updatedRows?: number };
					expect(e.code).toBe('23502');
					expect(e.updatedRows).toBe(200);
					const n = await c.query(`select count(*)::int4 from ${K}_wf where name like 'u\\_%'`);
					expect((n.rows[0] as unknown[])[0]).toBe(200);
				});
			}, TEST_TIMEOUT);

			test('validation: missing/unknown by, no SET columns', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_v`));
					expect(String(await caught(() => c.bulkUpdate(`${K}_v`, COLS, [], { by: 'nope' })))).toContain(
						'not in columns',
					);
					expect(String(await caught(() => c.bulkUpdate(`${K}_v`, { id: 'int8' }, [], { by: 'id' })))).toContain(
						'no SET columns',
					);
					expect(String(await caught(() => c.bulkUpdate(`${K}_v`, COLS, [], { by: [] })))).toContain(
						'at least one key column',
					);
				});
			}, TEST_TIMEOUT);

			test('repeat calls reuse ONE prepared statement; insert+update metas coexist', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_r`));
					await c.bulkInsert(`${K}_r`, COLS, seed(50));
					for (let i = 0; i < 3; i++) {
						await c.bulkUpdate(`${K}_r`, COLS, [{ id: 1, name: `n${i}`, qty: i, price: i }], { by: 'id' });
					}
					const pp = await c.query("select count(*)::int4 from pg_prepared_statements where name like '\\_um%'");
					expect((pp.rows[0] as unknown[])[0]).toBe(1);
				});
			}, TEST_TIMEOUT);

			test('pool.bulkUpdate', async () => {
				const pool = testPool({ max: 2 });
				try {
					await pool.execute(`create table ${K}_p(id int8 primary key, name text, qty int4, price float8)`);
					await pool.bulkInsert(`${K}_p`, COLS, seed(100));
					const r = await pool.bulkUpdate(`${K}_p`, COLS, seed(100).map((x) => ({ ...x, qty: x.qty + 5000 })), {
						by: 'id',
					});
					expect(r.rowCount).toBe(100);
				} finally {
					await pool.execute(`drop table if exists ${K}_p`);
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});

		describe('onProgress', () => {
			test('bulkInsert: per-chunk callbacks, monotone cumulative rows/bytes/elapsed', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_pg`));
					const rows = seed(500);
					const events: {
						rows: number;
						bytes: number;
						elapsedMs: number;
						chunk: number;
						chunks: number;
						affected: number;
						totalRows: number;
					}[] = [];
					const r = await c.bulkInsert(`${K}_pg`, COLS, rows, { chunk: 100, onProgress: (p) => events.push({ ...p }) });
					expect(r.rowCount).toBe(500);
					expect(events.length).toBe(5);
					expect(events.map((e) => e.chunk)).toEqual([1, 2, 3, 4, 5]);
					expect(events[4]!.rows).toBe(500);
					expect(events[4]!.affected).toBe(500);
					expect(events[4]!.totalRows).toBe(500);
					expect(events[4]!.chunks).toBe(5);
					for (let i = 1; i < 5; i++) {
						expect(events[i]!.rows).toBeGreaterThan(events[i - 1]!.rows);
						expect(events[i]!.bytes).toBeGreaterThan(events[i - 1]!.bytes);
						expect(events[i]!.elapsedMs).toBeGreaterThanOrEqual(events[i - 1]!.elapsedMs);
					}
					expect(events[0]!.bytes).toBeGreaterThan(1000); // real wire bytes, not zero
				});
			}, TEST_TIMEOUT);

			test('bulkUpdate: affected can lag rows (unmatched keys); single-statement path fires once', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_pu`));
					await c.bulkInsert(`${K}_pu`, COLS, seed(100));
					const upd = Array.from(
						{ length: 60 },
						(_, i) => ({ id: i < 50 ? i + 1 : 900000 + i, name: 'u', qty: 0, price: 0 }),
					);
					const events: { rows: number; affected: number }[] = [];
					const r = await c.bulkUpdate(`${K}_pu`, COLS, upd, {
						by: 'id',
						onProgress: (p) => events.push({ rows: p.rows, affected: p.affected }),
					});
					expect(r.rowCount).toBe(50);
					expect(events.length).toBe(1); // 60 rows < adaptive chunk -> single statement
					expect(events[0]!.rows).toBe(60);
					expect(events[0]!.affected).toBe(50); // 10 ghost keys matched nothing
				});
			}, TEST_TIMEOUT);

			test('copyMany: chunked progress with real COPY payload bytes', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_pc`));
					const rows = seed(400);
					const events: { rows: number; bytes: number; chunks: number }[] = [];
					const r = await c.copyMany(`${K}_pc`, COLS, rows, {
						chunk: 100,
						onProgress: (p) => events.push({ rows: p.rows, bytes: p.bytes, chunks: p.chunks }),
					});
					expect(r.rowCount).toBe(400);
					expect(events.length).toBe(4);
					expect(events[3]!.rows).toBe(400);
					expect(events[3]!.chunks).toBe(4);
					expect(events[0]!.bytes).toBeGreaterThan(2000); // CopyData payload counted, not just the 'Q' message
					expect(events[3]!.bytes).toBeGreaterThan(events[0]!.bytes);
				});
			}, TEST_TIMEOUT);

			test('copyMany unchunked: one event for the whole copy, after it', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_pc1`));
					const events: { rows: number; totalRows: number; chunk: number; chunks: number }[] = [];
					const r = await c.copyMany(`${K}_pc1`, COLS, seed(50), {
						onProgress: ({ rows, totalRows, chunk, chunks }) => events.push({ rows, totalRows, chunk, chunks }),
					});
					expect(r.rowCount).toBe(50);
					expect(events).toEqual([{ rows: 50, totalRows: 50, chunk: 1, chunks: 1 }]);
				});
			}, TEST_TIMEOUT);

			test('a callback that throws breaks nothing: the copy completes', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_pc2`));
					const r = await c.copyMany(`${K}_pc2`, COLS, seed(250), {
						chunk: 100,
						onProgress: () => {
							throw new Error('progress callback failure');
						},
					});
					expect(r.rowCount).toBe(250);
				});
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('cancellation-timeouts', () => {
		// Domain: cancellation & timeouts.
		// IMPLEMENTED in the driver: the connect-phase deadline (`connectTimeout`, a single
		// timer spanning TCP + optional SSL + startup + auth) and correct surfacing of
		// server-side timeout cancellations (statement_timeout / lock_timeout / idle-in-tx).
		// NOT implemented (roadmap, marked test.todo): per-query timeout, AbortSignal,
		// out-of-band CancelRequest using backendKey, auto-applied GUCs, pool acquire timeout.
		//
		// Requires a running cluster: `bun run test:setup`.
		const { caught, describe, expect, test, testConnect } = suite;

		describe('server-side session timeouts (implemented surfacing)', () => {
			test('statement_timeout cancels with SQLSTATE 57014 and the connection recovers', async () => {
				const c = await testConnect();
				await c.query("set statement_timeout = '200ms'");
				const err = await caught(() => c.query('select pg_sleep(2)'));
				expect((err as PgError).code).toBe('57014'); // query_canceled
				const ok = await c.query('select 1 as x'); // recovered, queue not wedged
				expect((ok.rows[0] as unknown[])[0]).toBe(1);
				await c.end();
			}, 8000);

			test('a real SET statement_timeout persists across the recovered connection (SHOW reflects it)', async () => {
				const c = await testConnect();
				await c.query("set statement_timeout = '200ms'");
				const err = await caught(() => c.query('select pg_sleep(2)'));
				expect((err as PgError).code).toBe('57014');
				const show = await c.query('show statement_timeout');
				expect(String((show.rows[0] as unknown[])[0])).toMatch(/200/); // GUC was a real SET, not reset by the error
				await c.end();
			}, 8000);

			test('SET LOCAL statement_timeout is scoped to the txn and does not mutate the session default', async () => {
				const c = await testConnect();
				await c.query("set statement_timeout = '0'"); // disabled at session scope
				await c.query('begin');
				await c.query("set local statement_timeout = '150ms'");
				const err = await caught(() => c.query('select pg_sleep(2)'));
				expect((err as PgError).code).toBe('57014');
				await c.query('rollback'); // txn aborted by the cancel; clear it
				const show = await c.query('show statement_timeout');
				expect(String((show.rows[0] as unknown[])[0])).toBe('0'); // session default untouched by SET LOCAL
				await c.end();
			}, 8000);

			test('lock_timeout aborts a blocked SELECT ... FOR UPDATE with SQLSTATE 55P03', async () => {
				const name = `ct_lock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
				const setup = await testConnect();
				const a = await testConnect();
				const b = await testConnect();
				try {
					await setup.query(`create table ${name}(id int primary key, v int)`);
					await setup.query(`insert into ${name} values (1, 1)`);
					await a.query('begin');
					await a.query(`select * from ${name} where id = 1 for update`); // A holds the row lock
					await b.query("set lock_timeout = '250ms'");
					await b.query('begin');
					const err = await caught(() => b.query(`select * from ${name} where id = 1 for update`));
					expect((err as PgError).code).toBe('55P03'); // lock_not_available
				} finally {
					await a.query('rollback').catch(() => {});
					await b.query('rollback').catch(() => {});
					await setup.query(`drop table if exists ${name}`).catch(() => {});
					await a.end();
					await b.end();
					await setup.end();
				}
			}, 12000);

			test('a query well under statement_timeout completes normally (no spurious cancel)', async () => {
				const c = await testConnect();
				await c.query("set statement_timeout = '2s'");
				const ok = await c.query('select pg_sleep(0.05) as s');
				expect(ok.rowCount).toBe(1);
				await c.end();
			}, 8000);
		});

		describe('idle_in_transaction termination (footgun: SQLSTATE 25P03 is lost)', () => {
			test(
				'an idle-in-tx kill surfaces as a catchable error (never an uncaught crash), but the original 25P03 is dropped',
				async () => {
					const c = await testConnect();
					await c.query('begin');
					await c.query("set idle_in_transaction_session_timeout = '200ms'");
					await new Promise((r) => setTimeout(r, 700)); // idle past the timeout; server sends FATAL + closes
					const err = await caught(() => c.query('select 1'));
					expect(err).toBeInstanceOf(Error); // catchable, not an unhandledRejection
					// FOOTGUN: the FATAL 'E' arrives while current===null and is swallowed; the socket
					// close drives fatal(), so we lose SQLSTATE 25P03 and get a generic close message.
					expect((err as Error).message).toMatch(/connection (is closed|terminated)/);
					expect((err as PgError).code).not.toBe('25P03');
					await c.end();
				},
				8000,
			);
		});

		describe('driver does not kill long work; cancelled work settles & leaves the connection usable', () => {
			test('a long query (pg_sleep 3s) runs to completion — no driver-side idle/keepalive cancel', async () => {
				const c = await testConnect();
				const t0 = Date.now();
				const r = await c.query('select pg_sleep(3) as s');
				expect(Date.now() - t0).toBeGreaterThanOrEqual(2500);
				expect(r.rowCount).toBe(1);
				expect(c.state).toBe('ready'); // never flipped to idle/closed mid-execution
				await c.end();
			}, 10000);

			test('after a server-cancelled query, a queued query is dispatched and returns correct results', async () => {
				const c = await testConnect();
				await c.query("set statement_timeout = '150ms'");
				const p1 = caught(() => c.query('select pg_sleep(2)')); // will be cancelled (57014)
				const p2 = c.query('select 42 as n'); // queued behind it
				expect((await p1 as PgError).code).toBe('57014');
				expect((((await p2).rows[0]) as unknown[])[0]).toBe(42); // queue not wedged
				await c.end();
			}, 8000);

			test('end() while a query is in flight settles the promise (no hung promise)', async () => {
				const c = await testConnect();
				const inflight = caught(() => c.execute('select pg_sleep(5)'));
				await c.end();
				const err = await inflight;
				expect(err).toBeInstanceOf(Error);
				expect((err as Error).message).toMatch(/ended/);
			}, 8000);
		});

		describe('stream early-break (footgun: client-side only, no CancelRequest)', () => {
			test('breaking a cheap stream leaves the connection usable (rows drained, no CancelRequest sent)', async () => {
				const c = await testConnect();
				const it = c.stream('select generate_series(1, 100000) as n');
				let first: unknown;
				for await (const row of it) {
					first = row;
					break;
				} // return() -> cancelled, socket resumed, server keeps running
				expect(Array.isArray(first)).toBe(true);
				const ok = await c.query('select 7 as n'); // queued behind the drain; resolves once the server finishes
				expect((ok.rows[0] as unknown[])[0]).toBe(7);
				await c.end();
			}, 12000);
		});

		// ----------------------------------------------------------------------------
		// Roadmap — not implemented in the current source. Precise specs for when built.
		// ----------------------------------------------------------------------------
		describe('roadmap: client-enforced query timeout', () => {
			test.todo('query(sql, params, {timeout: N}) rejects ~N ms with a timeout error and terminates/cancels the wedged query', () => {});
			test.todo('a query_timeout firing on a stream()/iterator path rejects the pending next() via streamError (no internal "callback is not a function")', () => {});
			test.todo('a normally-completed query clears the future timeout timer (no leaked timer keeping the event loop alive)', () => {});
			test.todo('a per-query timeout on pool.query aborts only that query, not siblings or a pool default', () => {});
		});

		describe('roadmap: AbortSignal integration', () => {
			test.todo('an already-aborted AbortSignal rejects query() immediately and never writes Parse/Bind', () => {});
			test.todo('aborting mid-flight triggers a CancelRequest, rejects with AbortError, and cancels server-side (57014)', () => {});
			test.todo('after an aborted query the connection drains to ready and is reusable', () => {});
		});

		describe('roadmap: out-of-band CancelRequest using backendKey', () => {
			test.todo('conn.cancel() opens a second socket and sends CancelRequest with THIS conn backendKey {pid,secret}; in-flight pg_sleep rejects 57014, conn drains to ready', () => {});
			test.todo('CancelRequest forwards this connection own pid/secret, never a stale or other connection key', () => {});
			test.todo('stream early-break sends a CancelRequest so an EXPENSIVE server-side query is actually aborted (today it runs to completion)', () => {});
		});

		describe('roadmap: config-driven timeouts (aliases / auto-applied GUCs / pool acquire)', () => {
			test.todo('connectionTimeoutMillis (node-postgres alias) is honored as the connect deadline (today only connectTimeout is read)', () => {});
			test.todo('connect_timeout connection-string param and PGCONNECT_TIMEOUT env (seconds!) are honored', () => {});
			test.todo('statement_timeout/lock_timeout/idle_in_transaction_session_timeout from config are injected on every new connection (verified via SHOW)', () => {});
			test.todo('Pool acquire timeout: a waiter at max rejects after N ms and is removed from the queue (not handed a later release)', () => {});
		});
	});

	suite.describe('cancellation', () => {
		// Cancellation against REAL PostgreSQL — proves the out-of-band CancelRequest path
		// actually stops a running query and that the connection recovers afterward.
		const { caught, describe, expect, test, testPool, testPooledConnect } = suite;

		const cell = (r: { rows: unknown[] }, i: number): unknown => (r.rows[0] as unknown[])[i];

		// A per-query timeout and the caller's signal behave the same on every driver: the wire ones arm a timer and a
		// listener per task, the stateless ones per request (stateless.ts withTimeout)
		describe('per-query timeout and signal (pool.query)', () => {
			const SLOW = 'select pg_sleep(5)';

			for (const withSignal of [false, true]) {
				test(
					`a timeout${withSignal ? ' next to a signal of the caller’s' : ''} rejects with QUERY_TIMEOUT, at once`,
					async () => {
						const pool = testPool();
						try {
							const signal = withSignal ? new AbortController().signal : undefined;
							const t0 = Date.now();
							const err = await caught(() => pool.query(SLOW, [], { timeout: 250, signal }));
							expect(err).toBeInstanceOf(Error);
							expect((err as { code?: string }).code).toBe('QUERY_TIMEOUT');
							expect((err as Error).message).toBe('query timed out after 250ms');
							expect(Date.now() - t0).toBeLessThan(3000);
							expect(cell(await pool.query('select 7'), 0)).toBe(7);
						} finally {
							await pool.end();
						}
					},
					10000,
				);
			}

			test('the caller’s abort rejects with the caller’s reason, a timeout set or not', async () => {
				const pool = testPool();
				try {
					for (const timeout of [undefined, 60000]) {
						const ac = new AbortController();
						const reason = new Error('stop');
						const p = caught(() => pool.query(SLOW, [], { timeout, signal: ac.signal }));
						setTimeout(() => ac.abort(reason), 150);
						expect(await p).toBe(reason);
					}
					expect(cell(await pool.query('select 1'), 0)).toBe(1);
				} finally {
					await pool.end();
				}
			}, 15000);

			test('a settled query leaves no timer behind and no listener on the caller’s signal', async () => {
				const TIMEOUT = 98765; // no other timer of the driver's has this delay
				const g = globalThis as unknown as {
					setTimeout: (fn: () => void, ms?: number) => unknown;
					clearTimeout: (id: unknown) => void;
				};
				const [set, clear] = [g.setTimeout, g.clearTimeout];
				const armed = new Set<unknown>();
				g.setTimeout = (fn, ms) => {
					const id = set(fn, ms);
					if (ms === TIMEOUT) armed.add(id);
					return id;
				};
				g.clearTimeout = (id) => {
					armed.delete(id);
					clear(id);
				};
				const ac = new AbortController(); // long-lived: shared by every query below
				let listeners = 0;
				const [add, remove] = [
					ac.signal.addEventListener.bind(ac.signal),
					ac.signal.removeEventListener.bind(ac.signal),
				];
				ac.signal.addEventListener = ((...a: Parameters<typeof add>) => (listeners++, add(...a))) as typeof add;
				ac.signal.removeEventListener =
					((...a: Parameters<typeof remove>) => (listeners--, remove(...a))) as typeof remove;
				const pool = testPool();
				try {
					for (let i = 0; i < 5; i++) {
						expect(cell(await pool.query('select $1::int4', [i], { timeout: TIMEOUT, signal: ac.signal }), 0)).toBe(i);
					}
					await caught(() => pool.query('select 1/0', [], { timeout: TIMEOUT, signal: ac.signal })); // and on an error
					expect(armed.size).toBe(0);
					expect(listeners).toBe(0);
				} finally {
					g.setTimeout = set;
					g.clearTimeout = clear;
					await pool.end();
				}
			});
		});

		describe('cancellation (real PostgreSQL)', () => {
			test('a per-query timeout cancels a long-running query; the connection then recovers', async () => {
				const c = await testPooledConnect();
				const t0 = Date.now();
				const err = await caught(() => c.query('select pg_sleep(5)', [], { timeout: 250 }));
				expect((err as { code?: string }).code).toBe('QUERY_TIMEOUT');
				expect(Date.now() - t0).toBeLessThan(3000); // did NOT wait the full 5s
				const ok = await c.query('select 7'); // recovered after the real server-side cancel
				expect((ok.rows[0] as unknown[])[0]).toBe(7);
				await c.end();
			}, 10000);

			test('AbortSignal cancels a long-running query', async () => {
				const c = await testPooledConnect();
				const ac = new AbortController();
				const p = caught(() => c.query('select pg_sleep(5)', [], { signal: ac.signal }));
				setTimeout(() => ac.abort(), 150);
				expect(await p).toBeInstanceOf(Error);
				const ok = await c.query('select 1'); // connection still usable
				expect((ok.rows[0] as unknown[])[0]).toBe(1);
				await c.end();
			}, 10000);

			test('a canceled query fails its transaction; in a nested transaction it rolls back only that', async () => {
				const pool = testPool({ max: 1 });
				const abortIn = (ms: number) => {
					const ac = new AbortController();
					setTimeout(() => ac.abort(new Error('stop')), ms);
					return ac.signal;
				};
				const slowInsert = 'insert into tx_abort select 1 from pg_sleep(5)';
				const committed = async () =>
					(await pool.query('select n from tx_abort order by n', [], { mode: 'object' })).rows;
				try {
					await pool.query('create table if not exists tx_abort (n int)');
					await pool.query('truncate tx_abort');
					const failed = await caught(() =>
						pool.transaction(async (tx) => {
							await tx.query('insert into tx_abort values (0)');
							expect(((await caught(() => tx.query(slowInsert, [], { signal: abortIn(100) }))) as Error).message)
								.toBe('stop');
							expect(((await caught(() => tx.query('select 1'))) as PgError).code).toBe('25P02');
						})
					);
					expect(failed).toBeInstanceOf(Error);
					expect(await committed()).toEqual([]);

					await pool.transaction(async (tx) => {
						await tx.query('insert into tx_abort values (0)');
						const nested = await caught(() =>
							tx.transaction((sp) => sp.query(slowInsert, [], { signal: abortIn(100) }))
						);
						expect((nested as Error).message).toBe('stop');
						await tx.query('insert into tx_abort values (2)');
					});
					expect(await committed()).toEqual([{ n: 0 }, { n: 2 }]);
				} finally {
					await pool.query('drop table if exists tx_abort');
					await pool.end();
				}
			}, 10000);
		});
	});

	suite.describe('concurrency-chaos', () => {
		// Domain: "concurrency-chaos".
		// Exercises Drizzle Postgres's one-query-in-flight serialization, strict FIFO ordering,
		// interleaved query+stream, pool contention/parallelism, and the settlement
		// invariant ("every terminal event settles a promise, no hang") under chaos:
		// a backend killed mid-flight, a socket destroyed by a mock server, end() races.
		//
		// ISOLATION: all writes go to CONNECTION-SCOPED `create temp table` objects or to
		// a private mock server. `public.t` is never mutated. Chaos only ever kills *our
		// own* backend (via pg_terminate_backend on our captured backendKey.pid).
		// ---------- small helpers ----------
		const { caught, describe, expect, lacks, serverPid, test, testConnect, testPool } = suite;
		const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
		const cell0 = (r: { rows: unknown[] }) => (r.rows[0] as unknown[])[0];
		const pcell0 = (r: { rows: unknown[] }) => (r.rows[0] as unknown as unknown[])[0]; // pool results are typed `never`

		// ============================================================================
		describe('single-connection serialization & strict FIFO', () => {
			test('two un-awaited queries both resolve with their own values, in order', async () => {
				const c = await testConnect();
				try {
					const order: number[] = [];
					const p1 = c.query('select 1 as a').then((r) => {
						order.push(cell0(r) as number);
						return r;
					});
					const p2 = c.query('select 2 as b').then((r) => {
						order.push(cell0(r) as number);
						return r;
					});
					const [r1, r2] = await Promise.all([p1, p2]);
					// each promise carries its own statement's result, whatever order they settle in
					expect([r1.columns, cell0(r1)]).toEqual([['a'], 1]);
					expect([r2.columns, cell0(r2)]).toEqual([['b'], 2]);
					// FIFO: first submitted settles first (one connection); separate requests settle in any order
					if (!lacks('fifo')) expect(order).toEqual([1, 2]);
				} finally {
					await c.end();
				}
			});

			test('loop of un-awaited select $1 — each result reflects its own i, completion order == submission order', async () => {
				const c = await testConnect();
				try {
					const done: number[] = [];
					const ps: Promise<void>[] = [];
					for (let i = 0; i < 10; i++) {
						ps.push(
							c.query('select $1::int as v', [i]).then((r) => {
								done.push(cell0(r) as number);
							}),
						);
					}
					await Promise.all(ps);
					expect(done).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
				} finally {
					await c.end();
				}
			});

			test('N=100 un-awaited INSERTs persist and read back in order (temp table)', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table cc_ins(id int)');
					const ps: Promise<unknown>[] = [];
					for (let i = 0; i < 100; i++) ps.push(c.execute('insert into cc_ins values ($1)', [i]));
					await Promise.all(ps);
					const cnt = await c.query('select count(*)::int from cc_ins');
					expect(cell0(cnt)).toBe(100);
					const ordered = await c.query('select id from cc_ins order by id');
					expect(ordered.rows.map((row) => (row as unknown[])[0])).toEqual([...Array(100).keys()]);
				} finally {
					await c.end();
				}
			});

			test('read-after-write: a queued SELECT observes the preceding INSERT ... RETURNING', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table cc_raw(id int, name text)');
					const ins = c.query('insert into cc_raw values ($1,$2) returning id,name', [7, 'seven'], { mode: 'object' });
					const sel = c.query('select name from cc_raw where id = 7', [], { mode: 'object' });
					const [ri, rs] = await Promise.all([ins, sel]);
					expect((ri.rows[0] as Record<string, unknown>).name).toBe('seven');
					expect((rs.rows[0] as Record<string, unknown>).name).toBe('seven'); // not a stale read
				} finally {
					await c.end();
				}
			});

			test('FIFO survives an error mid-queue: BEGIN, failing-stmt, ROLLBACK, select 1', async () => {
				const c = await testConnect();
				try {
					const begin = c.query('begin');
					const bad = caught(() => c.query('select * from cc_no_such_table_xyz'));
					const rollback = c.query('rollback');
					const final = c.query('select 1 as v');
					await begin;
					expect(await bad).toBeInstanceOf(PgError);
					await rollback; // runs AFTER the failure, clears the aborted tx
					const r = await final;
					expect(cell0(r)).toBe(1);
					expect(c.inTransaction).toBe(false);
				} finally {
					await c.end();
				}
			});

			test('CONTRACT: a concurrent second query is QUEUED (not rejected) — both settle', async () => {
				const c = await testConnect();
				try {
					const a = c.query('select pg_sleep(0.1), 1 as v');
					const b = c.query('select 2 as v'); // issued while a is in-flight: queued, not fast-failed
					const [ra, rb] = await Promise.all([a, b]);
					expect(cell0(ra)).toBe(''); // pg_sleep returns void/empty-text in col0
					expect(cell0(rb)).toBe(2);
				} finally {
					await c.end();
				}
			});
		});

		// ============================================================================
		describe('strict result-set integrity under load', () => {
			test('soak: 500 small select $1 on one connection stay complete & correct', async () => {
				const c = await testConnect();
				try {
					const ps: PromiseLike<{ rows: unknown[] }>[] = []; // pool.query() is lazy; Promise.all below runs them
					for (let i = 0; i < 500; i++) ps.push(c.query('select $1::int as v', [i]));
					const rs = await Promise.all(ps);
					for (let i = 0; i < 500; i++) {
						expect(rs[i]!.rows.length).toBe(1);
						expect(cell0(rs[i]!)).toBe(i);
					}
				} finally {
					await c.end();
				}
			}, 30000);

			test('heavy mixed-width concurrent queries: NULLs, large text, bytea, int8/numeric-as-string', async () => {
				const c = await testConnect();
				try {
					const big = 'x'.repeat(20000);
					const pText = c.query('select null::text as a, $1::text as b', [big]);
					const pWidths = c.query('select 1::int2 as a, 2::int4 as b, 3::int8 as c');
					const pInt8 = c.query('select 9223372036854775807::int8 as a');
					const pNum = c.query('select 123.456::numeric as a');
					const pBytea = c.query('select $1::bytea as a', [Buffer.from([0xde, 0xad, 0xbe, 0xef])]); // array mode -> bytea decoder yields Buffer
					const [rt, rw, ri, rn, rb] = await Promise.all([pText, pWidths, pInt8, pNum, pBytea]);

					expect((rt.rows[0] as unknown[])[0]).toBeNull();
					expect((rt.rows[0] as unknown[])[1]).toBe(big);
					expect((rw.rows[0] as unknown[])[0]).toBe(1); // int2 -> number
					expect((rw.rows[0] as unknown[])[2]).toBe(3n); // int8 -> BigInt
					expect((ri.rows[0] as unknown[])[0]).toBe(9223372036854775807n);
					expect((rn.rows[0] as unknown[])[0]).toBe('123.456');
					const cellb = (rb.rows[0] as unknown[])[0];
					expect(Buffer.isBuffer(cellb)).toBe(true);
					expect((cellb as Buffer).toString('hex')).toBe('deadbeef');
				} finally {
					await c.end();
				}
			});

			test('mixed result modes in one burst do not cross-talk', async () => {
				const c = await testConnect();
				try {
					const pArr = c.query('select 1 as a');
					const pObj = c.query('select 2 as b', [], { mode: 'object' });
					const pBuf = c.query('select 3 as c', [], { mode: 'buffer' });
					const pRaw = c.query('select 4 as d', [], { mode: 'raw' });
					const [ra, ro, rb, rr] = await Promise.all([pArr, pObj, pBuf, pRaw]);
					expect((ra.rows[0] as unknown[])[0]).toBe(1);
					expect((ro.rows[0] as Record<string, unknown>).b).toBe(2);
					expect(Buffer.isBuffer((rb.rows[0] as (Buffer | null)[])[0])).toBe(true);
					expect(Buffer.isBuffer(rr.rows[0] as Buffer)).toBe(true);
				} finally {
					await c.end();
				}
			});
		});

		// ============================================================================
		describe('interleaved query + stream on one connection', () => {
			test('a query issued while a stream is in-flight is queued behind it', async () => {
				const c = await testConnect();
				try {
					const it = c.stream<unknown[]>('select g from generate_series(1,500) g');
					const qp = c.query('select 42 as v'); // queued behind the stream task
					let count = 0;
					let last = 0;
					for await (const row of it) {
						count++;
						last = (row as unknown[])[0] as number;
					}
					expect(count).toBe(500);
					expect(last).toBe(500);
					const r = await qp;
					expect(cell0(r)).toBe(42);
				} finally {
					await c.end();
				}
			});

			test('early break mid-stream leaves the connection usable (no CancelRequest, drains server-side)', async () => {
				const c = await testConnect();
				try {
					const it = c.stream<unknown[]>('select g from generate_series(1,5000) g');
					let n = 0;
					for await (const row of it) {
						void row;
						n++;
						if (n >= 3) break;
					}
					expect(n).toBe(3);
					const r = await c.query('select 7 as v'); // next query on same conn still works
					expect(cell0(r)).toBe(7);
				} finally {
					await c.end();
				}
			});

			test('two streams back-to-back serialize; rows go to the right iterator', async () => {
				const c = await testConnect();
				try {
					const it1 = c.stream<unknown[]>('select g from generate_series(1,100) g');
					const it2 = c.stream<unknown[]>('select g from generate_series(101,200) g');
					const a: number[] = [];
					for await (const row of it1) a.push((row as unknown[])[0] as number);
					const b: number[] = [];
					for await (const row of it2) b.push((row as unknown[])[0] as number);
					expect(a.length).toBe(100);
					expect(a[0]).toBe(1);
					expect(b.length).toBe(100);
					expect(b[0]).toBe(101);
				} finally {
					await c.end();
				}
			});

			test('stream() on an already-closed connection yields a rejecting next() (no hang)', async () => {
				const c = await testConnect();
				await c.end();
				const it = c.stream<unknown[]>('select 1');
				const err = await caught(() => it.next());
				expect((err as Error).message).toMatch(/connection is closed/);
			});
		});

		// ============================================================================
		describe('pool parallelism, contention & fairness', () => {
			test('max>=4: four pg_sleep(0.3) overlap on separate backends (~0.3s, not ~1.2s)', async () => {
				const pool = testPool({ max: 4 });
				try {
					const start = Date.now();
					await Promise.all([0, 1, 2, 3].map(() => pool.query('select pg_sleep(0.3)')));
					const elapsed = Date.now() - start;
					expect(elapsed).toBeLessThan(1000); // overlapping, not serialized at 1.2s
				} finally {
					await pool.end();
				}
			}, 15000);

			test('20 concurrent pool.query on a max=4 pool all succeed with correct values', async () => {
				const pool = testPool({ max: 4 });
				try {
					const ps: PromiseLike<{ rows: unknown[] }>[] = []; // pool.query() is lazy; Promise.all below runs them
					for (let i = 0; i < 20; i++) ps.push(pool.query('select $1::int as v', [i]));
					const rs = await Promise.all(ps);
					for (let i = 0; i < 20; i++) expect(pcell0(rs[i]!)).toBe(i);
					expect(pool.size).toBeLessThanOrEqual(4);
				} finally {
					await pool.end();
				}
			}, 15000);

			test('max=3: 5 concurrent queries, excess park in waiters, all 5 resolve', async () => {
				const pool = testPool({ max: 3 });
				try {
					const ps: PromiseLike<{ rows: unknown[] }>[] = []; // pool.query() is lazy; Promise.all below runs them
					for (let i = 0; i < 5; i++) ps.push(pool.query('select $1::int as v', [i]));
					const rs = await Promise.all(ps);
					const values = rs.map((r) => pcell0(r)).sort((x, y) => (x as number) - (y as number));
					expect(values).toEqual([0, 1, 2, 3, 4]);
					expect(pool.size).toBeLessThanOrEqual(3);
				} finally {
					await pool.end();
				}
			});

			test('pool.connect() for a transaction, then release reuses the same connection (max=1)', async () => {
				const pool = testPool({ max: 1 });
				try {
					const { client, release } = await pool.connect();
					await client.query('begin');
					await client.query('create temp table cc_pool_tx(i int)');
					await client.query('insert into cc_pool_tx values (1)');
					await client.query('commit');
					release();
					const second = await pool.connect();
					expect(second.client).toBe(client); // same physical conn reused
					second.release();
				} finally {
					await pool.end();
				}
			});

			test('FOOTGUN: idle reuse is LIFO (last released is reused first), not round-robin', async () => {
				const pool = testPool({ max: 2 });
				try {
					const a = await pool.acquire();
					const b = await pool.acquire();
					pool.release(a);
					pool.release(b); // b ends up on top of the LIFO stack
					const next = await pool.acquire();
					expect(next).toBe(b); // documents LIFO: do not assume FIFO connection rotation
					pool.release(next);
				} finally {
					await pool.end();
				}
			});
		});

		// ============================================================================
		describe('CHAOS: backend killed mid-flight (settlement invariant, real cluster)', () => {
			test('THE INVARIANT: in-flight + queued all reject when our backend is killed; state=closed', async () => {
				const victim = await testConnect();
				const killer = await testConnect();
				try {
					const pid = await serverPid(victim);
					const inflight = victim.query('select pg_sleep(10)'); // slow, occupies the backend
					const q1 = victim.query('select 1'); // queued behind it
					const q2 = victim.query('select 2'); // queued behind it
					await delay(150); // let pg_sleep actually start server-side
					await killer.query('select pg_terminate_backend($1)', [pid]); // kill ONLY our own backend
					const settled = await Promise.allSettled([inflight, q1, q2]);
					expect(settled.map((s) => s.status)).toEqual(['rejected', 'rejected', 'rejected']);
					// give the socket 'close' a tick to flip state if not already
					await delay(50);
					expect(victim.state).toBe('closed');
				} finally {
					await victim.end();
					await killer.end();
				}
			}, 15000);

			test('query() on an already-closed connection rejects immediately with "connection is closed"', async () => {
				const c = await testConnect();
				await c.end();
				const err = await caught(() => c.query('select 1'));
				expect((err as Error).message).toMatch(/connection is closed/);
			});

			test('pool self-heals: a killed pooled backend is dropped and replaced', async () => {
				const pool = testPool({ max: 2 });
				const killer = await testConnect();
				try {
					const { client, release } = await pool.connect();
					const pid = await serverPid(client);
					await killer.query('select pg_terminate_backend($1)', [pid]);
					await delay(150);
					const err = await caught(() => client.query('select 1')); // dead client rejects
					expect(err).toBeInstanceOf(Error);
					release(); // release sees state===closed -> deletes the dead conn
					const r = await pool.query('select 99 as v'); // pool opens a fresh conn
					expect(pcell0(r)).toBe(99);
				} finally {
					await pool.end();
					await killer.end();
				}
			}, 15000);
		});

		// ============================================================================
		describe('end() / shutdown under concurrency (no hang, all settle)', () => {
			test('end() while a query is in flight settles the in-flight promise and resolves', async () => {
				const c = await testConnect();
				const inflight = caught(() => c.query('select pg_sleep(10)'));
				await c.end();
				expect(await inflight).toBeInstanceOf(Error);
				expect(c.state).toBe('closed');
			}, 15000);

			test('end() called twice resolves the second time immediately', async () => {
				const c = await testConnect();
				await c.end();
				await c.end(); // early return on state===closed
				expect(c.state).toBe('closed');
			});

			test('query() after end() rejects, does not hang', async () => {
				const c = await testConnect();
				await c.end();
				const err = await caught(() => c.query('select 1'));
				expect((err as Error).message).toMatch(/connection is closed/);
			});

			test('Pool.end() rejects parked waiters (no hung acquire)', async () => {
				// note: an older plan flagged this as a hang FOOTGUN, but the current
				// pool.ts (end(): `w.reject(err)`) actually settles waiters — assert that.
				const pool = testPool({ max: 1 });
				const held = await pool.acquire(); // holds the only slot
				void held;
				const waiter = caught(() => pool.acquire()); // parks in waiters
				await pool.end();
				expect(await waiter).toBeInstanceOf(Error);
			});

			test('Pool.end() then acquire() throws "pool is closed"', async () => {
				const pool = testPool({ max: 1 });
				await pool.end();
				const err = await caught(() => pool.acquire());
				expect((err as Error).message).toMatch(/pool is closed/);
			});
		});

		// ============================================================================
		describe('out-of-scope guards', () => {
			test('LISTEN/NOTIFY: NotificationResponse is silently ignored, connection stays usable', async () => {
				const listener = await testConnect();
				const notifier = await testConnect();
				try {
					const chan = 'cc_chan_' + process.pid;
					await listener.query(`listen "${chan}"`);
					await notifier.query(`notify "${chan}", 'hello'`);
					await delay(100); // any 'A' message would arrive by now and be dropped (no LISTEN/NOTIFY support)
					const r = await listener.query('select 123 as v'); // conn not wedged by the ignored notification
					expect(cell0(r)).toBe(123);
				} finally {
					await listener.end();
					await notifier.end();
				}
			});

			test('multi-statement string via extended protocol errors (no simple-query path)', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select 1; select 2'));
					expect(err).toBeInstanceOf(PgError);
				} finally {
					await c.end();
				}
			});
		});

		// ============================================================================
		describe('roadmap: cancel / timeout / abort (not implemented)', () => {
			test.todo('per-query timeout { timeout } rejects after N ms and marks the conn broken', () => {});
			test.todo('AbortSignal: an aborted signal rejects the query and stops sending it', () => {});
			test.todo('out-of-band CancelRequest via backendKey rejects with 57014 query_canceled', () => {});
			test.todo('stream cancel issues CancelRequest instead of draining the full result server-side', () => {});
			test.todo('transaction helper sugar begin(fn) auto-COMMIT/ROLLBACK under concurrency', () => {});
		});
	});

	suite.describe('connection-config', () => {
		// Domain: "connection-config" — how Connection normalizes ConnectConfig, resolves
		// PG* env vars / OS defaults, builds the startup packet, and settles connect
		// success/failure. Grounded in src/connection.ts (object-only config; no URL parser).
		// Config resolution without a server, PG* env and connecting to a server that isn't there: node/connection-config.ts.
		const { caught, describe, expect, lacks, serverPid, TARGET, test, testConnect } = suite;
		describe('startup packet & startup parameters', () => {
			test('startup is well-formed: a parameterized INSERT into a connection-scoped TEMP table works', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table cc_startup(id int, label text)');
					const ins = await c.query('insert into cc_startup(id, label) values ($1, $2)', [1, 'hello']);
					expect(ins.command).toBe('INSERT');
					const r = await c.query('select label from cc_startup where id = $1', [1]);
					expect((r.rows[0] as unknown[])[0]).toBe('hello');
				} finally {
					await c.end();
				}
			});

			test('user and database are sent as separate startup params (right role on the right db)', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select current_user, current_database()');
					const row = r.rows[0] as unknown[];
					expect(row[0]).toBe(TARGET.user);
					expect(row[1]).toBe(TARGET.database);
				} finally {
					await c.end();
				}
			});

			test('a configured applicationName appears in pg_stat_activity for this backend', async () => {
				const appName = 'cc-test-' + Math.random().toString(36).slice(2, 8);
				const c = await testConnect({ applicationName: appName });
				try {
					const pid = await serverPid(c);
					const r = await c.query('select application_name from pg_stat_activity where pid = $1', [pid]);
					expect((r.rows[0] as unknown[])[0]).toBe(appName);
				} finally {
					await c.end();
				}
			});

			test('with no applicationName, the default "drizzle-postgres" is sent and visible in pg_stat_activity', async () => {
				const c = await testConnect({ applicationName: undefined });
				try {
					const r = await c.query('select application_name from pg_stat_activity where pid = $1', [await serverPid(c)]);
					expect((r.rows[0] as unknown[])[0]).toBe('drizzle-postgres');
				} finally {
					await c.end();
				}
			});

			test('client_encoding is sent as UTF8 (SHOW client_encoding returns UTF8)', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('show client_encoding');
					expect((r.rows[0] as unknown[])[0]).toBe('UTF8');
				} finally {
					await c.end();
				}
			});

			test('serverParams.server_version is populated from ParameterStatus (no SELECT version() needed)', async () => {
				const c = await testConnect();
				try {
					expect(typeof c.serverParams.server_version).toBe('string');
					expect(c.serverParams.server_version).toMatch(/^\d+/); // semver-ish prefix, don't pin exact
				} finally {
					await c.end();
				}
			});

			test('backendKey.pid/.secret are populated from BackendKeyData without an extra query', async () => {
				const c = await testConnect();
				try {
					expect(c.backendKey).not.toBeNull();
					expect(typeof c.backendKey!.pid).toBe('number');
					expect(typeof c.backendKey!.secret).toBe('number');
				} finally {
					await c.end();
				}
			});

			test('serverParams accumulates other startup ParameterStatus keys (e.g. server_encoding/DateStyle)', async () => {
				const c = await testConnect();
				try {
					const keys = Object.keys(c.serverParams);
					expect(keys.length).toBeGreaterThan(1);
					// these are stable across PG14–17 (values are server-config-dependent — don't pin)
					expect(keys).toContain('server_encoding');
					expect(keys).toContain('client_encoding');
				} finally {
					await c.end();
				}
			});
		});

		describe('connect lifecycle: settles, never hangs', () => {
			test('connect() resolves on success and is awaitable', async () => {
				const c = await testConnect();
				try {
					expect(c.state).toBe('ready');
				} finally {
					await c.end();
				}
			});

			test('a non-existent database rejects with PgError SQLSTATE 3D000', async () => {
				const err = await caught(() => testConnect({ database: 'cc_nope_' + Math.random().toString(36).slice(2, 8) }));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('3D000');
			});

			test('a bad password rejects with PgError SQLSTATE 28P01/28000 during auth (no hang)', async () => {
				// md5user over MD5 on the test cluster, where the driver's own user may need no password
				const user = lacks('fixture-roles') ? TARGET.user : 'md5user';
				const err = await caught(() => testConnect({ user, password: 'definitely-wrong', database: TARGET.database }));
				expect(err).toBeInstanceOf(PgError);
				expect(['28P01', '28000']).toContain(String((err as PgError).code));
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6713
		// { trace } — run the query through an async wrapper so a rejection carries the awaiting caller's frames
		// (the raw reject comes from onData with no caller in its stack). See stack-explore.ts for the mechanism.
		describe('{ trace }: async wrapper surfaces the caller in the error stack', () => {
			// `execute`: awaiting a lazy `query()` links through its `then`, which drops the caller (see `trace`)
			async function appQuery(c: Connection) {
				return await c.execute('select bad syntax here', [], { trace: true }); // caller AWAITS -> gets linked
			}
			async function appQueryNoTrace(c: Connection) {
				return await c.execute('select bad syntax here');
			}

			test('trace: true -> awaiting caller in the stack; PgError + code preserved; internal cause kept', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => appQuery(c));
					expect(err).toBeInstanceOf(PgError); // prototype preserved through the retrace copy
					expect((err as PgError).code).toBe('42601');
					expect((err as Error).stack).toContain('appQuery'); // the caller is recovered
					expect((err as Error).stack).toContain('--- driver internals ---'); // where it raised, as a tail
				} finally {
					await c.end();
				}
			});

			test('trace: false (default) -> internal stack only, caller absent', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => appQueryNoTrace(c));
					expect((err as PgError).code).toBe('42601');
					expect((err as Error).stack).not.toContain('appQueryNoTrace');
				} finally {
					await c.end();
				}
			});

			test('trace: true on a successful query is transparent (returns rows, no wrapping visible)', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select 1 as n', [], { mode: 'object', trace: true });
					expect((r.rows[0] as { n: number }).n).toBe(1);
				} finally {
					await c.end();
				}
			});
		});

		describe('startup parameters: options + per-session timeouts (R4)', () => {
			const show = async (c: Connection, guc: string) =>
				((await c.query(`show ${guc}`, [], { mode: 'object' })).rows[0] as Record<string, string>)[guc];

			test('options / statementTimeout / idleInTransactionSessionTimeout reach the startup packet; RESET ALL restores them', async () => {
				const c = await testConnect({
					options: '-c search_path=r4test',
					statementTimeout: 4500,
					idleInTransactionSessionTimeout: 6000,
				});
				try {
					expect(await show(c, 'search_path')).toBe('r4test');
					expect(await show(c, 'statement_timeout')).toBe('4500ms');
					expect(await show(c, 'idle_in_transaction_session_timeout')).toBe('6s');
					// the fail-safe property: RESET ALL returns to STARTUP-PACKET values, not server defaults
					await c.query('set statement_timeout = 0');
					await c.query('reset all');
					expect(await show(c, 'statement_timeout')).toBe('4500ms');
					expect(await show(c, 'search_path')).toBe('r4test');
				} finally {
					await c.end();
				}
			});

			test('a NUL byte in a startup parameter throws before any bytes reach the wire', async () => {
				const err = await caught(() => testConnect({ options: '-c search_path=a\0b' }));
				expect((err as Error).message).toMatch(/startup parameter options contains NUL/);
			});
		});
	});

	suite.describe('copy', () => {
		// COPY FROM STDIN: copyFrom (raw source, simple protocol, solo gating) and copyMany
		// (binary/text row encoding). Requires `bun run test:setup`.
		const { TEST_TIMEOUT, caught, describe, expect, test, testConnect, testPool, withConn, withPooledConn } = suite;

		const K = `cp_${process.pid}`;
		const COLS = { id: 'int8', name: 'text', qty: 'int4', price: 'float8', ok: 'bool', at: 'timestamptz' } as const;
		const DDL = (t: string) =>
			`create temp table ${t}(id int8, name text, qty int4, price float8, ok bool, at timestamptz)`;
		const mkRow = (i: number): unknown[] => [
			i + 1,
			`n_${i}\ttab "q" \\s`,
			i % 100,
			i + 0.25,
			i % 2 === 0,
			new Date(Date.UTC(2026, 0, 1) + i * 1000),
		];

		describe('copyFrom (raw source)', () => {
			test('text chunks with boundaries mid-row; resolves with COPY row count', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_raw(a int4, b text)`);
					const payload = '1\tone\n2\ttwo\n3\tthree\n';
					const chunks = [payload.slice(0, 5), payload.slice(5, 11), payload.slice(11)]; // split mid-row on purpose
					const r = await c.copyFrom(`copy ${K}_raw from stdin`, chunks);
					expect(r.command).toBe('COPY');
					expect(r.rowCount).toBe(3);
					const got = await c.query(`select a, b from ${K}_raw order by a`);
					expect(got.rows).toEqual([[1, 'one'], [2, 'two'], [3, 'three']] as never);
				});
			}, TEST_TIMEOUT);

			test('async generator source (backpressure-friendly) works', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_gen(a int4)`);
					async function* gen(): AsyncGenerator<string> {
						for (let i = 0; i < 100; i++) {
							if (i % 25 === 0) await new Promise((r) => setTimeout(r, 1));
							yield `${i}\n`;
						}
					}
					const r = await c.copyFrom(`copy ${K}_gen from stdin`, gen());
					expect(r.rowCount).toBe(100);
				});
			}, TEST_TIMEOUT);

			test('bad payload: server error rejects, connection stays usable (simple-protocol recovery)', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_bad(a int4)`);
					const e = (await caught(() => c.copyFrom(`copy ${K}_bad from stdin`, ['not-a-number\n']))) as PgError;
					expect(e.code).toBe('22P02');
					const ok = await c.query('select 41 + 1');
					expect((ok.rows[0] as unknown[])[0]).toBe(42);
				});
			}, TEST_TIMEOUT);

			test('source throwing mid-copy sends CopyFail; rejection carries the reason; connection survives', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_thr(a int4)`);
					function* boom(): Generator<string> {
						yield '1\n';
						throw new Error('upstream exploded');
					}
					const e = (await caught(() => c.copyFrom(`copy ${K}_thr from stdin`, boom()))) as PgError;
					expect(e.code).toBe('57014'); // query_canceled: "COPY from stdin failed: …"
					expect(String(e.message)).toContain('upstream exploded');
					const n = await c.query(`select count(*)::int4 from ${K}_thr`);
					expect((n.rows[0] as unknown[])[0]).toBe(0); // all-or-nothing
				});
			}, TEST_TIMEOUT);

			test('COPY runs SOLO: pipelined queries around it stay correct and ordered', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_solo(a int4)`);
					const before = c.query('select 1 as v');
					const copy = c.copyFrom(`copy ${K}_solo from stdin`, ['10\n20\n']);
					const after = c.query(`select count(*)::int4 from ${K}_solo`);
					const [b, cp, a] = await Promise.all([before, copy, after]);
					expect((b.rows[0] as unknown[])[0]).toBe(1);
					expect(cp.rowCount).toBe(2);
					expect((a.rows[0] as unknown[])[0]).toBe(2); // dispatched only after the copy finished
				});
			}, TEST_TIMEOUT);

			test("plain query('COPY … FROM STDIN') without a source still fails fast and cleanly", async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_plain(a int4)`);
					const e = (await caught(() => c.query(`copy ${K}_plain from stdin`))) as PgError;
					expect(e.code).toBe('57014');
					const ok = await c.query('select 7 as v');
					expect((ok.rows[0] as unknown[])[0]).toBe(7);
				});
			}, TEST_TIMEOUT);
		});

		describe('copyFrom past the socket write buffer', () => {
			test('32 MB in 1 MB chunks: every byte arrives', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_big(i int4, t text)`);
					const chunks = Array.from({ length: 32 }, (_, i) => `${i}\t${'x'.repeat((1 << 20) - 8)}\n`);
					const r = await c.copyFrom(`copy ${K}_big from stdin`, chunks);
					expect(r.rowCount).toBe(32);
					expect((await c.query(`select count(*)::int4, sum(length(t))::int8 from ${K}_big`)).rows).toEqual(
						[[32, BigInt(32 * ((1 << 20) - 8))]] as never,
					);
				});
			}, 60000);
		});

		describe('copyFrom chunk types', () => {
			test('Uint8Array chunks (not Buffers) and an empty chunk copy as their bytes', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_u8(a int4, b text)`);
					const enc = new TextEncoder();
					const bytes = enc.encode('1\tone\n2\ttwé\n');
					// a view into a larger buffer: its byteOffset must be honored
					const backing = new Uint8Array(bytes.length + 8);
					backing.set(bytes, 4);
					const r = await c.copyFrom(`copy ${K}_u8 from stdin`, [
						backing.subarray(4, 4 + 6),
						new Uint8Array(0),
						backing.subarray(4 + 6, 4 + bytes.length),
					]);
					expect(r.rowCount).toBe(2);
					expect((await c.query(`select a, b from ${K}_u8 order by a`)).rows).toEqual(
						[[1, 'one'], [2, 'twé']] as never,
					);
				});
			}, TEST_TIMEOUT);
		});

		describe('copyFrom abort with a stalled source', () => {
			test('aborting ends the COPY at once, and the same connection serves the next query', async () => {
				await withPooledConn(async (c) => {
					await c.query(`create temp table ${K}_stall(a int4)`);
					async function* stalled(): AsyncGenerator<string> {
						yield '1\n';
						await new Promise(() => {});
					}
					const ac = new AbortController();
					const p = caught(() => c.copyFrom(`copy ${K}_stall from stdin`, stalled(), { signal: ac.signal }));
					await new Promise((r) => setTimeout(r, 100));
					const t0 = Date.now();
					ac.abort();
					await p;
					const r = await c.query(`select count(*)::int from ${K}_stall`);
					expect(Date.now() - t0).toBeLessThan(1000);
					expect(r.rows).toEqual([[0]] as never);
				});
			}, 10000);
		});

		describe('copyMany', () => {
			test('binary format roundtrips identically to per-row binary-param inserts', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_bin`));
					const rows = Array.from({ length: 1000 }, (_, i) => mkRow(i));
					const r = await c.copyMany(`${K}_bin`, COLS, rows);
					expect(r.rowCount).toBe(1000);
					await c.bulkInsert(`${K}_bin`, COLS, rows.slice(0, 100)); // binary array params as the reference encoding
					const chk = await c.query(
						`select count(*)::int4, count(distinct (id,name,qty,price,ok,at))::int4 from ${K}_bin`,
					);
					expect((chk.rows[0] as unknown[])[0]).toBe(1100);
					expect((chk.rows[0] as unknown[])[1]).toBe(1000); // the re-inserted 100 matched byte-for-byte
				});
			}, TEST_TIMEOUT);

			test('forced text format stores the same values as binary', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_txt`));
					const rows = Array.from({ length: 200 }, (_, i) => mkRow(i));
					await c.copyMany(`${K}_txt`, COLS, rows, { format: 'text' });
					await c.copyMany(`${K}_txt`, COLS, rows); // binary
					const chk = await c.query(
						`select count(*)::int4, count(distinct (id,name,qty,price,ok,at))::int4 from ${K}_txt`,
					);
					expect((chk.rows[0] as unknown[])[0]).toBe(400);
					expect((chk.rows[0] as unknown[])[1]).toBe(200);
				});
			}, TEST_TIMEOUT);

			test('numeric column auto-selects text format; NULLs and records work', async () => {
				await withConn(async (c) => {
					await c.query(`create temp table ${K}_num(id int4, amount numeric, note text)`);
					const r = await c.copyMany(`${K}_num`, { id: 'int4', amount: 'numeric', note: 'text' }, [
						{ id: 1, amount: '12345678901234567890.42', note: null },
						{ id: 2, amount: null, note: 'n' },
					]);
					expect(r.rowCount).toBe(2);
					const got = await c.query(`select amount::text, note from ${K}_num order by id`);
					expect((got.rows[0] as unknown[])[0]).toBe('12345678901234567890.42');
					expect((got.rows[0] as unknown[])[1]).toBeNull();
					expect((got.rows[1] as unknown[])[0]).toBeNull();
				});
			}, TEST_TIMEOUT);

			test('binary mismatch rejects client-side with row/column named', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_mis`));
					const rows = [mkRow(0), [2, 'ok', 'NaN-qty' as never, 1.5, true, new Date()]];
					const e = (await caught(() => c.copyMany(`${K}_mis`, COLS, rows))) as Error;
					expect(String(e.message)).toMatch(/row 1, column "qty"/);
					const n = await c.query(`select count(*)::int4 from ${K}_mis`);
					expect((n.rows[0] as unknown[])[0]).toBe(0);
				});
			}, TEST_TIMEOUT);

			test('chunked COPY, atomic default: a bad chunk rolls back ALL chunks', async () => {
				await withConn(async (c) => {
					await c.query(
						`create temp table ${K}_ck(id int8 primary key, name text, qty int4, price float8, ok bool, at timestamptz)`,
					);
					const rows = Array.from({ length: 250 }, (_, i) => mkRow(i));
					rows[205] = mkRow(3); // duplicate PK in the 3rd COPY chunk
					const e = (await caught(() => c.copyMany(`${K}_ck`, COLS, rows, { chunk: 100 }))) as PgError;
					expect(e.code).toBe('23505');
					const n = await c.query(`select count(*)::int4 from ${K}_ck`);
					expect((n.rows[0] as unknown[])[0]).toBe(0); // wrapping transaction rolled chunks 1+2 back
					const ok = await c.copyMany(`${K}_ck`, COLS, rows.slice(0, 150), { chunk: 100 }); // connection + path still healthy
					expect(ok.rowCount).toBe(150);
				});
			}, TEST_TIMEOUT);

			test('chunked COPY, atomic:false (WAL-friendly): prior chunks stay, error carries insertedRows', async () => {
				await withConn(async (c) => {
					await c.query(
						`create temp table ${K}_wf(id int8 primary key, name text, qty int4, price float8, ok bool, at timestamptz)`,
					);
					const rows = Array.from({ length: 250 }, (_, i) => mkRow(i));
					rows[205] = mkRow(3);
					const e = (await caught(() => c.copyMany(`${K}_wf`, COLS, rows, { chunk: 100, atomic: false }))) as
						& PgError
						& {
							insertedRows?: number;
						};
					expect(e.code).toBe('23505');
					expect(e.insertedRows).toBe(200);
					const n = await c.query(`select count(*)::int4 from ${K}_wf`);
					expect((n.rows[0] as unknown[])[0]).toBe(200);
				});
			}, TEST_TIMEOUT);

			test('chunked COPY, atomic:false that succeeds: every chunk commits, the result counts them all', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_wok`));
					const chunks: number[] = [];
					const r = await c.copyMany(`${K}_wok`, COLS, Array.from({ length: 250 }, (_, i) => mkRow(i)), {
						chunk: 100,
						atomic: false,
						onProgress: (p) => chunks.push(p.chunk),
					});
					expect(r.command).toBe('COPY');
					expect(r.rowCount).toBe(250);
					expect(chunks).toEqual([1, 2, 3]);
					expect(c.inTransaction).toBe(false);
					expect((await c.query(`select count(*)::int4 from ${K}_wok`)).rows).toEqual([[250]] as never);
				});
			}, TEST_TIMEOUT);

			test('atomic:false inside an open transaction rejects: its chunks could not commit on their own', async () => {
				await withConn(async (c) => {
					await c.query(DDL(`${K}_wtx`));
					const e = await caught(() =>
						c.begin((tx) =>
							tx.copyMany(`${K}_wtx`, COLS, Array.from({ length: 30 }, (_, i) => mkRow(i)), {
								chunk: 10,
								// @ts-expect-error - a transaction's connection takes no `atomic: false`: the runtime check
								atomic: false,
							})
						)
					);
					expect(String((e as Error).message)).toContain('atomic:false inside an open transaction');
					expect((await c.query(`select count(*)::int4 from ${K}_wtx`)).rows).toEqual([[0]] as never);
				});
			}, TEST_TIMEOUT);

			test('empty rows is a COPY 0 no-op; pool.copyMany works', async () => {
				const pool = testPool({ max: 2 });
				try {
					await pool.execute(
						`create table ${K}_p(id int8, name text, qty int4, price float8, ok bool, at timestamptz)`,
					);
					const empty = await pool.copyMany(`${K}_p`, COLS, []);
					expect(empty.rowCount).toBe(0);
					const r = await pool.copyMany(`${K}_p`, COLS, Array.from({ length: 50 }, (_, i) => mkRow(i)));
					expect(r.rowCount).toBe(50);
				} finally {
					await pool.execute(`drop table if exists ${K}_p`);
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});

		describe('copyTo — COPY … TO STDOUT raw byte relay', () => {
			test('pool.copyTo checks a connection out for the COPY and releases it after', async () => {
				const pool = testPool({ max: 1 });
				try {
					const it = pool.copyTo('copy (select g from generate_series(1, 3) g) to stdout');
					const parts: Uint8Array[] = [];
					for await (const chunk of it) parts.push(chunk);
					expect(Buffer.concat(parts.map((p) => Buffer.from(p))).toString('utf8')).toBe('1\n2\n3\n');
					expect(await it.result).toEqual({ command: 'COPY', rowCount: 3 });
					expect((await pool.execute('select 7::int4 as x', [], { mode: 'object' })).rows[0]).toEqual({ x: 7 });
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('text copy: chunks concat to the exact payload; result carries the COPY tag', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table cto_t(a int4, b text)');
					await c.query(`insert into cto_t select g, 'v' || g from generate_series(1, 1000) g`);
					const it = c.copyTo('copy cto_t to stdout');
					const parts: Uint8Array[] = [];
					for await (const chunk of it) parts.push(chunk);
					const text = Buffer.concat(parts.map((p) => Buffer.from(p))).toString('utf8');
					const lines = text.split('\n').filter((l) => l.length);
					expect(lines.length).toBe(1000);
					expect(lines[0]).toBe('1\tv1');
					expect(lines[999]).toBe('1000\tv1000');
					expect(await it.result).toEqual({ command: 'COPY', rowCount: 1000 });
					expect((await c.query('select 7::int4 as x', [], { mode: 'object' })).rows[0]).toEqual({ x: 7 }); // connection reusable
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test(
				'direct pipe: source.copyTo (FORMAT binary) feeds target.copyFrom — zero decode, content-equal',
				async () => {
					const src = await testConnect();
					const dst = await testConnect();
					try {
						await src.query('create table cto_src(a int4, b text, c numeric)');
						await src.query(`insert into cto_src select g, md5(g::text), g * 1.5 from generate_series(1, 2000) g`);
						await dst.query('create table cto_dst(a int4, b text, c numeric)');
						const r = await dst.copyFrom(
							'copy cto_dst from stdin (format binary)',
							src.copyTo('copy cto_src to stdout (format binary)'),
						);
						expect(r.rowCount).toBe(2000);
						const [check] = (await dst.query(
							"select count(*)::int4 as n, sum(a)::int4 as s, md5(string_agg(b, '' order by a)) as h from cto_dst",
							[],
							{ mode: 'object' },
						)).rows;
						const [orig] = (await src.query(
							"select count(*)::int4 as n, sum(a)::int4 as s, md5(string_agg(b, '' order by a)) as h from cto_src",
							[],
							{ mode: 'object' },
						)).rows;
						expect(check).toEqual(orig);
					} finally {
						await src.query('drop table if exists cto_src').catch(() => {});
						await dst.query('drop table if exists cto_dst').catch(() => {});
						await src.end();
						await dst.end();
					}
				},
				TEST_TIMEOUT,
			);

			test('mid-copy server error rejects the iterator (and .result) with the PgError', async () => {
				const c = await testConnect();
				try {
					const it = c.copyTo('copy (select 1 / (g - 900) from generate_series(1, 1000) g) to stdout');
					let err: Error | null = null;
					try {
						for await (const _ of it) void _;
					} catch (e) {
						err = e as Error;
					}
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('22012'); // division by zero, mid-stream
					await expect(it.result).rejects.toThrow();
					expect((await c.query('select 1::int4 as x')).rows.length).toBe(1); // connection survives
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test('break cancels the copy, and the connection serves the next query', async () => {
				const c = await testConnect();
				try {
					const it = c.copyTo('copy (select g, repeat(md5(g::text), 10) from generate_series(1, 20000) g) to stdout');
					let first: Uint8Array | null = null;
					for await (const chunk of it) {
						first = chunk;
						break;
					}
					expect(first).not.toBeNull();
					expect((await c.query('select 42::int4 as x', [], { mode: 'object' })).rows[0]).toEqual({ x: 42 });
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test('inside a transaction, break leaves the transaction usable and COMMIT commits', async () => {
				const c = await testConnect();
				try {
					await c.query('begin');
					for await (const _ of c.copyTo('copy (select g from generate_series(1, 20000) g) to stdout')) break;
					expect((await c.query('commit')).command).toBe('COMMIT');
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('cursor', () => {
		// cursor(): lazy server-side cursors on Pool + Connection with abandonment guards.
		const { caught, TEST_TIMEOUT, describe, expect, test, testPool, withConn } = suite;

		const K = `cur_${process.pid}`;

		describe('cursor()', () => {
			test('pool.cursor: sync creation, lazy open, batches, params, auto-close on exhaustion', async () => {
				const pool = testPool({ max: 2 });
				try {
					const cur = pool.cursor({
						sql: 'select g as id from generate_series(1, $1::int4) g',
						params: [25],
						fetchSize: 10,
					});
					expect(pool.size).toBe(0); // nothing acquired yet — creation is lazy
					const b1 = await cur.next();
					expect(b1!.length).toBe(10);
					expect(b1![0]).toEqual({ id: 1 });
					const b2 = await cur.next();
					expect(b2![9]).toEqual({ id: 20 });
					const b3 = await cur.next(); // 5 rows < fetchSize -> final batch, auto-closes
					expect(b3!.length).toBe(5);
					expect(await cur.next()).toBeNull();
					expect(await cur.next()).toBeNull(); // idempotent
					expect(pool.idleCount).toBe(1); // connection went back to the pool
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('for-await iterates ROWS; break closes and releases; batches() iterates batches', async () => {
				const pool = testPool({ max: 1 });
				try {
					const cur = pool.cursor({ sql: 'select g from generate_series(1, 100) g', fetchSize: 10 });
					let rows = 0;
					for await (const row of cur) {
						expect(row).toEqual({ g: rows + 1 });
						if (++rows === 25) break; // mid-batch break -> generator finally -> close()
					}
					expect(rows).toBe(25);
					expect(pool.idleCount).toBe(1); // released despite early break
					const bcur = pool.cursor({ sql: 'select g from generate_series(1, 30) g', fetchSize: 10 });
					let batches = 0;
					for await (const batch of bcur.batches()) {
						expect(batch.length).toBe(10);
						batches++;
					}
					expect(batches).toBe(3);
					const r = await pool.execute('select 1'); // pool still healthy
					expect(r.rowCount).toBe(1);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('close() early is idempotent; connection reusable afterwards', async () => {
				await withConn(async (c) => {
					const cur = c.cursor({ sql: 'select g from generate_series(1, 1000) g', fetchSize: 10 });
					await cur.next();
					await cur.close();
					await cur.close();
					expect(await cur.next()).toBeNull();
					const r = await c.query('select 42 as v'); // tx committed, connection fine
					expect((r.rows[0] as unknown[])[0]).toBe(42);
				});
			}, TEST_TIMEOUT);

			test('idleTimeoutMs: abandoned cursor rolls back; connection SURVIVES and returns to the pool', async () => {
				const pool = testPool({ max: 1 });
				try {
					const cur = pool.cursor({
						sql: 'select g from generate_series(1, 100) g',
						fetchSize: 10,
						idleTimeoutMs: 150,
					});
					await cur.next();
					await new Promise((resolve) => setTimeout(resolve, 500)); // consumer hangs holding the batch
					const e = await cur.next().then(() => null, (err: Error) => err);
					expect(String(e?.message)).toMatch(/idle/i);
					// non-destructive abort: the SAME pooled connection is healthy and reusable
					const r = await pool.execute('select 7 as v', [], { mode: 'array' });
					expect((r.rows[0] as unknown as unknown[])[0]).toBe(7);
					expect(pool.size).toBe(1); // never had to open a second connection
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('maxDurationMs: slow drain hits the ceiling', async () => {
				const pool = testPool({ max: 1 });
				try {
					const cur = pool.cursor({
						sql: 'select g from generate_series(1, 50) g',
						fetchSize: 10,
						maxDurationMs: 200,
						idleTimeoutMs: 0,
					});
					const err = await (async () => {
						try {
							for await (const _b of cur) {
								void _b;
								await new Promise((resolve) => setTimeout(resolve, 120));
							}
							return null;
						} catch (e) {
							return e as Error;
						}
					})();
					expect(String(err?.message)).toMatch(/maxDurationMs/);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('all(): drains into one exact-size array; remainder mid-iteration; [] when exhausted', async () => {
				const pool = testPool({ max: 1 });
				try {
					const rows = await pool.cursor({ sql: 'select g as id from generate_series(1, 12345) g', fetchSize: 1000 })
						.all();
					expect(rows.length).toBe(12345);
					expect(rows[0]).toEqual({ id: 1 });
					expect(rows[12344]).toEqual({ id: 12345 });
					expect(pool.idleCount).toBe(1); // auto-closed, lease released
					const cur = pool.cursor({ sql: 'select g from generate_series(1, 100) g', fetchSize: 30 });
					const first = await cur.next();
					expect(first!.length).toBe(30);
					const rest = await cur.all(); // remaining rows only
					expect(rest.length).toBe(70);
					expect(rest[0]).toEqual({ g: 31 });
					expect(await cur.all()).toEqual([]); // exhausted
					const drained = await pool.cursor({ sql: 'select g from generate_series(1, 5) g' }).drain(); // alias
					expect(drained.length).toBe(5);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('shape option decodes through the cursor', async () => {
				await withConn(async (c) => {
					const cur = c.cursor({
						sql: `select g::int8 as id, '(1.5,2.5)'::point as loc from generate_series(1, 3) g`,
						fetchSize: 2,
						shape: { id: 'bigint:number', loc: 'point:xy' },
					});
					const b1 = await cur.next();
					expect(b1![0]).toEqual({ id: 1, loc: { x: 1.5, y: 2.5 } });
					await cur.close();
				});
			}, TEST_TIMEOUT);

			test(`errors in the cursor SQL surface on first next() and release the lease`, async () => {
				const pool = testPool({ max: 1 });
				try {
					const cur = pool.cursor({ sql: `select * from ${K}_nope` });
					const e = await cur.next().then(() => null, (err: Error) => err);
					expect(String(e?.message)).toMatch(/does not exist/);
					expect(await pool.execute('select 1').then(() => true)).toBe(true); // released + reusable
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});

		describe('cursor() inside a transaction', () => {
			// it runs in a savepoint: never commits or rolls back the caller's transaction
			const count = async (c: Connection, t: string) =>
				(await c.query(`select count(*)::int4 from ${t}`, [], { mode: 'array' })).rows[0]![0];

			test(
				'closing it does not commit the transaction: a later failure still rolls back what came before',
				async () => {
					await withConn(async (c) => {
						const t = `${K}_txc`;
						await c.execute(`create temp table ${t} (x int4)`);
						const e = await caught(() =>
							c.transaction(async (tx) => {
								await tx.execute(`insert into ${t} values (1)`);
								const rows = await tx.cursor({ sql: 'select g from generate_series(1, 25) g', fetchSize: 10 }).all();
								expect(rows.length).toBe(25);
								expect(tx.inTransaction).toBe(true);
								throw new Error('roll it back');
							})
						);
						expect((e as Error).message).toBe('roll it back');
						expect(await count(c, t)).toBe(0);
					});
				},
				TEST_TIMEOUT,
			);

			test('a failed cursor rolls back to its savepoint: the transaction goes on and commits', async () => {
				await withConn(async (c) => {
					const t = `${K}_txf`;
					await c.execute(`create temp table ${t} (x int4)`);
					await c.transaction(async (tx) => {
						await tx.execute(`insert into ${t} values (1)`);
						const e = await caught(() => tx.cursor({ sql: 'select 1/0' }).next());
						expect(String((e as Error).message)).toMatch(/division by zero/);
						await tx.execute(`insert into ${t} values (2)`);
					});
					expect(await count(c, t)).toBe(2);
				});
			}, TEST_TIMEOUT);

			test('closed early, it leaves the transaction open; fullScan puts back its planner setting', async () => {
				await withConn(async (c) => {
					await c.transaction(async (tx) => {
						const before = (await tx.query(`show cursor_tuple_fraction`, [], { mode: 'array' })).rows[0]![0];
						const cur = tx.cursor({ sql: 'select g from generate_series(1, 100) g', fetchSize: 10, fullScan: true });
						await cur.next();
						expect((await tx.query(`show cursor_tuple_fraction`, [], { mode: 'array' })).rows[0]![0]).toBe('1');
						await cur.close();
						expect(tx.inTransaction).toBe(true);
						expect((await tx.query(`show cursor_tuple_fraction`, [], { mode: 'array' })).rows[0]![0]).toBe(before);
					});
				});
			}, TEST_TIMEOUT);

			test('an abandoned cursor rolls back to its savepoint, not the transaction', async () => {
				await withConn(async (c) => {
					const t = `${K}_txi`;
					await c.execute(`create temp table ${t} (x int4)`);
					await c.transaction(async (tx) => {
						await tx.execute(`insert into ${t} values (1)`);
						const cur = tx.cursor({ sql: 'select g from generate_series(1, 100) g', fetchSize: 10, idleTimeoutMs: 50 });
						await cur.next();
						await new Promise((r) => setTimeout(r, 200));
						const e = await caught(() => cur.next());
						expect(String((e as Error).message)).toMatch(/idle/);
						expect(tx.inTransaction).toBe(true);
					});
					expect(await count(c, t)).toBe(1);
				});
			}, TEST_TIMEOUT);

			test('a snapshot cursor rejects: a snapshot needs a fresh transaction', async () => {
				await withConn(async (c) => {
					await c.transaction(async (tx) => {
						// @ts-expect-error - a transaction's connection takes no `snapshot`: the runtime check, for an untyped caller
						const e = await caught(() => tx.cursor({ sql: 'select 1', snapshot: 'x-y-z' }).next());
						expect(String((e as Error).message)).toMatch(/fresh transaction/);
						expect(await tx.execute('select 1').then(() => true)).toBe(true);
					});
				});
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('datestyle', () => {
		// DateStyle against a live server: the driver sends DateStyle=ISO (and IntervalStyle=postgres) at startup,
		// so a database or role default can't change how dates print; a session that changes it anyway (SET,
		// SET LOCAL, -c datestyle in options) gets a clear error for text date columns instead of Invalid Date.
		// The decoders themselves: test/unit/datestyle.test.ts. Neon HTTP: test/integration/neon-http.test.ts.
		const { afterAll, beforeAll, describe, expect, lacks, test, testConnect, withConn } = suite;

		const NOT_ISO = /cannot decode ".+" as a date or timestamp: it is not ISO text/;
		const TS = "select '2024-02-03 12:34:56.789+00'::timestamptz as v";
		const iso = (r: { rows: unknown[] }) => ((r.rows[0] as unknown[])[0] as Date).toISOString();
		const show = async (c: { query(sql: string): PromiseLike<{ rows: unknown[] }> }, name: string) =>
			(((await c.query(`show ${name}`)).rows[0]) as string[])[0];

		describe('DateStyle', () => {
			test('a connection starts with DateStyle ISO and IntervalStyle postgres', async () => {
				await withConn(async (c) => {
					expect(c.serverParams.DateStyle).toMatch(/^ISO, /);
					expect(c.serverParams.IntervalStyle).toBe('postgres');
					expect(iso(await c.query(TS))).toBe('2024-02-03T12:34:56.789Z');
					// 'client': set by this connection's startup, not a server or database default
					if (lacks('startup-params')) return;
					const r = await c.query(
						"select name, source from pg_settings where name in ('DateStyle', 'IntervalStyle') order by name",
					);
					expect(r.rows).toEqual([['DateStyle', 'client'], ['IntervalStyle', 'client']]);
				});
			});

			test('SET datestyle: date columns fail with a clear error, the connection stays usable, RESET restores', async () => {
				await withConn(async (c) => {
					await c.query("set time zone 'UTC'");
					await c.query("set datestyle = 'German'");
					expect(c.serverParams.DateStyle).toBe('German, DMY');
					await expect(c.execute(TS)).rejects.toThrow('cannot decode "03.02.2024 12:34:56.789 UTC"');
					await expect(c.execute("select '2024-02-03'::date as v", [], { mode: 'object' })).rejects.toThrow(NOT_ISO);
					await expect(c.execute("select array['2024-02-03 12:00'::timestamp] as v")).rejects.toThrow(NOT_ISO);
					expect((await c.query("select 1 as n, '2024-02-03'::date::text as d")).rows).toEqual([[1, '03.02.2024']]);
					await c.query('reset datestyle');
					expect(c.serverParams.DateStyle).toMatch(/^ISO, /);
					expect(iso(await c.query(TS))).toBe('2024-02-03T12:34:56.789Z');
				});
			});

			test('pipelined queries decode in the style that was set before them', async () => {
				await withConn(async (c) => {
					const [before, , during, , after] = await Promise.allSettled([
						c.query(TS),
						c.query("set datestyle = 'SQL, DMY'"),
						c.query(TS),
						c.query('reset datestyle'),
						c.query(TS),
					]);
					expect(before.status === 'fulfilled' && iso(before.value)).toBe('2024-02-03T12:34:56.789Z');
					expect(during.status === 'rejected' && String(during.reason)).toMatch(NOT_ISO);
					expect(after.status === 'fulfilled' && iso(after.value)).toBe('2024-02-03T12:34:56.789Z');
				});
			});

			test('SET LOCAL lasts until the transaction ends', async () => {
				await withConn(async (c) => {
					await c.transaction(async (tx) => {
						await tx.query("set local datestyle = 'Postgres'");
						await expect(tx.execute(TS)).rejects.toThrow(NOT_ISO);
					});
					expect(c.serverParams.DateStyle).toMatch(/^ISO, /);
					expect(iso(await c.query(TS))).toBe('2024-02-03T12:34:56.789Z');
				});
			});

			test("a datestyle in options is the caller's: dates fail, temporal: 'string' returns the text", async () => {
				const c = await testConnect({ options: '-c datestyle=German -c timezone=UTC' });
				const s = await testConnect({ options: '-c datestyle=German -c timezone=UTC', temporal: 'string' });
				try {
					expect(c.serverParams.DateStyle).toBe('German, DMY');
					await expect(c.execute(TS)).rejects.toThrow(NOT_ISO);
					expect((await s.query(TS)).rows).toEqual([['03.02.2024 12:34:56.789 UTC']]);
				} finally {
					await Promise.all([c.end(), s.end()]);
				}
			});

			// Database defaults need a database of their own: ALTER DATABASE on the shared one would leak into other tests.
			describe('a database whose default DateStyle is German', () => {
				const DB = `datestyle_${Math.random().toString(36).slice(2, 8)}`;
				beforeAll(async () => {
					await withConn(async (c) => {
						await c.query(`drop database if exists ${DB}`);
						await c.query(`create database ${DB}`);
						await c.query(`alter database ${DB} set datestyle = 'German'`);
						await c.query(`alter database ${DB} set intervalstyle = 'iso_8601'`);
					});
					// CREATE DATABASE checkpoints: it can take longer than a runner's default hook budget (vitest's is 10 s)
				}, 60_000);
				afterAll(async () => {
					await withConn((c) => c.query(`drop database if exists ${DB} with (force)`));
				}, 60_000);

				test('the startup DateStyle and IntervalStyle win over it', async () => {
					const c = await testConnect({ database: DB });
					try {
						expect(await show(c, 'datestyle')).toMatch(/^ISO, /);
						expect(await show(c, 'intervalstyle')).toBe('postgres');
						expect(iso(await c.query(TS))).toBe('2024-02-03T12:34:56.789Z');
						await c.query('reset all');
						expect(await show(c, 'datestyle')).toMatch(/^ISO, /);
					} finally {
						await c.end();
					}
				});

				test('behind a transaction pooler only DateStyle is sent', async () => {
					const c = await testConnect({ database: DB, pooler: true });
					try {
						expect(await show(c, 'datestyle')).toMatch(/^ISO, /);
						expect(await show(c, 'intervalstyle')).toBe('iso_8601'); // the database default: not sent
					} finally {
						await c.end();
					}
				});
			});
		});
	});

	suite.describe('errors-notices', () => {
		// Domain: errors-notices — how Drizzle Postgres surfaces server ErrorResponse ('E'),
		// silently drops NoticeResponse ('N')/NotificationResponse ('A'), and delivers
		// connection/protocol faults purely via promise rejection (no EventEmitter).
		// Grounded in src/errors.ts (PgError + parseErrorFields) and src/connection.ts.
		// Read-only shared table public.t is NOT touched; the fixtures are tables of the run's own (real tables, so a
		// stateless driver keeps them between statements), dropped afterwards.
		const { afterAll, beforeAll, caught, describe, expect, lacks, serverPid, test, testConnect, UNREACHABLE } = suite;
		// the fields beyond code, severity and message
		const fields = !lacks('error-fields');
		// A connection with the fixtures shared by the field-shape / sqlstate groups
		let c: Connection;
		const RUN = Math.random().toString(36).slice(2, 8);
		const EN_PARENT = `en_parent_${RUN}`;
		const EN_CHILD = `en_child_${RUN}`;

		beforeAll(async () => {
			c = await testConnect();
			await c.query(`create table ${EN_PARENT} (
	     id int primary key,
	     name text not null,
	     age int check (age >= 0)
	   )`);
			await c.query(`create table ${EN_CHILD} (
	     id int primary key,
	     parent_id int references ${EN_PARENT}(id)
	   )`);
			await c.query(`insert into ${EN_PARENT} (id, name, age) values (1, 'a', 10)`);
		});

		afterAll(async () => {
			await c.query(`drop table if exists ${EN_CHILD}, ${EN_PARENT}`);
			await c.end();
		});

		describe('PgError object shape & field contract', () => {
			test('unique violation (23505) exposes detail/constraint/table/schema; column undefined', async () => {
				const e = await caught(() => c.query(`insert into ${EN_PARENT} (id, name, age) values (1, 'b', 5)`));
				expect(e).toBeInstanceOf(PgError);
				const pe = e as PgError;
				expect(pe.code).toBe('23505');
				if (fields) {
					expect(typeof pe.detail).toBe('string');
					expect(typeof pe.constraint).toBe('string');
					expect(typeof (pe as { table?: unknown }).table).toBe('string');
					expect(typeof (pe as { schema?: unknown }).schema).toBe('string');
				}
				// PG omits the column field for unique violations. JavaScriptCore (Bun) gives every Error a numeric
				// `column` (its source position); PgError replaces it with the server's field, so it is undefined here,
				// as in pg (and adapters that classify errors by `typeof column`, like Prisma's, rely on that).
				expect(pe.column).toBeUndefined();
				if (fields) expect(typeof pe.line).toBe('string'); // the server source line (L), not the engine's number
			});

			test('NOT NULL violation (23502) populates column/table/schema', async () => {
				const e = await caught(() => c.query(`insert into ${EN_PARENT} (id, name, age) values (2, null, 5)`));
				const pe = e as PgError;
				expect(pe.code).toBe('23502');
				if (!fields) return;
				expect(typeof (pe as { column?: unknown }).column).toBe('string');
				expect(typeof (pe as { table?: unknown }).table).toBe('string');
				expect(typeof (pe as { schema?: unknown }).schema).toBe('string');
			});

			test('CHECK violation (23514) exposes constraint/table', async () => {
				const e = await caught(() => c.query(`insert into ${EN_PARENT} (id, name, age) values (3, 'c', -1)`));
				const pe = e as PgError;
				expect(pe.code).toBe('23514');
				if (!fields) return;
				expect(typeof pe.constraint).toBe('string');
				expect(typeof (pe as { table?: unknown }).table).toBe('string');
			});

			test('FK violation (23503) exposes constraint/table/detail', async () => {
				const e = await caught(() => c.query(`insert into ${EN_CHILD} (id, parent_id) values (1, 999)`));
				const pe = e as PgError;
				expect(pe.code).toBe('23503');
				if (!fields) return;
				expect(typeof pe.constraint).toBe('string');
				expect(typeof (pe as { table?: unknown }).table).toBe('string');
				expect(typeof pe.detail).toBe('string');
			});

			test('syntax error (42601) has a string position that 1-indexes the SQL', async () => {
				const e = await caught(() => c.query('SELECT * FROM'));
				const pe = e as PgError;
				expect(pe.code).toBe('42601');
				expect(pe.position).toBeDefined();
				// DEVIATION GUARD: Drizzle Postgres keeps position as the raw STRING (no number coercion)
				expect(typeof pe.position).toBe('string');
				expect(Number(pe.position)).toBeGreaterThan(0);
			});

			test('message equals server text; RAISE EXCEPTION yields message "boom" / code P0001', async () => {
				const e1 = await caught(() => c.query('select * from en_no_such_relation_xyz'));
				expect((e1 as PgError).message).toBe('relation "en_no_such_relation_xyz" does not exist');

				const e2 = await caught(() => c.query(`do $$ begin raise exception 'boom'; end $$`));
				const pe2 = e2 as PgError;
				expect(pe2.message).toBe('boom');
				expect(pe2.code).toBe('P0001');
			});

			test('severity and severityLocal are both decoded', async () => {
				const e = await caught(() => c.query('select * from en_no_such_relation_xyz'));
				const pe = e as PgError;
				expect(pe.severity).toBe('ERROR');
				if (fields) expect(typeof (pe as { severityLocal?: unknown }).severityLocal).toBe('string');
			});

			test('error fields are own-enumerable: JSON.stringify includes code/severity/detail (not {})', async () => {
				const e = await caught(() => c.query(`insert into ${EN_PARENT} (id, name, age) values (1, 'b', 5)`));
				const json = JSON.parse(JSON.stringify(e)) as Record<string, unknown>;
				expect(json.code).toBe('23505');
				expect(json.severity).toBe('ERROR');
				if (fields) {
					expect(typeof json.detail).toBe('string');
					expect(typeof json.constraint).toBe('string');
				}
				expect(JSON.stringify(e)).not.toBe('{}');
				// NOTE: `message` is NOT enumerable — Object.assign(this, fields) writes over the
				// pre-existing non-enumerable Error.message own prop without changing enumerability,
				// so JSON.stringify omits it (deviation from the plan's expectation).
				expect(json.message).toBeUndefined();
				expect((e as Error).message).toContain('duplicate key');
			});

			test('fields the server did not send stay undefined (syntax error)', async () => {
				const e = await caught(() => c.query('SELECT * FROM'));
				const pe = e as PgError;
				expect((pe as { constraint?: unknown }).constraint).toBeUndefined();
				expect((pe as { table?: unknown }).table).toBeUndefined();
				// NOTE: Bun pre-defines a numeric Error.column; server omits it for syntax errors
				expect(typeof (pe as { column?: unknown }).column).not.toBe('string');
			});
		});

		describe('SQLSTATE coverage across error classes', () => {
			test('missing relation 42P01 / missing column 42703 / unknown function 42883', async () => {
				expect(((await caught(() => c.query('select * from en_no_such_relation_xyz'))) as PgError).code).toBe('42P01');
				expect(((await caught(() => c.query('select en_no_such_column_xyz'))) as PgError).code).toBe('42703');
				expect(((await caught(() => c.query('select en_no_such_fn_xyz()'))) as PgError).code).toBe('42883');
			});

			test('CREATE TABLE of an existing table → 42P07', async () => {
				const e = await caught(() => c.query(`create table ${EN_PARENT} (id int)`));
				expect((e as PgError).code).toBe('42P07');
			});

			test('integer overflow 22003 / bad text→int 22P02', async () => {
				expect(((await caught(() => c.query('select 2147483647::int + 1'))) as PgError).code).toBe('22003');
				expect(((await caught(() => c.query(`select 'NaN'::int`))) as PgError).code).toBe('22P02');
			});

			test('division by zero 22012 / string-into-int via bound $1 → 22P02', async () => {
				expect(((await caught(() => c.query('select 1/0'))) as PgError).code).toBe('22012');
				const e = await caught(() => c.query('select $1::int', ['stock']));
				expect((e as PgError).code).toBe('22P02');
			});

			test('aborted transaction → 25P02, then ROLLBACK recovers', async () => {
				const conn = await testConnect();
				try {
					await conn.query('begin');
					const e1 = await caught(() => conn.query('select * from en_no_such_relation_xyz'));
					expect((e1 as PgError).code).toBe('42P01');
					const e2 = await caught(() => conn.query('select 1'));
					expect((e2 as PgError).code).toBe('25P02'); // in_failed_sql_transaction
					await conn.query('rollback');
					const ok = await conn.query('select 1 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await conn.end();
				}
			});

			test('e.code is the SQLSTATE; there is no .sqlState alias', async () => {
				const e = await caught(() => c.query('select 1/0'));
				const pe = e as PgError;
				expect(pe.code).toBe('22012');
				expect((pe as { sqlState?: unknown }).sqlState).toBeUndefined();
			});
		});

		describe('error-class identity & exports', () => {
			test('server error is instanceof Error and PgError', async () => {
				const e = await caught(() => c.query('select 1/0'));
				expect(e).toBeInstanceOf(Error);
				expect(e).toBeInstanceOf(PgError);
			});

			test('DEVIATION GUARD: name is "PgError" (not "DatabaseError"); stack is non-empty', async () => {
				const e = await caught(() => c.query('select 1/0'));
				const pe = e as PgError;
				expect(pe.name).toBe('PgError');
				expect(typeof pe.stack).toBe('string');
				expect((pe.stack ?? '').length).toBeGreaterThan(0);
			});

			test('DEVIATION GUARD: client-level errors are plain Error with no .code, not PgError', async () => {
				// NUL byte in a param is rejected client-side during encoding
				const e1 = await caught(() => c.query('select $1::text', ['a b']));
				expect(e1).toBeInstanceOf(Error);
				expect(e1).not.toBeInstanceOf(PgError);
				expect((e1 as { code?: unknown }).code).toBeUndefined();

				// query() after end() rejects (catchable), also a plain Error
				const dead = await testConnect();
				await dead.end();
				const e2 = await caught(() => dead.query('select 1'));
				expect(e2).toBeInstanceOf(Error);
				expect(e2).not.toBeInstanceOf(PgError);
				expect((e2 as Error).message).toMatch(/closed/);
			});

			test.todo('exported SQLSTATE name constants equal runtime e.code values (not implemented)', () => {});
			test.todo('distinct driver-error subclass with stable .code (not implemented)', () => {});
		});

		describe('catchable propagation — promise-only', () => {
			test('missing relation rejects exactly that promise with 42P01 (no leak)', async () => {
				const e = await caught(() => c.query('select * from en_no_such_relation_xyz'));
				expect((e as PgError).code).toBe('42P01');
				// connection still alive afterwards
				const ok = await c.query('select 42 as x');
				expect((ok.rows[0] as unknown[])[0]).toBe(42);
			});

			test('query() after end() rejects, does not throw synchronously', async () => {
				const conn = await testConnect();
				await conn.end();
				let p: Promise<unknown>;
				expect(() => {
					p = conn.execute('select 1');
					void p;
				}).not.toThrow();
				const e = await caught(() => p!);
				expect((e as Error).message).toMatch(/connection is closed/);
			});

			test('connection killed mid-query rejects in-flight; process stays alive', async () => {
				const victim = await testConnect();
				const killer = await testConnect();
				try {
					const pid = await serverPid(victim);
					const inflight = caught(() => victim.query('select pg_sleep(10)'));
					// give the sleep a moment to be in-flight, then terminate it
					await killer.query('select 1');
					await killer.query('select pg_terminate_backend($1)', [pid]);
					const e = await inflight;
					expect(e).toBeInstanceOf(Error);
					// killer connection is unaffected and still works
					const ok = await killer.query('select 7 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(7);
				} finally {
					await victim.end();
					await killer.end();
				}
			}, 20000);

			test('socket fatal rejects in-flight AND every queued task', async () => {
				const victim = await testConnect();
				const killer = await testConnect();
				try {
					const pid = await serverPid(victim);
					const ps = [
						caught(() => victim.query('select pg_sleep(10)')),
						caught(() => victim.query('select 1')),
						caught(() => victim.query('select 2')),
						caught(() => victim.query('select 3')),
					];
					await killer.query('select pg_terminate_backend($1)', [pid]);
					const results = await Promise.all(ps);
					for (const r of results) expect(r).toBeInstanceOf(Error);
				} finally {
					await victim.end();
					await killer.end();
				}
			}, 20000);

			test('connection-level system error: bad port → plain Error with no SQLSTATE', async () => {
				const e = await caught(() => testConnect({ ...UNREACHABLE, connectTimeout: 3000 }));
				expect(e).toBeInstanceOf(Error);
				expect(e).not.toBeInstanceOf(PgError);
				expect((e as { code?: unknown }).code).not.toBe('42P01');
			});

			test('a failing query settles exactly once (rejected, never also resolved)', async () => {
				let resolved = false, rejected = 0;
				await c.query('select 1/0').then(() => {
					resolved = true;
				}, () => {
					rejected += 1;
				});
				// give the event loop a tick for any stray Z handling
				await c.query('select 1');
				expect(resolved).toBe(false);
				expect(rejected).toBe(1);
			});

			test('end() called from inside a catch handler closes cleanly', async () => {
				const conn = await testConnect();
				let ended = false;
				await conn.query('select 1/0').catch(async () => {
					await conn.end();
					ended = true;
				});
				expect(ended).toBe(true);
			});

			test.todo('"unexpected termination" error carries underlying socket error as .cause (not implemented)', () => {});
		});

		describe('type-parser / decode failure', () => {
			// Current source CATCHES decoder throws in dataRow() and rejects the query
			// (see src/connection.ts dataRow try/catch) — the historical uncatchable
			// footgun is fixed. Assert the ACTUAL behavior.
			test('a throwing custom decoder rejects the query, then the connection recovers', async () => {
				const conn = await testConnect({
					types: {
						23: () => {
							throw new Error('boom decode');
						},
					},
				}); // int4
				try {
					const e = await caught(() => conn.query('select 1::int4 as x'));
					expect((e as Error).message).toMatch(/boom decode/);
					const ok = await conn.query('select 2::text as y');
					expect((ok.rows[0] as unknown[])[0]).toBe('2');
				} finally {
					await conn.end();
				}
			});

			test('buffer/raw mode bypasses text decoding entirely', async () => {
				const conn = await testConnect({
					types: {
						23: () => {
							throw new Error('should not run');
						},
					},
				});
				try {
					const r = await conn.query('select 1::int4 as x', [], { mode: 'buffer' });
					const cell = (r.rows[0] as (Buffer | null)[])[0];
					expect(Buffer.isBuffer(cell)).toBe(true);
				} finally {
					await conn.end();
				}
			});
		});

		describe('error during prepare / bind (named statements)', () => {
			test('parse failure on a named stmt rejects and is NOT cached; name reusable with valid SQL', async () => {
				const conn = await testConnect();
				try {
					const e = await caught(() => conn.query('selct 1', [], { name: 'en_named1' }));
					expect((e as PgError).code).toBe('42601');
					// name was never cached (prepared only set on T/n) → reusing it with valid SQL works
					const ok = await conn.query('select 5 as x', [], { name: 'en_named1' });
					expect((ok.rows[0] as unknown[])[0]).toBe(5);
				} finally {
					await conn.end();
				}
			});

			test('bind failure on a valid cached stmt rejects (22P02); stmt remains reusable', async () => {
				const conn = await testConnect();
				try {
					const ok1 = await conn.query('select $1::int as x', [5], { name: 'en_bind1' });
					expect((ok1.rows[0] as unknown[])[0]).toBe(5);
					const e = await caught(() => conn.query('select $1::int as x', ['notnum'], { name: 'en_bind1' }));
					expect((e as PgError).code).toBe('22P02');
					const ok2 = await conn.query('select $1::int as x', [9], { name: 'en_bind1' });
					expect((ok2.rows[0] as unknown[])[0]).toBe(9);
				} finally {
					await conn.end();
				}
			});

			test('reusing a cached name with DIFFERENT SQL re-prepares; an erroring new SQL rejects', async () => {
				const conn = await testConnect();
				try {
					const ok = await conn.query('select 1 as x', [], { name: 'en_reuse1' });
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
					const e = await caught(() => conn.query('select * from en_no_such_relation_xyz', [], { name: 'en_reuse1' }));
					expect((e as PgError).code).toBe('42P01');
					// name reusable again afterwards
					const ok2 = await conn.query('select 2 as x', [], { name: 'en_reuse1' });
					expect((ok2.rows[0] as unknown[])[0]).toBe(2);
				} finally {
					await conn.end();
				}
			});
		});

		describe('NOTICE / WARNING / NotificationResponse handling (dropped)', () => {
			test('RAISE NOTICE/WARNING/INFO are dropped; query still resolves with rows', async () => {
				const r1 = await c.query(`do $$ begin raise notice 'a notice'; end $$`);
				expect(r1.command).toBe('DO');
				const r2 = await c.query(`do $$ begin raise warning 'a warning'; end $$`);
				expect(r2.command).toBe('DO');
				const r3 = await c.query(`with x as (select 1 as v) select v from x`);
				expect((r3.rows[0] as unknown[])[0]).toBe(1);
			});

			test('CREATE TABLE IF NOT EXISTS on existing table emits a NOTICE but resolves', async () => {
				const r = await c.query(`create table if not exists ${EN_PARENT} (id int)`);
				expect(r.command).toBe('CREATE');
			});

			test('NOTIFY from another session is ignored; later query returns correctly', async () => {
				const listener = await testConnect();
				const notifier = await testConnect();
				try {
					await listener.query('listen en_chan');
					await notifier.query(`notify en_chan, 'payload'`);
					// Drizzle Postgres drops 'A' frames; the listener connection is unaffected
					const ok = await listener.query('select 11 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(11);
				} finally {
					await listener.end();
					await notifier.end();
				}
			});

			test.todo('onnotice / notice-handler surfacing (not implemented)', () => {});
		});

		describe('connection state integrity & recovery after error', () => {
			test('after a 23505 the same connection answers the next query correctly', async () => {
				await caught(() => c.query(`insert into ${EN_PARENT} (id, name, age) values (1, 'b', 5)`));
				const ok = await c.query('select 123 as x');
				expect((ok.rows[0] as unknown[])[0]).toBe(123);
			});

			test('error mid-stream rejects next(); the next query returns the full result set', async () => {
				const conn = await testConnect();
				try {
					const it = conn.stream('select 1/(g-3) as v from generate_series(1,10) g');
					let threw = false;
					try {
						for await (const _ of it) void _;
					} catch (e) {
						threw = true;
						expect((e as PgError).code).toBe('22012');
					}
					expect(threw).toBe(true);
					// fresh Task.rows — no leaked state
					const r = await conn.query('select g from generate_series(1,5) g');
					expect(r.rows.length).toBe(5);
				} finally {
					await conn.end();
				}
			});

			test('buffered query erroring after partial rows rejects (rows discarded)', async () => {
				const conn = await testConnect();
				try {
					const e = await caught(() => conn.query('select 1/(g-3) as v from generate_series(1,10) g'));
					expect((e as PgError).code).toBe('22012');
					const ok = await conn.query('select 1 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await conn.end();
				}
			});

			test('constraint violation inside a CTE rejects with the proper SQLSTATE', async () => {
				const conn = await testConnect();
				try {
					await conn.query('create temp table en_cte (id int primary key)');
					await conn.query('insert into en_cte values (1)');
					const e = await caught(() =>
						conn.query(`with w as (insert into en_cte values (1) returning id) select * from w`)
					);
					expect((e as PgError).code).toBe('23505');
				} finally {
					await conn.end();
				}
			});
		});

		describe('protocol / startup robustness', () => {
			test('ErrorResponse during startup (nonexistent database → 3D000) rejects connect()', async () => {
				const e = await caught(() => testConnect({ database: 'en_no_such_db_xyz', connectTimeout: 5000 }));
				expect(e).toBeInstanceOf(PgError);
				expect((e as PgError).code).toBe('3D000');
			});

			test('empty query string resolves cleanly: rows [], command null', async () => {
				const r = await c.query('');
				expect(r.rows).toEqual([]);
				expect(r.command).toBeNull();
				// whitespace-only too
				const r2 = await c.query('   ');
				expect(r2.rows).toEqual([]);
				expect(r2.command).toBeNull();
			});

			test('back-to-back errored queries do not wedge the connection (stray-frame guard)', async () => {
				const conn = await testConnect();
				try {
					for (let i = 0; i < 3; i++) {
						const e = await caught(() => conn.query('select * from en_no_such_relation_xyz'));
						expect((e as PgError).code).toBe('42P01');
					}
					const ok = await conn.query('select 1 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await conn.end();
				}
			});
		});

		describe('parseErrorFields / PgError unit', () => {
			test('decodes all field bytes by name; unknown bytes kept under raw key', () => {
				const body = Buffer.concat([
					Buffer.from('S'),
					Buffer.from('ERROR\0'),
					Buffer.from('V'),
					Buffer.from('ERROR\0'),
					Buffer.from('C'),
					Buffer.from('23505\0'),
					Buffer.from('M'),
					Buffer.from('dup\0'),
					Buffer.from('n'),
					Buffer.from('my_constraint\0'),
					Buffer.from('Z'),
					Buffer.from('rawval\0'), // unknown field byte
					Buffer.from('\0'),
				]);
				const f = parseErrorFields(body);
				expect(f.code).toBe('23505');
				expect(f.message).toBe('dup');
				expect(f.severity).toBe('ERROR');
				expect(f.severityLocal).toBe('ERROR');
				expect(f.constraint).toBe('my_constraint');
				expect(f.Z).toBe('rawval'); // unknown byte under its raw single-char key
			});

			test('truncated body (missing trailing NUL) parses partially without throwing', () => {
				const body = Buffer.concat([Buffer.from('C'), Buffer.from('42601\0'), Buffer.from('M'), Buffer.from('oops')]);
				let f: ReturnType<typeof parseErrorFields> | undefined;
				expect(() => {
					f = parseErrorFields(body);
				}).not.toThrow();
				expect(f!.code).toBe('42601');
				expect(f!.message).toBe('oops');
			});

			test('empty buffer and a lone NUL return {}; PgError({}) defaults its message', () => {
				expect(parseErrorFields(Buffer.alloc(0))).toEqual({});
				expect(parseErrorFields(Buffer.from('\0'))).toEqual({});
				const e = new PgErrorClass({});
				expect(e.message).toBe('PostgreSQL error');
				expect(e.name).toBe('PgError');
			});

			test('building a PgError over Error props (message/code) does not throw', () => {
				expect(() => {
					new PgErrorClass({ message: 'm', code: '23505', detail: 'd' });
				}).not.toThrow();
				const e = new PgErrorClass({ message: 'm', code: '23505' });
				expect(e.message).toBe('m');
				expect(e.code).toBe('23505');
			});
		});

		describe('stack-trace quality (roadmap)', () => {
			test.todo('error includes a stack frame at the application call site (not implemented)', () => {});
		});

		describe('query() arg ergonomics', () => {
			test('options in the params position take the params as `params`', async () => {
				const conn = await testConnect();
				try {
					const lazy = conn.query('select $1::int4 as x', { params: [5], mode: 'object' });
					const { params, options } = lazy.toSQL(); // the sql is the runner's: aurora's names its params `:pN`
					expect({ params, options }).toEqual({ params: [5], options: { mode: 'object' } });
					expect((await lazy).rows).toEqual([{ x: 5 }]);
					expect((await conn.execute('select $1::int4 as x', { params: [6], mode: 'object' })).rows).toEqual([{
						x: 6,
					}]);
					expect((await conn.execute('select 7::int4 as x', { mode: 'object' })).rows).toEqual([{ x: 7 }]);
				} finally {
					await conn.end();
				}
			});

			test('an object in the params position with options after it, or a `params` that is not an array, gets a pointed TypeError', async () => {
				const conn = await testConnect();
				try {
					const pointed =
						/params must be an array — pass options as query\(sql, params, options\) or query\(sql, \{ params, \.\.\.options \}\)/;
					expect(String(await caught(() => conn.query('select $1', { id: 5 } as never, {})))).toMatch(pointed);
					expect(String(await caught(() => conn.execute('select $1', { params: { id: 5 } } as never)))).toMatch(
						pointed,
					);
				} finally {
					await conn.end();
				}
			});

			test('stream takes options in the params position, with the params as `params`', async () => {
				const conn = await testConnect();
				try {
					const streamed: unknown[] = [];
					for await (const row of conn.stream('select $1::int4 as x', { params: [8], mode: 'object' })) {
						streamed.push(row);
					}
					expect(streamed).toEqual([{ x: 8 }]);
					const mistaken = conn.stream('select $1', { id: 5 } as never, {});
					expect(String(await caught(() => mistaken.next()))).toMatch(/params must be an array/);
				} finally {
					await conn.end();
				}
			});
		});
	});

	suite.describe('out-of-scope', () => {
		// Out-of-scope guards & runtime parity for Drizzle Postgres.
		//
		// Drizzle Postgres deliberately omits the `sql``` template tag, LISTEN/NOTIFY, COPY, and
		// logical replication. These tests GUARD those omissions: prove the unsupported
		// surfaces are genuinely absent and that the protocol-level swallow/abort paths
		// (handle() cases 'N'/'A' ignore, 'G'/'W' -> CopyFail+Sync, default swallow) do
		// not corrupt or wedge a live connection. Runtime footprint is asserted by a
		// static-import audit of src/ (only node:net/tls/crypto/os).
		const { caught, describe, expect, lacks, test, testConnect, testPool } = suite;
		// without a COPY sub-protocol the service refuses COPY itself, in its own words
		const copyRefusal = lacks('copy') ? /./ : /use copyTo\(\)/;

		describe('absence of the sql`` template tag & other DSL surfaces', () => {
			test('Connection instances expose no sql/listen/notify/subscribe/copy/cursor member', async () => {
				const c = await testConnect();
				try {
					const inst = c as unknown as Record<string, unknown>;
					for (const absent of ['sql', 'listen', 'notify', 'subscribe', 'fetch']) { // copyTo exists now (raw COPY TO relay)
						expect(inst[absent]).toBeUndefined();
					}
					// the supported surface is plain query/stream/end (+ copyFrom/copyMany since the COPY feature)
					expect(typeof c.query).toBe('function');
					expect(typeof c.stream).toBe('function');
					expect(typeof c.end).toBe('function');
					expect(typeof c.copyFrom).toBe('function');
					expect(typeof c.cursor).toBe('function'); // cursor() shipped 2026-07-10
				} finally {
					await c.end();
				}
			});

			test('Pool instances expose no sql/listen/notify/subscribe member', async () => {
				const pool = testPool({ max: 1 });
				try {
					const inst = pool as unknown as Record<string, unknown>;
					for (const absent of ['sql', 'listen', 'notify', 'subscribe']) {
						expect(inst[absent]).toBeUndefined();
					}
				} finally {
					await pool.end();
				}
			});

			test('a strings-array first arg is REJECTED loudly (builder-chunks form removed)', async () => {
				const c = await testConnect();
				try {
					const asArr = c as unknown as { query: (...a: unknown[]) => Promise<unknown> };
					const err = await caught(() => asArr.query(['select ', '::int4 as x'], [1]));
					expect((err as Error).message).toMatch(/sql must be a string/);
					const ok = await c.query('select 1::int4 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			});
		});

		describe('LISTEN / NOTIFY async messages are ignored without breaking the connection', () => {
			test('NOTIFY from a 2nd connection is silently dropped; listener stays usable', async () => {
				const listener = await testConnect();
				const notifier = await testConnect();
				const ch = `oos_ch_${process.pid}_${Date.now()}`;
				try {
					await listener.query(`listen ${ch}`);
					// payloaded + payload-less notifications from a separate session
					await notifier.query('select pg_notify($1,$2)', [ch, 'payload']);
					await notifier.query(`notify ${ch}`); // empty/NULL payload -> zero-length payload field
					// give the async 'A' frames a moment to arrive on the idle listener socket
					await new Promise((r) => setTimeout(r, 100));
					// the NotificationResponse frames were swallowed by handle() case 'A'; listener is fine
					const r = await listener.query('select 1::int4 as x');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
					expect(listener.state).toBe('ready');
				} finally {
					await listener.end();
					await notifier.end();
				}
			});

			test('self pg_notify interleaved with the same query does not corrupt result parsing', async () => {
				const c = await testConnect();
				const ch = `oos_self_${process.pid}_${Date.now()}`;
				try {
					await c.query(`listen ${ch}`);
					// pg_notify runs inside this very query; the 'A' frame may interleave with D/C/Z
					const r = await c.query('select pg_notify($1,$2) , 42::int4 as n', [ch, 'x'], { mode: 'object' });
					const row = r.rows[0] as Record<string, unknown>;
					expect(row.n).toBe(42);
					expect(r.rowCount).toBe(1);
					// and the next query is unaffected by the swallowed self-notification
					const r2 = await c.query('select 7::int4 as y');
					expect((r2.rows[0] as unknown[])[0]).toBe(7);
				} finally {
					await c.end();
				}
			});

			test('RAISE NOTICE (NoticeResponse) is ignored, not thrown', async () => {
				const c = await testConnect();
				try {
					await c.query("set client_min_messages = 'notice'");
					const r = await c.query("do $$ begin raise notice 'hello from a notice'; end $$");
					// DO completes normally; the 'N' frame did not become a PgError
					expect(r.command).toBe('DO');
					const ok = await c.query('select 1::int4 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('the only way to notify is a raw parameterized query, which returns a normal result', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select pg_notify($1,$2)', ['oos_noop_ch', 'hi']);
					expect(r.rowCount).toBe(1);
					expect(r.command).toBe('SELECT');
				} finally {
					await c.end();
				}
			});
		});

		describe('COPY is unsupported — clean settle, never hangs the connection', () => {
			test('plain query COPY TO STDOUT rejects LOUDLY (was: silent payload discard) and never desyncs', async () => {
				const c = await testConnect();
				try {
					// server sends 'H' CopyOutResponse, 'd' CopyData x3, 'c' CopyDone, 'C', 'Z'. The 'H' handler
					// marks the task errored — resolving with empty rows would silently discard the payload.
					const err = await caught(() => c.query('copy (select * from generate_series(1,3)) to stdout'));
					expect((err as Error).message).toMatch(copyRefusal);
					// connection back to ready -> next query succeeds (frames drained, no desync)
					expect(c.state).toBe('ready');
					const ok = await c.query('select 1::int4 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			}, 10000);

			test('COPY FROM STDIN does NOT hang: driver aborts with CopyFail and the query rejects', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table oos_copy_in(a int)');
					// 'G' CopyInResponse -> handle() writes CopyFail+Sync instead of hanging.
					// Bounded race guards against a regression that would wedge forever.
					const queryP = caught(() => c.query('copy oos_copy_in from stdin'));
					const timeoutP = new Promise((r) => setTimeout(() => r('TIMEOUT'), 5000));
					const outcome = await Promise.race([queryP, timeoutP]);
					expect(outcome).not.toBe('TIMEOUT'); // proves it settled, did not hang
					expect(outcome).toBeInstanceOf(PgError); // CopyFail -> server ErrorResponse
					// connection recovers and runs a normal query
					const ok = await c.query('select 5::int4 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(5);
				} finally {
					await c.end();
				}
			}, 10000);

			test('pool.query COPY TO STDOUT rejects loudly and does not desync the pool', async () => {
				const pool = testPool({ max: 1 });
				try {
					const err = await caught(() => pool.query('copy (select 1) to stdout'));
					expect((err as Error).message).toMatch(copyRefusal);
					// borrowed connection released cleanly -> next pooled query works
					const ok = await pool.query('select 1::int4 as x');
					expect((ok.rows[0] as unknown as unknown[])[0]).toBe(1);
				} finally {
					await pool.end();
				}
			}, 10000);

			test.todo('COPY should reject client-side with a clear "COPY is not supported" PgError before round-trip', () => {});
		});

		describe('logical replication / simple-query / cursors are out of scope', () => {
			test('replication handshake verbs run as ordinary statements (server rejects), no special mode', async () => {
				const c = await testConnect();
				try {
					// IDENTIFY_SYSTEM is only valid on a replication connection; on a normal
					// extended-protocol connection it is just an unknown statement -> server error.
					const err = await caught(() => c.query('IDENTIFY_SYSTEM'));
					expect(err).toBeInstanceOf(PgError);
					const ok = await c.query('select 1::int4 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('no replication / subscribe option leaks onto the connection config', async () => {
				const c = await testConnect();
				try {
					const cfg = c.cfg as unknown as Record<string, unknown>;
					expect(cfg.replication).toBeUndefined();
					expect((c as unknown as Record<string, unknown>).subscribe).toBeUndefined();
				} finally {
					await c.end();
				}
			});

			test('a multi-statement string is rejected (extended-protocol-only, no simple-query path)', async () => {
				const c = await testConnect();
				try {
					// Extended protocol's Parse expects a single command; multiple commands error.
					const err = await caught(() => c.query('select 1; select 2'));
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('42601');
					const ok = await c.query('select 1::int4 as x');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				} finally {
					await c.end();
				}
			});
		});

		describe('runtime parity — Bun (primary)', () => {
			test('all four result modes resolve against live PG', async () => {
				const c = await testConnect();
				try {
					const arr = await c.query('select 1::int4 as x', [], { mode: 'array' });
					expect((arr.rows[0] as unknown[])[0]).toBe(1);
					const obj = await c.query('select 1::int4 as x', [], { mode: 'object' });
					expect((obj.rows[0] as Record<string, unknown>).x).toBe(1);
					const bufm = await c.query('select 1::int4 as x', [], { mode: 'buffer' });
					expect(Buffer.isBuffer((bufm.rows[0] as (Buffer | null)[])[0])).toBe(true);
					const raw = await c.query('select 1::int4 as x', [], { mode: 'raw' });
					expect(Buffer.isBuffer(raw.rows[0] as Buffer)).toBe(true);
				} finally {
					await c.end();
				}
			});

			test('pool reuses connections and drains cleanly on end()', async () => {
				const pool = testPool({ max: 2 });
				try {
					const rs = await Promise.all([pool.query('select 1'), pool.query('select 2'), pool.query('select 3')]);
					expect(rs.length).toBe(3);
					const again = await pool.query('select 9::int4 as x');
					expect((again.rows[0] as unknown as unknown[])[0]).toBe(9);
				} finally {
					await pool.end(); // resolves -> clean drain
				}
			});

			test('SSL connect, select, and end() RESOLVES (no end-over-SSL hang)', async () => {
				const c = await testConnect({ ssl: 'require' });
				const r = await c.query('select 1::int4 as x');
				expect((r.rows[0] as unknown[])[0]).toBe(1);
				// guard: end() must settle, not hang forever
				const endOutcome = await Promise.race([
					c.end().then(() => 'ENDED'),
					new Promise((res) => setTimeout(() => res('TIMEOUT'), 5000)),
				]);
				expect(endOutcome).toBe('ENDED');
			}, 10000);

			test.todo('Node smoke subset (connect + select + object mode + end) via tsx loader', () => {});
			test.todo('AsyncLocalStorage context survives across the socket callback on Node', () => {});
		});
	});

	suite.describe('param-arrays', () => {
		// Explicit per-param typing: PG array INPUT across ALL array types. Each case sends a JS array via
		// `{ paramTypes: ['<type>[]'] }` and asks the server to echo the parsed array's CANONICAL text (`$1::text`),
		// compared to the same array built from a SQL literal — so a correct encoding round-trips to identical
		// canonical text regardless of how the driver quoted the input. Covers the 9 previously-working array
		// types AND the 14 that used to JSON-misencode (numeric[]/uuid[]/date[]/json[]/bytea[]/…).
		// Needs a cluster: `bun run test:setup`, or DRIZZLE_POSTGRES_TEST_URL=… for a remote (e.g. Neon).
		const { afterAll, beforeAll, caught, describe, expect, test, testConnect } = suite;

		let c: Connection;
		beforeAll(async () => {
			c = await testConnect();
		});
		afterAll(async () => {
			await c?.end();
		});

		// { type, js values, SQL expression building the same array } — assert driver-encoded === SQL-literal.
		const CASES: Array<{ type: string; js: unknown[]; ref: string }> = [
			{ type: 'int2', js: [1, 2, 3], ref: `'{1,2,3}'::int2[]` },
			{ type: 'int4', js: [1, 2, 3], ref: `'{1,2,3}'::int4[]` },
			{ type: 'int8', js: [1n, 9223372036854775807n], ref: `'{1,9223372036854775807}'::int8[]` },
			{ type: 'oid', js: [1, 2], ref: `'{1,2}'::oid[]` },
			{ type: 'float4', js: [1.5, 2.5], ref: `'{1.5,2.5}'::float4[]` },
			{ type: 'float8', js: [1.5, -3.5], ref: `'{1.5,-3.5}'::float8[]` },
			{ type: 'numeric', js: ['1.50', '10.25', '-0.001'], ref: `'{1.50,10.25,-0.001}'::numeric[]` },
			{ type: 'money', js: ['12.34', '0.01'], ref: `'{12.34,0.01}'::money[]` },
			{ type: 'bool', js: [true, false], ref: `'{t,f}'::bool[]` },
			{ type: 'text', js: ['a,b', 'c"d', 'x\\y', ' sp '], ref: `array['a,b','c"d','x'||chr(92)||'y',' sp ']::text[]` },
			{ type: 'varchar', js: ['x', 'y'], ref: `'{x,y}'::varchar[]` },
			{ type: 'bpchar', js: ['a', 'b'], ref: `'{a,b}'::bpchar[]` },
			{ type: 'name', js: ['n1', 'n2'], ref: `'{n1,n2}'::name[]` },
			{
				type: 'uuid',
				js: ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
				ref: `'{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}'::uuid[]`,
			},
			{ type: 'json', js: [{ a: 1 }, { b: 2 }], ref: `array['{"a":1}','{"b":2}']::json[]` },
			{ type: 'jsonb', js: [{ a: 1 }, { b: 2 }], ref: `array['{"a":1}','{"b":2}']::jsonb[]` },
			{
				type: 'bytea',
				js: [Buffer.from('deadbeef', 'hex'), Buffer.from('00ff', 'hex')],
				ref: `array['\\xdeadbeef'::bytea,'\\x00ff']::bytea[]`,
			},
			{ type: 'date', js: ['2024-01-15', '1999-12-31'], ref: `'{2024-01-15,1999-12-31}'::date[]` },
			{ type: 'time', js: ['10:30:45', '23:59:59'], ref: `'{10:30:45,23:59:59}'::time[]` },
			{ type: 'interval', js: ['1 day', '2 hours'], ref: `array['1 day','2 hours']::interval[]` },
			{ type: 'timestamp', js: [new Date('2024-01-15T10:30:45Z')], ref: `'{2024-01-15 10:30:45}'::timestamp[]` },
			{ type: 'timestamptz', js: [new Date('2024-01-15T10:30:45Z')], ref: `'{2024-01-15 10:30:45+00}'::timestamptz[]` },
		];

		describe('explicit params:[] — array INPUT round-trips for every element type', () => {
			for (const { type, js, ref } of CASES) {
				test(`${type}[]`, async () => {
					const r = await c.query(`select ($1::text) as got, (${ref})::text as want`, [js], {
						paramTypes: [`${type}[]`] as ParamType[],
					});
					const [got, want] = r.rows[0] as unknown as [string, string];
					expect(got).toBe(want);
				});
			}
		});

		describe('array edge cases', () => {
			const both = async (ref: string, js: unknown[], params: string[]) =>
				(await c.query(`select ($1::text) as got, (${ref})::text as want`, [js], { paramTypes: params as ParamType[] }))
					.rows[0] as unknown as [string, string];

			test('empty {} (binary ndim=0 path)', async () => {
				const [g, w] = await both(`'{}'::int4[]`, [[]][0] as unknown[], ['int4[]']);
				expect(g).toBe(w);
				expect(g).toBe('{}');
			});
			test('NULL elements', async () => {
				const [g, w] = await both(`'{1,NULL,3}'::int4[]`, [1, null, 3], ['int4[]']);
				expect(g).toBe(w);
			});
			test('nested / multidimensional', async () => {
				const [g, w] = await both(`'{{1,2},{3,4}}'::int4[]`, [[1, 2], [3, 4]], ['int4[]']);
				expect(g).toBe(w);
			});
			test('empty numeric[] (previously-broken type, empty)', async () => {
				const [g, w] = await both(`'{}'::numeric[]`, [[]][0] as unknown[], ['numeric[]']);
				expect(g).toBe(w);
			});

			test('UNTYPED JS array → PG literal (Option A), server casts', async () => {
				const r = await c.query(`select ($1::int4[])::text as got`, [[1, 2, 3]]); // no paramTypes: encodeValueInto → arrayLiteral
				expect((r.rows[0] as unknown[])[0]).toBe('{1,2,3}');
			});

			test('declared json + JS array stays JSON (not a PG array literal)', async () => {
				const r = await c.query(`select ($1::text) as got`, [[1, 2, 3]], { paramTypes: ['json'] });
				expect((r.rows[0] as unknown[])[0]).toBe('[1,2,3]'); // JSON, not '{1,2,3}'
			});

			test('arity guard: fewer values than declared types rejects locally', async () => {
				const err = await caught(() => c.query('select $1, $2', [1], { paramTypes: ['int4', 'int4'] }));
				expect((err as Error).message).toMatch(/1 param value.*2 type.*declared/);
			});
		});
	});

	suite.describe('parity', () => {
		// Every value decodes on the driver as on @drizzle-team/postgres/node over TCP to the same database (the driver's
		// `reference`): the default decode and each decode setting, a type matrix one column per query (so a single drifting
		// type can't mask another), the row modes, and the shape grammar (targets, markers, the registry). The wire driver is
		// the oracle; both sessions run in UTC, as the HTTP services do.
		const { afterAll, beforeAll, describe, driver, expect, lacks, test } = suite;

		type AnyQuery = {
			query(s: string, p: unknown[], o?: Record<string, unknown>): Promise<{ rows: unknown[]; columns?: unknown }>;
		};
		const q = (c: unknown) => c as AnyQuery;

		/** A connection with `o` on the driver, the session in UTC where the driver keeps one */
		const subject = async (o: Settings = {}) => {
			const c = await driver.connect(o as never);
			await c.query("set timezone to 'UTC'").catch(() => {});
			return c;
		};
		/** The same on the reference */
		const reference = (o: Settings = {}) => {
			if (!driver.reference) throw new Error('the driver has no reference: list these tests in its skipTests');
			return driver.reference(o);
		};
		/** Both sides' result of `sql` with `opts`, each over a connection with `o` */
		const both = async (sql: string, opts: Record<string, unknown> = {}, o: Settings = {}, params: unknown[] = []) => {
			const [s, r] = await Promise.all([subject(o), reference(o)]);
			try {
				return await Promise.all([q(s).query(sql, params, opts), q(r).query(sql, params, opts)]);
			} finally {
				await Promise.all([s.end(), r.end()]);
			}
		};

		describe('each decode setting gives the rows node gives, on a connection and a pool', () => {
			// without Postgres' float text, a float as text is in another notation: those compare by value
			const floatsByValue = (rows: unknown[]) => lacks('float-text') ? floatsByValueOf(rows) : rows;
			for (const [label, o] of Object.entries(SETTINGS)) {
				test(label, async () => {
					const [s, r] = await both(SETTINGS_SQL, { mode: 'object' }, o);
					expect(floatsByValue(s.rows)).toEqual(floatsByValue(r.rows));
					const pool = driver.pool(o as never);
					try {
						expect(floatsByValue((await q(pool).query(SETTINGS_SQL, [], { mode: 'object' })).rows)).toEqual(
							floatsByValue(r.rows),
						);
					} finally {
						await pool.end();
					}
				});
			}
		});

		// One expression per entry, grouped by family
		const MATRIX: Record<string, string[]> = {
			integers: [
				'32767::int2',
				'2147483647::int4',
				'9223372036854775807::int8',
				'(-9223372036854775808)::int8',
				'26::oid',
				'count(*)',
				'sum(1)',
				'1::bigint + 1',
			],
			floats: ['3.14::float4', '0.1::float4', '2.718281828459045::float8', '1e300::float8'],
			numeric: ['12345.6789::numeric', '99.99::numeric(10,2)', "'NaN'::numeric", 'avg(1)'],
			bool: ['true', 'false'],
			text: [
				"'hello'::text",
				"'v'::varchar",
				"'abc'::char(5)",
				`'x'::"char"`,
				"'nm'::name",
				"'café ☕ 😀'::text",
				"''::text",
				"'<a>1</a>'::xml",
				"'int4'::regtype",
			],
			bytea: ["'\\xdeadbeef'::bytea", "''::bytea"],
			uuid: ["'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid"],
			json: [
				`'{"a":1,"b":[2,3]}'::json`,
				`'{"x":true,"y":null}'::jsonb`,
				"'[1,2,3]'::jsonb",
				`'{"n": 9007199254740993}'::jsonb`,
				`'"s"'::jsonb`,
				"'null'::jsonb",
			],
			temporal: [
				"'2024-01-15'::date",
				'current_date',
				"'2024-01-15 10:30:45.123456'::timestamp",
				"'2024-01-15 10:30:45.123456+02'::timestamptz",
				"'2024-01-15 10:30:45+00'::timestamptz",
				"'10:30:45'::time",
				"'10:30:45.5'::time",
				"'3 mons 4 days 05:06:07'::interval",
				"'-1 day'::interval",
				'now() - now()',
			],
			network: [
				"'192.168.1.1'::inet",
				"'10.0.0.0/8'::cidr",
				"'08:00:2b:01:02:03'::macaddr",
				"'08:00:2b:01:02:03:04:05'::macaddr8",
			],
			varbit: ["B'1011'::varbit"],
			ranges: [
				"'[1,5)'::int4range",
				"'[1.5,3.5]'::numrange",
				"'[2024-01-01,2024-02-01)'::tsrange",
				"'[2024-01-01 00:00+00,2024-02-01 00:00+00)'::tstzrange",
				"'[2024-01-01,2024-02-01)'::daterange",
				"'[1,9007199254740993)'::int8range",
				`'{"[1,5)"}'::int4range[]`,
				`'{"[1,2)"}'::int8range[]`,
			],
			geometric: ["'(1,2)'::point", "'<(1,2),3>'::circle", "'{1,2,3}'::line", "'((0,0),(1,1))'::box"],
			search: ["'a b'::tsvector", "'a & b'::tsquery"],
			'user-defined': ["'happy'::parity_mood", 'row(1,2)::parity_pt', '5::parity_posint', 'row(1,2)'],
			nulls: ['null::int4', 'null::text', 'null::timestamptz', 'null::jsonb', 'null::uuid', 'null::int4[]', 'null'],
			arrays: [
				"'{1,2,3}'::int2[]",
				"'{1,2,3}'::int4[]",
				"'{1,9007199254740993}'::int8[]",
				`'{a,b,"c d"}'::text[]`,
				`'{""}'::text[]`,
				"'{}'::int4[]",
				"'{{1,2},{3,4}}'::int4[]",
				"'{1.5,2.5}'::float4[]",
				"'{1.50,2}'::numeric[]",
				"'{t,f}'::bool[]",
				"'{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}'::uuid[]",
				`array['{"a":1}']::jsonb[]`,
				`array['{"a":1}']::json[]`,
				"'{2024-01-15}'::date[]",
				`'{"2024-01-15 10:30:45"}'::timestamp[]`,
				`'{"2024-01-15 10:30:45+02"}'::timestamptz[]`,
				"'{10:30:45}'::time[]",
				"'{1 day}'::interval[]",
				"'{v}'::varchar[]",
				"'{ab}'::char(2)[]",
				"'{1}'::oid[]",
				"'{a}'::name[]",
			],
			// no element decoder on either entry -> both return the raw literal, so quoting must match array_out
			'raw-literal arrays': [
				"'{192.168.1.1}'::inet[]",
				"'{10.0.0.0/8}'::cidr[]",
				"'{happy}'::parity_mood[]",
				`'{"(1,2)"}'::point[]`,
				"array['((0,0),(1,1))'::box, '((2,2),(3,3))'::box]",
				"'{a:1}'::tsvector[]",
				"'{1}'::xml[]",
				"array['(1,2)'::parity_pt]",
			],
		};
		// Separate families, so a driver whose transport can't carry them skips them by name
		const CARRIED_BY_TEXT: Record<string, string[]> = {
			money: ['12.34::money'],
			timetz: ["'10:30:45+02'::timetz", "'{10:30:45+02}'::timetz[]"],
			'bit(n)': ["B'101'::bit(3)"],
			'float specials': ["'Infinity'::float8", "'-Infinity'::float4", "'NaN'::float8"],
		};

		describe('the type matrix decodes as on node', () => {
			let s: Connection<{ pooled: false }>, sString: Connection<{ pooled: false }>;
			let r: Connection, rString: Connection;
			const TYPES = [
				['type if exists parity_mood', "create type parity_mood as enum ('sad','ok','happy')"],
				['type if exists parity_pt', 'create type parity_pt as (x int, y int)'],
				['domain if exists parity_posint', 'create domain parity_posint as int4 check (value > 0)'],
			];
			beforeAll(async () => {
				[s, sString, r, rString] = await Promise.all([
					subject(),
					subject({ temporal: 'string' }),
					reference(),
					reference({ temporal: 'string' }),
				]);
				// the subject's database first: a driver over another database (pglite) needs the types there too
				for (const c of [s, sString, r]) {
					for (const [name, create] of TYPES) {
						await c.query(`drop ${name} cascade`);
						await c.query(create!);
					}
				}
			});
			afterAll(async () => {
				for (const c of [s, sString, r]) {
					for (const [name] of TYPES) await c?.query(`drop ${name} cascade`).catch(() => {});
				}
				await Promise.all([s, sString, r, rString].map((c) => c?.end()));
			});

			for (const [family, exprs] of Object.entries({ ...MATRIX, ...CARRIED_BY_TEXT })) {
				test(`${family}: default decode`, async () => {
					for (const e of exprs) {
						const sql = `select ${e} as v`;
						const [a, w] = await Promise.all([
							q(s).query(sql, [], { mode: 'object' }),
							q(r).query(sql, [], { mode: 'object' }),
						]);
						expect({ e, columns: a.columns }).toEqual({ e, columns: w.columns });
						expect({ e, v: (a.rows[0] as { v: unknown }).v }).toEqual({ e, v: (w.rows[0] as { v: unknown }).v }); // `e` names the failing expression
					}
				});

				test(`${family}: temporal:'string'`, async () => {
					for (const e of exprs) {
						const sql = `select ${e} as v`;
						const [a, w] = await Promise.all([
							q(sString).query(sql, [], { mode: 'object' }),
							q(rString).query(sql, [], { mode: 'object' }),
						]);
						expect({ e, v: (a.rows[0] as { v: unknown }).v }).toEqual({ e, v: (w.rows[0] as { v: unknown }).v });
					}
				});
			}

			test('array mode and column names match on a mixed row', async () => {
				const sql =
					"select 1 i4, 9223372036854775807::int8 i8, 1.5::float8 f8, 10.50::numeric num, '2024-06-01 12:00:00+00'::timestamptz ts, true flag, "
					+ "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid id, 'txt'::text t, json_build_object('n',5)::jsonb j, array[1,2] arr";
				const [a, w] = await Promise.all([q(s).query(sql, []), q(r).query(sql, [])]);
				expect(a.columns).toEqual(w.columns);
				expect(a.rows).toEqual(w.rows);
			});

			test('serial / identity columns decode like their integer types', async () => {
				const table = `parity_serial_${process.pid}`;
				const drop = `drop table if exists ${table}`;
				// one after the other: the subject and the reference may share a database
				for (const c of [s, r]) {
					await q(c).query(drop, []);
					await q(c).query(
						`create table ${table} (a serial, b bigserial, c smallserial, d int generated always as identity, e bigint generated by default as identity)`,
						[],
					);
					await q(c).query(`insert into ${table} default values`, []);
				}
				try {
					const sql = `select * from ${table}`;
					const [a, w] = await Promise.all([
						q(s).query(sql, [], { mode: 'object' }),
						q(r).query(sql, [], { mode: 'object' }),
					]);
					expect(a.rows).toEqual(w.rows);
				} finally {
					for (const c of [s, r]) await q(c).query(drop, []).catch(() => {});
				}
			});

			test('buffer mode: raw text cells', async () => {
				const sql = "select 42::int4 a, 'hi'::text b, null::int4 c";
				const [a, w] = await Promise.all([
					q(s).query(sql, [], { mode: 'buffer' }),
					q(r).query(sql, [], { mode: 'buffer' }),
				]);
				expect(a.rows).toEqual(w.rows);
			});

			test('parameters round-trip ($1..$4)', async () => {
				const sql = 'select $1::int8 a, $2::numeric b, $3::text c, $4::bool d';
				const params = ['9007199254740993', '3.14159', 'café', true];
				const [a, w] = await Promise.all([
					q(s).query(sql, params, { mode: 'object' }),
					q(r).query(sql, params, { mode: 'object' }),
				]);
				expect(a.rows).toEqual(w.rows);
			});

			test("box / box[] shapes decode identically (box arrays delimit with ';')", async () => {
				const sql =
					`select '(1,2),(3,4)'::box s, array['(1,2),(3,4)'::box, '(5,6),(7,8)'::box] a, '{{"(1,1),(0,0)"};{"(2,2),(0,0)"}}'::box[] m, '{}'::box[] z`;
				const shape = { s: 'box', a: 'box[]', m: 'box[]', z: 'box[]' } as const;
				const [a, w] = await Promise.all([q(s).query(sql, [], { shape }), q(r).query(sql, [], { shape })]);
				expect(a.rows).toEqual(w.rows);
				expect(a.rows[0]).toMatchObject({ a: ['(3,4),(1,2)', '(7,8),(5,6)'] });
			});
		});

		const complex = defineType('http_complex', {
			ascii: true,
			targets: {
				obj: (s) => {
					const i = s.indexOf('+');
					return { re: Number(s.slice(0, i)), im: Number(s.slice(i + 1, -1)) };
				},
			},
		});

		/** The same query with the same options gives deep-equal rows on the driver and on node */
		const compliant = async (sql: string, opts: Record<string, unknown>) => {
			const [a, w] = await both(sql, opts);
			expect(a.rows).toEqual(w.rows);
		};

		describe('shapes decode as on node', () => {
			test('scalar TypeSpec targets (int8/numeric/temporal/float4/uuid/bytea/bool/json)', async () => {
				await compliant(
					`select 9007199254740993::int8 as a, 9007199254740993::int8 as b, 9007199254740993::int8 as c,
		              '${'1'.repeat(31)}'::numeric as big, 10.50::numeric as n,
		              '2024-01-02T03:04:05.678Z'::timestamptz as t1, '2024-01-02T03:04:05.678Z'::timestamptz as t2, '2024-01-02T03:04:05.678Z'::timestamptz as t3,
		              0.1::float4 as f, 0.1::float4 as fp,
		              'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid as u, '\\xdeadbeef'::bytea as by, true as ok, '{"k":[1,2]}'::jsonb as j`,
					{
						mode: 'object',
						shape: {
							a: 'int8',
							b: 'int8:number',
							c: 'int8:string',
							big: 'numeric:bigint',
							n: 'numeric',
							t1: 'timestamptz',
							t2: 'timestamptz:ms',
							t3: 'timestamptz:string',
							f: 'float4',
							fp: 'float4:precise',
							u: 'uuid',
							by: 'bytea',
							ok: 'bool',
							j: 'jsonb',
						},
					},
				);
			});

			test('array specs with element targets, incl. 2-D', async () => {
				await compliant(
					`select array[1,2,null]::int8[] as a, array['x','y']::text[] as t, array[1.5,2.5]::numeric[] as n,
		              array['2024-01-02T03:04:05Z']::timestamptz[] as ts, '{{1,2},{3,4}}'::int4[] as dd`,
					{
						mode: 'object',
						shape: { a: 'int8[]:number', t: 'text[]', n: 'numeric[]', ts: 'timestamptz[]:ms', dd: 'int4[]' },
					},
				);
			});

			test('Json/Jsonb markers: declared order, jsonb sort order, exact bigints, arrays inside', async () => {
				await compliant(
					`select '{"big":9007199254740993,"when":"2024-01-02T03:04:05","ns":[[1,2],[3,4]]}'::json as j,
		              '{"a":1,"bb":9007199254740993}'::jsonb as jb,
		              '[{"id":1},{"id":2}]'::jsonb as arr`,
					{
						mode: 'object',
						shape: {
							j: Json({ big: 'int8', when: 'timestamp:ms', ns: 'int8[]:number' }),
							jb: Jsonb([['bb', 'int8'], ['a', 'int4']]),
							arr: JsonbArray({ id: 'int4' }),
						},
					},
				);
			});

			test('Collect / CollectNullable / Nullable / Transform', async () => {
				await compliant(
					`select 1 as uid, 'ada' as uname, null::int4 as sid, null::text as sname, 'shout' as tr`,
					{
						mode: 'object',
						shape: {
							u: Collect({ uid: 'int4', uname: 'text' }),
							s: CollectNullable({ sid: 'int4', sname: Nullable('text') }),
							tr: Transform('text', (s) => (s as string).toUpperCase()),
						},
					},
				);
			});

			test("entries form + integer-string column; 'unknown' defers to the live oid", async () => {
				await compliant(`select 7 as "2024", 42::int8 as u, 'plain' as p`, {
					mode: 'object',
					shape: [['2024', 'int4'], ['u', 'unknown'], ['p', 'unknown']],
				});
			});

			test('registry markers: defineType + @drizzle-team/postgres/geometry', async () => {
				// registry decode is NAME-driven (sentinel oids) — the real column type is irrelevant, so the
				// EWKB rides as ::text and no PostGIS install is needed (same trick as the query-suite tests)
				await compliant(
					`select '1.5+2i'::text as cx, '0101000020E6100000000000000000F03F0000000000000040'::text as g, '(3.5,4.5)'::point as pt`,
					{ mode: 'object', shape: { cx: complex('obj'), g: geometry('xy'), pt: 'point:xy' } },
				);
			});

			test('Shape() mapper object and array mode', async () => {
				await compliant(`select 5::int8 as a, 'x' as b`, {
					mode: 'object',
					shape: Shape({ a: 'int8:number', b: 'text' }),
				});
				await compliant(`select 6::int8 as a, 'y' as b`, { mode: 'array', shape: { a: 'int8', b: 'text' } });
			});

			test('no shape at all: default decode parity (incl. raw array literals)', async () => {
				await compliant(
					`select 9007199254740993::int8 as a, '{1,2}'::int4[] as arr, '2024-01-02T03:04:05Z'::timestamptz as t`,
					{ mode: 'object' },
				);
			});
		});
	});

	suite.describe('plugins', () => {
		// Telemetry plugin system: verifies the driver fires lifecycle hooks with populated metrics against a
		// live server, and that the shipped otel()/sentry() plugins produce the right spans (checked with mock
		// SDKs — no real @opentelemetry/@sentry deps needed). Requires the local cluster (`bun run test:setup`).
		const { afterEach, describe, expect, lacks, test, testConnect } = suite;
		/** A measured duration: above 0, or at least 0 where a sub-millisecond one can measure 0 */
		const elapsed = (ms: number) =>
			lacks('coarse-clock') ? expect(ms).toBeGreaterThanOrEqual(0) : expect(ms).toBeGreaterThan(0);

		let open: Array<Awaited<ReturnType<typeof testConnect>>> = [];
		afterEach(async () => {
			for (const c of open) await c.end().catch(() => {});
			open = [];
		});
		const withPlugins = async (plugins: Plugin[]) => {
			const c = await testConnect({ plugins });
			open.push(c);
			return c;
		};

		describe('plugin metrics', () => {
			test('collector receives populated metrics for a successful query', async () => {
				const events: any[] = [];
				const c = await withPlugins([collector((e) => events.push(e))]);
				await c.query('select g from generate_series(1, 50) g');
				expect(c.cfg.database).toBeTruthy();
				expect(events.length).toBe(1);
				const { info, metrics, error } = events[0];
				expect(error).toBeUndefined();
				expect(info.database).toBe(c.cfg.database); // the session's database, which a driver may default
				expect(metrics.command).toBe('SELECT');
				expect(metrics.rowCount).toBe(50);
				expect(metrics.columnCount).toBe(1);
				elapsed(metrics.total);
				expect(metrics.bytesSent).toBeGreaterThan(0);
				expect(metrics.bytesReceived).toBeGreaterThan(0);
				expect(metrics.queueWait).toBeGreaterThanOrEqual(0);
				expect(metrics.ttfb).toBeGreaterThanOrEqual(0);
				expect(metrics.decode).toBeGreaterThanOrEqual(0);
			});

			test('collector receives an error event on a failing query', async () => {
				const events: any[] = [];
				const c = await withPlugins([collector((e) => events.push(e))]);
				await c.query('select * from a_table_that_does_not_exist_xyz').catch(() => {});
				expect(events.length).toBe(1);
				expect(events[0].error).toBeInstanceOf(Error);
				expect((events[0].error as { code?: string }).code).toBe('42P01'); // undefined_table
				expect(events[0].metrics.error).toBeInstanceOf(Error);
			});

			test('{ metrics: true } attaches result.metrics without any plugin', async () => {
				const c = await testConnect();
				open.push(c);
				const r = await c.query('select 1 as n, 2 as m', [], { metrics: true });
				expect(r.metrics).toBeDefined();
				expect(r.metrics!.rowCount).toBe(1);
				expect(r.metrics!.columnCount).toBe(2);
				expect(r.metrics!.unit).toBe('ms');
				elapsed(r.metrics!.total);
				const plain = await c.query('select 1'); // no metrics option -> undefined
				expect(plain.metrics).toBeUndefined();
			});

			test("metrics: 'ms' | 'us' report integer durations in the chosen unit", async () => {
				const c = await testConnect();
				open.push(c);
				const sql = 'select * from generate_series(1,200) g';
				const durations = (
					m: NonNullable<QueryResult<unknown>['metrics']>,
				) => [m.queueWait, m.write, m.ttfb, m.download, m.decode, m.total];
				const mms = (await c.query(sql, [], { metrics: 'ms' })).metrics!;
				expect(mms.unit).toBe('ms');
				expect(durations(mms).every(Number.isInteger)).toBe(true); // whole ms, no floating point
				const mus = (await c.query(sql, [], { metrics: 'us' })).metrics!;
				expect(mus.unit).toBe('us');
				expect(durations(mus).every(Number.isInteger)).toBe(true); // whole microseconds
				elapsed(mus.total); // sub-ms queries keep resolution in us (unlike coarse ms rounding)
				const mtrue = (await c.query(sql, [], { metrics: true })).metrics!;
				expect(mtrue.unit).toBe('ms');
				elapsed(mtrue.total); // `true` keeps sub-ms floating-point ms (not rounded)
			});
		});

		describe('otel() plugin (mock tracer)', () => {
			const mockTracer = () => {
				const spans: any[] = [];
				return {
					spans,
					startSpan(name: string, opts?: { attributes?: Record<string, unknown> }) {
						const s = {
							name,
							attrs: { ...opts?.attributes },
							ended: false,
							status: undefined as any,
							exceptions: [] as unknown[],
							setAttributes(a: Record<string, unknown>) {
								Object.assign(this.attrs, a);
							},
							setStatus(st: any) {
								this.status = st;
							},
							recordException(e: unknown) {
								this.exceptions.push(e);
							},
							end() {
								this.ended = true;
							},
						};
						spans.push(s);
						return s;
					},
				};
			};

			test('creates a db span with semconv attributes and ends it', async () => {
				const t = mockTracer();
				const c = await withPlugins([otel({ tracer: t })]);
				await c.query('select g from generate_series(1, 3) g');
				expect(c.cfg.database).toBeTruthy();
				expect(t.spans.length).toBe(1);
				const s = t.spans[0];
				expect(s.name).toBe('pg.query');
				expect(s.attrs['db.system.name']).toBe('postgresql');
				expect(s.attrs['db.namespace']).toBe(c.cfg.database);
				expect(s.attrs['db.operation.name']).toBe('SELECT');
				expect(s.attrs['db.response.returned_rows']).toBe(3);
				expect(s.attrs['postgres.decode_ms']).toBeGreaterThanOrEqual(0);
				expect(typeof s.attrs['postgres.prepared']).toBe('boolean');
				expect(s.ended).toBe(true);
				expect(s.status).toBeUndefined();
			});

			test('records exception + error status on failure', async () => {
				const t = mockTracer();
				const c = await withPlugins([otel({ tracer: t })]);
				await c.query('select * from nope_xyz').catch(() => {});
				const s = t.spans[0];
				expect(s.exceptions.length).toBe(1);
				expect(s.status.code).toBe(2); // ERROR
				expect(s.ended).toBe(true);
			});
		});

		describe('sentry() plugin (mock client)', () => {
			test('starts a db span, sets metrics, ends; captures exception on error', async () => {
				const spans: any[] = [];
				const captured: unknown[] = [];
				const client = {
					startInactiveSpan(o: any) {
						const s = {
							o,
							attrs: {},
							ended: false,
							status: undefined as any,
							setAttributes(a: any) {
								Object.assign(this.attrs, a);
							},
							setStatus(st: any) {
								this.status = st;
							},
							end() {
								this.ended = true;
							},
						};
						spans.push(s);
						return s;
					},
					captureException(e: unknown) {
						captured.push(e);
					},
				};
				const c = await withPlugins([sentry({ client })]);
				await c.query('select 1 as n');
				expect(spans.length).toBe(1);
				expect(spans[0].o.op).toBe('db');
				expect(spans[0].attrs['db.rows']).toBe(1);
				expect(spans[0].ended).toBe(true);
				await c.query('select * from nope_xyz').catch(() => {});
				expect(captured.length).toBe(1);
				expect(spans[1].status.code).toBe(2);
				expect(spans[1].ended).toBe(true);
			});
		});

		describe('multiple plugins compose', () => {
			test('collector + otel both fire for one query', async () => {
				const events: any[] = [];
				const t = {
					spans: [] as any[],
					startSpan(_n: string, o?: any) {
						const s = {
							attrs: { ...o?.attributes },
							ended: false,
							setAttributes(a: any) {
								Object.assign(this.attrs, a);
							},
							end() {
								this.ended = true;
							},
						};
						this.spans.push(s);
						return s;
					},
				};
				const c = await withPlugins([collector((e) => events.push(e)), otel({ tracer: t })]);
				await c.query('select 1');
				expect(events.length).toBe(1);
				expect(t.spans.length).toBe(1);
				expect(t.spans[0].ended).toBe(true);
			});
		});
	});

	suite.describe('pool-idle', () => {
		// Idle-connection eviction + the attachDatabasePool() detection surface (options.idleTimeoutMillis +
		// 'release' event). Requires the local cluster (`bun run test:setup`).
		const { afterEach, describe, expect, test, testPool } = suite;

		const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
		let pools: Array<ReturnType<typeof testPool>> = [];
		afterEach(async () => {
			for (const p of pools) await p.end().catch(() => {});
			pools = [];
		});
		const mk = (extra = {}) => {
			const p = testPool(extra);
			pools.push(p);
			return p;
		};

		describe('pool idle timeout', () => {
			test('evicts a connection idle longer than idleTimeoutMillis', async () => {
				const pool = mk({ idleTimeoutMillis: 150, max: 2 });
				await pool.query('select 1'); // opens + releases a connection
				expect(pool.idleCount).toBe(1);
				await sleep(300);
				expect(pool.idleCount).toBe(0); // evicted
				expect(pool.size).toBe(0); // and dropped from the pool
				const r = await pool.query('select 2 as n', [], { mode: 'object' }); // still usable (reopens)
				expect(r.rows[0] as unknown).toEqual({ n: 2 });
			});

			test('default (no idleTimeoutMillis) never evicts — behavior preserved', async () => {
				const pool = mk({ max: 2 });
				await pool.query('select 1');
				expect(pool.idleCount).toBe(1);
				await sleep(250);
				expect(pool.idleCount).toBe(1); // still there
				expect(pool.options.idleTimeoutMillis).toBe(0);
			});

			test('re-checkout before the timeout cancels eviction', async () => {
				const pool = mk({ idleTimeoutMillis: 200, max: 1 });
				await pool.query('select 1');
				await sleep(80);
				await pool.query('select 1'); // reuse resets idleness
				await sleep(160); // 80+160 > 200, but the timer was cleared on reuse
				expect(pool.idleCount).toBe(1); // not evicted (only 160ms idle since last use)
			});
		});

		describe('attachDatabasePool() compatibility', () => {
			test("'release' event fires on release", async () => {
				const pool = mk({ idleTimeoutMillis: 1000 });
				let releases = 0;
				pool.on('release', () => {
					releases++;
				});
				await pool.query('select 1');
				await pool.query('select 1');
				expect(releases).toBe(2);
			});

			test('matches the pg duck-type branch (would not throw "Unsupported")', () => {
				const pool = mk({ idleTimeoutMillis: 5000 });
				// replicate @vercel/functions attachDatabasePool pg detection
				const detectedAsPg = 'on' in pool && typeof (pool as { on?: unknown }).on === 'function'
					&& 'options' in pool && !!pool.options && 'idleTimeoutMillis' in pool.options;
				expect(detectedAsPg).toBe(true);
				expect(pool.options.idleTimeoutMillis).toBe(5000);
			});
		});
	});

	suite.describe('pool-tx-guard', () => {
		// txGuard + acquireTimeoutMillis (src/pool.ts).
		//
		// The bug guarded against: using the POOL inside its own transaction() callback. It checks out a SECOND
		// connection, so the query runs OUTSIDE the transaction — and once the pool is saturated it deadlocks
		// forever, because release() waits on the callback and the callback waits on release().
		// The two faces matter separately: saturated => hang (acquireTimeoutMillis catches it); NOT saturated =>
		// no hang at all, the query just silently runs on another backend and returns wrong data (only txGuard
		// catches that). Hence both, and hence the false-positive tests — a guard that rejects legitimate
		// concurrency would be worse than the bug.
		const { caught, describe, expect, test, testPool } = suite;

		const TEST_TIMEOUT = 15000;

		describe('txGuard: the pool is banned inside its own transaction()', () => {
			test('rejects even when the pool is NOT saturated (the silent-corruption face)', async () => {
				const pool = testPool({ max: 5 }); // room for a 2nd connection: no deadlock, so only the guard can catch it
				try {
					const e = await caught(() =>
						pool.transaction(async () => {
							await pool.query('select 1');
						})
					);
					expect(String((e as Error).message)).toMatch(/used INSIDE its own transaction\(\) callback/);
					expect(String((e as Error).message)).toMatch(/tx\.query/); // names the fix, not just the sin
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('every pool entrypoint is covered (all funnel through acquire)', async () => {
				const pool = testPool({ max: 5 });
				try {
					expect(
						await caught(() =>
							pool.transaction(async () => {
								await pool.execute('select 1');
							})
						),
					).toBeTruthy();
					expect(
						await caught(() =>
							pool.transaction(async () => {
								await pool.batch([pool.query('select 1')]);
							})
						),
					).toBeTruthy();
					expect(
						await caught(() =>
							pool.transaction(async () => {
								await pool.pipeline([pool.query('select 1')]);
							})
						),
					).toBeTruthy();
					expect(
						await caught(() =>
							pool.transaction(async () => {
								await pool.transaction(async () => {});
							})
						),
					).toBeTruthy();
					expect(
						await caught(() =>
							pool.transaction(async () => {
								const { release } = await pool.connect();
								release();
							})
						),
					).toBeTruthy();
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('the handed-in tx still works and really is inside the transaction', async () => {
				const pool = testPool({ max: 5 });
				try {
					const seen = await pool.transaction(async (tx) => {
						await tx.query('create temp table g_marker (x int)');
						await tx.query('insert into g_marker values (1)');
						return ((await tx.query('select count(*)::int from g_marker')).rows[0] as unknown as number[])[0];
					});
					expect(seen).toBe(1);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('outsideTransaction() lifts the ban (survives the lazy query)', async () => {
				const pool = testPool({ max: 5 });
				try {
					// resolving is the assertion: a guard misfire would reject and fail the test
					const r = await pool.transaction(async () =>
						pool.outsideTransaction(async () => (await pool.query('select 1')).rows[0] as unknown as number[])
					);
					expect(r[0]).toBe(1);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('txGuard:false restores the unguarded behaviour', async () => {
				const pool = testPool({ max: 5, txGuard: false });
				try {
					const r = await pool.transaction(async () => (await pool.query('select 1')).rows[0] as unknown as number[]);
					expect(r[0]).toBe(1);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});

		describe('txGuard does not fire on legitimate code', () => {
			test('a DIFFERENT pool inside the callback is fine (ALS is per-pool, not global)', async () => {
				const a = testPool({ max: 2 }), b = testPool({ max: 2 });
				try {
					const r = await a.transaction(async () => (await b.query('select 1')).rows[0] as unknown as number[]);
					expect(r[0]).toBe(1);
				} finally {
					await a.end();
					await b.end();
				}
			}, TEST_TIMEOUT);

			test('concurrent unrelated queries while a tx is open are fine (a global flag would reject these)', async () => {
				const pool = testPool({ max: 5 });
				try {
					const tx = pool.transaction(async (t) => {
						await new Promise((r) => setTimeout(r, 60));
						await t.query('select 1');
					});
					const rs = await Promise.all([tx, pool.query('select 1'), pool.query('select 2')]);
					expect((rs[1].rows[0] as unknown as number[])[0]).toBe(1);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test(
				'a detached task that OUTLIVES the tx is fine (the ban is lifetime-scoped, not context-scoped)',
				async () => {
					const pool = testPool({ max: 5 });
					try {
						let escaped: Promise<number[]> | undefined;
						let txSettled!: () => void;
						const settled = new Promise<void>((r) => (txSettled = r));
						await pool.transaction(async () => {
							escaped = (async () => {
								await settled; // after the COMMIT's round trip, however long that takes
								return (await pool.query('select 1')).rows[0] as unknown as number[];
							})();
						});
						txSettled();
						expect((await escaped!)[0]).toBe(1); // inherits the tx's ALS context, but it settled -> allowed
					} finally {
						await pool.end();
					}
				},
				TEST_TIMEOUT,
			);
		});

		describe('acquireTimeoutMillis: exhaustion fails loudly instead of hanging', () => {
			test('a saturated pool times out and the message names the likely cause', async () => {
				// txGuard off so we reach the REAL deadlock the timeout exists to catch.
				const pool = testPool({ max: 1, txGuard: false, acquireTimeoutMillis: 700 });
				try {
					const e = await caught(() =>
						pool.transaction(async (tx) => {
							await tx.query('select 1');
							await pool.query('select 2');
						})
					);
					expect(String((e as Error).message)).toMatch(/acquire timed out after 700ms/);
					expect(String((e as Error).message)).toMatch(/IDLE inside an open transaction/);
					expect(String((e as Error).message)).toMatch(/transaction\(\) callback/);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('an exclusive acquire() at max times out too, naming the checked-out connections', async () => {
				const pool = testPool({ max: 1, acquireTimeoutMillis: 300 });
				try {
					const held = await pool.acquire();
					const t0 = Date.now();
					const e = await caught(() => pool.acquire());
					expect(String((e as Error).message)).toMatch(
						/acquire timed out after 300ms — all 1 connection\(s\) are checked out/,
					);
					expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
					expect(pool.waiting).toBe(0); // the timed-out waiter left the queue
					pool.release(held);
					const again = await pool.acquire(); // the slot is still usable
					pool.release(again);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			// https://github.com/drizzle-team/drizzle-orm/issues/6760
			test('the timeout of an exhausted pool is a connect failure, for exclusive and shared waits alike', async () => {
				const pool = testPool({ max: 1, acquireTimeoutMillis: 200 });
				try {
					const held = await pool.acquire();
					try {
						const errors = [
							await caught(() => pool.acquire()),
							await caught(() => pool.query('select 1')),
							await caught(() => pool.transaction((tx) => tx.query('select 1'))),
							await caught(() => pool.pipeline([pool.query('select 1')])),
						];
						// none of them ran, so each can be retried
						expect(
							errors.map((e) => [String((e as Error).message).match(/acquire timed out/)?.[0], isConnectFailed(e)]),
						)
							.toEqual(errors.map(() => ['acquire timed out', true]));
					} finally {
						pool.release(held);
					}
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('acquireTimeoutMillis: 0 waits as long as it takes', async () => {
				const pool = testPool({ max: 1, acquireTimeoutMillis: 0 });
				try {
					const held = await pool.acquire();
					let got: unknown;
					const waiter = pool.acquire().then((c) => (got = c));
					await new Promise((r) => setTimeout(r, 300));
					expect(got).toBeUndefined();
					expect(pool.waiting).toBe(1);
					pool.release(held);
					await waiter;
					expect(got).toBe(held); // the one connection, handed on
					pool.release(got as typeof held);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);

			test('a slow-but-healthy queue is NOT killed: waiters still get served', async () => {
				const pool = testPool({ max: 1, acquireTimeoutMillis: 5000 });
				try {
					const rs = await Promise.all([pool.query('select 1'), pool.query('select 2'), pool.query('select 3')]);
					expect(rs.map((r) => (r.rows[0] as unknown as number[])[0])).toEqual([1, 2, 3]);
				} finally {
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('pool', () => {
		// Connection pool (src/pool.ts) integration + unit tests.
		// Domain: "pool". Grounded in the ACTUAL current source, which is hardened beyond
		// the original plan (double-release is a no-op via the `out` set, end() rejects
		// parked waiters, an open/failed tx is ROLLBACK'd before reuse). Tests assert what
		// the driver really does; genuinely-unimplemented features are test.todo.
		//
		// ISOLATION: public.t is read-only. Every write uses a CONNECTION-SCOPED temp table.
		// Each pool gets a UNIQUE applicationName so pg_stat_activity counts only our own
		// backends (other suites run concurrently with the default 'drizzle-postgres' app name).
		const { afterAll, beforeAll, caught, describe, expect, TARGET, test, testConnect, testPool, UNREACHABLE } = suite;

		let uid = 0;
		const appName = () => `pooltest_${process.pid}_${Date.now()}_${uid++}`;

		// A dedicated side connection (distinct app name) used to observe backend counts
		// and to terminate victims for chaos tests.
		let side: Connection;
		beforeAll(async () => {
			side = await testConnect({ applicationName: `pooltest_side_${process.pid}` });
		});
		afterAll(async () => {
			await side.end();
		});

		async function backendCount(app: string): Promise<number> {
			const r = await side.query(
				'select count(*)::int from pg_stat_activity where datname = current_database() and application_name = $1',
				[app],
			);
			return (r.rows[0] as unknown[])[0] as number;
		}

		async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
			const start = Date.now();
			while (!pred()) {
				if (Date.now() - start > ms) throw new Error('waitFor timed out');
				await new Promise((r) => setTimeout(r, 10));
			}
		}

		const pid = async (c: Connection): Promise<number> =>
			(await c.query('select pg_backend_pid()').then((r) => (r.rows[0] as unknown[])[0])) as number;

		describe('lazy open & idle reuse', () => {
			test('fresh pool has zeroed stats; first acquire opens exactly one backend', async () => {
				const app = appName();
				const pool = testPool({ max: 5, applicationName: app });
				try {
					expect(pool.size).toBe(0);
					expect(pool.idleCount).toBe(0);
					expect(pool.waiting).toBe(0);
					expect(await backendCount(app)).toBe(0);

					const c = await pool.acquire();
					expect(pool.size).toBe(1);
					expect(pool.idleCount).toBe(0);
					expect(await backendCount(app)).toBe(1);
					pool.release(c);
					expect(pool.idleCount).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('acquire/release/acquire reuses the SAME physical backend; idleCount restored', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					const c1 = await pool.acquire();
					const p1 = await pid(c1);
					pool.release(c1);
					expect(pool.idleCount).toBe(1);

					const c2 = await pool.acquire();
					const p2 = await pid(c2);
					expect(p2).toBe(p1); // same backend reused
					expect(pool.idleCount).toBe(0);
					pool.release(c2);
					expect(pool.idleCount).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('acquire with no query then release returns to idle; repeated on max:3 never hangs', async () => {
				const app = appName();
				const pool = testPool({ max: 3, applicationName: app });
				try {
					for (let i = 0; i < 8; i++) {
						const c = await pool.acquire(); // no query run
						pool.release(c);
					}
					expect(pool.size).toBeLessThanOrEqual(3);
					expect(pool.idleCount).toBe(1); // serial reuse keeps a single idle conn
					expect(await backendCount(app)).toBeLessThanOrEqual(3);
				} finally {
					await pool.end();
				}
			});

			test('idle reuse order is LIFO (idle.pop())', async () => {
				const pool = testPool({ max: 3, applicationName: appName() });
				try {
					const a = await pool.acquire();
					const b = await pool.acquire();
					const c = await pool.acquire();
					const pa = await pid(a), pb = await pid(b), pc = await pid(c);
					pool.release(a);
					pool.release(b);
					pool.release(c); // idle = [a,b,c]
					const x = await pool.acquire();
					const y = await pool.acquire();
					const z = await pool.acquire();
					expect(await pid(x)).toBe(pc);
					expect(await pid(y)).toBe(pb);
					expect(await pid(z)).toBe(pa);
					pool.release(x);
					pool.release(y);
					pool.release(z);
				} finally {
					await pool.end();
				}
			});

			test('pool.query on empty pool opens one conn and releases it; second reuses it', async () => {
				const app = appName();
				const pool = testPool({ max: 5, applicationName: app });
				try {
					const r1 = await pool.query('select 1');
					expect((r1.rows[0] as unknown as unknown[])[0]).toBe(1);
					expect(pool.size).toBe(1);
					expect(pool.idleCount).toBe(1);

					await pool.query('select 2');
					expect(pool.size).toBe(1); // reused, not grown
					expect(await backendCount(app)).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('pool.query releases on all paths: zero-row and erroring query', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					const zero = await pool.query('select 1 where false');
					expect(zero.rows.length).toBe(0);
					expect(pool.idleCount).toBe(1);

					const err = await caught(() => pool.query('select * from no_such_table_xyz'));
					expect((err as PgError).code).toBe('42P01');
					expect(pool.idleCount).toBe(1); // released despite the error
					expect(pool.size).toBe(1);

					// repeated calls never grow beyond max
					for (let i = 0; i < 6; i++) await pool.query('select 1');
					expect(pool.size).toBeLessThanOrEqual(2);
				} finally {
					await pool.end();
				}
			});
		});

		describe('max bound & FIFO waiter queue', () => {
			test('max:3, 5 concurrent pool.query all resolve correctly; size<=3', async () => {
				const pool = testPool({ max: 3, applicationName: appName() });
				try {
					const results = await Promise.all(
						[0, 1, 2, 3, 4].map((i) => pool.query('select $1::int as v', [i])),
					);
					const vals = results.map((r) => (r.rows[0] as unknown as unknown[])[0]);
					expect(vals).toEqual([0, 1, 2, 3, 4]);
					expect(pool.size).toBeLessThanOrEqual(3);
				} finally {
					await pool.end();
				}
			});

			for (const max of [1, 3]) {
				test(`max:${max}, N+M concurrent connect(): N resolve, M park then resolve on release`, async () => {
					const app = appName();
					const pool = testPool({ max, applicationName: app });
					try {
						const M = 2;
						const handles = Array.from({ length: max + M }, () => pool.connect());
						// give the first `max` time to resolve
						const first = await Promise.all(handles.slice(0, max));
						await waitFor(() => pool.waiting === M);
						expect(pool.waiting).toBe(M);
						expect(pool.size).toBe(max); // never opened an (max+1)th backend
						expect(await backendCount(app)).toBe(max);

						// release the first batch; the parked ones resolve. Resolve them
						// sequentially (with max:1 only one slot frees at a time).
						for (const h of first) h.release();
						for (const hp of handles.slice(max)) {
							const h = await hp;
							const r = await h.client.query('select 1');
							expect((r.rows[0] as unknown[])[0]).toBe(1);
							h.release();
						}
						expect(pool.size).toBe(max);
					} finally {
						await pool.end();
					}
				});
			}

			test('FIFO fairness: parked waiters resolve in submission order', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const held = await pool.connect(); // occupies the only slot
					const order: number[] = [];
					const K = 5;
					const waiters = Array.from({ length: K }, (_, i) =>
						pool.acquire().then((c) => {
							order.push(i);
							return c;
						}));
					await waitFor(() => pool.waiting === K);

					// release one at a time; each frees exactly one waiter, in order
					held.release();
					for (let i = 0; i < K; i++) {
						const c = await waiters[i]!;
						pool.release(c);
					}
					expect(order).toEqual([0, 1, 2, 3, 4]);
				} finally {
					await pool.end();
				}
			});

			test('full pool: releasing one client immediately hands the conn to the oldest waiter', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const a = await pool.acquire();
					const waiterP = pool.acquire();
					await waitFor(() => pool.waiting === 1);
					pool.release(a); // no idle slot exists; must hand directly to the waiter
					const b = await waiterP;
					const r = await b.query('select 42');
					expect((r.rows[0] as unknown[])[0]).toBe(42);
					pool.release(b);
				} finally {
					await pool.end();
				}
			});

			test('backend-count invariant: 200 queries through max:5 never exceeds 5 backends', async () => {
				const app = appName();
				const pool = testPool({ max: 5, applicationName: app });
				let peak = 0;
				try {
					await Promise.all(
						Array.from({ length: 200 }, async (_, i) => {
							const r = await pool.query('select $1::int', [i]);
							peak = Math.max(peak, pool.size);
							return r;
						}),
					);
					expect(peak).toBeLessThanOrEqual(5);
					expect(pool.size).toBeLessThanOrEqual(5);
					expect(await backendCount(app)).toBeLessThanOrEqual(5);
				} finally {
					await pool.end();
				}
			});

			test('leak simulation: holding max clients parks the next acquire; releasing unblocks it', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					const h1 = await pool.connect();
					const h2 = await pool.connect();
					let resolved = false;
					const parked = pool.acquire().then((c) => {
						resolved = true;
						return c;
					});
					await waitFor(() => pool.waiting === 1);
					expect(resolved).toBe(false); // still parked, leaked clients never released

					h1.release();
					const c = await parked;
					expect(resolved).toBe(true);
					const r = await c.query('select 1');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
					pool.release(c);
					h2.release();
				} finally {
					await pool.end();
				}
			});
		});

		describe('release & checkout correctness', () => {
			test('releasing inside a .then() chain still delivers the result downstream', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					const out = await pool
						.query('select 7 as v') // implicit release happens in finally
						.then((r) => (r.rows[0] as unknown as unknown[])[0])
						.then((v) => (v as number) * 2);
					expect(out).toBe(14);
					expect(pool.idleCount).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('connect() client held across BEGIN/.../ROLLBACK stays on the SAME backend', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const { client, release } = await pool.connect();
					const p0 = await pid(client);
					await client.query('begin');
					await client.query('create temp table tx_probe(i int)');
					await client.query('insert into tx_probe values (1)');
					expect(client.inTransaction).toBe(true);
					const p1 = await pid(client);
					expect(p1).toBe(p0); // not auto-returned mid-transaction
					await client.query('rollback');
					expect(client.inTransaction).toBe(false);
					expect(await pid(client)).toBe(p0);
					release();
				} finally {
					await pool.end();
				}
			});

			test('client.end() directly then release(): conn removed from pool, not re-added to idle', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					const { client, release } = await pool.connect();
					expect(pool.size).toBe(1);
					await client.end(); // close it out from under the pool
					expect(client.state).toBe('closed');
					release(); // sees state==='closed' -> deletes from all, does NOT enter idle
					expect(pool.idleCount).toBe(0);
					expect(pool.size).toBe(0);
					// pool still serves new queries
					const r = await pool.query('select 1');
					expect((r.rows[0] as unknown as unknown[])[0]).toBe(1);
				} finally {
					await pool.end();
				}
			});

			// The `out` set makes a second release a no-op (covered in regression.test.ts for
			// acquire; here we pin the pool.connect() closure variant).
			test('connect() release() called twice is idempotent (no idle inflation)', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					const { release } = await pool.connect();
					release();
					release(); // second is a no-op
					expect(pool.idleCount).toBe(1);
					expect(pool.size).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test.todo('query on a client AFTER release() must reject (no release-token guard exists today)', () => {});
			test.todo('release(true) destroy-flag closes the conn and opens a replacement on next acquire', () => {});
		});

		describe('dead-connection eviction & refill', () => {
			test('backend killed mid-checkout is evicted on release; pool serves new queries', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					const { client, release } = await pool.connect();
					const victim = await pid(client);
					expect(pool.size).toBe(1);

					await side.query('select pg_terminate_backend($1)', [victim]);
					await waitFor(() => client.state === 'closed');

					release(); // closed -> removed from all (not idle)
					expect(pool.idleCount).toBe(0);
					expect(pool.size).toBe(0);

					const r = await pool.query('select 1'); // fresh backend opened
					expect((r.rows[0] as unknown as unknown[])[0]).toBe(1);
					expect(pool.size).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('max:1 reborn: kill the single backend, release, a parked waiter gets a fresh conn', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const { client, release } = await pool.connect();
					const victim = await pid(client);
					const waiterP = pool.acquire();
					await waitFor(() => pool.waiting === 1);

					await side.query('select pg_terminate_backend($1)', [victim]);
					await waitFor(() => client.state === 'closed');

					release(); // closed -> refill() opens a replacement for the waiter
					const fresh = await waiterP;
					expect(fresh.state).toBe('ready');
					const freshPid = await pid(fresh);
					expect(freshPid).not.toBe(victim);
					pool.release(fresh);
				} finally {
					await pool.end();
				}
			});

			test('recoverable statement error (23505) leaves the SAME client usable', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const { client, release } = await pool.connect();
					const p0 = await pid(client);
					await client.query('create temp table uq(id int primary key)');
					await client.query('insert into uq values (1)');
					const err = await caught(() => client.query('insert into uq values (1)'));
					expect((err as PgError).code).toBe('23505');
					// same backend, still ready
					const r = await client.query('select count(*)::int from uq');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
					expect(await pid(client)).toBe(p0);
					release();
				} finally {
					await pool.end();
				}
			});

			test('aborted-transaction state is rolled back before reuse (no in_failed_sql_transaction leak)', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const h1 = await pool.connect();
					await h1.client.query('begin');
					await caught(() => h1.client.query('select * from no_such_table_xyz')); // -> txStatus 'E'
					expect(h1.client.inTransaction).toBe(true);
					h1.release(); // failed tx -> ROLLBACK on release

					const h2 = await pool.connect(); // same physical conn (max=1)
					expect(h2.client.inTransaction).toBe(false);
					const r = await h2.client.query('select 1'); // not stuck in a failed tx
					expect((r.rows[0] as unknown[])[0]).toBe(1);
					h2.release();
				} finally {
					await pool.end();
				}
			});
		});

		describe('graceful shutdown (pool.end)', () => {
			test('after end() there are zero backends for the app; size/idleCount zeroed', async () => {
				const app = appName();
				const pool = testPool({ max: 3, applicationName: app });
				await pool.query('select 1');
				await pool.acquire().then((c) => pool.release(c));
				expect(pool.size).toBeGreaterThanOrEqual(1);
				await pool.end();
				expect(pool.size).toBe(0);
				expect(pool.idleCount).toBe(0);
				await new Promise((r) => setTimeout(r, 50)); // let the server reflect the closed sockets
				expect(await backendCount(app)).toBe(0);
			});

			test('acquire / query / connect after end() reject with "pool is closed"', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				await pool.end();
				const e1 = await caught(() => pool.acquire());
				const e2 = await caught(() => pool.query('select 1'));
				const e3 = await caught(() => pool.connect());
				for (const e of [e1, e2, e3]) expect((e as Error).message).toMatch(/pool is closed/);
			});

			test('end() is idempotent', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				await pool.query('select 1');
				await pool.end();
				await pool.end(); // resolves without throwing
				expect(pool.size).toBe(0);
			});

			test('end() always resolves: only-idle conns present', async () => {
				const pool = testPool({ max: 3, applicationName: appName() });
				await Promise.all([pool.query('select 1'), pool.query('select 2'), pool.query('select 3')]);
				expect(pool.idleCount).toBeGreaterThan(0);
				await pool.end(); // no hang
				expect(pool.size).toBe(0);
			});

			test('end() always resolves with more queued queries than max (mid-flight cut off)', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				// Warm up two READY conns first; ending a still-connecting conn is a separate
				// (known) edge. Here we exercise the queued/in-flight path against live conns.
				const warm = [await pool.connect(), await pool.connect()];
				for (const h of warm) h.release();
				expect(pool.idleCount).toBe(2);
				// fire more queries than capacity; some will be in-flight / queued at end()
				const inflight = Array.from(
					{ length: 6 },
					(_, i) => caught(() => pool.query('select pg_sleep(0.3), $1::int', [i])),
				);
				// the queries pipeline onto the two connections synchronously, so they are in flight already
				await pool.end(); // must resolve, not hang
				expect(pool.size).toBe(0);
				// cut-off queries settle (resolve or reject) — never hang
				const settled = await Promise.all(inflight);
				expect(settled.length).toBe(6);
			});

			test('end() rejects a connect() parked waiting for a slot (not silently dropped)', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				const held = await pool.acquire();
				void held;
				const parked = caught(() => pool.connect());
				await waitFor(() => pool.waiting === 1);
				await pool.end();
				expect(await parked).toBeInstanceOf(Error);
			});

			test.todo('end({drain}) finishes queued queries before closing (drain semantics not implemented)', () => {});
			test.todo('pool emits an "end" event on shutdown (no event API today)', () => {});
		});

		describe('dedicated client (pool.connect)', () => {
			test('connect() runs multiple SEQUENTIAL queries on the SAME backend; capacity drops by one', async () => {
				const pool = testPool({ max: 3, applicationName: appName() });
				try {
					const before = pool.size;
					const { client, release } = await pool.connect();
					expect(pool.size).toBe(before + 1);
					const p0 = await pid(client);
					for (let i = 0; i < 4; i++) {
						const r = await client.query('select pg_backend_pid()');
						expect((r.rows[0] as unknown[])[0]).toBe(p0);
					}
					release();
					expect(pool.idleCount).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('after connect()+release() the backend is reused and end() does not hang', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				const { client, release } = await pool.connect();
				const p0 = await pid(client);
				release();
				const { client: c2, release: r2 } = await pool.connect();
				expect(await pid(c2)).toBe(p0);
				r2();
				await pool.end(); // does not hang on the released conn
				expect(pool.size).toBe(0);
			});

			test('a reserved client that ran NO prior query still resolves and releases cleanly', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const { release } = await pool.connect(); // no query
					release();
					expect(pool.idleCount).toBe(1);
					const r = await pool.query('select 1');
					expect((r.rows[0] as unknown as unknown[])[0]).toBe(1);
				} finally {
					await pool.end();
				}
			});
		});

		describe('connect-error propagation', () => {
			test('unreachable backend: acquire() rejects and the failed conn is not retained', async () => {
				const pool = testPool({ ...UNREACHABLE, reconnect: false, applicationName: appName() });
				try {
					const err = await caught(() => pool.acquire());
					expect(err).toBeInstanceOf(Error);
					expect(pool.size).toBe(0); // open() catch deleted it from `all`
					// a second attempt also rejects cleanly (pool not crashed)
					const err2 = await caught(() => pool.query('select 1'));
					expect(err2).toBeInstanceOf(Error);
					expect(pool.size).toBe(0);
				} finally {
					await pool.end();
				}
			});

			test('failed acquire surfaces the error once as a catchable rejection (no crash)', async () => {
				const pool = testPool({ ...UNREACHABLE, reconnect: false, applicationName: appName() });
				try {
					const errs = await Promise.all([
						caught(() => pool.acquire()),
						caught(() => pool.acquire()),
					]);
					for (const e of errs) expect(e).toBeInstanceOf(Error);
				} finally {
					await pool.end();
				}
			});

			test('after a connect failure the pool still works against the reachable server', async () => {
				const app = appName();
				const bad = testPool({ ...UNREACHABLE, reconnect: false, applicationName: app });
				await caught(() => bad.acquire());
				expect(bad.size).toBe(0);
				await bad.end();
				// a properly-configured pool succeeds
				const good = testPool({ applicationName: app });
				try {
					const r = await good.query('select 1');
					expect((r.rows[0] as unknown as unknown[])[0]).toBe(1);
				} finally {
					await good.end();
				}
			});

			test.todo('refill() open-failure must eventually reject/retry the parked waiter (currently can wedge)', () => {});
		});

		describe('size / max configuration', () => {
			test('max undefined falls back to default 10', async () => {
				const app = appName();
				const pool = testPool({ applicationName: app }); // no max -> 10
				try {
					// hold 10 concurrent clients; an 11th must park
					const held = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
					expect(pool.size).toBe(10);
					let resolved11 = false;
					const eleventh = pool.acquire().then((c) => {
						resolved11 = true;
						return c;
					});
					await waitFor(() => pool.waiting === 1);
					expect(resolved11).toBe(false);
					expect(await backendCount(app)).toBe(10); // never opened an 11th
					held[0]!.release();
					const c = await eleventh;
					pool.release(c);
					for (const h of held.slice(1)) h.release();
				} finally {
					await pool.end();
				}
			});

			test('explicit max:N is honored: never more than N backends opened under load', async () => {
				const app = appName();
				const pool = testPool({ max: 4, applicationName: app });
				let peak = 0;
				try {
					await Promise.all(Array.from({ length: 30 }, async (_, i) => {
						await pool.query('select pg_sleep(0.02), $1::int', [i]);
						peak = Math.max(peak, await backendCount(app));
					}));
					expect(peak).toBeLessThanOrEqual(4);
				} finally {
					await pool.end();
				}
			});

			test.todo('min keeps that many idle conns established (no min support today)', () => {});
			test.todo('max:0 / disable-pooling semantics (config.max ?? 10 treats 0 as 0 -> would hang)', () => {});
		});

		describe('observability (stats)', () => {
			test('size/idleCount/waiting are numbers that track state', async () => {
				const pool = testPool({ max: 3, applicationName: appName() });
				try {
					expect(typeof pool.size).toBe('number');
					expect(typeof pool.idleCount).toBe('number');
					expect(typeof pool.waiting).toBe('number');
					const a = await pool.acquire();
					const b = await pool.acquire();
					expect(pool.size).toBe(2);
					expect(pool.idleCount).toBe(0);
					pool.release(a);
					expect(pool.idleCount).toBe(1);
					pool.release(b);
					expect(pool.idleCount).toBe(2);
					expect(pool.size).toBe(2);
				} finally {
					await pool.end();
				}
			});

			test('waiting reflects parked acquires and returns to 0 once slots free', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const a = await pool.acquire();
					const w1 = pool.acquire();
					const w2 = pool.acquire();
					await waitFor(() => pool.waiting === 2);
					expect(pool.waiting).toBe(2);
					expect(pool.idleCount).toBe(0);
					pool.release(a);
					const c1 = await w1;
					pool.release(c1);
					const c2 = await w2;
					pool.release(c2);
					expect(pool.waiting).toBe(0);
				} finally {
					await pool.end();
				}
			});
		});

		describe('multiple pools & config isolation', () => {
			test('two pools to different databases serve their own DB independently', async () => {
				const a = testPool({ database: TARGET.database, applicationName: appName() });
				const b = testPool({ database: 'postgres', applicationName: appName() });
				try {
					const ra = await a.query('select current_database()');
					const rb = await b.query('select current_database()');
					expect((ra.rows[0] as unknown as unknown[])[0]).toBe(TARGET.database);
					expect((rb.rows[0] as unknown as unknown[])[0]).toBe('postgres');
				} finally {
					await a.end();
					await b.end();
				}
			});

			test('endA() closes only pool A; pool B stays usable', async () => {
				const a = testPool({ max: 2, applicationName: appName() });
				const b = testPool({ max: 2, applicationName: appName() });
				try {
					await a.query('select 1');
					await b.query('select 1');
					await a.end();
					const e = await caught(() => a.query('select 1'));
					expect((e as Error).message).toMatch(/pool is closed/);
					const r = await b.query('select 99');
					expect((r.rows[0] as unknown as unknown[])[0]).toBe(99);
				} finally {
					await b.end();
				}
			});
		});

		describe('out-of-scope surface guards', () => {
			test('Pool has no sql`` template tag', () => {
				const pool = testPool({ applicationName: appName() });
				expect((pool as unknown as { sql?: unknown }).sql).toBeUndefined();
				void pool.end();
			});

			test('Pool exposes the COPY and cursor methods a connection has', () => {
				const pool = testPool({ applicationName: appName() });
				const p = pool as unknown as Record<string, unknown>;
				expect(typeof p.copyFrom).toBe('function');
				expect(typeof p.copyMany).toBe('function');
				expect(typeof p.copyTo).toBe('function');
				expect(typeof p.cursor).toBe('function'); // cursor() shipped 2026-07-10
				void pool.end();
			});

			test('reused conn + repeated named-statement queries do not error locally', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const { client, release } = await pool.connect(); // pin to one backend
					const r1 = await client.query('select $1::int as v', [1], { name: 'ps_pool' });
					const r2 = await client.query('select $1::int as v', [2], { name: 'ps_pool' });
					expect((r1.rows[0] as unknown[])[0]).toBe(1);
					expect((r2.rows[0] as unknown[])[0]).toBe(2);
					release();
				} finally {
					await pool.end();
				}
			});
		});

		describe('roadmap (unimplemented)', () => {
			test.todo('connectionTimeoutMillis: parked acquire rejects with a timeout instead of hanging', () => {});
			test.todo('per-acquire AbortSignal cancels a parked waiter', () => {});
			test.todo('idleTimeoutMillis: idle conn closed after timeout, stats drop', () => {});
			test.todo('maxLifetimeSeconds: conn older than lifetime closed+replaced on release', () => {});
			test.todo('per-new-connection setup/onconnect hook runs once per new backend', () => {});
			test.todo('search_path leak guard: DISCARD ALL / reset-on-release between checkouts', () => {});
			test.todo('pool emits idle/release event when a client becomes available', () => {});
		});

		describe('row mapper cache scope', () => {
			const mappersOf = (c: object) => (c as { rowMappers: unknown }).rowMappers;
			const shapeOf = (c: object, cols: { name: string; oid: number }[]) =>
				(c as { rowMappers: { forCols: (cols: unknown, mode: string) => unknown } }).rowMappers.forCols(cols, 'object');

			test("a pool's connections share one cache; another pool and a standalone connection do not", async () => {
				const a = testPool({ max: 2, applicationName: appName() });
				const b = testPool({ max: 1, applicationName: appName() });
				const solo = await testConnect();
				try {
					const [a1, a2] = await Promise.all([a.acquire(), a.acquire()]);
					expect(a1).not.toBe(a2);
					expect(mappersOf(a1)).toBe(mappersOf(a2));
					await a1.query('select 1::int as id, $1::text as name', ['x']);
					const cols = [{ name: 'id', oid: 23 }, { name: 'name', oid: 25 }];
					expect(shapeOf(a2, cols)).toBe(shapeOf(a1, cols));
					expect((await a2.query('select 2::int as id, $1::text as name', ['y'])).rows).toEqual([[2, 'y']]);

					const b1 = await b.acquire();
					expect(mappersOf(b1)).not.toBe(mappersOf(a1));
					expect(shapeOf(b1, cols)).not.toBe(shapeOf(a1, cols));
					expect(mappersOf(solo)).not.toBe(mappersOf(a1));
					a.release(a1);
					a.release(a2);
					b.release(b1);
				} finally {
					await Promise.all([a.end(), b.end(), solo.end()]);
				}
			});
		});

		describe('pipelined pool', () => {
			test('concurrent queries pipeline over the connections once the pool is full', async () => {
				const app = appName();
				const pool = testPool({ max: 2, applicationName: app });
				try {
					const rs = await Promise.all(Array.from({ length: 200 }, (_, i) => pool.query('select $1::int', [i])));
					expect(rs.map((r) => (r.rows[0] as unknown as unknown[])[0])).toEqual(
						Array.from({ length: 200 }, (_, i) => i),
					);
					expect(pool.size).toBe(2);
					expect(await backendCount(app)).toBe(2);
					const held = [await pool.connect(), await pool.connect()];
					expect(Math.max(...held.map((h) => h.client.stats.maxInflight))).toBeGreaterThan(1);
					for (const h of held) h.release();
				} finally {
					await pool.end();
				}
			});

			test('below max a query opens its own backend instead of queueing behind a slow one', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					await pool.query('select 1'); // one warm connection
					const start = Date.now();
					const [slow, fast] = [pool.query('select pg_sleep(0.5)'), pool.query('select 1')];
					await fast;
					expect(Date.now() - start).toBeLessThan(400);
					await slow;
				} finally {
					await pool.end();
				}
			});

			// At max, with every connection busy with shared queries, a checkout takes the one with the fewest in flight
			test('at max, a checkout takes the least-loaded connection', async () => {
				const pool = testPool({ max: 2, applicationName: appName() });
				try {
					const pid = 'select pg_backend_pid() as pid, pg_sleep(0.3)';
					const rs = Promise.all(Array.from({ length: 5 }, () => pool.query(pid, [], { mode: 'object' })));
					await new Promise((r) => setTimeout(r, 100)); // both open, all five dispatched
					const h = await pool.acquire();
					const counts = new Map<number, number>();
					for (const r of await rs) {
						const p = (r.rows[0] as unknown as { pid: number }).pid;
						counts.set(p, (counts.get(p) ?? 0) + 1);
					}
					expect(counts.size).toBe(2);
					const fewest = Math.min(...counts.values());
					const mine =
						((await h.query('select pg_backend_pid() as pid', [], { mode: 'object' })).rows[0] as unknown as {
							pid: number;
						}).pid;
					expect(counts.get(mine)).toBe(fewest);
					pool.release(h);
				} finally {
					await pool.end();
				}
			});

			test('a checked-out connection gets no shared queries', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const h = await pool.connect();
					let done = false;
					const q = pool.query('select 1').then(() => (done = true));
					await new Promise((r) => setTimeout(r, 50));
					expect(done).toBe(false);
					expect(pool.waiting).toBe(1);
					expect(h.client.stats.inflight + h.client.stats.queued).toBe(0);
					h.release();
					await q;
					expect(done).toBe(true);
				} finally {
					await pool.end();
				}
			});

			// The pool doesn't read a statement's text: a transaction is opened with pool.transaction(), which takes a
			// connection of its own. A BEGIN sent as plain SQL runs on the shared connection, so the statements pipelined
			// behind it run inside it (one xid for both). The pool ends that transaction when the connection is checked in.
			test('a BEGIN sent through pool.query runs on the shared connection, and the pool rolls it back at check-in', async () => {
				const pool = testPool({ max: 1, applicationName: appName() });
				try {
					const [, , res1, res2] = await Promise.all([
						pool.query('select 1'),
						pool.query('begin'),
						pool.query('select pg_current_xact_id()::text'),
						pool.query('select pg_current_xact_id()::text'),
					]);
					const h = await pool.connect();
					const res3 = h.client.inTransaction;
					h.release();

					expect(res1.rows[0]).toEqual(res2.rows[0]);
					expect(res3).toBe(false);
				} finally {
					await pool.end();
				}
			});

			test('pipeline: false still pipelines pool.pipeline()', async () => {
				const pool = testPool({ max: 1, applicationName: appName(), pipeline: false });
				try {
					const settled = await pool.pipeline(Array.from({ length: 10 }, (_, i) => pool.query('select $1::int', [i])));
					expect(settled.every((x) => x.status === 'fulfilled')).toBe(true);
					const h = await pool.connect();
					expect(h.client.stats.maxInflight).toBe(10);
					h.release();
				} finally {
					await pool.end();
				}
			});

			test('behind a transaction pooler a batch pipelines and pool.pipeline() does not', async () => {
				const pool = testPool({ max: 1, applicationName: appName(), pooler: true });
				try {
					await pool.pipeline(Array.from({ length: 5 }, (_, i) => pool.query('select $1::int', [i])));
					const h = await pool.connect();
					expect(h.client.stats.pipelineDepth).toBe(1);
					expect(h.client.stats.maxInflight).toBe(1); // each is its own transaction: one per round trip
					h.release();
					const r = await pool.batch(Array.from({ length: 5 }, (_, i) => pool.query('select $1::int', [i])), {
						metrics: true,
					});
					expect(r.metrics.roundTrips).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('pipeline: false keeps one query per connection', async () => {
				const pool = testPool({ max: 1, applicationName: appName(), pipeline: false });
				try {
					await Promise.all(Array.from({ length: 20 }, (_, i) => pool.query('select $1::int', [i])));
					const h = await pool.connect();
					expect(h.client.stats.maxInflight).toBe(1);
					h.release();
				} finally {
					await pool.end();
				}
			});
		});
	});

	suite.describe('prepare', () => {
		// `prepare` config: server-side named prepared statements, auto-disabled behind a transaction pooler.
		// The auto-detect tests are DB-free (constructor only); the behavior tests hit the local cluster.
		const { afterEach, describe, expect, test, testConnect } = suite;

		let open: Array<Awaited<ReturnType<typeof testConnect>>> = [];
		afterEach(async () => {
			for (const c of open) await c.end().catch(() => {});
			open = [];
		});

		describe('prepare behavior vs real PG (pg_prepared_statements)', () => {
			test('prepare:true creates the server-side named statement', async () => {
				const c = await testConnect({ prepare: true });
				open.push(c);
				await c.query('select 1 as x', [], { name: 'p_on' });
				const r = await c.query('select count(*)::int as n from pg_prepared_statements where name = $1', ['p_on'], {
					mode: 'object',
				});
				expect((r.rows[0] as { n: number }).n).toBe(1);
			});
			test('prepare:false ignores { name } — nothing prepared server-side', async () => {
				const c = await testConnect({ prepare: false });
				open.push(c);
				await c.query('select 1 as x', [], { name: 'p_off' }); // name ignored -> unnamed
				const r = await c.query('select count(*)::int as n from pg_prepared_statements', [], { mode: 'object' });
				expect((r.rows[0] as { n: number }).n).toBe(0); // no named statements at all
			});
			test('prepare:false stays correct + reusable across many named calls', async () => {
				const c = await testConnect({ prepare: false });
				open.push(c);
				for (let i = 0; i < 3; i++) {
					const r = await c.query('select $1::int4 as x', [i], { name: 'reused', mode: 'object' });
					expect((r.rows[0] as { x: number }).x).toBe(i);
				}
			});
		});
	});

	suite.describe('property-fuzz', () => {
		// Property-based & fuzz tests for Drizzle Postgres.
		//
		// PURE properties (no DB) exercise the four total-by-intent surfaces:
		//   - Parser.push framing (chunking-invariance + totality/safety on arbitrary bytes)
		//   - encodeParam totality + documented footguns
		//   - the registered text decoders (round-trips)
		//   - the W.* wire writers (structural self-consistency)
		// INTEGRATION properties (bounded, fixed seed) round-trip generated values
		// INSERT -> SELECT through tables of the run's own (real tables, so a stateless driver keeps them between statements).
		// Source-grounded notes:
		//   - Parser.push HAS a `len < 4` guard (protocol.ts) -> throws "invalid backend
		//     message length" rather than looping; the plan's "todo:feature negative-length"
		//     case is therefore asserted as the ACTUAL (already-fixed) behavior.
		//   - W.bind HAS a `> 65535` guard -> throws "too many bind parameters"; likewise
		//     asserted as actual behavior, not a todo.
		//   - encodeParam routes the fallback through String(v); String(Symbol()) does NOT
		//     throw (returns "Symbol(...)"), so we assert that instead of a throw.
		const { afterAll, beforeAll, describe, expect, test, testConnect } = suite;

		const SEED = 42;

		// --- byte helpers (independent re-implementation of the wire primitives) ---
		const u16 = (n: number) => {
			const b = Buffer.allocUnsafe(2);
			b.writeUInt16BE(n);
			return b;
		};
		const i32b = (n: number) => {
			const b = Buffer.allocUnsafe(4);
			b.writeInt32BE(n);
			return b;
		};
		const frame = (type: string, payload: Buffer) =>
			Buffer.concat([Buffer.from(type, 'latin1'), i32b(payload.length + 4), payload]);
		const noNul = (s: string) => !s.includes(' ');
		const msgKey = (m: RawMessage) => `${m.type}:${m.body.toString('hex')}`;

		// =====================================================================
		// PURE: Parser framing — chunking-invariance
		// =====================================================================
		describe('Parser framing — chunking-invariance (associative over re-splits)', () => {
			const typeArb = fc.integer({ min: 33, max: 126 }).map((c) => String.fromCharCode(c));
			const frameArb = fc.record({
				type: typeArb,
				payload: fc.uint8Array({ maxLength: 48 }).map((u) => Buffer.from(u)),
			});
			const framesArb = fc.array(frameArb, { minLength: 1, maxLength: 8 });

			test('any re-split of a multi-message buffer yields the identical message sequence', () => {
				fc.assert(
					fc.property(framesArb, fc.array(fc.nat(), { maxLength: 24 }), (frames, rawCuts) => {
						const full = Buffer.concat(frames.map((f) => frame(f.type, f.payload)));
						const expected = new Parser().push(full).map(msgKey);

						const cuts = [...new Set(rawCuts.map((c) => c % (full.length + 1)))].sort((a, b) => a - b);
						const bounds = [0, ...cuts, full.length];
						const p = new Parser();
						const got: RawMessage[] = [];
						for (let i = 0; i < bounds.length - 1; i++) {
							got.push(...p.push(full.subarray(bounds[i]!, bounds[i + 1]!)));
						}
						expect(got.map(msgKey)).toEqual(expected);
					}),
					{ seed: SEED, numRuns: 300 },
				);
			});

			test('byte-at-a-time feeding reconstructs the identical sequence', () => {
				fc.assert(
					fc.property(framesArb, (frames) => {
						const full = Buffer.concat(frames.map((f) => frame(f.type, f.payload)));
						const expected = new Parser().push(full).map(msgKey);
						const p = new Parser();
						const got: RawMessage[] = [];
						for (const byte of full) got.push(...p.push(Buffer.from([byte])));
						expect(got.map(msgKey)).toEqual(expected);
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});

			test('interleaved empty (zero-byte) pushes produce no spurious/dropped messages', () => {
				fc.assert(
					fc.property(framesArb, fc.array(fc.nat(), { maxLength: 16 }), (frames, rawCuts) => {
						const full = Buffer.concat(frames.map((f) => frame(f.type, f.payload)));
						const expected = new Parser().push(full).map(msgKey);
						const cuts = [...new Set(rawCuts.map((c) => c % (full.length + 1)))].sort((a, b) => a - b);
						const bounds = [0, ...cuts, full.length];
						const p = new Parser();
						const got: RawMessage[] = [];
						for (let i = 0; i < bounds.length - 1; i++) {
							got.push(...p.push(Buffer.alloc(0))); // empty push between chunks
							got.push(...p.push(full.subarray(bounds[i]!, bounds[i + 1]!)));
						}
						got.push(...p.push(Buffer.alloc(0)));
						expect(got.map(msgKey)).toEqual(expected);
					}),
					{ seed: SEED, numRuns: 150 },
				);
			});

			test('a trailing partial message yields nothing until the remainder arrives', () => {
				const full = Buffer.concat([frame('Z', Buffer.from([0x49])), frame('C', Buffer.from('SELECT 1\0'))]);
				fc.assert(
					fc.property(fc.integer({ min: 1, max: full.length - 1 }), (cut) => {
						const p = new Parser();
						const first = p.push(full.subarray(0, cut));
						const rest = p.push(full.subarray(cut));
						expect([...first, ...rest].map(msgKey)).toEqual(new Parser().push(full).map(msgKey));
					}),
					{ seed: SEED, numRuns: 100 },
				);
			});

			test('empty-body messages (len=4) are framed with a zero-length body at any boundary', () => {
				const full = Buffer.concat([
					Buffer.from([0x31, 0, 0, 0, 4]), // ParseComplete
					Buffer.from([0x32, 0, 0, 0, 4]), // BindComplete
					Buffer.from([0x6e, 0, 0, 0, 4]), // NoData
				]);
				fc.assert(
					fc.property(fc.integer({ min: 0, max: full.length }), (cut) => {
						const p = new Parser();
						const out = [...p.push(full.subarray(0, cut)), ...p.push(full.subarray(cut))];
						expect(out.map((m) => m.type)).toEqual(['1', '2', 'n']);
						for (const m of out) expect(m.body.length).toBe(0);
					}),
					{ seed: SEED, numRuns: 60 },
				);
			});
		});

		// =====================================================================
		// PURE: Parser totality & safety on arbitrary bytes
		// =====================================================================
		describe('Parser totality / safety on arbitrary bytes', () => {
			test('arbitrary bytes (any chunking) never throw RangeError and never hang', () => {
				fc.assert(
					fc.property(fc.uint8Array({ maxLength: 512 }), fc.array(fc.nat(), { maxLength: 16 }), (u, rawCuts) => {
						const full = Buffer.from(u);
						const cuts = [...new Set(rawCuts.map((c) => (full.length ? c % (full.length + 1) : 0)))].sort((a, b) =>
							a - b
						);
						const bounds = [0, ...cuts, full.length];
						const p = new Parser();
						try {
							for (let i = 0; i < bounds.length - 1; i++) p.push(full.subarray(bounds[i]!, bounds[i + 1]!));
						} catch (e) {
							// The only permitted throw is the length-guard; never a RangeError from
							// reading past the end of the buffer.
							expect((e as Error).message).toMatch(/invalid backend message length/);
						}
						expect(true).toBe(true); // reaching here means we did not hang/loop
					}),
					{ seed: SEED, numRuns: 400 },
				);
			}, 15000);

			test('negative declared length (FF FF FF FF) throws the guard, no infinite loop', () => {
				// protocol.ts has `if (len < 4) throw` — the missing-guard footgun is already fixed.
				expect(() => new Parser().push(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff, 0x00]))).toThrow(
					/invalid backend message length/,
				);
			});

			test('sub-minimum length (< 4) throws the guard', () => {
				fc.assert(
					fc.property(fc.integer({ min: -2147483648, max: 3 }), (len) => {
						expect(() => new Parser().push(Buffer.concat([Buffer.from([0x44]), i32b(len)]))).toThrow(
							/invalid backend message length/,
						);
					}),
					{ seed: SEED, numRuns: 60 },
				);
			});

			test('declared length larger than available bytes waits (no out-of-bounds read)', () => {
				fc.assert(
					fc.property(fc.uint8Array({ minLength: 1, maxLength: 30 }).map((u) => Buffer.from(u)), (payload) => {
						const full = frame('D', payload);
						const cut = Math.max(5, full.length - 1); // leave at least one payload byte missing
						const p = new Parser();
						expect(p.push(full.subarray(0, cut))).toEqual([]); // waits
						const out = p.push(full.subarray(cut)); // completes
						expect(out.length).toBe(1);
						expect(out[0]!.body.equals(payload)).toBe(true);
					}),
					{ seed: SEED, numRuns: 100 },
				);
			});

			test("garbage type bytes are framed verbatim (type interpretation is the caller's job)", () => {
				fc.assert(
					fc.property(fc.integer({ min: 0, max: 255 }), fc.uint8Array({ maxLength: 16 }), (typeByte, u) => {
						const payload = Buffer.from(u);
						const buf = Buffer.concat([Buffer.from([typeByte]), i32b(payload.length + 4), payload]);
						const out = new Parser().push(buf);
						expect(out.length).toBe(1);
						expect(out[0]!.type).toBe(String.fromCharCode(typeByte));
						expect(out[0]!.body.equals(payload)).toBe(true);
					}),
					{ seed: SEED, numRuns: 100 },
				);
			});
		});

		// =====================================================================
		// PURE: parseDataRow / parseRowDescription on synthetic bodies
		// =====================================================================
		describe('parseDataRow / parseRowDescription — synthetic bodies', () => {
			test('parseDataRow preserves cell positions incl. NULL (-1)', () => {
				const cellArb = fc.option(fc.uint8Array({ maxLength: 12 }).map((u) => Buffer.from(u)), { nil: null });
				fc.assert(
					fc.property(fc.array(cellArb, { maxLength: 12 }), (cells) => {
						const parts: Buffer[] = [u16(cells.length)];
						for (const c of cells) parts.push(c == null ? i32b(-1) : Buffer.concat([i32b(c.length), c]));
						const decoded = parseDataRow(Buffer.concat(parts));
						expect(decoded.length).toBe(cells.length);
						for (let i = 0; i < cells.length; i++) {
							const exp = cells[i];
							if (exp == null) expect(decoded[i]).toBeNull();
							else expect((decoded[i] as Buffer).equals(exp)).toBe(true);
						}
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});

			test('parseRowDescription parses names + fixed 18-byte tail for each field', () => {
				const fieldArb = fc.record({
					name: fc.string({ maxLength: 20 }).filter(noNul),
					oid: fc.integer({ min: 0, max: 2147483647 }),
					format: fc.constantFrom(0, 1),
				});
				fc.assert(
					fc.property(fc.array(fieldArb, { maxLength: 8 }), (fields) => {
						const parts: Buffer[] = [u16(fields.length)];
						for (const f of fields) {
							parts.push(
								Buffer.from(f.name + '\0', 'utf8'),
								i32b(0), // tableOid
								u16(0), // columnId
								i32b(f.oid), // dataTypeOid
								u16(4), // dataTypeSize (as u16 here)
								i32b(-1), // typeModifier
								u16(f.format), // format
							);
						}
						const decoded = parseRowDescription(Buffer.concat(parts));
						expect(decoded.length).toBe(fields.length);
						for (let i = 0; i < fields.length; i++) {
							expect(decoded[i]!.name).toBe(fields[i]!.name);
							expect(decoded[i]!.dataTypeOid).toBe(fields[i]!.oid);
							expect(decoded[i]!.format).toBe(fields[i]!.format);
						}
					}),
					{ seed: SEED, numRuns: 150 },
				);
			});

			test('zero-column / zero-field bodies decode to empty arrays', () => {
				expect(parseDataRow(u16(0))).toEqual([]);
				expect(parseRowDescription(u16(0))).toEqual([]);
			});
		});

		// =====================================================================
		// PURE: encodeParam totality & footguns
		// =====================================================================
		describe('encodeParam — totality & footguns', () => {
			test('total over a wide arbitrary of JS values: returns {format∈{0,1}, bytes:Buffer|null}', () => {
				const valArb = fc.oneof(
					fc.string().filter(noNul),
					fc.double(),
					fc.integer(),
					fc.boolean(),
					fc.date({ noInvalidDate: true }),
					fc.uint8Array({ maxLength: 24 }).map((u) => Buffer.from(u)),
					fc.constant(null),
					fc.constant(undefined),
					fc.jsonValue(),
				);
				fc.assert(
					fc.property(valArb, (v) => {
						const r = encodeParam(v);
						expect(r.format === 0 || r.format === 1).toBe(true);
						expect(r.bytes === null || Buffer.isBuffer(r.bytes)).toBe(true);
					}),
					{ seed: SEED, numRuns: 500 },
				);
			});

			test('any string containing a NUL byte throws the documented client-side error', () => {
				fc.assert(
					fc.property(fc.string(), fc.string(), (a, b) => {
						const withNul = a.replaceAll('\0', '') + '\0' + b.replaceAll('\0', '');
						expect(() => encodeParam(withNul)).toThrow(/NUL byte \(0x00\)/);
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});

			test('Date over generated dates -> ISO-8601 text, format 0', () => {
				fc.assert(
					fc.property(fc.date({ noInvalidDate: true }), (d) => {
						const r = encodeParam(d);
						expect(r.format).toBe(0);
						expect(r.bytes?.toString('utf8')).toBe(d.toISOString());
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});

			test('plain objects -> JSON.stringify; ARRAYS -> PG array literal (changed with the array-params work)', () => {
				fc.assert(
					fc.property(fc.object(), (v) => {
						fc.pre(!Array.isArray(v)); // arrays covered below
						const r = encodeParam(v);
						expect(r.format).toBe(0);
						expect(r.bytes?.toString('utf8')).toBe(JSON.stringify(v));
					}),
					{ seed: SEED, numRuns: 200 },
				);
				fc.assert(
					fc.property(fc.array(fc.jsonValue()), (v) => {
						const r = encodeParam(v);
						expect(r.format).toBe(0);
						expect(r.bytes?.toString('utf8')).toBe(arrayLiteral(v)); // JS array -> '{…}' literal, NOT JSON
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});

			test('a custom toJSON is honored once (no double-escaping)', () => {
				const v = { toJSON: () => ({ wrapped: 1 }) };
				expect(encodeParam(v).bytes?.toString('utf8')).toBe('{"wrapped":1}');
			});

			test('encoding does not mutate the caller value/array', () => {
				const arr = [1, 'a', true];
				const before = JSON.stringify(arr);
				arr.forEach((x) => encodeParam(x));
				encodeParam(arr);
				expect(JSON.stringify(arr)).toBe(before);
			});

			// --- documented footguns (actual behavior, source-derived) ---
			test('footgun: BigInt -> decimal text (does NOT throw)', () => {
				fc.assert(
					fc.property(fc.bigInt(), (n) => {
						const r = encodeParam(n);
						expect(r.format).toBe(0);
						expect(r.bytes?.toString('utf8')).toBe(n.toString());
					}),
					{ seed: SEED, numRuns: 100 },
				);
			});

			test('footgun: Symbol -> String(sym) "Symbol(...)" (String() does not throw on symbols)', () => {
				// note: the plan expected a throw, but `String(Symbol('x'))` returns "Symbol(x)";
				// only string concatenation throws. encodeParam uses String(v), so no throw.
				expect(encodeParam(Symbol('x')).bytes?.toString('utf8')).toBe('Symbol(x)');
			});

			test('footgun: Promise -> JSON.stringify -> "{}" (silent, known limitation)', () => {
				expect(encodeParam(Promise.resolve(1)).bytes?.toString('utf8')).toBe('{}');
			});
		});

		// =====================================================================
		// PURE: decoder round-trips / totality
		// =====================================================================
		describe('decoders — round-trips & totality', () => {
			const numericOids = [21, 23, 26, 700, 701];

			test('integer text decoders (int2/int4/oid) round-trip safe ints', () => {
				fc.assert(
					fc.property(fc.constantFrom(21, 23, 26), fc.integer(), (oid, n) => {
						const dec = decoderFor(oid, defaultDecoders);
						expect(dec(Buffer.from(String(n), 'utf8'))).toBe(n);
					}),
					{ seed: SEED, numRuns: 300 },
				);
			});

			test('float decoders (float4/float8) round-trip via String/Number', () => {
				fc.assert(
					fc.property(fc.constantFrom(700, 701), fc.double({ noNaN: true, noDefaultInfinity: true }), (oid, x) => {
						const dec = decoderFor(oid, defaultDecoders);
						const got = dec(Buffer.from(String(x), 'utf8')) as number;
						expect(Object.is(got, Object.is(x, -0) ? 0 : x)).toBe(true);
					}),
					{ seed: SEED, numRuns: 300 },
				);
			});

			test('numeric text decoders never throw on arbitrary bytes (totality)', () => {
				fc.assert(
					fc.property(fc.constantFrom(...numericOids), fc.uint8Array({ maxLength: 64 }), (oid, u) => {
						const dec = decoderFor(oid, defaultDecoders);
						expect(() => dec(Buffer.from(u))).not.toThrow();
					}),
					{ seed: SEED, numRuns: 300 },
				);
			});

			test('bool decoder: leading 0x74 (t) -> true, else false', () => {
				const dec = decoderFor(16, defaultDecoders);
				expect(dec(Buffer.from('t'))).toBe(true);
				expect(dec(Buffer.from('f'))).toBe(false);
				fc.assert(
					fc.property(fc.uint8Array({ minLength: 1, maxLength: 8 }), (u) => {
						expect(dec(Buffer.from(u))).toBe(u[0] === 0x74);
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});

			test('bytea decoder round-trips any buffer via \\x-hex encoding', () => {
				const dec = decoderFor(17, defaultDecoders);
				fc.assert(
					fc.property(fc.uint8Array({ maxLength: 64 }), (u) => {
						const buf = Buffer.from(u);
						const text = Buffer.from('\\x' + buf.toString('hex'), 'utf8');
						expect((dec(text) as Buffer).equals(buf)).toBe(true);
					}),
					{ seed: SEED, numRuns: 300 },
				);
			});

			test('json/jsonb decoders deep-equal over valid JSON; total on valid JSON', () => {
				fc.assert(
					fc.property(fc.constantFrom(114, 3802), fc.jsonValue(), (oid, v) => {
						const dec = decoderFor(oid, defaultDecoders);
						expect(dec(Buffer.from(JSON.stringify(v), 'utf8'))).toEqual(v as never);
					}),
					{ seed: SEED, numRuns: 300 },
				);
			});

			test('unknown OID falls back to a UTF-8 string', () => {
				fc.assert(
					fc.property(fc.string().filter(noNul), (s) => {
						const dec = decoderFor(999999, defaultDecoders);
						expect(dec(Buffer.from(s, 'utf8'))).toBe(s);
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});
		});

		// =====================================================================
		// PURE: wire writers — structural invariants
		// =====================================================================
		describe('W.* writers — structural invariants', () => {
			test('every framed writer has a self-consistent int32 length', () => {
				fc.assert(
					fc.property(fc.string({ maxLength: 24 }).filter(noNul), (s) => {
						const framed = [
							W.password(s),
							W.parse(s, 'select ' + (s.length ? '1' : '2')),
							W.describe('S', s),
							W.describe('P', s),
							W.execute(s, 0),
							W.close('P', s),
							W.sync(),
							W.flush(),
							W.terminate(),
							W.copyFail(s),
						];
						for (const buf of framed) expect(buf.readInt32BE(1)).toBe(buf.length - 1);
						// startup has no type byte: its length prefix covers itself.
						const su = W.startup({ user: s || 'u' });
						expect(su.readInt32BE(0)).toBe(su.length);
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});

			test('W.startup round-trips key/value pairs and is NUL-terminated', () => {
				const keyArb = fc.string({ minLength: 1, maxLength: 10 }).filter(noNul);
				const valArb = fc.string({ maxLength: 10 }).filter(noNul);
				fc.assert(
					fc.property(fc.dictionary(keyArb, valArb, { maxKeys: 6 }), (params) => {
						const b = W.startup(params);
						expect(b.readInt32BE(0)).toBe(b.length);
						expect(b.readInt32BE(4)).toBe(196608);
						expect(b[b.length - 1]).toBe(0);
						let off = 8;
						const got: Record<string, string> = {};
						while (b[off] !== 0 && off < b.length - 1) {
							let e = off;
							while (b[e] !== 0) e += 1;
							const k = b.toString('utf8', off, e);
							off = e + 1;
							let e2 = off;
							while (b[e2] !== 0) e2 += 1;
							got[k] = b.toString('utf8', off, e2);
							off = e2 + 1;
						}
						expect(got).toEqual(params);
					}),
					{ seed: SEED, numRuns: 200 },
				);
			});

			test('W.parse rejects SQL containing NUL; clean SQL round-trips both C-strings', () => {
				fc.assert(
					fc.property(fc.string().filter(noNul), fc.string().filter(noNul), (name, sql) => {
						const b = W.parse(name, sql);
						expect(b[0]).toBe(0x50);
						expect(b.includes(Buffer.from(name + '\0', 'utf8'))).toBe(true);
						expect(b.includes(Buffer.from(sql + '\0', 'utf8'))).toBe(true);
					}),
					{ seed: SEED, numRuns: 200 },
				);
				expect(() => W.parse('', 'select 1\0; drop')).toThrow(/NUL/);
			});

			test('W.bind is structurally valid and re-parses to its inputs', () => {
				const epArb: fc.Arbitrary<EncodedParam> = fc.oneof(
					fc.constant({ format: 0, bytes: null } as EncodedParam),
					fc.uint8Array({ maxLength: 16 }).map((u) => ({ format: 0, bytes: Buffer.from(u) }) as EncodedParam),
				);
				fc.assert(
					fc.property(
						fc.string({ maxLength: 8 }).filter(noNul),
						fc.string({ maxLength: 8 }).filter(noNul),
						fc.array(epArb, { maxLength: 30 }),
						fc.constantFrom(0, 1),
						(portal, stmt, params, rf) => {
							const b = W.bind(portal, stmt, params, rf);
							expect(b[0]).toBe(0x42);
							expect(b.readInt32BE(1)).toBe(b.length - 1);
							let off = 5;
							// portal cstr
							let e = off;
							while (b[e] !== 0) e += 1;
							expect(b.toString('utf8', off, e)).toBe(portal);
							off = e + 1;
							// statement cstr
							e = off;
							while (b[e] !== 0) e += 1;
							expect(b.toString('utf8', off, e)).toBe(stmt);
							off = e + 1;
							// both param-count int16s equal params.length
							expect(b.readUInt16BE(off)).toBe(params.length);
							off += 2 + params.length * 2; // skip per-param format codes
							expect(b.readUInt16BE(off)).toBe(params.length);
							off += 2;
							for (const p of params) {
								const len = b.readInt32BE(off);
								off += 4;
								if (p.bytes == null) {
									expect(len).toBe(-1);
								} else {
									expect(len).toBe(p.bytes.length);
									expect(b.subarray(off, off + len).equals(p.bytes)).toBe(true);
									off += len;
								}
							}
							// trailing single result-format code
							expect(b.readUInt16BE(off)).toBe(1);
							expect(b.readUInt16BE(off + 2)).toBe(rf);
						},
					),
					{ seed: SEED, numRuns: 300 },
				);
			});

			test('W.bind rejects > 65535 params with a clear client-side error (guard present)', () => {
				const many = new Array(65536).fill({ format: 0, bytes: null }) as EncodedParam[];
				expect(() => W.bind('', '', many)).toThrow(/too many bind parameters/);
			});
		});

		// =====================================================================
		// INTEGRATION: value INSERT -> SELECT round-trips (bounded, fixed seed)
		// =====================================================================
		describe('value round-trips: INSERT $1 -> SELECT (through tables of their own)', () => {
			let c: Connection;
			const RUN = Math.random().toString(36).slice(2, 8);
			const T = (name: string) => `${name}_${RUN}`;
			const TABLES = ['rt_t', 'rt_i4', 'rt_i8', 'rt_n', 'rt_f8', 'rt_bool', 'rt_bytea', 'rt_jsonb'];

			beforeAll(async () => {
				c = await testConnect();
				await c.query('set extra_float_digits = 3'); // exact float8 text round-trip
				await c.query(`create table ${T('rt_t')} (v text)`);
				await c.query(`create table ${T('rt_i4')} (v int4)`);
				await c.query(`create table ${T('rt_i8')} (v int8)`);
				await c.query(`create table ${T('rt_n')} (v numeric)`);
				await c.query(`create table ${T('rt_f8')} (v float8)`);
				await c.query(`create table ${T('rt_bool')} (v bool)`);
				await c.query(`create table ${T('rt_bytea')} (v bytea)`);
				await c.query(`create table ${T('rt_jsonb')} (v jsonb)`);
			});
			afterAll(async () => {
				if (c) {
					await c.query(`drop table if exists ${TABLES.map(T).join(', ')}`);
					await c.end();
				}
			});

			const rt = async (table: string, value: unknown): Promise<unknown> => {
				const r = await c.query(`insert into ${T(table)} (v) values ($1) returning v`, [value]);
				return (r.rows[0] as unknown[])[0];
			};

			test('text: arbitrary (non-NUL) strings survive byte-for-byte', async () => {
				await fc.assert(
					fc.asyncProperty(fc.string().filter(noNul), async (s) => {
						expect(await rt('rt_t', s)).toBe(s);
					}),
					{ seed: SEED, numRuns: 80 },
				);
			});

			test('text: tricky escaping/regression strings survive', async () => {
				const cases = [
					'',
					' ',
					'\\',
					'\\\\',
					'a\\nb',
					'\n',
					'\t',
					"o'brien",
					'"quoted"',
					'%s',
					'$1',
					'café ☕ 漢字',
					'   leading',
				];
				for (const s of cases) expect(await rt('rt_t', s)).toBe(s);
			});

			test('int4: safe integers decode back to the same number', async () => {
				await fc.assert(
					fc.asyncProperty(fc.integer(), async (n) => {
						expect(await rt('rt_i4', n)).toBe(n);
					}),
					{ seed: SEED, numRuns: 80 },
				);
			});

			test('int8: full signed-64 bigints decode to exact BigInt', async () => {
				await fc.assert(
					fc.asyncProperty(fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }), async (v) => {
						expect(await rt('rt_i8', v)).toBe(v);
					}),
					{ seed: SEED, numRuns: 80 },
				);
			});

			test('numeric: exact canonical literals are preserved (scale, no truncation)', async () => {
				const cases = ['12345678901234567890.12345', '0.0268', '0.30', '-1.5', '0', '100', '-0.00010'];
				for (const s of cases) expect(await rt('rt_n', s)).toBe(s);
			});

			test('numeric: re-binding a decoded value is idempotent (no float coercion)', async () => {
				const digit = fc.constantFrom('0', '1', '2', '3', '4', '5', '6', '7', '8', '9');
				const numStr = fc
					.tuple(
						fc.constantFrom('', '-'),
						fc.array(digit, { minLength: 1, maxLength: 18 }),
						fc.array(digit, { maxLength: 8 }),
					)
					.map(([sg, ip, fp]) => sg + ip.join('') + (fp.length ? '.' + fp.join('') : ''));
				await fc.assert(
					fc.asyncProperty(numStr, async (s) => {
						const s1 = (await rt('rt_n', s)) as string;
						const s2 = (await rt('rt_n', s1)) as string;
						expect(s2).toBe(s1);
					}),
					{ seed: SEED, numRuns: 80 },
				);
			});

			test('float8: exact round-trip incl. NaN/±Inf; -0 collapses to 0 via text', async () => {
				await fc.assert(
					fc.asyncProperty(fc.double(), async (x) => {
						const got = await rt('rt_f8', x);
						const expected = Object.is(x, -0) ? 0 : x; // String(-0) === "0"
						expect(Object.is(got, expected)).toBe(true);
					}),
					{ seed: SEED, numRuns: 80 },
				);
			});

			test('bool: booleans decode to the matching JS boolean', async () => {
				await fc.assert(
					fc.asyncProperty(fc.boolean(), async (b) => {
						expect(await rt('rt_bool', b)).toBe(b);
					}),
					{ seed: SEED, numRuns: 30 },
				);
			});

			test('bytea: random byte buffers (incl. empty, incl. \\x-looking) round-trip', async () => {
				await fc.assert(
					fc.asyncProperty(fc.uint8Array({ maxLength: 256 }), async (u) => {
						const buf = Buffer.from(u);
						const got = await rt('rt_bytea', buf);
						expect(Buffer.isBuffer(got)).toBe(true);
						expect((got as Buffer).equals(buf)).toBe(true);
					}),
					{ seed: SEED, numRuns: 80 },
				);
			});

			test('jsonb: values parse back deep-equal (modulo key order)', async () => {
				const canon = (v: unknown): unknown =>
					Array.isArray(v)
						? v.map(canon)
						: v && typeof v === 'object'
						? Object.fromEntries(
							Object.keys(v as Record<string, unknown>).sort().map((
								k,
							) => [k, canon((v as Record<string, unknown>)[k])]),
						)
						: v;
				const safeStr = fc.string().filter((s) => !s.includes(' ')); // jsonb forbids   in strings
				const scalar = fc.oneof(
					safeStr,
					fc.boolean(),
					fc.constant(null),
					fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }),
				);
				const jsonArb = fc.oneof(
					scalar,
					fc.array(scalar, { maxLength: 6 }),
					fc.dictionary(safeStr, scalar, { maxKeys: 6 }),
				);
				await fc.assert(
					fc.asyncProperty(jsonArb, async (v) => {
						const got = await rt('rt_jsonb', JSON.stringify(v));
						expect(canon(got)).toEqual(canon(v) as never);
					}),
					{ seed: SEED, numRuns: 60 },
				);
			});

			test('NULL round-trip: binding null stores SQL NULL and decodes back to null', async () => {
				for (const table of ['rt_t', 'rt_i4', 'rt_i8', 'rt_n', 'rt_f8', 'rt_bool', 'rt_bytea', 'rt_jsonb']) {
					const r = await c.query(`insert into ${T(table)} (v) values ($1) returning v, (v is null) as isnull`, [null]);
					const row = r.rows[0] as unknown[];
					expect(row[0]).toBeNull();
					expect(row[1]).toBe(true);
				}
			});

			test('empty-value round-trips are distinct from NULL', async () => {
				expect(await rt('rt_t', '')).toBe(''); // empty string != null
				const eb = await rt('rt_bytea', Buffer.alloc(0));
				expect(Buffer.isBuffer(eb)).toBe(true);
				expect((eb as Buffer).length).toBe(0);
			});

			test.todo('empty-array param to = ANY($1) returns zero rows (array binds as JSON today, unsupported)', () => {});
		});

		// =====================================================================
		// INTEGRATION: stress / chaos cross-checks + out-of-scope guards
		// =====================================================================
		describe('stress & out-of-scope guards', () => {
			let c: Connection;
			beforeAll(async () => {
				c = await testConnect();
			});
			afterAll(async () => {
				if (c) await c.end();
			});

			test('a fuzzed mix of queries on one connection all return correct results in order', async () => {
				await fc.assert(
					fc.asyncProperty(fc.array(fc.integer(), { minLength: 1, maxLength: 10 }), async (ns) => {
						const results = await Promise.all(ns.map((n) => c.query('select $1::int4 as v', [n])));
						results.forEach((r, i) => expect((r.rows[0] as unknown[])[0]).toBe(ns[i]));
					}),
					{ seed: SEED, numRuns: 25 },
				);
			});

			test('large multi-MB text param forces multi-chunk framing and reassembles intact', async () => {
				const big = 'a'.repeat(2_000_000) + '∆end';
				const r = await c.query('select $1::text as v', [big]);
				expect((r.rows[0] as unknown[])[0]).toBe(big);
			}, 20000);

			test('large random bytea param reassembles intact across TCP chunks', async () => {
				const buf = Buffer.alloc(1_000_000);
				for (let i = 0; i < buf.length; i++) buf[i] = (i * 2654435761) & 0xff;
				const r = await c.query('select $1::bytea as v', [buf]);
				expect(((r.rows[0] as unknown[])[0] as Buffer).equals(buf)).toBe(true);
			}, 20000);

			test('out-of-scope: multi-statement string is rejected (no simple-query fallback)', async () => {
				let err: unknown;
				try {
					await c.query('select 1; select 2');
				} catch (e) {
					err = e;
				}
				expect(err).toBeInstanceOf(PgError);
			});

			test('out-of-scope: a value param cannot act as an identifier (syntax error at $1)', async () => {
				let err: unknown;
				try {
					await c.query('select * from $1', ['some_table']);
				} catch (e) {
					err = e;
				}
				expect(err).toBeInstanceOf(PgError);
			});
		});
	});

	suite.describe('raw-params', () => {
		// rawParams(): pre-encoded Bind parameters — the request-side mirror of mode:'wire'. The driver
		// writes the caller's format codes + value bytes VERBATIM into Bind: no encodeValueInto, no binary
		// param plan, no coercion. Built for the httpostgres gateway (binary request envelope): a remote
		// client encodes with the driver's own encoder and the bytes cross unchanged.
		const { TEST_TIMEOUT, caught, describe, expect, test, testConnect } = suite;

		const t = (s: string) => Buffer.from(s, 'utf8');

		describe('rawParams()', () => {
			test('text values pass through verbatim (equal to normal encoding), null = SQL NULL', async () => {
				const c = await testConnect();
				try {
					const r = await c.query(
						'select $1::int8 as v, $2::text as s, $3::text as n',
						rawParams({ values: [t('9007199254740993'), t('café 😀'), null] }),
						{ mode: 'object' },
					);
					expect(r.rows[0]).toEqual({ v: 9007199254740993n, s: 'café 😀', n: null });
					const normal = await c.query('select $1::int8 as v, $2::text as s, $3::text as n', [
						9007199254740993n,
						'café 😀',
						null,
					], { mode: 'object' });
					expect(r.rows[0]).toEqual(normal.rows[0]);
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test('binary + mixed formats: caller-chosen per-parameter format codes reach Bind untouched', async () => {
				const c = await testConnect();
				try {
					const i8 = Buffer.allocUnsafe(8);
					i8.writeBigInt64BE(300n);
					const i4 = Buffer.allocUnsafe(4);
					i4.writeInt32BE(-7);
					// [binary int8, text int4] — formats per parameter; declared types pin the OIDs in Parse
					const r = await c.query('select $1 as a, $2 as b', rawParams({ formats: [1, 0], values: [i8, t('-7')] }), {
						paramTypes: ['int8', 'int4'],
						mode: 'object',
					});
					expect(r.rows[0]).toEqual({ a: 300n, b: -7 });
					// one format code applies to ALL parameters
					const all = await c.query('select $1 as a, $2 as b', rawParams({ formats: [1], values: [i8, i4] }), {
						paramTypes: ['int8', 'int4'],
						mode: 'object',
					});
					expect(all.rows[0]).toEqual({ a: 300n, b: -7 });
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test("composes with mode:'wire': bytes in, frames out, driver converts nothing", async () => {
				const c = await testConnect();
				try {
					const frames = await c.query('select $1::text as v', rawParams({ values: [t('gateway-bytes')] }), {
						mode: 'wire',
					});
					const stream = Buffer.concat(frames.map((f) => Buffer.from(f)));
					expect(new Parser().push(stream).map((m) => m.type)).toEqual(['T', 'D', 'C']);
					expect(stream.toString('latin1')).toContain('gateway-bytes');
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test(
				'framing validation only: bad formats length throws locally; declared-types count mismatch errors',
				async () => {
					expect(() => rawParams({ formats: [0, 1], values: [t('x')] })).toThrow(
						/formats must have 0, 1, or values\.length/,
					);
					const c = await testConnect();
					try {
						const err = await caught(() =>
							c.query('select $1::int4', rawParams({ values: [t('1'), t('2')] }), { paramTypes: ['int4'] })
						);
						expect((err as Error).message).toMatch(/2 param value\(s\) but 1 type\(s\) declared/);
						// the caller owns byte correctness: garbage binary bytes surface as the SERVER's error, not silence
						const bad = await caught(() =>
							c.query('select $1::int8', rawParams({ formats: [1], values: [t('xx')] }), { paramTypes: ['int8'] })
						);
						expect((bad as Error).message).toMatch(/binary|format|insufficient/i);
					} finally {
						await c.end();
					}
				},
				TEST_TIMEOUT,
			);
		});
	});

	suite.describe('security', () => {
		// Untrusted values never become executable SQL (they ride in Bind, or as the service's parameters), NUL bytes are
		// refused before they reach the server, and server metadata (column names, json) never mutates the JS runtime.
		const { afterAll, caught, describe, expect, test, withConn } = suite;
		const SEED = `seed_users_${process.pid}`;
		afterAll(async () => {
			await withConn((c) => c.query(`drop table if exists ${SEED}`)).catch(() => {});
		});

		// ---------------------------------------------------------------------------
		// Param-boundary injection: a value is DATA, never executable SQL.
		// startTask always ships params via Bind (W.bind); values never splice into text.
		// ---------------------------------------------------------------------------
		describe('param-boundary injection (value is data, never SQL)', () => {
			test('a malicious $1 is stored as a literal string; a sibling table is never dropped', async () => {
				await withConn(async (c) => {
					await c.query(`drop table if exists ${SEED}`);
					await c.query(`create table ${SEED} (id int)`);
					await c.query(`insert into ${SEED} values (1)`);
					const evil = `1; DROP TABLE ${SEED}; --`;
					const r = await c.query('select $1::text as v', [evil]);
					expect((r.rows[0] as unknown[])[0]).toBe(evil); // rode in Bind, not SQL text
					// table still exists with its single row — no DDL fired
					const still = await c.query(`select count(*)::int as n from ${SEED}`);
					expect((still.rows[0] as unknown[])[0]).toBe(1);
				});
			});

			test('stacked statements are rejected by the extended protocol (SQLSTATE 42601)', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('SELECT 1; SELECT 2', []));
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('42601'); // cannot insert multiple commands into a prepared statement
					// connection remains usable afterwards
					expect((await c.query('select 7')).rows[0] as unknown[]).toEqual([7]);
				});
			});

			test('SQL metacharacters round-trip byte-identical through $1::text', async () => {
				await withConn(async (c) => {
					const payload = "o'brien -- ; \\ $$ %";
					const r = await c.query('select $1::text as v', [payload]);
					expect((r.rows[0] as unknown[])[0]).toBe(payload);
				});
			});

			test('backslash handling is server-side on the bound value with standard_conforming_strings on AND off', async () => {
				await withConn(async (c) => {
					const payload = "a\\b\\\\c '%' \\n";
					for (const scs of ['on', 'off']) {
						await c.query(`set standard_conforming_strings = ${scs}`);
						const r = await c.query('select $1::text as v', [payload]);
						expect((r.rows[0] as unknown[])[0]).toBe(payload); // bound params unaffected by the GUC — the point
					}
				});
			});

			test("type-coerced injection '1 OR 1=1'::int is invalid input syntax (22P02), not evaluated", async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select $1::int', ['1 OR 1=1']));
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('22P02'); // invalid_text_representation
				});
			});

			test('an object param cannot escape its jsonb column; payload stays data', async () => {
				await withConn(async (c) => {
					const r = await c.query('select $1::jsonb as data', [{ x: '"); DROP TABLE t; --' }], { mode: 'object' });
					const data = (r.rows[0] as Record<string, unknown>).data as { x: string };
					expect(data.x).toBe('"); DROP TABLE t; --'); // verbatim inside jsonb, never re-parsed
				});
			});

			test('empty-string and NULL params are not conflated', async () => {
				await withConn(async (c) => {
					const empty = await c.query('select $1::text as v', ['']);
					expect((empty.rows[0] as unknown[])[0]).toBe(''); // zero-length string
					const nul = await c.query('select $1::text as v', [null]);
					expect((nul.rows[0] as unknown[])[0]).toBeNull(); // SQL NULL (encodeParam bytes:null)
				});
			});

			test('property: arbitrary nasty strings round-trip unchanged through $1::text', async () => {
				await withConn(async (c) => {
					const nasty = fc.stringMatching(/^[a-zA-Z0-9'";%$\\éÿ☃-]*$/);
					await fc.assert(
						fc.asyncProperty(nasty, async (s) => {
							const r = await c.query('select $1::text as v', [s]);
							return (r.rows[0] as unknown[])[0] === s;
						}),
						{ seed: 42, numRuns: 60 },
					);
				});
			});
		});

		// ---------------------------------------------------------------------------
		// NUL byte & control-character handling (encode.ts:52 text-param guard).
		// ---------------------------------------------------------------------------
		describe('NUL byte & control-character handling', () => {
			test('a NUL text param rejects and the connection stays usable (queue not wedged)', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select $1::text', ['a\0b']));
					expect((err as Error).message).toMatch(/NUL/);
					// startTask serializes params before committing this.current, so the throw cannot wedge the queue
					const ok = await c.query('select 42 as v');
					expect((ok.rows[0] as unknown[])[0]).toBe(42);
				});
			});

			test('the binary path bypasses the text NUL guard: bytea round-trips 0x00 bytes', async () => {
				await withConn(async (c) => {
					const r = await c.query('select $1::bytea as v', [Buffer.from([0, 1, 2, 0])], { mode: 'object' });
					const v = (r.rows[0] as Record<string, unknown>).v as Buffer;
					expect(Buffer.isBuffer(v)).toBe(true);
					expect([...v]).toEqual([0, 1, 2, 0]); // Buffer -> binary format:1, no NUL check
				});
			});

			test('FOOTGUN: a NUL inside the SQL string itself is rejected client-side (W.parse guard), connection survives', async () => {
				await withConn(async (c) => {
					// encodeParam only guards params; W.parse separately guards the query text C-string.
					const err = await caught(() => c.query('select 1 -- \0', []));
					expect((err as Error).message).toMatch(/NUL/); // "query text contains NUL byte (0x00)"
					const ok = await c.query('select 9 as v');
					expect((ok.rows[0] as unknown[])[0]).toBe(9);
				});
			});

			test('non-NUL control chars and multibyte UTF-8 round-trip unchanged through $1::text', async () => {
				await withConn(async (c) => {
					const payload = 'a\nb\tc\rd☃\u{1F600}e'; // newline/tab/cr + snowman + 4-byte emoji
					const r = await c.query('select $1::text as v', [payload]);
					expect((r.rows[0] as unknown[])[0]).toBe(payload);
				});
			});
		});

		// ---------------------------------------------------------------------------
		// Prototype-pollution-safe key handling (connection.ts:55 — Object.create(null)).
		// ---------------------------------------------------------------------------
		describe('prototype-pollution-safe key handling', () => {
			test('object mode: a scalar "__proto__" column is an OWN property and pollutes nothing', async () => {
				// whether the runtime has the builtin accessor at all (Deno deletes it)
				const accessor = Object.prototype.hasOwnProperty.call(Object.prototype, '__proto__');
				await withConn(async (c) => {
					const r = await c.query('select 1 as "__proto__"', [], { mode: 'object' });
					const row = r.rows[0] as Record<string, unknown>;
					// null-proto row: the assignment creates a real own data property, not a setter trap
					expect(Object.getOwnPropertyNames(row)).toContain('__proto__');
					expect((row as { __proto__?: unknown }).__proto__).toBe(1);
					expect(({} as Record<string, unknown>).polluted).toBeUndefined();
					expect(Object.prototype.hasOwnProperty.call(Object.prototype, '__proto__')).toBe(accessor); // unchanged builtin accessor
				});
			});

			test('object mode: "constructor"/"prototype" columns are own properties, builtins intact', async () => {
				await withConn(async (c) => {
					const r = await c.query(`select 'x' as "constructor", 'y' as "prototype"`, [], { mode: 'object' });
					const row = r.rows[0] as Record<string, unknown>;
					expect(row.constructor as unknown).toBe('x'); // own value, not the Object constructor
					expect(row.prototype).toBe('y');
					expect(({}).constructor).toBe(Object); // global untouched
				});
			});

			test('worst case: a jsonb "__proto__" column returning an object does not relink prototypes', async () => {
				await withConn(async (c) => {
					const r = await c.query(`select '{"polluted":true}'::jsonb as "__proto__"`, [], { mode: 'object' });
					const row = r.rows[0] as Record<string, unknown>;
					expect((row as { __proto__?: unknown }).__proto__).toEqual({ polluted: true });
					expect(({} as Record<string, unknown>).polluted).toBeUndefined(); // no global pollution
				});
			});

			test('object mode: "toString"/"hasOwnProperty" columns do not break JSON.stringify / Object.keys', async () => {
				await withConn(async (c) => {
					const r = await c.query(`select 'a' as "toString", 'b' as "hasOwnProperty"`, [], { mode: 'object' });
					const row = r.rows[0] as Record<string, unknown>;
					// oxlint-disable-next-line typescript/unbound-method -- reads the column value that shadows the method
					expect(row.toString as unknown).toBe('a');
					// oxlint-disable-next-line typescript/unbound-method -- reads the column value that shadows the method
					expect(row.hasOwnProperty as unknown).toBe('b');
					expect(new Set(Object.keys(row))).toEqual(new Set(['toString', 'hasOwnProperty']));
					expect(JSON.parse(JSON.stringify(row))).toEqual({ toString: 'a', hasOwnProperty: 'b' });
				});
			});

			test('internal prepared map is pollution-safe: statements named "__proto__"/"constructor" reuse cleanly', async () => {
				await withConn(async (c) => {
					for (const name of ['__proto__', 'constructor']) {
						const a = await c.query('select $1::int as n', [11], { name });
						const b = await c.query('select $1::int as n', [22], { name }); // reuse path
						expect((a.rows[0] as unknown[])[0]).toBe(11);
						expect((b.rows[0] as unknown[])[0]).toBe(22);
					}
				});
			});

			test('object mode: duplicate aliases are last-write-wins; array mode keeps both cells', async () => {
				await withConn(async (c) => {
					const obj = await c.query('select 1 as a, 2 as a', [], { mode: 'object' });
					expect((obj.rows[0] as Record<string, unknown>).a).toBe(2); // documented footgun baseline
					const arr = await c.query('select 1 as a, 2 as a', [], { mode: 'array' });
					expect(arr.rows[0] as unknown[]).toEqual([1, 2]);
				});
			});
		});
	});

	suite.describe('snapshot-query', () => {
		// query(..., { snapshot }): one-shot queries pinned to an exported snapshot,
		// wrapped in a pipelined BEGIN/SET SNAPSHOT/query/COMMIT (single round trip).
		const { TEST_TIMEOUT, caught, describe, expect, test, testConnect, testPool, withConn } = suite;

		const K = `snap_${process.pid}`;

		describe('query with { snapshot }', () => {
			test('sees the exported snapshot, not current data; limit/params work', async () => {
				await withConn(async (c) => {
					await c.query(`create table ${K}_t(id int4 primary key)`);
					await c.query(`insert into ${K}_t select generate_series(1, 10)`);
					// export a snapshot from a second connection and KEEP its tx open
					const exporter = await testConnect();
					try {
						await exporter.query('begin isolation level repeatable read');
						const snap = ((await exporter.query('select pg_export_snapshot()')).rows[0] as string[])[0]!;
						await c.query(`insert into ${K}_t values (11)`); // after the snapshot
						const pinned = await c.query(`select count(*)::int4 from ${K}_t`, [], { snapshot: snap });
						expect((pinned.rows[0] as unknown[])[0]).toBe(10); // row 11 invisible
						const limited = await c.query(`select id from ${K}_t where id > $1 order by id limit 3`, [5], {
							snapshot: snap,
							mode: 'object',
						});
						expect(limited.rows).toEqual([{ id: 6 }, { id: 7 }, { id: 8 }] as never);
						const now = await c.query(`select count(*)::int4 from ${K}_t`);
						expect((now.rows[0] as unknown[])[0]).toBe(11); // un-pinned query sees current data
					} finally {
						await exporter.end();
						await c.query(`drop table ${K}_t`);
					}
				});
			}, TEST_TIMEOUT);

			test('invalid snapshot rejects cleanly; connection stays usable (auto-rollback)', async () => {
				await withConn(async (c) => {
					const e = await caught(() => c.query('select 1', [], { snapshot: '00000099-00000001-1' }));
					expect(String((e as Error).message)).toMatch(/snapshot/i);
					const ok = await c.query('select 42 as v'); // tx rolled back by the pipelined COMMIT
					expect((ok.rows[0] as unknown[])[0]).toBe(42);
					expect(c.inTransaction).toBe(false);
				});
			}, TEST_TIMEOUT);

			test('rejects inside an open transaction', async () => {
				await withConn(async (c) => {
					// @ts-expect-error - a transaction's connection takes no `snapshot`: the runtime check, for an untyped caller
					const e = await caught(() => c.begin((tx) => tx.query('select 1', [], { snapshot: 'x-y-z' })));
					expect(String((e as Error).message)).toMatch(/fresh transaction/);
				});
			}, TEST_TIMEOUT);

			test('works through pool.query / pool.execute', async () => {
				const exporter = await testConnect();
				const pool = testPool({ max: 2 });
				try {
					await exporter.query('begin isolation level repeatable read');
					const snap = ((await exporter.query('select pg_export_snapshot()')).rows[0] as string[])[0]!;
					const r = await pool.execute('select 1 as v', [], { snapshot: snap, mode: 'object' });
					expect(r.rows).toEqual([{ v: 1 }] as never);
				} finally {
					await exporter.end();
					await pool.end();
				}
			}, TEST_TIMEOUT);
		});

		describe('stream with { snapshot }', () => {
			const collect = async <R>(it: AsyncIterable<R>): Promise<R[]> => {
				const out: R[] = [];
				for await (const r of it) out.push(r);
				return out;
			};

			test('streams the exported snapshot, not current data, then commits', async () => {
				await withConn(async (c) => {
					await c.query(`create table ${K}_s(id int4 primary key)`);
					await c.query(`insert into ${K}_s select generate_series(1, 5)`);
					const exporter = await testConnect();
					try {
						await exporter.query('begin isolation level repeatable read');
						const snap = ((await exporter.query('select pg_export_snapshot()')).rows[0] as string[])[0]!;
						await c.query(`insert into ${K}_s values (6)`); // after the snapshot
						const rows = await collect(c.stream(`select id from ${K}_s order by id`, [], { snapshot: snap }));
						expect(rows).toEqual([[1], [2], [3], [4], [5]]);
						expect(c.inTransaction).toBe(false);
						expect((await c.query(`select count(*)::int4 from ${K}_s`)).rows).toEqual([[6]]);
					} finally {
						await exporter.end();
						await c.query(`drop table ${K}_s`);
					}
				});
			}, TEST_TIMEOUT);

			test(
				"an invalid snapshot rejects with the snapshot import's error, not 25P02; the connection stays usable",
				async () => {
					await withConn(async (c) => {
						const e = await caught(() => collect(c.stream('select 1', [], { snapshot: '00000099-00000001-1' })));
						expect((e as PgError).code).not.toBe('25P02');
						expect(String((e as Error).message)).toMatch(/snapshot/i);
						expect((await c.query('select 42 as v')).rows).toEqual([[42]]);
						expect(c.inTransaction).toBe(false);
					});
				},
				TEST_TIMEOUT,
			);

			test('rejects inside an open transaction', async () => {
				await withConn(async (c) => {
					// @ts-expect-error - a transaction's connection takes no `snapshot`: the runtime check, for an untyped caller
					const e = await caught(() => c.begin((tx) => collect(tx.stream('select 1', [], { snapshot: 'x-y-z' }))));
					expect(String((e as Error).message)).toMatch(/fresh transaction/);
				});
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('streaming', () => {
		// Streaming & backpressure: conn.stream(...) across all result modes, real TCP
		// pause/resume backpressure, early-break/cancel/drain semantics, mid-stream error
		// propagation, empty/large results, interleaving, named statements, and guards
		// for the intentionally-absent Readable surface.
		//
		// Grounded in Connection.stream in src/connection.ts: a hand-rolled
		// AsyncIterableIterator (NOT a Node Readable, NO server-side cursor). Backpressure
		// is TCP socket.pause()/resume() with hysteresis (pause when buf>HWM, resume when
		// buf<HWM/2). On a pooled connection, early return() sends a CancelRequest, so the server stops
		// producing rows. A single connection reads the rest of the result and drops it.
		// ---- internal-shape accessors (private fields reached for white-box assertions) ----
		const { caught, describe, expect, serverPid, test, testConnect, withConn, withPooledConn } = suite;
		type SockSpy = { socket: { pause: () => unknown; resume: () => unknown } };
		type Prep = { prepared: Map<string, { sql: string; fields: unknown[] }> };
		type Cur = { current: unknown };
		const cell0 = (row: unknown): unknown => (row as unknown[])[0];
		const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

		describe('streaming :: async-iteration baselines (all result modes)', () => {
			test('for-await over a 3-row table yields rows in order then terminates', async () => {
				await withConn(async (c) => {
					const got: number[] = [];
					for await (const row of c.stream('select id from t order by id')) got.push(cell0(row) as number);
					expect(got).toEqual([1, 2, 3]);
				});
			});

			test("default mode is 'array' and decodes per-OID identically to query() array mode", async () => {
				await withConn(async (c) => {
					const sql = 'select id, n8 from t order by id';
					const streamed: unknown[][] = [];
					for await (const row of c.stream(sql)) streamed.push(row as unknown[]);
					const q = await c.query(sql);
					expect(streamed).toEqual(q.rows as unknown[][]);
					// int4 -> number, int8 -> BigInt
					expect(typeof (streamed[0] as unknown[])[0]).toBe('number');
					expect(typeof (streamed[0] as unknown[])[1]).toBe('bigint');
				});
			});

			test("'object' mode yields Record keyed by column name", async () => {
				await withConn(async (c) => {
					const rows: Record<string, unknown>[] = [];
					for await (
						const row of c.stream<Record<string, unknown>>('select id, name from t where id = 1', [], {
							mode: 'object',
						})
					) {
						rows.push(row);
					}
					expect(rows).toEqual([{ id: 1, name: 'alice' }]);
				});
			});

			test("'buffer' mode yields (Buffer|null)[] of undecoded cells", async () => {
				await withConn(async (c) => {
					const rows: (Buffer | null)[][] = [];
					for await (
						const row of c.stream<(Buffer | null)[]>('select id, name from t where id = 1', [], { mode: 'buffer' })
					) {
						rows.push(row);
					}
					expect(rows.length).toBe(1);
					const r = rows[0]!;
					expect(r[0]).toEqual(Buffer.from('1'));
					expect(r[1]).toEqual(Buffer.from('alice'));
				});
			});

			test("'raw' mode yields one Buffer per DataRow", async () => {
				await withConn(async (c) => {
					const rows: Buffer[] = [];
					for await (const row of c.stream<Buffer>('select id, name from t where id = 1', [], { mode: 'raw' })) {
						rows.push(row);
					}
					expect(rows.length).toBe(1);
					expect(Buffer.isBuffer(rows[0])).toBe(true);
					expect(rows[0]!.length).toBeGreaterThan(0);
				});
			});

			test('NULL cells stream as null (array/object) and null (buffer, not empty Buffer)', async () => {
				await withConn(async (c) => {
					// id=3 is the NULL-name fixture row
					const arr: unknown[][] = [];
					for await (const row of c.stream('select id, name from t where id = 3')) arr.push(row as unknown[]);
					expect(arr).toEqual([[3, null]]);

					const obj: Record<string, unknown>[] = [];
					for await (
						const row of c.stream<Record<string, unknown>>('select id, name from t where id = 3', [], {
							mode: 'object',
						})
					) {
						obj.push(row);
					}
					expect(obj).toEqual([{ id: 3, name: null }]);

					const buf: (Buffer | null)[][] = [];
					for await (
						const row of c.stream<(Buffer | null)[]>('select id, name from t where id = 3', [], { mode: 'buffer' })
					) {
						buf.push(row);
					}
					const r = buf[0]!;
					expect(r[0]).toEqual(Buffer.from('3'));
					expect(r[1]).toBeNull();
				});
			});

			test('parameterized stream binds $1 (not interpolated)', async () => {
				await withConn(async (c) => {
					const got: number[] = [];
					for await (const row of c.stream('select id from t where id > $1 order by id', [1])) {
						got.push(cell0(row) as number);
					}
					expect(got).toEqual([2, 3]);
				});
			});

			test('manual .next() drive: rows, then a stable terminal {done:true}', async () => {
				await withConn(async (c) => {
					const it = c.stream('select g from generate_series(1,2) g');
					const a = await it.next();
					expect(a.done).toBe(false);
					expect(cell0(a.value)).toBe(1);
					const b = await it.next();
					expect(b.done).toBe(false);
					expect(cell0(b.value)).toBe(2);
					const d = await it.next();
					expect(d.done).toBe(true);
					expect(d.value).toBeUndefined();
					const e = await it.next();
					expect(e.done).toBe(true);
				});
			});

			test('stream result is both iterable and iterator (self asyncIterator)', async () => {
				await withConn(async (c) => {
					const it = c.stream('select 1');
					expect(it[Symbol.asyncIterator]()).toBe(it);
					for await (const _ of it) { /* drain */ }
				});
			});
		});

		describe('streaming :: backpressure & flow control (real TCP pause/resume)', () => {
			test('slow consumer over a large result engages socket.pause()/resume(); all rows in order', async () => {
				await withConn(async (c) => {
					const sock = (c as unknown as SockSpy).socket;
					let pauses = 0;
					let resumes = 0;
					const op = sock.pause.bind(sock);
					const or = sock.resume.bind(sock);
					sock.pause = () => {
						pauses++;
						return op();
					};
					sock.resume = () => {
						resumes++;
						return or();
					};

					let count = 0;
					let prev = 0;
					let ordered = true;
					for await (const row of c.stream('select g from generate_series(1,20000) g', [], { highWaterMark: 4 })) {
						const v = cell0(row) as number;
						if (v !== prev + 1) ordered = false;
						prev = v;
						count++;
						if (count % 100 === 0) await sleep(2); // stall so the server outruns us and buf > HWM
					}
					expect(count).toBe(20000);
					expect(ordered).toBe(true);
					expect(pauses).toBeGreaterThan(0); // backpressure actually engaged
					expect(resumes).toBeGreaterThan(0);
				});
			}, 30000);

			test('fast consumer over 100k rows receives all in order with no artificial stall', async () => {
				await withConn(async (c) => {
					let count = 0;
					let prev = 0;
					let ordered = true;
					for await (const row of c.stream('select g from generate_series(1,100000) g')) {
						const v = cell0(row) as number;
						if (v !== prev + 1) ordered = false;
						prev = v;
						count++;
					}
					expect(count).toBe(100000);
					expect(ordered).toBe(true);
				});
			}, 30000);

			test(
				'highWaterMark:1 streams a large result to completion (resume hysteresis degenerates to empty)',
				async () => {
					await withConn(async (c) => {
						let count = 0;
						for await (
							const _ of c.stream('select g from generate_series(1,1000) g', [], { highWaterMark: 1 })
						) count++;
						expect(count).toBe(1000);
					});
				},
				15000,
			);

			test('highWaterMark:0 still completes a small multi-row stream without deadlock', async () => {
				// With HWM=0 resume condition is buf.length<0 (never true once paused), but a
				// small result fits one TCP chunk so streamEnd fires before any stall.
				await withConn(async (c) => {
					const got: number[] = [];
					for await (const row of c.stream('select g from generate_series(1,5) g', [], { highWaterMark: 0 })) {
						got.push(cell0(row) as number);
					}
					expect(got).toEqual([1, 2, 3, 4, 5]);
				});
			}, 10000);

			test('property: random HWM + per-row delay delivers every row exactly once, in order', async () => {
				await withConn(async (c) => {
					await fc.assert(
						fc.asyncProperty(fc.integer({ min: 1, max: 200 }), fc.integer({ min: 0, max: 2 }), async (hwm, delay) => {
							const N = 30;
							const got: number[] = [];
							for await (const row of c.stream(`select g from generate_series(1,${N}) g`, [], { highWaterMark: hwm })) {
								got.push(cell0(row) as number);
								if (delay) await sleep(delay);
							}
							expect(got.length).toBe(N);
							for (let i = 0; i < N; i++) expect(got[i]).toBe(i + 1);
						}),
						{ seed: 42, numRuns: 20 },
					);
				});
			}, 30000);
		});

		describe('streaming :: early break / cancel / drain semantics', () => {
			test('early break leaves the connection usable (drains server-side, then a normal query works)', async () => {
				await withConn(async (c) => {
					let n = 0;
					for await (const _ of c.stream('select g from generate_series(1,100000) g')) {
						if (++n === 3) break;
					}
					const r = await c.query('select 42 as x');
					expect(cell0(r.rows[0])).toBe(42);
				});
			}, 20000);

			test('break in object mode drops (does not decode) later rows — no late decode error', async () => {
				await withConn(async (c) => {
					let n = 0;
					for await (
						const row of c.stream<Record<string, unknown>>('select g from generate_series(1,1000) g', [], {
							mode: 'object',
						})
					) {
						expect((row as Record<string, unknown>).g).toBeDefined();
						if (++n === 3) break;
					}
					const r = await c.query('select 1 as x');
					expect(cell0(r.rows[0])).toBe(1);
				});
			});

			test(
				'break while the socket is paused: return() resumes so draining completes (no permanent stall)',
				async () => {
					await withConn(async (c) => {
						let n = 0;
						for await (const _ of c.stream('select g from generate_series(1,100000) g', [], { highWaterMark: 2 })) {
							await sleep(2); // let buf exceed HWM so the socket is paused
							if (++n === 2) break;
						}
						const r = await c.query('select 43 as x');
						expect(cell0(r.rows[0])).toBe(43);
					});
				},
				20000,
			);

			test('double/late return() resolves {done:true} and does not throw', async () => {
				await withConn(async (c) => {
					const it = c.stream('select g from generate_series(1,2) g');
					for await (const _ of it) { /* drain */ }
					const r1 = await it.return!();
					expect(r1.done).toBe(true);
					const r2 = await it.return!();
					expect(r2.done).toBe(true);
				});
			});

			test('cancel before the first row (return() immediately) — follow-up query still succeeds', async () => {
				await withConn(async (c) => {
					const it = c.stream('select g from generate_series(1,1000) g');
					await it.return!(); // never iterated
					const r = await c.query('select 11 as x');
					expect(cell0(r.rows[0])).toBe(11);
				});
			});

			test(
				'a pooled early break stops the query on the server, and the same backend serves the next query',
				async () => {
					await withPooledConn(async (c) => {
						const pid = await serverPid(c);
						let n = 0;
						// PostgreSQL returns rows one by one when generate_series is in the select list.
						// In FROM, it stores every row before it returns the first one.
						for await (const _ of c.stream('select generate_series(1, 100000000) as g')) {
							if (++n === 10) break;
						}
						await withConn(async (observer) => {
							const deadline = Date.now() + 2000;
							let active = 1;
							while (active > 0 && Date.now() < deadline) {
								await sleep(50);
								const r = await observer.query(
									"select count(*)::int from pg_stat_activity where pid = $1 and state = 'active'",
									[pid],
								);
								active = cell0(r.rows[0]) as number;
							}
							expect(active).toBe(0);
						});
						const r = await c.query('select pg_backend_pid()');
						expect(cell0(r.rows[0])).toBe(pid);
					});
				},
				10000,
			);

			test('chaos: 200x open-then-break leaves no wedged in-flight task; every follow-up query works', async () => {
				await withConn(async (c) => {
					for (let i = 0; i < 200; i++) {
						let n = 0;
						for await (const _ of c.stream('select g from generate_series(1,5) g')) {
							if (++n === 1) break;
						}
						const r = await c.query('select $1::int as x', [i]);
						expect(cell0(r.rows[0])).toBe(i);
					}
					expect((c as unknown as Cur).current).toBeNull();
				});
			}, 30000);
		});

		describe('streaming :: error propagation', () => {
			test('a stream whose SQL errors rejects the iterator with a PgError; connection recovers', async () => {
				await withConn(async (c) => {
					const err = await caught(async () => {
						for await (const _ of c.stream('select 1/0')) { /* */ }
					});
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('22012'); // division_by_zero
					const r = await c.query('select 1 as x');
					expect(cell0(r.rows[0])).toBe(1);
				});
			});

			test('error arriving while a consumer awaits next() rejects that pending promise', async () => {
				await withConn(async (c) => {
					const it = c.stream('select 1/0'); // no DataRows; next() parks in `waiting` then is rejected
					const err = await caught(() => it.next());
					expect(err).toBeInstanceOf(PgError);
					const r = await c.query('select 2 as x');
					expect(cell0(r.rows[0])).toBe(2);
				});
			});

			test('rows delivered before a mid-stream error are observed, then next() throws (not a silent done)', async () => {
				await withConn(async (c) => {
					const got: number[] = [];
					const err = await caught(async () => {
						for await (const row of c.stream('select 1/(g-5) as x from generate_series(1,10) g')) {
							got.push(cell0(row) as number);
						}
					});
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('22012');
					expect(got.length).toBeGreaterThan(0); // rows for g=1..4 arrived before the g=5 div-by-zero
					expect(got.length).toBeLessThan(10);
					const r = await c.query('select 3 as x');
					expect(cell0(r.rows[0])).toBe(3);
				});
			});

			test('NUL-byte param rejects the first next() client-side without wedging the queue', async () => {
				await withConn(async (c) => {
					const it = c.stream('select $1::text', ['a b']);
					const err = await caught(() => it.next());
					expect(err).toBeInstanceOf(Error);
					const r = await c.query('select 5 as x'); // queue not wedged
					expect(cell0(r.rows[0])).toBe(5);
				});
			});

			test('streaming on an already-closed connection: first next() rejects with "connection is closed"', async () => {
				const c = await testConnect();
				await c.end();
				const it = c.stream('select 1');
				const err = await caught(() => it.next());
				expect((err as Error).message).toMatch(/connection is closed/);
			});

			test('chaos: backend killed mid-stream rejects the in-flight iterator and does not hang', async () => {
				const victim = await testConnect();
				const killer = await testConnect();
				try {
					const pid = await serverPid(victim);
					const it = victim.stream('select g from generate_series(1,500000) g', [], { highWaterMark: 2 });
					await it.next(); // first row: stream is in flight
					await killer.query('select pg_terminate_backend($1)', [pid]);
					const err = await caught(async () => {
						for await (const _ of it) { /* */ }
					});
					expect(err).toBeInstanceOf(Error);
				} finally {
					await victim.end();
					await killer.end();
				}
			}, 20000);
		});

		describe('streaming :: empty & trivial result sets', () => {
			test('empty stream (where false): body never runs, loop completes', async () => {
				await withConn(async (c) => {
					let ran = false;
					for await (const _ of c.stream('select * from t where false')) ran = true;
					expect(ran).toBe(false);
				});
			});

			test('single-row stream: exactly one row then done', async () => {
				await withConn(async (c) => {
					const got: number[] = [];
					for await (const row of c.stream('select 7 as x')) got.push(cell0(row) as number);
					expect(got).toEqual([7]);
				});
			});

			test('non-SELECT command via stream (CREATE TEMP TABLE) yields no rows and completes cleanly', async () => {
				await withConn(async (c) => {
					let rows = 0;
					for await (const _ of c.stream('create temp table strm_z(x int)')) rows++;
					expect(rows).toBe(0);
					// table really exists on this connection-scoped temp namespace
					const r = await c.query('insert into strm_z values (1) returning x');
					expect(cell0(r.rows[0])).toBe(1);
				});
			});

			test('stream of only-NULL rows yields each row as [null]', async () => {
				await withConn(async (c) => {
					const rows: unknown[][] = [];
					for await (const row of c.stream('select null::int from generate_series(1,3)')) rows.push(row as unknown[]);
					expect(rows).toEqual([[null], [null], [null]]);
				});
			});
		});

		describe('streaming :: large results — bounded & non-blocking', () => {
			test('generate_series(1,200000) streams fully without buffering all (count matches)', async () => {
				await withConn(async (c) => {
					let count = 0;
					for await (const _ of c.stream('select g from generate_series(1,200000) g')) count++;
					expect(count).toBe(200000);
				});
			}, 30000);

			test('event loop is not blocked: a setInterval keeps firing during a slow stream', async () => {
				await withConn(async (c) => {
					let ticks = 0;
					const timer = setInterval(() => {
						ticks++;
					}, 5);
					let count = 0;
					try {
						for await (const _ of c.stream('select g from generate_series(1,5000) g', [], { highWaterMark: 8 })) {
							count++;
							if (count % 100 === 0) await sleep(1);
						}
					} finally {
						clearInterval(timer);
					}
					expect(count).toBe(5000);
					expect(ticks).toBeGreaterThan(0); // incremental delivery, not a single blocking burst
				});
			}, 20000);

			test('first row is observed well before the stream completes (incremental delivery)', async () => {
				await withConn(async (c) => {
					const it = c.stream('select g from generate_series(1,200000) g', [], { highWaterMark: 4 });
					const t0 = performance.now();
					const first = await it.next();
					const tFirst = performance.now() - t0;
					expect(cell0(first.value)).toBe(1);
					let count = 1;
					for await (const _ of it) count++;
					const tTotal = performance.now() - t0;
					expect(count).toBe(200000);
					expect(tFirst).toBeLessThan(tTotal);
				});
			}, 30000);

			test('wide rows (large text field) stream without per-row decode errors', async () => {
				await withConn(async (c) => {
					let count = 0;
					for await (
						const row of c.stream("select g, repeat('x', 2000) as big from generate_series(1,500) g", [], {
							highWaterMark: 16,
						})
					) {
						expect((row as unknown[]).length).toBe(2);
						count++;
					}
					expect(count).toBe(500);
				});
			}, 15000);
		});

		describe('streaming :: interleaving, queueing & named prepared statements', () => {
			test('a query() issued mid-stream is queued and runs after the stream drains', async () => {
				await withConn(async (c) => {
					const it = c.stream('select g from generate_series(1,5) g', [], { highWaterMark: 2 });
					const first = await it.next();
					const qp = c.query('select 99 as x'); // queued behind the in-flight stream
					const rest: number[] = [cell0(first.value) as number];
					for await (const row of it) rest.push(cell0(row) as number);
					const q = await qp;
					expect(rest).toEqual([1, 2, 3, 4, 5]);
					expect(cell0(q.rows[0])).toBe(99);
				});
			});

			test('two streams started back-to-back serialize; both deliver full row sets', async () => {
				await withConn(async (c) => {
					const s1 = c.stream('select g from generate_series(1,3) g');
					const s2 = c.stream('select g from generate_series(4,6) g');
					const a: number[] = [];
					for await (const r of s1) a.push(cell0(r) as number);
					const b: number[] = [];
					for await (const r of s2) b.push(cell0(r) as number);
					expect(a).toEqual([1, 2, 3]);
					expect(b).toEqual([4, 6 - 1, 6]); // [4,5,6]
				});
			});

			test('named prepared statement via stream: reuse same name+SQL, re-parse on changed SQL', async () => {
				await withConn(async (c) => {
					for await (const _ of c.stream('select 1 as x', [], { name: 'np1' })) { /* */ }
					const prep = (c as unknown as Prep).prepared;
					expect(prep.has('np1')).toBe(true);
					expect(prep.get('np1')!.sql).toBe('select 1 as x');

					const r2: number[] = [];
					for await (const row of c.stream('select 1 as x', [], { name: 'np1' })) r2.push(cell0(row) as number);
					expect(r2).toEqual([1]);

					// different SQL, same name -> Close + re-Parse (connection.ts:237)
					const r3: number[] = [];
					for await (const row of c.stream('select 2 as x', [], { name: 'np1' })) r3.push(cell0(row) as number);
					expect(r3).toEqual([2]);
					expect(prep.get('np1')!.sql).toBe('select 2 as x');
				});
			});

			test('named statement cache is shared across stream() and query()', async () => {
				await withConn(async (c) => {
					for await (const _ of c.stream('select 7 as x', [], { name: 'mx1' })) { /* */ }
					const q = await c.query('select 7 as x', [], { name: 'mx1' }); // reuses the cached plan
					expect(cell0(q.rows[0])).toBe(7);
				});
			});

			test('multi-statement SQL in a stream fails fast (42601) and the connection stays usable', async () => {
				await withConn(async (c) => {
					const err = await caught(async () => {
						for await (const _ of c.stream('select 1; select 2')) { /* */ }
					});
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('42601'); // cannot insert multiple commands into a prepared statement
					const r = await c.query('select 8 as x');
					expect(cell0(r.rows[0])).toBe(8);
				});
			});

			test('a single-statement WITH/CTE query streams its rows', async () => {
				await withConn(async (c) => {
					const got: number[] = [];
					for await (const row of c.stream('with x as (select generate_series(1,3) as g) select g from x')) {
						got.push(cell0(row) as number);
					}
					expect(got).toEqual([1, 2, 3]);
				});
			});
		});

		describe('streaming :: query options', () => {
			const collect = async <R>(it: AsyncIterable<R>): Promise<R[]> => {
				const out: R[] = [];
				for await (const r of it) out.push(r);
				return out;
			};

			test('a shape decodes each row as query() does, to objects unless mode says arrays', async () => {
				await withConn(async (c) => {
					const sql =
						"select g::int4 as a, g::int8 as b, '2024-01-02T03:04:05Z'::timestamptz as at from generate_series(1, 3) g";
					const shape = { a: 'int4', b: 'int8:number', at: 'timestamptz:ms' } as const;
					const objects = await collect(c.stream(sql, [], { shape }));
					expect(objects).toEqual((await c.query(sql, [], { shape })).rows);
					expect(objects[0]).toEqual({ a: 1, b: 1, at: Date.UTC(2024, 0, 2, 3, 4, 5) });
					const arrays = await collect(c.stream(sql, [], { shape, mode: 'array' }));
					expect(arrays).toEqual((await c.query(sql, [], { shape, mode: 'array' })).rows);
					expect(arrays[2]).toEqual([3, 3, Date.UTC(2024, 0, 2, 3, 4, 5)]);
				});
			});

			test("a shape's 'unknown' column takes its type from the result", async () => {
				await withConn(async (c) => {
					const rows = await collect(
						c.stream('select 7::int8 as n, 1::int4 as a', [], { shape: { n: 'unknown', a: 'int4' } }),
					);
					expect(rows).toEqual([{ n: 7n, a: 1 }]);
				});
			});

			test('declared params set the parameter types', async () => {
				await withConn(async (c) => {
					// undeclared, $1 is text; declared int8, the result column is int8 and decodes to a BigInt
					expect(await collect(c.stream('select $1 as v', ['5']))).toEqual([['5']]);
					expect(await collect(c.stream('select $1 as v', [5], { paramTypes: ['int8'] }))).toEqual([[5n]]);
					const e = await caught(() => collect(c.stream('select $1 as v', [1, 2], { paramTypes: ['int8'] })));
					expect(String((e as Error).message)).toMatch(/param/i);
					expect((await c.query('select 1 as ok')).rows).toEqual([[1]]);
				});
			});

			test('binary: every column in the binary format, decoded as query() decodes it', async () => {
				await withConn(async (c) => {
					const sql = "select g::int4 as i, g::float8 / 3 as f, true as b, 'x'::text as t from generate_series(1, 3) g";
					const rows = await collect(c.stream(sql, [], { binary: true }));
					expect(rows).toEqual((await c.query(sql, [], { binary: true })).rows);
					expect(rows).toEqual((await c.query(sql)).rows);
				});
			});

			test('a name is dropped when named statements are off, as query() drops it', async () => {
				const c = await testConnect({ prepare: false });
				try {
					expect(await collect(c.stream('select 1 as x', [], { name: 'stream_np_off' }))).toEqual([[1]]);
					expect((c as unknown as Prep).prepared.has('stream_np_off')).toBe(false);
				} finally {
					await c.end();
				}
			});

			test('trace: a failure rejects with the caller in its stack', async () => {
				await withConn(async (c) => {
					const e = await caught(() => collect(c.stream('select 1/0', [], { trace: true })));
					expect((e as PgError).code).toBe('22012');
					expect(String((e as Error).stack)).toContain('--- driver internals ---');
				});
			});
		});

		describe('streaming :: out-of-scope / roadmap guards', () => {
			test('GUARD: the stream result is not a Node Readable — no pipe/on/destroy/read; no conn.cursor', async () => {
				await withConn(async (c) => {
					const it = c.stream('select 1') as unknown as Record<string, unknown>;
					expect(it.pipe).toBeUndefined();
					expect(it.on).toBeUndefined();
					expect(it.destroy).toBeUndefined();
					expect(it.read).toBeUndefined();
					expect(typeof c.cursor).toBe('function'); // cursor() shipped 2026-07-10
					for await (const _ of c.stream('select 1')) { /* drain the probe */ }
				});
			});

			test('GUARD: refcursor is reachable only via raw SQL (no first-class helper)', async () => {
				await withConn(async (c) => {
					expect(typeof c.cursor).toBe('function'); // cursor() shipped 2026-07-10
					await c.query('begin');
					await c.query('declare strm_rc cursor for select g from generate_series(1,3) g');
					const got: number[] = [];
					for await (const row of c.stream('fetch all in strm_rc')) got.push(cell0(row) as number);
					await c.query('commit');
					expect(got).toEqual([1, 2, 3]);
				});
			});

			// Roadmap / unimplemented — kept as todos (no binary/simple-query surface today).
			test.todo('PENDING: binary RESULT-format streaming (Bind result format 1) once binary decoders land', () => {});
			test.todo('PENDING: simple-query-protocol streaming path', () => {});
		});

		describe('streaming :: early close inside a transaction', () => {
			test('break leaves the transaction usable, and COMMIT commits', async () => {
				await withConn(async (c) => {
					await c.query('begin');
					for await (const _ of c.stream('select g from generate_series(1, 100000) g')) break;
					expect((await c.query('commit')).command).toBe('COMMIT');
				});
			});
		});
	});

	suite.describe('transactions', () => {
		// Transactions domain: raw BEGIN/COMMIT/ROLLBACK/SAVEPOINT driven through query()
		// on a dedicated connection. Grounded in the ACTUAL driver: connection.ts tracks the
		// ReadyForQuery tx-status byte (txStatus I/T/E + inTransaction getter), and pool.ts
		// ROLLs BACK an open/failed transaction on release (no tx-state leak). Non-transactional
		// SET GUCs are NOT reset on release and therefore DO leak across pooled checkouts.
		//
		// Isolation: single-connection tests use connection-scoped TEMP tables; cross-connection
		// visibility/locking tests use a uniquely-prefixed regular table (created/dropped here),
		// treated as private to this suite. public.t is never mutated.
		const { afterAll, beforeAll, caught, describe, expect, lacks, TARGET, test, testConnect, testPool } = suite;

		const SUF = Math.random().toString(36).slice(2, 8);
		const T = `tx_xact_${SUF}`; // shared, suite-private regular table for cross-connection tests

		const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
		const code = (e: unknown) => (e as PgError).code;
		const cell0 = (r: { rows: unknown[] }) => (r.rows[0] as unknown[])[0];
		const objRow = (r: { rows: unknown[] }) => r.rows[0] as Record<string, unknown>;

		let setup: Connection;
		beforeAll(async () => {
			setup = await testConnect();
			await setup.query(`drop table if exists ${T}`);
			await setup.query(`create table ${T} (id serial primary key, v int)`);
		});
		afterAll(async () => {
			await setup.query(`drop table if exists ${T}`);
			await setup.end();
		});

		// ---------------------------------------------------------------------------
		describe('happy-path transaction lifecycle (single dedicated connection)', () => {
			test('BEGIN/INSERT/COMMIT persists; inTransaction & txStatus track I->T->I', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_life (v int)');
					expect(c.inTransaction).toBe(false);
					expect(c.txStatus).toBe('I');
					await c.query('begin');
					expect(c.inTransaction).toBe(true);
					expect(c.txStatus).toBe('T');
					await c.query('insert into tx_life(v) values ($1)', [42]);
					await c.query('commit');
					expect(c.inTransaction).toBe(false);
					expect(c.txStatus).toBe('I');
					const r = await c.query('select v from tx_life');
					expect(r.rows.length).toBe(1);
					expect(cell0(r)).toBe(42);
				} finally {
					await c.end();
				}
			});

			test('BEGIN/INSERT/ROLLBACK undoes the work', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_rb (v int)');
					await c.query('begin');
					await c.query('insert into tx_rb(v) values (7)');
					await c.query('rollback');
					expect(c.inTransaction).toBe(false);
					const r = await c.query('select count(*)::int as n from tx_rb', [], { mode: 'object' });
					expect(objRow(r).n).toBe(0);
				} finally {
					await c.end();
				}
			});

			test('control statements return their verb as command, rowCount null, empty rows', async () => {
				const c = await testConnect();
				try {
					const begin = await c.query('begin');
					expect(begin.command).toBe('BEGIN');
					expect(begin.rowCount).toBeNull();
					expect(begin.rows).toEqual([]);
					expect(begin.columns).toEqual([]);

					const sp = await c.query('savepoint s');
					expect(sp.command).toBe('SAVEPOINT');
					expect(sp.rowCount).toBeNull();

					const rb = await c.query('rollback');
					expect(rb.command).toBe('ROLLBACK');

					await c.query('begin');
					const commit = await c.query('commit');
					expect(commit.command).toBe('COMMIT');
					expect(commit.rowCount).toBeNull();
				} finally {
					await c.end();
				}
			});

			test('after ROLLBACK a fresh BEGIN starts a clean, usable transaction (no lingering 25P02)', async () => {
				const c = await testConnect();
				try {
					await c.query('begin');
					await c.query('rollback');
					await c.query('begin');
					const r = await c.query('select 1 as x', [], { mode: 'object' });
					expect(objRow(r).x).toBe(1);
					await c.query('commit');
				} finally {
					await c.end();
				}
			});

			test('BEGIN/INSERT/UPDATE/DELETE/COMMIT commits atomically', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_crud (id int primary key, v int)');
					await c.query('begin');
					await c.query('insert into tx_crud values (1,10),(2,20),(3,30)');
					await c.query('update tx_crud set v = v + 1 where id = 1');
					await c.query('delete from tx_crud where id = 3');
					await c.query('commit');
					const r = await c.query('select id, v from tx_crud order by id', [], { mode: 'object' });
					expect(r.rows.length).toBe(2);
					expect(objRow(r)).toEqual({ id: 1, v: 11 });
				} finally {
					await c.end();
				}
			});

			test('empty transaction BEGIN; COMMIT succeeds and leaves connection ready', async () => {
				const c = await testConnect();
				try {
					await c.query('begin');
					await c.query('commit');
					expect(c.inTransaction).toBe(false);
					const r = await c.query('select 99 as x');
					expect(cell0(r)).toBe(99);
				} finally {
					await c.end();
				}
			});
		});

		// ---------------------------------------------------------------------------
		describe('aborted-transaction state (25P02)', () => {
			test('error inside txn poisons it: COMMIT of an aborted txn behaves as ROLLBACK (nothing persists)', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_abort (v int)');
					await c.query('begin');
					await c.query('insert into tx_abort(v) values (1)');
					const err = await caught(() => c.query('select 1/0'));
					expect(err).toBeInstanceOf(PgError);
					expect(code(err)).toBe('22012'); // division_by_zero
					expect(c.txStatus).toBe('E');
					const commit = await c.query('commit');
					expect(commit.command).toBe('ROLLBACK'); // PG reports aborted COMMIT as ROLLBACK
					const r = await c.query('select count(*)::int as n from tx_abort', [], { mode: 'object' });
					expect(objRow(r).n).toBe(0);
				} finally {
					await c.end();
				}
			});

			test('after a mid-txn error every subsequent query rejects with 25P02 until ROLLBACK', async () => {
				const c = await testConnect();
				try {
					await c.query('begin');
					await caught(() => c.query('select 1/0'));
					const e1 = await caught(() => c.query('select 1'));
					expect(code(e1)).toBe('25P02'); // in_failed_sql_transaction
					const rb = await c.query('rollback');
					expect(rb.command).toBe('ROLLBACK');
					const ok = await c.query('select 1 as x', [], { mode: 'object' });
					expect(objRow(ok).x).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('failing statement rejects promptly (no hang) and the connection drains its queue', async () => {
				const c = await testConnect();
				try {
					await c.query('begin');
					// enqueue synchronously: a failing statement followed by two valid SELECTs
					const fail = caught(() => c.query('select 1/0'));
					const q1 = caught(() => c.query('select 1'));
					const q2 = caught(() => c.query('select 2'));
					expect(code(await fail)).toBe('22012');
					// Drizzle Postgres has no client-side abort short-circuit: queued statements ARE sent and
					// each rejects with 25P02 (documents actual behavior vs node-postgres#323).
					expect(code(await q1)).toBe('25P02');
					expect(code(await q2)).toBe('25P02');
					await c.query('rollback');
					const ok = await c.query('select 1 as x');
					expect(cell0(ok)).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('a duplicate-key error mid-txn leaves the connection recoverable via ROLLBACK', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_uniq (id int primary key)');
					await c.query('begin');
					await c.query('insert into tx_uniq values (1)');
					const err = await caught(() => c.query('insert into tx_uniq values (1)'));
					expect(code(err)).toBe('23505'); // unique_violation
					expect(c.inTransaction).toBe(true); // still in (failed) tx
					await c.query('rollback');
					const ok = await c.query('select 1 as x');
					expect(cell0(ok)).toBe(1);
				} finally {
					await c.end();
				}
			});
		});

		// ---------------------------------------------------------------------------
		describe('connection isolation under concurrency (cross-connection)', () => {
			test('read-committed: uncommitted INSERT is invisible to another connection until COMMIT', async () => {
				await setup.query(`delete from ${T}`);
				const a = await testConnect();
				const b = await testConnect();
				try {
					await a.query('begin');
					await a.query(`insert into ${T}(v) values (111)`);
					const before = await b.query(`select count(*)::int as n from ${T}`, [], { mode: 'object' });
					expect(objRow(before).n).toBe(0); // B cannot see A's uncommitted row
					await a.query('commit');
					const after = await b.query(`select count(*)::int as n from ${T}`, [], { mode: 'object' });
					expect(objRow(after).n).toBe(1);
				} finally {
					await a.end();
					await b.end();
				}
			});

			test('two concurrent dedicated transactions keep their own statements (no boundary crossing)', async () => {
				await setup.query(`delete from ${T}`);
				const a = await testConnect();
				const b = await testConnect();
				try {
					await a.query('begin');
					await b.query('begin');
					await a.query(`insert into ${T}(v) values (1001)`);
					await b.query(`insert into ${T}(v) values (2002)`);
					await a.query('commit');
					await b.query('rollback'); // B's row discarded; A's survives
					const r = await setup.query(`select v from ${T} order by v`, [], { mode: 'object' });
					expect(r.rows.map((row) => (row as Record<string, unknown>).v)).toEqual([1001]);
				} finally {
					await a.end();
					await b.end();
				}
			});

			test('chaos: client.end() mid-txn lets the server roll the transaction back', async () => {
				await setup.query(`delete from ${T}`);
				const a = await testConnect();
				try {
					await a.query('begin');
					await a.query(`insert into ${T}(v) values (777)`);
					await a.end(); // socket closed without COMMIT -> server rolls back
				} finally {
					/* a already ended */
				}
				const seen = await setup.query(`select count(*)::int as n from ${T}`, [], { mode: 'object' });
				expect(objRow(seen).n).toBe(0);
			});

			test('many rapid pool.connect()+txn+release cycles all commit without corruption', async () => {
				await setup.query(`delete from ${T}`);
				const pool = testPool({ max: 3 });
				try {
					const cycles = 20;
					await Promise.all(
						Array.from({ length: cycles }, async (_unused, i) => {
							const { client, release } = await pool.connect();
							try {
								await client.query('begin');
								await client.query(`insert into ${T}(v) values ($1)`, [3000 + i]);
								await client.query('commit');
							} finally {
								release();
							}
						}),
					);
					const r = await pool.query(`select count(*)::int as n from ${T}`, [], { mode: 'object' });
					expect((r.rows[0] as unknown as Record<string, unknown>).n).toBe(cycles);
				} finally {
					await pool.end();
				}
			});
		});

		// ---------------------------------------------------------------------------
		describe('savepoints & nesting', () => {
			test('ROLLBACK TO SAVEPOINT undoes post-savepoint work, keeps pre-savepoint work', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_sp (v int)');
					await c.query('begin');
					await c.query('insert into tx_sp(v) values (1)'); // a
					await c.query('savepoint s');
					await c.query('insert into tx_sp(v) values (2)'); // b
					await c.query('rollback to savepoint s');
					await c.query('commit');
					const r = await c.query('select v from tx_sp order by v', [], { mode: 'object' });
					expect(r.rows.map((row) => (row as Record<string, unknown>).v)).toEqual([1]);
				} finally {
					await c.end();
				}
			});

			test('ROLLBACK TO SAVEPOINT clears an in-savepoint error; the txn continues and commits', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_sperr (v int)');
					await c.query('begin');
					await c.query('insert into tx_sperr(v) values (1)');
					await c.query('savepoint s');
					await caught(() => c.query('select 1/0')); // aborts to the savepoint
					expect(c.txStatus).toBe('E');
					await c.query('rollback to savepoint s'); // recover
					const ok = await c.query('insert into tx_sperr(v) values (2)');
					expect(ok.command).toBe('INSERT');
					await c.query('commit');
					const r = await c.query('select v from tx_sperr order by v', [], { mode: 'object' });
					expect(r.rows.map((row) => (row as Record<string, unknown>).v)).toEqual([1, 2]);
				} finally {
					await c.end();
				}
			});

			test('SAVEPOINT / RELEASE / nested savepoints all run on one retained client', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_spn (v int)');
					await c.query('begin');
					await c.query('savepoint outer_sp');
					await c.query('insert into tx_spn(v) values (1)');
					await c.query('savepoint inner_sp');
					await c.query('insert into tx_spn(v) values (2)');
					await c.query('release savepoint inner_sp');
					const rel = await c.query('release savepoint outer_sp');
					expect(rel.command).toBe('RELEASE');
					await c.query('commit');
					const r = await c.query('select count(*)::int as n from tx_spn', [], { mode: 'object' });
					expect(objRow(r).n).toBe(2);
				} finally {
					await c.end();
				}
			});

			test('the same savepoint name is reusable across two sequential transactions', async () => {
				const c = await testConnect();
				try {
					await c.query('begin');
					await c.query('savepoint s');
					await c.query('commit');
					await c.query('begin');
					await c.query('savepoint s');
					await c.query('commit');
					expect(c.inTransaction).toBe(false);
				} finally {
					await c.end();
				}
			});

			test('ROLLBACK TO a nonexistent savepoint rejects 3B001 and leaves an aborted, recoverable txn', async () => {
				const c = await testConnect();
				try {
					await c.query('begin');
					const err = await caught(() => c.query('rollback to savepoint nope'));
					expect(code(err)).toBe('3B001'); // invalid_savepoint_specification
					expect(c.txStatus).toBe('E');
					await c.query('rollback');
					const ok = await c.query('select 1 as x');
					expect(cell0(ok)).toBe(1);
				} finally {
					await c.end();
				}
			});
		});

		// ---------------------------------------------------------------------------
		describe('isolation levels, serialization & deadlocks', () => {
			test('SERIALIZABLE write-skew: the loser COMMIT rejects with 40001', async () => {
				await setup.query(`delete from ${T}`);
				await setup.query(`insert into ${T}(id, v) values (1, 10), (2, 20)`);
				const a = await testConnect();
				const b = await testConnect();
				try {
					await a.query('begin isolation level serializable');
					await b.query('begin isolation level serializable');
					await a.query(`select sum(v) from ${T}`);
					await b.query(`select sum(v) from ${T}`);
					await a.query(`insert into ${T}(id, v) values (3, 1)`);
					await b.query(`insert into ${T}(id, v) values (4, 1)`);
					await a.query('commit'); // first committer wins
					const err = await caught(() => b.query('commit')); // second sees the conflict
					expect(err).toBeInstanceOf(PgError);
					expect(code(err)).toBe('40001'); // serialization_failure
				} finally {
					await a.end();
					await b.end();
				}
			});

			test('deadlock: two cross-locking transactions -> one statement rejects 40P01, the other proceeds', async () => {
				await setup.query(`delete from ${T}`);
				await setup.query(`insert into ${T}(id, v) values (1, 0), (2, 0)`);
				const a = await testConnect();
				const b = await testConnect();
				try {
					// a short wait before the check, where the role may set it: on Neon it is superuser-only (42501), and
					// the default 1s still fits the test
					for (const c of [a, b]) {
						await c.query("set deadlock_timeout = '60ms'").catch((e: unknown) => {
							if (code(e) !== '42501') throw e;
						});
					}
					await a.query('begin');
					await b.query('begin');
					await a.query(`update ${T} set v = v + 1 where id = 1`);
					await b.query(`update ${T} set v = v + 1 where id = 2`);
					// now cross-lock: each waits on the other's row -> deadlock detected
					const pa = a.query(`update ${T} set v = v + 1 where id = 2`);
					const pb = b.query(`update ${T} set v = v + 1 where id = 1`);
					const results = await Promise.allSettled([pa, pb]);
					const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
					expect(rejected.length).toBe(1); // exactly one victim
					expect(code(rejected[0]!.reason)).toBe('40P01'); // deadlock_detected
					await a.query('rollback').catch(() => {});
					await b.query('rollback').catch(() => {});
				} finally {
					await a.end();
					await b.end();
				}
			}, 15000);

			test('LOCK TABLE blocks a conflicting reader until the holder commits (no early return)', async () => {
				await setup.query(`delete from ${T}`);
				await setup.query(`insert into ${T}(id, v) values (1, 5)`);
				const a = await testConnect();
				const b = await testConnect();
				try {
					await a.query('begin');
					await a.query(`lock table ${T} in access exclusive mode`);
					const bSelect = b.query(`select v from ${T} where id = 1`); // needs ACCESS SHARE -> blocks
					const race = await Promise.race([bSelect.then(() => 'resolved'), delay(250).then(() => 'pending')]);
					expect(race).toBe('pending'); // still blocked while A holds the lock
					await a.query('commit'); // release the lock
					const r = await bSelect; // now resolves
					expect(cell0(r)).toBe(5);
				} finally {
					await a.end();
					await b.end();
				}
			}, 15000);

			test('deferred FK constraint: violating INSERT defers; COMMIT rejects with the constraint error', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_par (id int primary key)');
					await c.query(
						'create temp table tx_chi (id int, pid int references tx_par(id) deferrable initially deferred)',
					);
					await c.query('insert into tx_par values (1)');
					await c.query('begin');
					const ins = await c.query('insert into tx_chi values (1, 999)'); // bad fk, but deferred
					expect(ins.command).toBe('INSERT'); // succeeds at statement time
					const err = await caught(() => c.query('commit'));
					expect(code(err)).toBe('23503'); // foreign_key_violation surfaced at COMMIT
					const ok = await c.query('select 1 as x'); // connection recovered
					expect(cell0(ok)).toBe(1);
				} finally {
					await c.end();
				}
			});
		});

		// ---------------------------------------------------------------------------
		describe('autocommit & implicit-transaction semantics', () => {
			test('pool.query inserts without an explicit BEGIN each autocommit independently', async () => {
				await setup.query(`delete from ${T}`);
				const pool = testPool({ max: 2 });
				try {
					for (let i = 0; i < 5; i++) await pool.query(`insert into ${T}(v) values ($1)`, [9000 + i]);
					const r = await pool.query(`select count(*)::int as n from ${T}`, [], { mode: 'object' });
					expect((r.rows[0] as unknown as Record<string, unknown>).n).toBe(5);
				} finally {
					await pool.end();
				}
			});

			test('DECLARE CURSOR requires an explicit transaction block (autocommit rejects 25P01)', async () => {
				const c = await testConnect();
				try {
					// without BEGIN: each statement autocommits, so a cursor cannot survive
					const err = await caught(() => c.query('declare tx_cur cursor for select 1'));
					expect(code(err)).toBe('25P01'); // no_active_sql_transaction
					// inside an explicit txn the cursor lives across query() calls
					await c.query('begin');
					await c.query('declare tx_cur2 cursor for select generate_series(1, 3) as g');
					const f = await c.query('fetch all from tx_cur2', [], { mode: 'object' });
					expect(f.rows.length).toBe(3);
					await c.query('commit');
				} finally {
					await c.end();
				}
			});

			test('GUARD: semicolon-joined multi-statement strings reject (extended-protocol only)', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select 1; select 2'));
					expect(err).toBeInstanceOf(PgError);
					expect(code(err)).toBe('42601'); // cannot insert multiple commands into a prepared statement
					const ok = await c.query('select 1 as x'); // connection unaffected
					expect(cell0(ok)).toBe(1);
				} finally {
					await c.end();
				}
			});

			test.todo('simple-query protocol (mode:"simple") enabling one-round-trip BEGIN; ...; COMMIT [roadmap]', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('commit visibility & failure surfacing', () => {
			test('after COMMIT resolves, same client and a different connection both see the rows', async () => {
				await setup.query(`delete from ${T}`);
				const a = await testConnect();
				try {
					await a.query('begin');
					await a.query(`insert into ${T}(v) values (555)`);
					await a.query('commit');
					const onSame = await a.query(`select v from ${T} where v = 555`);
					expect(cell0(onSame)).toBe(555);
					const onOther = await setup.query(`select v from ${T} where v = 555`);
					expect(cell0(onOther)).toBe(555);
				} finally {
					await a.end();
				}
			});

			test('a failing COMMIT is a normal rejection and the connection returns to ready', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table tx_cpar (id int primary key)');
					await c.query('create temp table tx_cchi (pid int references tx_cpar(id) deferrable initially deferred)');
					await c.query('begin');
					await c.query('insert into tx_cchi values (404)');
					const err = await caught(() => c.query('commit'));
					expect(err).toBeInstanceOf(PgError); // rejected, not unhandled
					expect(c.inTransaction).toBe(false); // back to ready (txStatus I)
					const ok = await c.query('select 1 as x');
					expect(cell0(ok)).toBe(1);
				} finally {
					await c.end();
				}
			});
		});

		// ---------------------------------------------------------------------------
		describe('connection-reuse safety & tx-status tracking', () => {
			test('release() after COMMIT returns a clean connection that the next checkout reuses', async () => {
				const pool = testPool({ max: 1 });
				try {
					const h1 = await pool.connect();
					await h1.client.query('begin');
					await h1.client.query('select 1');
					await h1.client.query('commit');
					h1.release(); // clean (txStatus I) — plain checkin

					const h2 = await pool.connect(); // same physical connection
					expect(h2.client.inTransaction).toBe(false);
					const r = await h2.client.query('select 2 as x', [], { mode: 'object' });
					expect(objRow(r).x).toBe(2);
					h2.release();
				} finally {
					await pool.end();
				}
			});

			test('txStatus reflects I outside a txn, T after BEGIN, E after an in-txn error', async () => {
				const c = await testConnect();
				try {
					expect(c.txStatus).toBe('I');
					await c.query('begin');
					expect(c.txStatus).toBe('T');
					await caught(() => c.query('select 1/0'));
					expect(c.txStatus).toBe('E');
					await c.query('rollback');
					expect(c.txStatus).toBe('I');
				} finally {
					await c.end();
				}
			});
		});

		// ---------------------------------------------------------------------------
		describe('session / SET state across pool checkouts (GUC behavior)', () => {
			test('SET TRANSACTION READ ONLY makes a subsequent write reject 25006', async () => {
				const c = await testConnect();
				try {
					// NB: temp tables are exempt from read-only txns, so target a regular table; the
					// write is rejected (25006) so nothing is actually mutated.
					await c.query('set session characteristics as transaction read only');
					const err = await caught(() => c.query(`insert into ${T}(v) values (-1)`));
					expect(code(err)).toBe('25006'); // read_only_sql_transaction
					await c.query('set session characteristics as transaction read write'); // restore (own conn)
					const ok = await c.query('select 1 as x');
					expect(cell0(ok)).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('SET ROLE applies to subsequent statements on the checked-out connection', async () => {
				if (lacks('fixture-roles')) return; // no role to switch to
				const c = await testConnect();
				try {
					await c.query('set role md5user');
					const who = await c.query('select current_user as u', [], { mode: 'object' });
					expect(objRow(who).u).toBe('md5user');
					await c.query('reset role');
					const back = await c.query('select current_user as u', [], { mode: 'object' });
					expect(objRow(back).u).toBe(TARGET.user);
				} finally {
					await c.end();
				}
			});

			test('GUC LEAK: a non-transactional SET search_path survives release and the next checkout', async () => {
				const pool = testPool({ max: 1 });
				try {
					const h1 = await pool.connect();
					await h1.client.query('set search_path to pg_catalog, public');
					h1.release(); // not in a txn -> no ROLLBACK/reset; the GUC stays set

					const h2 = await pool.connect(); // same physical connection
					const r = await h2.client.query('show search_path', [], { mode: 'object' });
					expect(String(objRow(r).search_path)).toContain('pg_catalog'); // leaked (Drizzle Postgres does not DISCARD)
					h2.release();
				} finally {
					await pool.end();
				}
			});

			test('SET LOCAL reverts automatically at COMMIT and does NOT leak', async () => {
				const c = await testConnect();
				try {
					const base = String(objRow(await c.query('show search_path', [], { mode: 'object' })).search_path);
					await c.query('begin');
					await c.query('set local search_path to pg_catalog');
					const during = String(objRow(await c.query('show search_path', [], { mode: 'object' })).search_path);
					expect(during).toContain('pg_catalog');
					await c.query('commit');
					const after = String(objRow(await c.query('show search_path', [], { mode: 'object' })).search_path);
					expect(after).toBe(base); // reverted, no leak
				} finally {
					await c.end();
				}
			});

			test.todo('pooled DISCARD ALL on release resets GUCs/temp tables/prepared statements [roadmap]', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('begin()/transaction helper sugar', () => {
			test('public surface exposes begin()/transaction() on pool + connection (template-tag sql still absent)', async () => {
				const pool = testPool({ max: 1 });
				const c = await testConnect();
				try {
					// COMMIT/ROLLBACK/return-value/nesting/isolation/pipelining behaviour is covered in transaction-api.test.ts.
					expect(typeof (pool as unknown as Record<string, unknown>).begin).toBe('function');
					expect(typeof (pool as unknown as Record<string, unknown>).transaction).toBe('function');
					expect(typeof (c as unknown as Record<string, unknown>).begin).toBe('function');
					expect(typeof (c as unknown as Record<string, unknown>).transaction).toBe('function');
					expect((c as unknown as Record<string, unknown>).sql).toBeUndefined(); // no template-tag API
				} finally {
					await c.end();
					await pool.end();
				}
			});

			test.todo('graceful rollback sentinel rolls back without throwing and keeps the connection usable', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('out-of-scope two-phase commit', () => {
			test.todo('PREPARE TRANSACTION / COMMIT PREPARED run as plain statements (no helper, env-dependent)', () => {});
		});
	});

	suite.describe('wire', () => {
		// mode:'wire' — the statement's raw backend frames, undigested. The driver answers "what did this
		// statement return": {T, D, C, E, I} with framing intact; protocol acks (1/2/3/t), the
		// nondeterministic 'n', and connection-level events (Z/S/N/A/K) never appear. Errors are DATA:
		// a backend ErrorResponse resolves (the E frame is in the array); only connection-level failures
		// reject. Built for the httpostgres gateway (PROTOCOL.md): the HTTP response body IS these bytes.
		const { TEST_TIMEOUT, caught, describe, expect, test, testConnect, testPooledConnect } = suite;

		const K = `wire_${process.pid}`;
		// reassemble the runs and parse them with the SAME parser a socket client uses
		function reparse(frames: Uint8Array[]): { type: string; body: Buffer }[] {
			return new Parser().push(Buffer.concat(frames.map((f) => Buffer.from(f))));
		}
		const tags = (frames: Uint8Array[]) => reparse(frames).map((m) => m.type); // entries are RUNS — tag list comes from reparsing

		describe("mode:'wire'", () => {
			test('select: [T, D…, C]; reparsed values match mode:object exactly', async () => {
				const c = await testConnect();
				try {
					const frames = await c.query(`select 1 as a, 'hi' as b, null::text as n`, [], { mode: 'wire' });
					expect(tags(frames)).toEqual(['T', 'D', 'C']);
					const msgs = reparse(frames);
					const fields = parseRowDescription(msgs[0]!.body);
					expect(fields.map((f) => f.name)).toEqual(['a', 'b', 'n']);
					const cells = parseDataRow(msgs[1]!.body);
					expect(cells.map((x) => (x === null ? null : x.toString('utf8')))).toEqual(['1', 'hi', null]);
					const obj = await c.query(`select 1 as a, 'hi' as b, null::text as n`, [], { mode: 'object' });
					expect(obj.rows[0]).toEqual({ a: 1, b: 'hi', n: null });
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test("insert without returning: ['C'] — no T, no 'n' (NoData excluded as nondeterministic)", async () => {
				const c = await testConnect();
				try {
					await c.query(`create temp table ${K}_i(v int4)`);
					const frames = await c.query(`insert into ${K}_i values (1)`, [], { mode: 'wire' });
					expect(tags(frames)).toEqual(['C']);
					expect(reparse(frames)[0]!.body.toString('latin1')).toContain('INSERT 0 1');
					expect(tags(await c.query('', [], { mode: 'wire' }))).toEqual(['I']); // empty sql -> EmptyQueryResponse
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test('a failing statement RESOLVES with the E frame in-band; the connection stays usable', async () => {
				const c = await testConnect();
				try {
					// execute-time failure: Describe already produced T, then Execute errors -> [T, E]
					const frames = await c.query('select 1/0', [], { mode: 'wire' });
					expect(tags(frames)).toEqual(['T', 'E']);
					expect(reparse(frames)[1]!.body.toString('latin1')).toContain('22012'); // division_by_zero, verbatim backend bytes
					// parse-time failure: nothing precedes the E
					expect(tags(await c.query('selec 1', [], { mode: 'wire' }))).toEqual(['E']);
					expect((await c.query('select 41+1 as x', [], { mode: 'object' })).rows[0]).toEqual({ x: 42 });
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test(
				'prepared reuse: second run legitimately has no T — and stays TEXT (no binary-on-reuse upgrade)',
				async () => {
					const c = await testConnect({ prepare: true });
					try {
						const first = await c.query('select 9007199254740993::int8 as v, now()::date as d', [], {
							mode: 'wire',
							name: `${K}_p`,
						});
						const again = await c.query('select 9007199254740993::int8 as v, now()::date as d', [], {
							mode: 'wire',
							name: `${K}_p`,
						});
						expect(tags(first)).toEqual(['T', 'D', 'C']);
						expect(tags(again)).toEqual(['D', 'C']); // no T on reuse — the proxy replays its cached T frame
						// text pinned: the reused D payload is byte-identical to the first execution's (int8+date are
						// reuseBinaryOids types — array/object modes WOULD have flipped them to binary here)
						const dOf = (fr: Uint8Array[]) => Buffer.from(reparse(fr).find((m) => m.type === 'D')!.body);
						expect(dOf(again).equals(dOf(first))).toBe(true);
					} finally {
						await c.end();
					}
				},
				TEST_TIMEOUT,
			);

			test(
				'DDL-invalidated named statement: E resolves in-band (no transparent retry), next run self-heals with a fresh T',
				async () => {
					const c = await testConnect({ prepare: true });
					const c2 = await testConnect();
					try {
						await c2.query(`create table ${K}_ddl(a int4)`);
						await c.query(`select * from ${K}_ddl`, [], { mode: 'wire', name: `${K}_d` });
						await c2.query(`alter table ${K}_ddl add column b int4`);
						const invalidated = await c.query(`select * from ${K}_ddl`, [], { mode: 'wire', name: `${K}_d` });
						expect(tags(invalidated)).toEqual(['E']);
						expect(reparse(invalidated)[0]!.body.toString('latin1')).toContain('0A000'); // cached plan must not change result type
						const healed = await c.query(`select * from ${K}_ddl`, [], { mode: 'wire', name: `${K}_d` });
						expect(tags(healed)).toEqual(['T', 'C']); // re-Parsed: fresh T with BOTH columns
						expect(parseRowDescription(reparse(healed)[0]!.body).map((f) => f.name)).toEqual(['a', 'b']);
					} finally {
						await c2.query(`drop table ${K}_ddl`).catch(() => {});
						await c.end();
						await c2.end();
					}
				},
				TEST_TIMEOUT,
			);

			test('concurrent wire statements on one connection: each gets its own frames, in request order', async () => {
				const c = await testConnect();
				try {
					const [a, b, d] = await Promise.all([
						c.query(`select 'first' as t`, [], { mode: 'wire' }),
						c.query('select 1/0', [], { mode: 'wire' }),
						c.query(`select 'third' as t`, [], { mode: 'wire' }),
					]);
					expect(Buffer.concat(a.map((f) => Buffer.from(f))).toString('latin1')).toContain('first');
					expect(tags(b)).toEqual(['T', 'E']);
					expect(Buffer.concat(d.map((f) => Buffer.from(f))).toString('latin1')).toContain('third');
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test(
				'wire BEGIN…COMMIT composition: a deferred-constraint failure AT COMMIT is visible in the COMMIT entry',
				async () => {
					const c = await testConnect();
					try {
						await c.query(
							`create table ${K}_dc(id int4, constraint ${K}_dc_u unique (id) deferrable initially immediate)`,
						);
						// the gateway's batch shape: everything in wire mode, fired in one tick — NOTHING rejects
						const rs = await Promise.all([
							c.query('begin', [], { mode: 'wire' }),
							c.query('set constraints all deferred', [], { mode: 'wire' }),
							c.query(`insert into ${K}_dc values (1)`, [], { mode: 'wire' }),
							c.query(`insert into ${K}_dc values (1)`, [], { mode: 'wire' }), // duplicate — fires at COMMIT
							c.query(`select count(*)::int4 from ${K}_dc`, [], { mode: 'wire' }),
							c.query('commit', [], { mode: 'wire' }),
						]);
						for (const r of rs.slice(0, 5)) expect(tags(r as Uint8Array[]).includes('E')).toBe(false); // five clean results
						const commit = rs[5] as Uint8Array[];
						expect(tags(commit)).toEqual(['E']); // the failure lives at the COMMIT index — no walking, no synthesis
						expect(reparse(commit)[0]!.body.toString('latin1')).toContain('23505');
						const n = await c.query(`select count(*)::int4 as n from ${K}_dc`, [], { mode: 'object' });
						expect(n.rows[0]).toEqual({ n: 0 }); // nothing committed
					} finally {
						await c.query(`drop table ${K}_dc`).catch(() => {});
						await c.end();
					}
				},
				TEST_TIMEOUT,
			);

			test(
				"connection-level failures still REJECT: timeout; shape and binary don't apply, the frames stay text",
				async () => {
					const c = await testPooledConnect();
					try {
						const err = await caught(() => c.query('select pg_sleep(2)', [], { mode: 'wire', timeout: 60 }));
						expect(err).toBeInstanceOf(Error);
						expect(err).not.toBeInstanceOf(PgError); // a timeout is not a backend message
						const frames = (opts: object) =>
							(c as unknown as { query: (...a: unknown[]) => Promise<Uint8Array[]> }).query(
								'select 1::int4 as x',
								[],
								{ mode: 'wire', ...opts },
							).then((fs) => Buffer.concat(fs.map((f) => Buffer.from(f))));
						const text = await frames({});
						expect(await frames({ binary: true })).toEqual(text);
						expect(await frames({ shape: { x: 'int8:bigint' } })).toEqual(text);
					} finally {
						await c.end();
					}
				},
				TEST_TIMEOUT,
			);

			test(
				'>64KB pipelined burst: boundaries survive the mid-burst flush; every statement stays whole and ordered',
				async () => {
					const c = await testConnect();
					try {
						const big = 'x'.repeat(9000);
						const rs = await Promise.all(
							Array.from(
								{ length: 12 },
								(_, i) => c.query(`select $1::text as pad, ${i} as i`, [big + i], { mode: 'wire' }),
							),
						);
						rs.forEach((frames, i) => {
							expect(tags(frames)).toEqual(['T', 'D', 'C']);
							const cells = parseDataRow(reparse(frames)[1]!.body);
							expect(cells[0]!.toString('utf8')).toBe(big + i);
							expect(cells[1]!.toString('utf8')).toBe(String(i));
						});
					} finally {
						await c.end();
					}
				},
				TEST_TIMEOUT,
			);
		});

		test(
			"span coalescing: entry count is independent of row count ('nothing per message, nothing per row')",
			async () => {
				const c = await testConnect();
				try {
					const frames = await c.query(`select g, 'pad-' || g as p from generate_series(1, 1000) g`, [], {
						mode: 'wire',
					});
					const msgs = reparse(frames);
					expect(msgs.filter((m) => m.type === 'D').length).toBe(1000); // one thousand rows…
					// …runs of contiguous messages, one per chunk the transport delivered: never one per row. A WebSocket proxy
					// (Neon's) frames the server's output in smaller pieces than a TCP read gets, so only the order is fixed.
					expect(frames.length).toBeLessThan(100);
				} finally {
					await c.end();
				}
			},
			TEST_TIMEOUT,
		);
	});

	suite.describe('query/array-output', () => {
		// OUTPUT array decode: shape: { v: 'int4[]' } decodes a '{…}' result column to a JS array. Runs each case
		// through BOTH mappers (decode:'jit' and decode:'interpreted') and asserts they agree, then against Drizzle Postgres's
		// precision semantics (int8[]->BigInt, numeric[]->exact STRING, timestamptz[]->Date, bytea[]->Buffer). The
		// SQL executes on real Postgres, so this is a live round-trip. Needs a cluster (test:setup) or DRIZZLE_POSTGRES_TEST_URL.
		const { afterAll, beforeAll, describe, expect, test, testConnect } = suite;

		let jit: Connection, interp: Connection;
		beforeAll(async () => {
			jit = await testConnect({ decode: 'jit' });
			interp = await testConnect({ decode: 'interpreted' });
		});
		afterAll(async () => {
			await jit?.end();
			await interp?.end();
		});

		const eq = (a: unknown, b: unknown): boolean => {
			if (a === b) return true;
			if (typeof a === 'bigint' || typeof b === 'bigint') return typeof a === typeof b && a === b;
			if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
			if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b);
			if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => eq(x, b[i]));
			if (a && b && typeof a === 'object' && typeof b === 'object') { // plain objects (json[] elements)
				const ka = Object.keys(a as object), kb = Object.keys(b as object);
				return ka.length === kb.length
					&& ka.every((k) => eq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
			}
			return false;
		};

		/** Decode `sql`'s column v under both mappers; assert jit === interp; return the value. */
		async function decode(sql: string, shape: TypeSpec): Promise<unknown> {
			const j = (await jit.query(sql, [], { shape: { v: shape } })).rows[0] as { v: unknown };
			const i = (await interp.query(sql, [], { shape: { v: shape } })).rows[0] as { v: unknown };
			expect(eq(j.v, i.v)).toBe(true); // dual-variant: jit and interpreted decode identically
			return j.v;
		}

		const CASES: Array<{ name: string; sql: string; shape: TypeSpec; want: unknown }> = [
			{ name: 'int4[]', sql: `select '{1,2,3}'::int4[] v`, shape: 'int4[]', want: [1, 2, 3] },
			{ name: 'int2[]', sql: `select '{10,20}'::int2[] v`, shape: 'int2[]', want: [10, 20] },
			{
				name: 'int8[] -> BigInt (default)',
				sql: `select '{9223372036854775807,1}'::int8[] v`,
				shape: 'int8[]',
				want: [9223372036854775807n, 1n],
			},
			{ name: 'int8[]:number', sql: `select '{100,200}'::int8[] v`, shape: 'int8[]:number', want: [100, 200] },
			{ name: 'float8[]', sql: `select '{1.5,-3.5,0}'::float8[] v`, shape: 'float8[]', want: [1.5, -3.5, 0] },
			{
				name: 'numeric[] -> exact STRING (default)',
				sql: `select '{1.5,10.50,-0.001}'::numeric[] v`,
				shape: 'numeric[]',
				want: ['1.5', '10.50', '-0.001'],
			},
			{
				name: 'numeric[]:number',
				sql: `select '{1.5,10.50}'::numeric[] v`,
				shape: 'numeric[]:number',
				want: [1.5, 10.5],
			},
			{ name: 'bool[]', sql: `select '{t,f,t}'::bool[] v`, shape: 'bool[]', want: [true, false, true] },
			{ name: 'text[] simple', sql: `select '{a,b,c}'::text[] v`, shape: 'text[]', want: ['a', 'b', 'c'] },
			{
				name: 'text[] quoting/comma/quote/backslash/empty/NULL-word/spaces',
				sql: `select array['a,b','c"d','x'||chr(92)||'y','','NULL',' sp ']::text[] v`,
				shape: 'text[]',
				want: ['a,b', 'c"d', 'x\\y', '', 'NULL', ' sp '],
			},
			{
				name: 'text[] with real null',
				sql: `select array['x',null,'z']::text[] v`,
				shape: 'text[]',
				want: ['x', null, 'z'],
			},
			{
				name: 'text[] unicode',
				sql: `select array['café','日本語','😀']::text[] v`,
				shape: 'text[]',
				want: ['café', '日本語', '😀'],
			},
			{
				name: 'uuid[]',
				sql: `select '{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}'::uuid[] v`,
				shape: 'uuid[]',
				want: ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'],
			},
			{
				name: 'bytea[] -> Buffer',
				sql: `select array['\\xdeadbeef'::bytea,'\\x00ff'] v`,
				shape: 'bytea[]',
				want: [Buffer.from('deadbeef', 'hex'), Buffer.from('00ff', 'hex')],
			},
			{
				name: 'date[] -> Date (default)',
				sql: `select '{2024-01-15,1999-12-31}'::date[] v`,
				shape: 'date[]',
				want: [new Date('2024-01-15T00:00:00Z'), new Date('1999-12-31T00:00:00Z')],
			},
			{
				name: 'timestamptz[] -> Date (default)',
				sql: `select array['2024-01-15 10:30:45+00'::timestamptz,'2020-06-01 00:00:00+00'] v`,
				shape: 'timestamptz[]',
				want: [new Date('2024-01-15T10:30:45Z'), new Date('2020-06-01T00:00:00Z')],
			},
			{
				name: 'json[] -> JSON.parse',
				sql: `select array['{"a":1}','[2,3]']::json[] v`,
				shape: 'json[]',
				want: [{ a: 1 }, [2, 3]],
			},
			{
				name: 'jsonb[] -> JSON.parse',
				sql: `select array['{"a":1}','[2,3]']::jsonb[] v`,
				shape: 'jsonb[]',
				want: [{ a: 1 }, [2, 3]],
			},
			// structure
			{ name: 'empty {} -> []', sql: `select '{}'::int4[] v`, shape: 'int4[]', want: [] },
			{ name: 'NULL element', sql: `select '{1,NULL,3}'::int4[] v`, shape: 'int4[]', want: [1, null, 3] },
			{
				name: 'nested {{1,2},{3,4}}',
				sql: `select '{{1,2},{3,4}}'::int4[] v`,
				shape: 'int4[]',
				want: [[1, 2], [3, 4]],
			},
			{
				name: 'custom bounds [2:4]={10,20,30}',
				sql: `select '[2:4]={10,20,30}'::int4[] v`,
				shape: 'int4[]',
				want: [10, 20, 30],
			},
		];

		describe('OUTPUT array decode — dual-variant (jit == interpreted) + precision semantics', () => {
			for (const c of CASES) {
				test(c.name, async () => {
					const got = await decode(c.sql, c.shape);
					if (c.name.startsWith('int8[] -> BigInt')) {
						expect((got as bigint[]).every((x) => typeof x === 'bigint')).toBe(true); // BigInt, not lossy number
					}
					if (c.name.startsWith('numeric[] -> exact')) expect(got).toEqual(['1.5', '10.50', '-0.001']); // exact strings, not floats (pg loses this)
					expect(eq(got, c.want)).toBe(true);
				});
			}

			test('timestamptz[]:string keeps the raw PG element text (both variants agree)', async () => {
				const got = await decode(`select array['2024-01-15 10:30:45+00'::timestamptz] v`, 'timestamptz[]:string');
				expect(Array.isArray(got) && typeof (got as string[])[0] === 'string').toBe(true);
			});

			test('DEFAULT (no shape): a built-in array OID decodes identically to the declared shape', async () => {
				const shaped = await decode(`select '{1,2,3}'::int4[] v`, 'int4[]');
				const j = (await jit.query(`select '{1,2,3}'::int4[] v`, [], { mode: 'object' })).rows[0] as { v: unknown };
				const i = (await interp.query(`select '{1,2,3}'::int4[] v`, [], { mode: 'object' })).rows[0] as { v: unknown };
				expect(eq(j.v, [1, 2, 3])).toBe(true);
				expect(eq(i.v, [1, 2, 3])).toBe(true);
				expect(eq(j.v, shaped)).toBe(true); // shaped and unshaped agree — same decoder, bound off the wire OID
			});
		});

		// A shaped temporal SCALAR auto-upgrades to binary and decodes BC/±infinity correctly; array elements are
		// text-only, so parseInstantMs must reproduce the binary result for these out-of-normal-range values.
		describe('OUTPUT array decode — BC-era + ±infinity temporals match the binary scalar', () => {
			const PAIRS: Array<[string, TypeSpec, TypeSpec]> = [
				[
					`select array['0044-03-15 12:00:00+00 BC'::timestamptz] a, '0044-03-15 12:00:00+00 BC'::timestamptz s`,
					'timestamptz[]',
					'timestamptz',
				],
				[`select array['0044-03-15 BC'::date] a, '0044-03-15 BC'::date s`, 'date[]', 'date'],
				[`select array['0001-01-01 BC'::date] a, '0001-01-01 BC'::date s`, 'date[]', 'date'],
				[`select array['0100-06-15 BC'::date] a, '0100-06-15 BC'::date s`, 'date[]', 'date'],
				[`select array['infinity'::timestamptz] a, 'infinity'::timestamptz s`, 'timestamptz[]', 'timestamptz'],
				[`select array['-infinity'::timestamptz] a, '-infinity'::timestamptz s`, 'timestamptz[]', 'timestamptz'],
			];
			for (const [sql, sh, ss] of PAIRS) {
				test(sql.slice(7, 52), async () => {
					for (const c of [jit, interp]) {
						const r = (await c.query(sql, [], { shape: { a: sh, s: ss } })).rows[0] as { a: Date[]; s: Date };
						const at = r.a[0]!.getTime(), st = r.s.getTime();
						expect(Number.isNaN(at) ? Number.isNaN(st) : at === st).toBe(true); // array element == binary scalar (both variants)
					}
				});
			}
		});
	});

	suite.describe('query/collect-shape', () => {
		// Collect() nested grouping + Transform() per-column decode-time fn + Nullable()/auto-null, run through BOTH
		// mappers (decode:'jit' and decode:'interpreted') and asserted equal + against the expected nested rows.
		// Uses VALUES-with-casts (no tables) to produce columns in a fixed wire order incl. NULLs (LEFT-JOIN miss).
		const { afterAll, beforeAll, caught, describe, expect, test, testConnect } = suite;

		let jit: Connection, interp: Connection;
		beforeAll(async () => {
			jit = await testConnect({ decode: 'jit' });
			interp = await testConnect({ decode: 'interpreted' });
		});
		afterAll(async () => {
			await jit?.end();
			await interp?.end();
		});

		const eq = (a: unknown, b: unknown): boolean => {
			if (a === b) return true;
			if (typeof a === 'bigint' || typeof b === 'bigint') return a === b;
			if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
			if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
			if (Array.isArray(a) || Array.isArray(b)) {
				return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i]));
			}
			const ka = Object.keys(a as object), kb = Object.keys(b as object);
			return ka.length === kb.length
				&& ka.every((k) => eq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
		};

		async function rows(sql: string, shape: ShapeSpec): Promise<unknown[]> {
			const j = (await jit.query(sql, [], { shape: shape as never })).rows;
			const i = (await interp.query(sql, [], { shape: shape as never })).rows;
			expect(eq(j, i)).toBe(true); // dual-variant: jit === interpreted
			return j;
		}

		describe('Collect / Transform / Nullable', () => {
			test('CollectNullable: auto-null when a required field is NULL (Collect stays an object)', async () => {
				const sql =
					`SELECT * FROM (VALUES (1::int8,'alice'::text,10::int8,'pro'::text),(2::int8,'bob'::text,NULL::int8,NULL::text)) t(uid,uname,sid,splan)`;
				const r = await rows(sql, {
					user: Collect({ id: 'bigint:number', name: 'text' }),
					sub: CollectNullable({ id: 'bigint', plan: 'text' }),
				});
				expect(r[0]).toEqual({ user: { id: 1, name: 'alice' }, sub: { id: 10n, plan: 'pro' } });
				expect(r[1]).toEqual({ user: { id: 2, name: 'bob' }, sub: null }); // sub.id required + NULL -> whole group null (CollectNullable)
			});

			test('Collect ALWAYS returns an object — a LEFT-JOIN miss gives null fields, not null', async () => {
				const sql =
					`SELECT * FROM (VALUES (1::int8,'alice'::text,10::int8,'pro'::text),(2::int8,'bob'::text,NULL::int8,NULL::text)) t(uid,uname,sid,splan)`;
				const r = await rows(sql, {
					user: Collect({ id: 'bigint:number', name: 'text' }),
					sub: Collect({ id: 'bigint:number', plan: 'text' }),
				});
				expect(r[0]).toEqual({ user: { id: 1, name: 'alice' }, sub: { id: 10, plan: 'pro' } });
				expect(r[1]).toEqual({ user: { id: 2, name: 'bob' }, sub: { id: null, plan: null } }); // Collect never nulls the group
			});

			test('Transform is SKIPPED for NULL cells — null passes through (changed 2026-07-09)', async () => {
				const sql = `SELECT * FROM (VALUES (5::int8,'hi'::text),(9::int8,NULL::text)) t(id,note)`;
				const r = await rows(sql, {
					id: Transform('bigint:number', (n: number) => n * 100),
					note: Transform('text', (s: string) => s.toUpperCase()),
				});
				expect(r[0]).toEqual({ id: 500, note: 'HI' });
				expect(r[1]).toEqual({ id: 900, note: null }); // fn never called; no null-check needed inside fn
			});

			test('Nullable field does not trigger the group auto-null', async () => {
				const sql = `SELECT * FROM (VALUES (1::int8,NULL::text)) t(id,bio)`;
				const r = await rows(sql, { u: Collect({ id: 'bigint', bio: Nullable('text') }) });
				expect(r[0]).toEqual({ u: { id: 1n, bio: null } }); // bio Nullable -> group present, bio null
			});

			test('all-Nullable group with EVERY field null -> group is null (changed 2026-07-09)', async () => {
				const sql = `SELECT * FROM (VALUES (NULL::int8,NULL::text)) t(a,b)`;
				const r = await rows(sql, { g: CollectNullable({ a: Nullable('bigint'), b: Nullable('text') }) });
				expect(r[0]).toEqual({ g: null }); // all-Nullable CollectNullable, every field null -> LEFT-JOIN miss
			});

			test('Nullable(Transform(...)) composes; null skips the fn', async () => {
				const sql = `SELECT * FROM (VALUES (1::int8,NULL::text),(2::int8,'go'::text)) t(id,tag)`;
				const r = await rows(sql, {
					u: Collect({ id: 'bigint:number', tag: Nullable(Transform('text', (s: string) => s.toUpperCase())) }),
				});
				expect(r[0]).toEqual({ u: { id: 1, tag: null } }); // fn not called on null
				expect(r[1]).toEqual({ u: { id: 2, tag: 'GO' } });
			});

			test('deep nesting (Collect in Collect) with inner auto-null', async () => {
				const sql =
					`SELECT * FROM (VALUES (1::int8,'nyc'::text,2::int8),(3::int8,NULL::text,NULL::int8)) t(id,city,zip)`;
				const r = await rows(sql, {
					user: Collect({ id: 'bigint:number', address: CollectNullable({ city: 'text', zip: 'bigint:number' }) }),
				});
				expect(r[0]).toEqual({ user: { id: 1, address: { city: 'nyc', zip: 2 } } });
				expect(r[1]).toEqual({ user: { id: 3, address: null } }); // address.city required + NULL -> address null (CollectNullable); user present
			});

			test('multiple required fields: any NULL nulls the group', async () => {
				const sql = `SELECT * FROM (VALUES (1::int8,NULL::int8,'x'::text)) t(a,b,c)`;
				const r = await rows(sql, { g: CollectNullable({ a: 'bigint', b: 'bigint', c: 'text' }) });
				expect(r[0]).toEqual({ g: null }); // b required + NULL
			});

			test('Json() inside a Collect (mixed marker nesting)', async () => {
				const sql = `SELECT * FROM (VALUES (1::int8,'{"theme":"dark","n":3}'::json)) t(id,prefs)`;
				const r = await rows(sql, { u: Collect({ id: 'bigint:number', prefs: Json({ theme: 'text', n: 'int4' }) }) });
				expect(r[0]).toEqual({ u: { id: 1, prefs: { theme: 'dark', n: 3 } } });
			});

			test('all-Nullable Collect group: ALL fields null -> group is null (LEFT-JOIN miss)', async () => {
				const sql =
					`SELECT * FROM (VALUES (1::int8, NULL::text, NULL::int4), (2::int8, 'bob', NULL::int4)) t(id, name, age)`;
				const r = await rows(sql, {
					id: 'bigint:number',
					u: CollectNullable({ name: Nullable('text'), age: Nullable('int4') }),
				});
				expect(r[0]).toEqual({ id: 1, u: null }); // every field null -> whole group null
				expect(r[1]).toEqual({ id: 2, u: { name: 'bob', age: null } }); // partial null -> object survives
			});

			test('all-Nullable NESTED group nulls independently of its parent', async () => {
				const sql = `SELECT * FROM (VALUES (1::int8, 'x', NULL::text, NULL::text)) t(id, a, b, c)`;
				const r = await rows(sql, {
					id: 'bigint:number',
					g: Collect({ a: Nullable('text'), inner: CollectNullable({ b: Nullable('text'), c: Nullable('text') }) }),
				});
				expect(r[0]).toEqual({ id: 1, g: { a: 'x', inner: null } }); // parent Collect present; empty CollectNullable child nulls
			});

			test("'unknown' column decodes by its RUNTIME type (like a plain query)", async () => {
				const sql =
					`SELECT * FROM (VALUES (1::int8, 42::int4, '2026-07-09T10:00:00Z'::timestamptz, '{"a":1}'::jsonb, 'txt'::text)) t(id, n, ts, j, s)`;
				const r = await rows(sql, { id: 'bigint:number', n: 'unknown', ts: 'unknown', j: 'unknown', s: 'unknown' });
				const row = r[0] as Record<string, unknown>;
				expect(row.n).toBe(42); // int4 -> number
				expect((row.ts as Date).getTime()).toBe(Date.parse('2026-07-09T10:00:00Z')); // timestamptz -> Date
				expect(row.j).toEqual({ a: 1 }); // jsonb -> object
				expect(row.s).toBe('txt'); // text -> string
			});

			test("'unknown' works on prepared REUSE (mapper built from cached fields)", async () => {
				const sql = `SELECT * FROM (VALUES (7::int4, 2.5::float8)) t(a, b)`;
				const shape = { a: 'unknown', b: 'unknown' } as const;
				const name = `unk_${process.pid}`;
				const first = await jit.query(sql, [], { shape: shape as never, name });
				const reused = await jit.query(sql, [], { shape: shape as never, name }); // no 'T' arrives on reuse
				expect(first.rows[0]).toEqual({ a: 7, b: 2.5 });
				expect(reused.rows[0]).toEqual({ a: 7, b: 2.5 });
			});

			test("'unknown' composes with Collect/Nullable/Transform", async () => {
				const sql =
					`SELECT * FROM (VALUES (1::int8, 5::int4, NULL::text), (2::int8, NULL::int4, NULL::text)) t(id, x, y)`;
				const r = await rows(sql, {
					id: 'bigint:number',
					g: CollectNullable({ x: Nullable(Transform('unknown', (v: number) => v * 2)), y: Nullable('unknown') }),
				});
				expect(r[0]).toEqual({ id: 1, g: { x: 10, y: null } }); // runtime int4 -> number, then transform
				expect(r[1]).toEqual({ id: 2, g: null }); // all-null CollectNullable group -> null
			});

			test('geometric + extension types: point / vector / geometry targets', async () => {
				// vector + geometry come through as ::text fixtures — the decoder is chosen by the DECLARED
				// type (extension OIDs are dynamic), so the bench cluster needs neither pgvector nor PostGIS
				const sql = `SELECT '(1.5,2.5)'::point p, '(1.5,2.5)'::point pt, '(1.5,2.5)'::point ps,
	                        '[1,2.5,3]'::text v, '[1,2.5,3]'::text vf,
	                        '0101000020E6100000000000000000F03F0000000000000040'::text g,
	                        '0101000020E6100000000000000000F03F0000000000000040'::text gh`;
				const r = await rows(sql, {
					p: 'point:xy',
					pt: 'point:tuple',
					ps: 'point', // bare = raw text (explicit-only parsing)
					v: 'vector:array',
					vf: 'vector:f32',
					g: geometry('geojson'),
					gh: geometry(), // @drizzle-team/postgres/geometry markers (PostGIS left core)
				});
				const row = r[0] as Record<string, unknown>;
				expect(row.p).toEqual({ x: 1.5, y: 2.5 });
				expect(row.pt).toEqual([1.5, 2.5]);
				expect(row.ps).toBe('(1.5,2.5)'); // bare 'point' -> raw text
				expect(row.v).toEqual([1, 2.5, 3]);
				expect(row.vf).toBeInstanceOf(Float32Array);
				expect(Array.from(row.vf as Float32Array)).toEqual([1, 2.5, 3]);
				expect(row.g).toEqual({ type: 'Point', coordinates: [1, 2], srid: 4326 });
				expect(row.gh).toBe('0101000020E6100000000000000000F03F0000000000000040'); // bare 'geometry' -> raw hex
			});

			test('built-in line: raw text default, :abc / :tuple targets, arrays', async () => {
				const sql = `SELECT '{1,-2,3.5}'::line l, '{1,-2,3.5}'::line la, '{1,-2,3.5}'::line lt,
	                        array['{1,-2,3.5}'::line, '{0,1,-7}'::line] ls,
	                        array['{1,-2,3.5}'::line, '{0,1,-7}'::line] lsa`;
				const r = await rows(sql, {
					l: 'line',
					la: 'line:abc',
					lt: 'line:tuple', // bare = raw '{A,B,C}' text (explicit-only parsing)
					ls: 'line[]',
					lsa: 'line[]:abc',
				});
				const row = r[0] as Record<string, unknown>;
				expect(row.l).toBe('{1,-2,3.5}');
				expect(row.la).toEqual({ a: 1, b: -2, c: 3.5 });
				expect(row.lt).toEqual([1, -2, 3.5]);
				expect(row.ls).toEqual(['{1,-2,3.5}', '{0,1,-7}']); // bare elements = raw text
				expect(row.lsa).toEqual([{ a: 1, b: -2, c: 3.5 }, { a: 0, b: 1, c: -7 }]); // element :target after []
			});

			test('ARRAYS of geo/extension types: element :target rides after []', async () => {
				// extension arrays come through as ::text array-literal fixtures (dynamic OIDs — decode is
				// driven by the DECLARED element name, so the cluster needs neither pgvector nor PostGIS)
				const sql = `SELECT array['(1.5,2.5)'::point, '(3,4)'::point] p,
	                        array['(1.5,2.5)'::point, '(3,4)'::point] pt,
	                        array['(1.5,2.5)'::point, '(3,4)'::point] praw,
	                        '{"[1,2.5]","[3,4]"}'::text v, '{"[1,2.5]","[3,4]"}'::text vf,
	                        '{"0101000020E6100000000000000000F03F0000000000000040"}'::text g,
	                        '{"BOX(1 2,3 4)"}'::text b2`;
				const r = await rows(sql, {
					p: 'point[]:xy',
					pt: 'point[]:tuple',
					praw: 'point[]',
					v: 'vector[]:array',
					vf: 'vector[]:f32',
					g: geometry.array('geojson'),
					b2: box2d.array('xy'),
				});
				const row = r[0] as Record<string, unknown>;
				expect(row.p).toEqual([{ x: 1.5, y: 2.5 }, { x: 3, y: 4 }]);
				expect(row.pt).toEqual([[1.5, 2.5], [3, 4]]);
				expect(row.praw).toEqual(['(1.5,2.5)', '(3,4)']); // bare elements = raw text
				expect(row.v).toEqual([[1, 2.5], [3, 4]]);
				const vf = row.vf as Float32Array[];
				expect(vf[0]).toBeInstanceOf(Float32Array);
				expect(Array.from(vf[1]!)).toEqual([3, 4]);
				expect(row.g).toEqual([{ type: 'Point', coordinates: [1, 2], srid: 4326 }]);
				expect(row.b2).toEqual([{ xmin: 1, ymin: 2, xmax: 3, ymax: 4 }]);
			});

			test('pgvector halfvec/sparsevec + PostGIS boxes', async () => {
				const sql = `SELECT '[1,2.5]'::text hv, '{1:1.5,3:2}/5'::text sv, '{1:1.5,3:2}/5'::text sd,
	                        'BOX(1 2,3 4)'::text b2, 'BOX3D(1 2 3,4 5 6)'::text b3, 'BOX(1 2,3 4)'::text braw`;
				const r = await rows(sql, {
					hv: 'halfvec:array',
					sv: 'sparsevec:sparse',
					sd: 'sparsevec:array',
					b2: box2d('xy'),
					b3: box3d('xy'),
					braw: box2d(),
				});
				const row = r[0] as Record<string, unknown>;
				expect(row.hv).toEqual([1, 2.5]);
				expect(row.sv).toEqual({ dim: 5, indices: [1, 3], values: [1.5, 2] });
				expect(row.sd).toEqual([1.5, 0, 2, 0, 0]);
				expect(row.b2).toEqual({ xmin: 1, ymin: 2, xmax: 3, ymax: 4 });
				expect(row.b3).toEqual({ xmin: 1, ymin: 2, zmin: 3, xmax: 4, ymax: 5, zmax: 6 });
				expect(row.braw).toBe('BOX(1 2,3 4)'); // bare -> raw text
			});

			test('Collect in array mode is rejected', async () => {
				const err = await caught(() =>
					jit.query(`SELECT 1::int4 v`, [], { shape: { g: Collect({ v: 'int4' }) } as never, mode: 'array' })
				);
				expect((err as Error).message).toMatch(/Collect|object mode|nest/i);
			});

			test('two Transforms with the same type but different fns get different mappers (cache key)', async () => {
				const sql = `SELECT 5::int8 v`;
				const a = (await jit.query(sql, [], {
					shape: { v: Transform('bigint:number', (n: number) => n + 1) } as never,
				})).rows[0];
				const b = (await jit.query(sql, [], {
					shape: { v: Transform('bigint:number', (n: number) => n + 2) } as never,
				})).rows[0];
				expect(a).toEqual({ v: 6 });
				expect(b).toEqual({ v: 7 }); // must NOT reuse a's compiled mapper
			});

			test('__proto__ group/leaf keys are own properties (no prototype pollution)', async () => {
				const sql = `SELECT * FROM (VALUES (7::int4)) t(v)`;
				// computed keys create OWN '__proto__' props (a plain `{ __proto__: … }` literal is the prototype-setter)
				const r = await rows(sql, { ['__proto__']: Collect({ ['__proto__']: 'int4' } as never) } as ShapeSpec);
				const row = r[0] as Record<string, unknown>;
				expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
				const grp = Object.getOwnPropertyDescriptor(row, '__proto__')!.value as Record<string, unknown>;
				expect(Object.getOwnPropertyDescriptor(grp, '__proto__')!.value).toBe(7);
			});
		});
	});

	suite.describe('query/datatype-matrix', () => {
		// THE BIG DATATYPE MATRIX — every native PG type the driver decodes, boundary values where they
		// matter (int8 across the 2^53 fence, float specials, numeric NaN/2^100, BC dates), an ARRAY of
		// each aliased type (with a NULL element), and a rich JSON payload of mixed inner types.
		// DIFFERENTIAL against both drivers: each SELECT runs through the WIRE driver and through
		// @drizzle-team/postgres/http fed the statement's own mode:'wire' capture; rows must deep-equal — WITHOUT a shape
		// (catalog defaults) and WITH one (aliases + targets). Lives in query/ so DRIZZLE_POSTGRES_VARIANT also runs
		// the whole matrix under the interpreted engine. A third check pins shape-alias decode ≡ default
		// decode for scalar columns (the binary-upgrade value-identity contract).
		const { TEST_TIMEOUT, VARIANT, describe, expect, test, testConnect } = suite;

		interface Case {
			name: string;
			/** SQL literals, already cast. */
			values: string[];
			/** Drizzle Postgres TypeSpec alias — enables the shaped pass + the array column. Absent = raw-text type. */
			alias?: string;
			/** SQL cast name when it differs from the alias (e.g. "char"). */
			sqlType?: string;
			/** extra :target variants, applied to EVERY value (both drivers must agree, lossy or not). */
			targets?: string[];
			/** element target for the array column. */
			arrayTarget?: string;
		}

		const CASES: Case[] = [
			{ name: 'bool', values: ['true', 'false'], alias: 'bool' },
			{ name: 'i2', values: ['0::int2', '(-32768)::int2', '32767::int2'], alias: 'int2' },
			{ name: 'i4', values: ['0::int4', '2147483647::int4', '(-2147483648)::int4'], alias: 'int4' },
			{
				name: 'i8',
				values: [
					'0::int8',
					'9007199254740991::int8',
					'9007199254740992::int8',
					'9007199254740993::int8', // the 2^53 fence
					'(-9007199254740993)::int8',
					'9223372036854775807::int8',
					'(-9223372036854775808)::int8',
				],
				alias: 'int8',
				targets: [':number', ':string'],
				arrayTarget: ':number',
			},
			{ name: 'oidv', values: ['0::oid', '4294967295::oid'], alias: 'oid' },
			{
				name: 'f4',
				values: ['0.1::float4', '1.5::float4', '(-2.25e10)::float4'],
				alias: 'float4',
				targets: [':precise'],
			},
			{
				name: 'f8',
				values: [
					'0.1::float8',
					'1e300::float8',
					'(-2.5e-300)::float8',
					"'NaN'::float8",
					"'Infinity'::float8",
					"'-Infinity'::float8",
				],
				alias: 'float8',
			},
			{
				name: 'num',
				values: [
					"'0'::numeric",
					"'10.50'::numeric",
					"'1267650600228229401496703205376'::numeric",
					"'-0.00012'::numeric",
					"'NaN'::numeric",
				],
				alias: 'numeric',
				targets: [':number'],
			},
			{ name: 'mny', values: ["'1234.56'::money"], alias: 'money' },
			{ name: 'txt', values: ["'café 😀'::text", 'e\'tab\\tq \\\\s "dq"\'::text', "''::text"], alias: 'text' },
			{ name: 'vch', values: ["'v'::varchar(5)"], alias: 'varchar' },
			{ name: 'bpc', values: ["'ab'::char(4)"], alias: 'bpchar' },
			{ name: 'chr', values: ['\'x\'::"char"'], alias: 'char', sqlType: '"char"' },
			{ name: 'nm', values: ["'a_name'::name"], alias: 'name' },
			{ name: 'byt', values: ["'\\xdeadbeef'::bytea", "''::bytea"], alias: 'bytea' },
			{ name: 'uid', values: ["'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid"], alias: 'uuid' },
			{
				name: 'dt',
				values: ["'2024-01-02'::date", "'0044-03-15 BC'::date"],
				alias: 'date',
				targets: [':ms', ':string'],
			},
			{ name: 'tm', values: ["'13:14:15.123456'::time"], alias: 'time' },
			{
				name: 'ts',
				values: ["'2024-01-02T03:04:05.678901'::timestamp"],
				alias: 'timestamp',
				targets: [':ms', ':string'],
			},
			{
				name: 'tsz',
				values: ["'2024-01-02T03:04:05.678901Z'::timestamptz"],
				alias: 'timestamptz',
				targets: [':ms', ':string'],
				arrayTarget: ':ms',
			},
			{ name: 'ivl', values: ["'1 year 2 mons 3 days 04:05:06.789'::interval"], alias: 'interval' },
			{ name: 'js', values: [`'{"a":1,"b":[true,null,"x"]}'::json`], alias: 'json' },
			{ name: 'jsb', values: [`'{"a":1,"b":[true,null,"x"]}'::jsonb`], alias: 'jsonb' },
			{ name: 'pt', values: ["'(1.5,2.5)'::point"], alias: 'point', targets: [':xy', ':tuple'], arrayTarget: ':xy' },
			{ name: 'ln', values: ["'{1,-2,3.5}'::line"], alias: 'line', targets: [':abc'] },
			// raw-text types (no alias): decode as verbatim PG text on every driver
			{ name: 'ine', values: ["'192.168.1.7/32'::inet"] },
			{ name: 'cid', values: ["'10.1.0.0/16'::cidr"] },
			{ name: 'mac', values: ["'08:00:2b:01:02:03'::macaddr"] },
			{ name: 'bit', values: ["B'1010'::bit(4)", "B'10'::varbit"] },
			{ name: 'rng', values: ["'[3,7)'::int4range", "'[1.5,2.5]'::numrange", "'(,)'::tstzrange"] },
			{ name: 'xml', values: ["'<a>x</a>'::xml"] },
		];

		const sqlTypeOf = (c: Case): string => c.sqlType ?? c.alias!;

		// column plan: every value, every target variant, and one NULL-bearing array per aliased type
		function build(): { sql: string; shape: ShapeEntries; scalarAliasCols: string[] } {
			const cols: string[] = [];
			const shape: [string, string][] = [];
			const scalarAliasCols: string[] = [];
			for (const c of CASES) {
				c.values.forEach((v, j) => {
					const col = `${c.name}_${j}`;
					cols.push(`${v} as ${col}`);
					if (c.alias) {
						shape.push([col, c.alias]);
						scalarAliasCols.push(col);
					} else shape.push([col, 'unknown']);
					for (const t of c.targets ?? []) {
						const tcol = `${col}${t.replace(':', '_')}`;
						cols.push(`${v} as ${tcol}`);
						shape.push([tcol, `${c.alias}${t}`]);
					}
				});
				if (c.alias) {
					const arr = `${c.name}_arr`;
					cols.push(`array[${c.values.join(', ')}, null]::${sqlTypeOf(c)}[] as ${arr}`);
					shape.push([arr, `${c.alias}[]${c.arrayTarget ?? ''}`]);
				}
			}
			return { sql: 'select ' + cols.join(', '), shape: shape as ShapeEntries, scalarAliasCols };
		}

		async function differential(sql: string, opts: Record<string, unknown>): Promise<Record<string, unknown>> {
			const wire = await testConnect();
			try {
				const q = wire as unknown as {
					query: (
						s: string,
						p: unknown[],
						o: Record<string, unknown>,
					) => Promise<{ rows: unknown[]; columns: string[] }>;
				};
				const expected = await q.query(sql, [], { mode: 'object', ...opts });
				const frames = await wire.query(sql, [], { mode: 'wire' });
				const body = Buffer.concat(frames.map((f) => Buffer.from(f)));
				const db = client({
					url: 'https://gw.example/query',
					decode: VARIANT,
					fetch: (async () =>
						new Response(new Uint8Array(body), {
							status: 200,
							headers: { 'Content-Type': 'application/vnd.minipg.pgwire' },
						})) as unknown as typeof fetch,
				});
				const got = await (db as unknown as {
					query: (
						s: string,
						p: unknown[],
						o: Record<string, unknown>,
					) => Promise<{ rows: unknown[]; columns: string[] }>;
				}).query(sql, [], { mode: 'object', ...opts });
				expect(got.columns).toEqual(expected.columns);
				expect(got.rows).toEqual(expected.rows);
				return expected.rows[0] as Record<string, unknown>;
			} finally {
				await wire.end();
			}
		}

		describe(`the big datatype matrix (engine: ${VARIANT})`, () => {
			test(
				'every type × boundary values × arrays — wire ≡ http, without AND with shape; alias-shape ≡ defaults for scalars',
				async () => {
					const { sql, shape, scalarAliasCols } = build();
					const unshaped = await differential(sql, {});
					const shaped = await differential(sql, { shape });
					// identity-alias shaping must not CHANGE a scalar's decoded value (binary upgrades included)
					for (const col of scalarAliasCols) expect({ col, v: shaped[col] }).toEqual({ col, v: unshaped[col] });
				},
				TEST_TIMEOUT,
			);

			test(
				'json/jsonb payload of mixed inner types — unshaped (JSON.parse parity) and shaped (scanner/targets)',
				async () => {
					const payload = `{"i":1,"big":9007199254740993,"neg":-2,"num":10.5,"b":true,"z":null,"s":"café 😀",`
						+ `"ts":"2024-01-02T03:04:05","arr8":[1,9007199254740993],"arr2d":[[1,2],[3,4]],"txt":["a","b"],`
						+ `"nested":{"k":9007199254740993},"objs":[{"id":1},{"id":2}]}`;
					const sql = `select '${payload}'::json as j, '${payload}'::jsonb as jb`;
					await differential(sql, {});
					await differential(sql, {
						shape: {
							j: Json({
								i: 'int4',
								big: 'int8',
								neg: 'int2',
								num: 'numeric',
								b: 'bool',
								z: 'unknown',
								s: 'text',
								ts: 'timestamp:ms',
								arr8: 'int8[]',
								arr2d: 'int8[]:number',
								txt: 'text[]',
								nested: Json({ k: 'int8' }),
								objs: JsonbArray({ id: 'int4' }),
							}),
							jb: Jsonb({
								i: 'int4',
								big: 'int8',
								neg: 'int2',
								num: 'numeric',
								b: 'bool',
								z: 'unknown',
								s: 'text',
								ts: 'timestamp:date',
								arr8: 'int8[]:string',
								arr2d: 'int8[]:number',
								txt: 'text[]',
								nested: Jsonb({ k: 'int8:number' }),
								objs: JsonbArray({ id: 'int4' }),
							}),
						},
					});
				},
				TEST_TIMEOUT,
			);
		});
	});

	suite.describe('query/int8-option', () => {
		// The `int8` config: the default decode of int8 columns and int8[] elements, on the first (text) execution
		// and on prepared re-executions (binary); a per-column shape target still wins.
		const { afterAll, beforeAll, describe, expect, test, testConnect } = suite;

		const SQL = 'select $1::int8 a, array[1, 9007199254740993]::int8[] b, 7::int4 c';
		const BIG = '9007199254740993'; // 2^53 + 1: exact as a string or BigInt, rounded as a number

		const cases: Array<['bigint' | 'string' | 'number', unknown[]]> = [
			['bigint', [9007199254740993n, [1n, 9007199254740993n], 7]],
			['string', [BIG, ['1', BIG], 7]],
			['number', [9007199254740992, [1, 9007199254740992], 7]],
		];

		for (const [int8, want] of cases) {
			describe(`int8: '${int8}'`, () => {
				let c: Connection;
				beforeAll(async () => {
					c = await testConnect(int8 === 'bigint' ? {} : { int8 });
				});
				afterAll(async () => {
					await c?.end();
				});

				test('text first execution and binary re-executions decode alike', async () => {
					for (let i = 0; i < 3; i++) expect((await c.query(SQL, [BIG])).rows[0]).toEqual(want);
				});

				test('object rows', async () => {
					expect((await c.query(SQL, [BIG], { mode: 'object' })).rows[0]).toEqual({ a: want[0], b: want[1], c: 7 });
				});

				test('a shape target wins over the config', async () => {
					const r = await c.query(
						SQL,
						['5'],
						{ shape: [['a', 'int8:bigint'], ['b', 'int8[]:string'], ['c', 'int4']] } as never,
					);
					expect(r.rows[0]).toEqual({ a: 5n, b: ['1', BIG], c: 7 }); // a shape defaults to object rows
				});
			});
		}
	});

	suite.describe('query/json-array-shape', () => {
		// Arrays of scalars INSIDE Json()/Jsonb() shapes: 'bigint[]', 'numeric[]', 'timestamptz[]', … —
		// element-typed decode of JSON arrays (row_to_json over array columns, json_agg of scalars).
		// JIT reads elements exactly from the bytes; the interpreted engine fixes up after JSON.parse,
		// so (like scalar fields) its int8 exactness beyond 2^53 needs jsonBigints: 'bigint'.
		const { TEST_TIMEOUT, VARIANT, caught, describe, expect, test, testConnect, withConn } = suite;

		const BIG = 9007199254740993n; // 2^53 + 1: JSON.parse rounds it to ...992

		describe('scalar arrays inside Json()/Jsonb() shapes', () => {
			test('bigint[] over row_to_json: exact with jsonBigints (BOTH engines)', async () => {
				const c = await testConnect({ jsonBigints: 'bigint' });
				try {
					const r = await c.query(
						`select row_to_json(x) as row from (select array[${BIG}, 2, 3]::int8[] as ids) x`,
						[],
						{
							shape: { row: Json({ ids: 'bigint[]' }) },
						},
					);
					expect((r.rows[0] as { row: { ids: bigint[] } }).row.ids).toEqual([BIG, 2n, 3n]);
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			// json[]/jsonb[] COLUMNS (arrays of json values, not a json array): their elements used to be plain
			// JSON.parse whatever jsonBigints said, so a nested big integer rounded.
			test('jsonb[] / json[] elements honor jsonBigints, with and without a shape (BOTH engines)', async () => {
				const sql =
					`select array['{"x": ${BIG}}', '{"y": [1, -${BIG}]}', null]::jsonb[] as jb, array['{"x": ${BIG}}']::json[] as j`;
				const c = await testConnect({ jsonBigints: 'bigint' });
				try {
					const want = { jb: [{ x: BIG }, { y: [1, -BIG] }, null], j: [{ x: BIG }] };
					expect((await c.query(sql, [], { mode: 'object' })).rows[0]).toEqual(want);
					expect((await c.query(sql, [], { shape: { jb: 'jsonb[]', j: 'json[]' } })).rows[0]).toEqual(want);
				} finally {
					await c.end();
				}
				const s = await testConnect({ jsonBigints: 'string' });
				try {
					expect((await s.query(sql, [], { mode: 'object' })).rows[0]).toMatchObject({
						jb: [{ x: String(BIG) }, { y: [1, '-' + BIG] }, null],
					});
				} finally {
					await s.end();
				}
			}, TEST_TIMEOUT);

			test.skipIf(VARIANT === 'interpreted')('bigint[] exact under DEFAULT config (jit scanner)', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select row_to_json(x) as row from (select array[${BIG}, 2, 3]::int8[] as ids) x`,
						[],
						{
							shape: { row: Json({ ids: 'bigint[]' }) },
						},
					);
					expect((r.rows[0] as { row: { ids: bigint[] } }).row.ids).toEqual([BIG, 2n, 3n]);
				});
			}, TEST_TIMEOUT);

			test('bigint[] small values -> BigInt[]; bigint[]:number -> number[] (both engines)', async () => {
				await withConn(async (c) => {
					const sql = `select json_build_object('ids', json_build_array(1, 2, 3)) as d`;
					const asBig = await c.query(sql, [], { shape: { d: Json({ ids: 'bigint[]' }) } });
					expect((asBig.rows[0] as { d: { ids: bigint[] } }).d.ids).toEqual([1n, 2n, 3n]);
					const asNum = await c.query(sql, [], { shape: { d: Json({ ids: 'bigint[]:number' }) } });
					expect((asNum.rows[0] as { d: { ids: number[] } }).d.ids).toEqual([1, 2, 3]);
				});
			}, TEST_TIMEOUT);

			test.skipIf(VARIANT === 'interpreted')('numeric[] -> exact string elements (jit scanner)', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select row_to_json(x) as row from (select array['10.50','0.1']::numeric[] as prices) x`,
						[],
						{ shape: { row: Json({ prices: 'numeric[]' }) } },
					);
					expect((r.rows[0] as { row: { prices: string[] } }).row.prices).toEqual(['10.50', '0.1']);
				});
			}, TEST_TIMEOUT);

			test('timestamptz[] -> Date[]; :ms -> number[] (both engines)', async () => {
				await withConn(async (c) => {
					const sql =
						`select row_to_json(x) as row from (select array['2026-01-02T03:04:05.678Z'::timestamptz] as at) x`;
					const asDate = await c.query(sql, [], { shape: { row: Json({ at: 'timestamptz[]' }) } });
					const dates = (asDate.rows[0] as { row: { at: Date[] } }).row.at;
					expect(dates[0]).toBeInstanceOf(Date);
					expect(dates[0]!.getTime()).toBe(Date.UTC(2026, 0, 2, 3, 4, 5, 678));
					const asMs = await c.query(sql, [], { shape: { row: Json({ at: 'timestamptz[]:ms' }) } });
					expect((asMs.rows[0] as { row: { at: number[] } }).row.at).toEqual([Date.UTC(2026, 0, 2, 3, 4, 5, 678)]);
				});
			}, TEST_TIMEOUT);

			test('null array, empty array, null elements — with a precision sibling forcing the scanner', async () => {
				await withConn(async (c) => {
					const shape = { row: Json({ ids: 'bigint[]', v: 'int8' }) } as const;
					const q = (sel: string) =>
						c.query(`select row_to_json(x) as row from (select ${sel}) x`, [], { shape: shape as never });
					expect(((await q(`null::int8[] as ids, 7::int8 as v`)).rows[0] as { row: { ids: null } }).row.ids).toBeNull();
					expect(((await q(`array[]::int8[] as ids, 7::int8 as v`)).rows[0] as { row: { ids: bigint[] } }).row.ids)
						.toEqual(
							[],
						);
					expect(
						((await q(`array[1, null, 3]::int8[] as ids, 7::int8 as v`)).rows[0] as { row: { ids: (bigint | null)[] } })
							.row
							.ids,
					)
						.toEqual([1n, null, 3n]);
				});
			}, TEST_TIMEOUT);

			test('int4[]/text[] fast path (no scanner) still decode as plain arrays', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select row_to_json(x) as row from (select array[1,2]::int4[] as ns, array['a "quoted"', 'café 😀']::text[] as ts) x`,
						[],
						{ shape: { row: Json({ ns: 'int4[]', ts: 'text[]' }) } },
					);
					const row = (r.rows[0] as { row: { ns: number[]; ts: string[] } }).row;
					expect(row.ns).toEqual([1, 2]);
					expect(row.ts).toEqual(['a "quoted"', 'café 😀']);
				});
			}, TEST_TIMEOUT);

			test('jsonb: array field participates in jsonb key sort order', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select jsonb_build_object('zz', ${BIG}::int8, 'a', array[1,2]::int8[]) as d`,
						[],
						{ shape: { d: Jsonb({ zz: 'int8:string', a: 'bigint[]' }) } },
					);
					const d = (r.rows[0] as { d: { zz: string; a: bigint[] } }).d;
					expect(d.a).toEqual([1n, 2n]);
					expect(d.zz).toBe(VARIANT === 'jit' ? String(BIG) : d.zz); // jit exact; interpreted documented-lossy w/o jsonBigints
				});
			}, TEST_TIMEOUT);

			test('Transform on an array field sees the decoded array', async () => {
				await withConn(async (c) => {
					const r = await c.query(`select json_build_object('ids', json_build_array(1,2,3)) as d`, [], {
						shape: { d: Json({ ids: Transform('bigint[]', (a: bigint[]) => a.length) }) },
					});
					expect((r.rows[0] as { d: { ids: number } }).d.ids).toBe(3);
				});
			}, TEST_TIMEOUT);

			test('MULTIDIMENSIONAL arrays: one spec covers every dimensionality (report.md repro)', async () => {
				await withConn(async (c) => {
					// scanner path (precision elements) — was BROKEN: nested '[' consumed as a bogus scalar
					const r1 = await c.query(`select row_to_json(x) as d from (select array[[1,2],[3,4]]::int8[] as v) x`, [], {
						shape: { d: Json({ v: 'int8[]' }) },
					});
					expect((r1.rows[0] as { d: { v: bigint[][] } }).d.v).toEqual([[1n, 2n], [3n, 4n]]);
					const r2 = await c.query(`select row_to_json(x) as d from (select array[[1,2],[3,4]]::int8[] as v) x`, [], {
						shape: { d: Json({ v: 'int8[]:string' }) },
					});
					expect((r2.rows[0] as { d: { v: string[][] } }).d.v).toEqual([['1', '2'], ['3', '4']]);
					// temporal elements through the walk/scanner, 2-D
					const r3 = await c.query(
						`select row_to_json(x) as d from (select array[['2026-01-02T03:04:05Z']]::timestamptz[] as v) x`,
						[],
						{ shape: { d: Json({ v: 'timestamptz[]:ms' }) } },
					);
					expect((r3.rows[0] as { d: { v: number[][] } }).d.v).toEqual([[Date.UTC(2026, 0, 2, 3, 4, 5)]]);
					// 3-D + null elements + null inner array
					const r4 = await c.query(
						`select json_build_object('v', json_build_array(json_build_array(json_build_array(1, null), null))) as d`,
						[],
						{ shape: { d: Json({ v: 'bigint[]' }) } },
					);
					expect((r4.rows[0] as { d: { v: unknown } }).d.v).toEqual([[[1n, null], null]]);
					// fast path (JSON.parse) unchanged
					const r5 = await c.query(`select row_to_json(x) as d from (select array[[1,2],[3,4]]::int8[] as v) x`, [], {
						shape: { d: Json({ v: 'int8[]:number' }) },
					});
					expect((r5.rows[0] as { d: { v: number[][] } }).d.v).toEqual([[1, 2], [3, 4]]);
				});
			}, TEST_TIMEOUT);

			test.skipIf(VARIANT === 'interpreted')('multidim numeric[] -> exact string elements (jit scanner)', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select row_to_json(x) as d from (select array[['10.50'],['0.1']]::numeric[] as v) x`,
						[],
						{ shape: { d: Json({ v: 'numeric[]' }) } },
					);
					expect((r.rows[0] as { d: { v: string[][] } }).d.v).toEqual([['10.50'], ['0.1']]);
				});
			}, TEST_TIMEOUT);

			test('numeric:bigint — the uint256 contract: exact beyond int8, LOUD throw on fractional', async () => {
				await withConn(async (c) => {
					const big = 2n ** 100n; // far beyond int8's 64 bits — the reason the target exists
					// wire: scalar + array + multidim
					const r = await c.query(
						`select ${big}::numeric(40,0) as v, array[${big}, 2]::numeric[] as a, array[[${big}],[7]]::numeric[] as aa`,
						[],
						{ shape: { v: 'numeric:bigint', a: 'numeric[]:bigint', aa: 'numeric[]:bigint' } },
					);
					const row = r.rows[0] as { v: bigint; a: bigint[]; aa: bigint[][] };
					expect(row.v).toBe(big);
					expect(row.a).toEqual([big, 2n]);
					expect(row.aa).toEqual([[big], [7n]]);
					// shaped json (the scanner reads exact digit tokens — both engines)
					const j = await c.query(
						`select row_to_json(x) as d from (select ${big}::numeric(40,0) as v, array[${big}]::numeric[] as a) x`,
						[],
						{ shape: { d: Json({ v: 'numeric:bigint', a: 'numeric[]:bigint' }) } },
					);
					const dj = (j.rows[0] as { d: { v: bigint; a: bigint[] } }).d;
					expect(dj.v).toBe(big);
					expect(dj.a).toEqual([big]);
					// fractional value violates the declared integer contract -> LOUD error, connection survives
					const e = await caught(() => c.query('select 10.50::numeric as v', [], { shape: { v: 'numeric:bigint' } }));
					expect(String((e as Error).message)).toMatch(/Cannot convert|Failed to parse|invalid BigInt/);
					expect(((await c.query('select 1 as ok', [], { mode: 'object' })).rows[0] as { ok: number }).ok).toBe(1);
				});
			}, TEST_TIMEOUT);

			test(`'json[]'/'unknown[]' inside Json() throw at shape build (no silent mis-decode)`, async () => {
				await withConn(async (c) => {
					const e = await caught(() => c.query('select 1 as d', [], { shape: { d: Json({ x: 'json[]' as never }) } }));
					expect(String((e as Error).message)).toMatch(/isn't supported inside a json shape/);
					const e2 = await caught(() =>
						c.query('select 1 as d', [], { shape: { d: Json({ x: 'unknown[]' as never }) } })
					);
					expect(String((e2 as Error).message)).toMatch(/isn't supported inside a json shape/);
				});
			}, TEST_TIMEOUT);

			test('Collect()/Nullable() inside Json() throw at shape build, naming the field', async () => {
				await withConn(async (c) => {
					const NOT_A_FIELD = /Json\(\) field "a": a json field is a type name.*not inside a json cell/;
					const e = await caught(() =>
						c.query('select 1 as d', [], { shape: { d: Json({ a: Collect({ b: 'int4' }) } as never) } })
					);
					expect(String((e as Error).message)).toMatch(NOT_A_FIELD);
					const e2 = await caught(() =>
						c.query('select 1 as d', [], { shape: { d: Jsonb([['a', Nullable('int4')]] as never) } })
					);
					expect(String((e2 as Error).message)).toMatch(NOT_A_FIELD);
					expect(((await c.query('select 1 as ok', [], { mode: 'object' })).rows[0] as { ok: number }).ok).toBe(1);
				});
			}, TEST_TIMEOUT);
		});

		// JsonArray()/JsonbArray() of non-objects: the element is declared as any Json() field value, so a json_agg of
		// scalars (or of nested arrays/objects) selected as a COLUMN decodes exactly like the same array inside Json().
		describe('JsonArray()/JsonbArray() of non-objects', () => {
			test('bigint elements exact with jsonBigints, null elements kept (BOTH engines)', async () => {
				const c = await testConnect({ jsonBigints: 'bigint' });
				try {
					const r = await c.query(`select json_agg(x) as v from (values (${BIG}::int8), (null), (2::int8)) t(x)`, [], {
						shape: { v: JsonArray('int8') },
					});
					expect((r.rows[0] as { v: unknown }).v).toEqual([BIG, null, 2n]);
				} finally {
					await c.end();
				}
			}, TEST_TIMEOUT);

			test.skipIf(VARIANT === 'interpreted')(
				'bigint / numeric elements exact under DEFAULT config (jit scanner)',
				async () => {
					await withConn(async (c) => {
						const r = await c.query(
							`select json_agg(x) as big, json_agg(x::numeric * 10) as num from (values (${BIG}::int8), (-${BIG}::int8)) t(x)`,
							[],
							{ shape: { big: JsonArray('int8'), num: JsonArray('numeric') } },
						);
						expect(r.rows[0]).toEqual({ big: [BIG, -BIG], num: [String(BIG * 10n), String(-BIG * 10n)] });
					});
				},
				TEST_TIMEOUT,
			);

			test('temporal, :number targets, empty and null arrays (both engines)', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select json_agg(x) as dates, json_agg(n) as nums, (select json_agg(1) where false) as nul,
					 '[]'::json as empty from (values ('2022-11-21T14:29:11.987Z'::timestamptz, 1::int8)) t(x, n)`,
						[],
						{
							shape: {
								dates: JsonArray('timestamptz:date'),
								nums: JsonArray('int8:number'),
								nul: JsonArray('int8'),
								empty: JsonArray('int8'),
							},
						},
					);
					expect(r.rows[0]).toEqual({ dates: [new Date('2022-11-21T14:29:11.987Z')], nums: [1], nul: null, empty: [] });
				});
			}, TEST_TIMEOUT);

			test('arrays of arrays, of objects via Json(), and Transform elements (both engines)', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select json_agg(json_build_array(x, x + 1)) as nested, json_agg(json_build_object('id', x)) as objects,
					 json_agg(x) as doubled, json_agg(json_build_array(json_build_object('id', x))) as deep
					 from (values (1::int8), (2::int8)) t(x)`,
						[],
						{
							shape: {
								nested: JsonArray(JsonArray('int8')),
								objects: JsonArray(Json({ id: 'int8' })),
								doubled: JsonArray(Transform('int4', (v: number) => v * 2)),
								deep: JsonArray(JsonArray({ id: 'int8' })),
							},
						},
					);
					expect(r.rows[0]).toEqual({
						nested: [[1n, 2n], [2n, 3n]],
						objects: [{ id: 1n }, { id: 2n }],
						doubled: [2, 4],
						deep: [[{ id: 1n }], [{ id: 2n }]],
					});
				});
			}, TEST_TIMEOUT);

			test('nested inside Json(), and JsonbArray (both engines)', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select json_build_object('ids', json_agg(x)) as obj, jsonb_agg(x) as jb from (values (1::int8), (2::int8)) t(x)`,
						[],
						{ shape: { obj: Json({ ids: JsonArray('int8') }), jb: JsonbArray('int8') } },
					);
					expect(r.rows[0]).toEqual({ obj: { ids: [1n, 2n] }, jb: [1n, 2n] });
				});
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('query/json-transform', () => {
		// Transform() and 'unknown' INSIDE Json()/Jsonb() shapes. The field decodes per its base type (scanner or
		// JSON.parse), then the Transform fn visits the decoded value; 'unknown' passes the parsed value through as-is;
		// a NULL field skips the fn (null passes through). Run through BOTH mappers (jit + interpreted) and asserted equal.
		const { afterAll, beforeAll, describe, expect, test, testConnect } = suite;

		let jit: Connection, interp: Connection;
		beforeAll(async () => {
			jit = await testConnect({ decode: 'jit' });
			interp = await testConnect({ decode: 'interpreted' });
		});
		afterAll(async () => {
			await jit?.end();
			await interp?.end();
		});

		const eq = (a: unknown, b: unknown): boolean => {
			if (a === b) return true;
			if (typeof a === 'bigint' || typeof b === 'bigint') return a === b;
			if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
			if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
			if (Array.isArray(a) || Array.isArray(b)) {
				return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i]));
			}
			const ka = Object.keys(a as object), kb = Object.keys(b as object);
			return ka.length === kb.length
				&& ka.every((k) => eq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
		};

		async function one(sql: string, shape: ShapeSpec): Promise<unknown> {
			const j = (await jit.query(sql, [], { shape: shape as never })).rows[0];
			const i = (await interp.query(sql, [], { shape: shape as never })).rows[0];
			expect(eq(j, i)).toBe(true); // dual-variant: jit === interpreted
			return j;
		}

		describe('Transform + unknown inside Json', () => {
			test('Transform on json fields (fast path), unknown passthrough, null skips the fn', async () => {
				const sql =
					`select json_build_object('big', 42, 'ts', '2026-01-15T10:30:00Z'::timestamptz, 'meta', json_build_object('a',1), 'name', 'bob', 'maybe', null::text) as data`;
				const r = await one(sql, {
					data: Json({
						big: Transform('int4', (n: number) => n + 1),
						ts: Transform('timestamptz', (d: Date) => d.getTime()), // timestamptz forces the positional scanner + a transform walk
						meta: 'unknown',
						name: Transform('text', (s: string) => s.toUpperCase()),
						maybe: Transform('text', (s: string) => 'X' + s), // null -> NOT called
					}),
				});
				expect(r).toEqual({
					data: { big: 43, ts: Date.UTC(2026, 0, 15, 10, 30, 0), meta: { a: 1 }, name: 'BOB', maybe: null },
				});
			});

			test('Transform on int8:number (JSON.parse-safe base)', async () => {
				const r = await one(`select json_build_object('n', 42::int8) as d`, {
					d: Json({ n: Transform('int8:number', (n: number) => n + 1) }),
				});
				expect(r).toEqual({ d: { n: 43 } });
			});

			test('JsonArray + Transform (json_agg)', async () => {
				const r = await one(`select json_agg(json_build_object('v', g)) as d from generate_series(1,3) g`, {
					d: JsonArray({ v: Transform('int4', (n: number) => n * 10) }),
				});
				expect(r).toEqual({ d: [{ v: 10 }, { v: 20 }, { v: 30 }] });
			});

			test('nested Json + Transform', async () => {
				const r = await one(`select json_build_object('inner', json_build_object('x', 5)) as d`, {
					d: Json({ inner: Json({ x: Transform('int4', (n: number) => n + 1) }) }),
				});
				expect(r).toEqual({ d: { inner: { x: 6 } } });
			});

			test("'unknown' passes any json value through (object, array, scalar, null)", async () => {
				const r = await one(
					`select json_build_object('o', json_build_object('a',1), 'arr', json_build_array(1,2), 's', 'hi', 'x', null) as d`,
					{ d: Json({ o: 'unknown', arr: 'unknown', s: 'unknown', x: 'unknown' }) },
				);
				expect(r).toEqual({ d: { o: { a: 1 }, arr: [1, 2], s: 'hi', x: null } });
			});

			test('Transform on unknown (visit an arbitrary json value)', async () => {
				const r = await one(`select json_build_object('v', json_build_object('a',1,'b',2)) as d`, {
					d: Json({ v: Transform('unknown', (o: { a: number; b: number }) => o.a + o.b) }),
				});
				expect(r).toEqual({ d: { v: 3 } });
			});

			test('jsonb: Transform + unknown (sorted wire order preserved)', async () => {
				const r = await one(`select jsonb_build_object('name','bob','n',7) as d`, {
					d: Jsonb({
						name: Transform('text', (s: string) => s.toUpperCase()),
						n: Transform('int4', (n: number) => n * 2),
					}),
				});
				expect(r).toEqual({ d: { name: 'BOB', n: 14 } });
			});
		});
	});

	suite.describe('query/parameters', () => {
		// Domain: "parameters" — how JS values bind to $1..$N in the extended protocol.
		// Drizzle Postgres does ZERO client-side SQL parsing: SQL is sent verbatim to Parse (only a
		// NUL guard inspects it), Parse declares 0 param-type OIDs (server infers types),
		// and Bind ships encodeParam()'d values in order. These tests pin that contract.
		// Requires a running cluster (see test/helpers/db.ts). public.t is READ-ONLY.
		// ---- helpers for strict TS (noUncheckedIndexedAccess) ----
		const { TEST_TIMEOUT, caught, describe, expect, test, testConnect, withConn } = suite;
		const NUL = String.fromCharCode(0); // an actual 0x00 byte (source stays printable)
		const cell0 = (r: { rows: unknown[] }): unknown => (r.rows[0] as unknown[])[0];
		const obj0 = (r: { rows: unknown[] }): Record<string, unknown> => r.rows[0] as Record<string, unknown>;

		describe('encodeParam (unit) — JS value -> Bind bytes', () => {
			test('null and undefined both encode to SQL NULL (format 0, bytes null), never throw', () => {
				expect(encodeParam(null)).toEqual({ format: 0, bytes: null });
				expect(encodeParam(undefined)).toEqual({ format: 0, bytes: null });
			});

			test('boolean -> t / f (text)', () => {
				expect(encodeParam(true).bytes?.toString('utf8')).toBe('t');
				expect(encodeParam(false).bytes?.toString('utf8')).toBe('f');
				expect(encodeParam(true).format).toBe(0);
			});

			test('bigint goes through the String() path with no precision loss', () => {
				expect(encodeParam(9007199254740993n).bytes?.toString('utf8')).toBe('9007199254740993');
				expect(encodeParam(0n).bytes?.toString('utf8')).toBe('0');
				expect(encodeParam(-12345678901234567890n).bytes?.toString('utf8')).toBe('-12345678901234567890');
			});

			test('Date -> ISO-8601 UTC text, format 0', () => {
				const d = new Date('2020-03-04T05:06:07.890Z');
				const e = encodeParam(d);
				expect(e.format).toBe(0);
				expect(e.bytes?.toString('utf8')).toBe('2020-03-04T05:06:07.890Z');
			});

			test('Buffer -> binary param (format 1) referencing the same bytes', () => {
				const b = Buffer.from([0x00, 0x01, 0xff, 0x7f]);
				const e = encodeParam(b);
				expect(e.format).toBe(1);
				expect(e.bytes).toBeInstanceOf(Buffer);
				expect(Buffer.compare(e.bytes as Buffer, b)).toBe(0);
			});

			test('plain object -> JSON.stringify; custom toJSON() honored exactly once', () => {
				expect(encodeParam({ a: 1 }).bytes?.toString('utf8')).toBe('{"a":1}');
				const withToJSON = {
					toJSON() {
						return { x: 1 };
					},
				};
				expect(encodeParam(withToJSON).bytes?.toString('utf8')).toBe('{"x":1}');
			});

			test('a JS array encodes as a PG array literal {1,2,3} (Option A), NOT JSON', () => {
				expect(encodeParam([1, 2, 3]).bytes?.toString('utf8')).toBe('{1,2,3}');
				// a null element becomes an unquoted SQL NULL inside the array literal
				expect(encodeParam([1, null, 2]).bytes?.toString('utf8')).toBe('{1,NULL,2}');
			});

			test('footgun: Set / Map serialize to {} (their members are lost), silently', () => {
				expect(encodeParam(new Set([1, 2, 3])).bytes?.toString('utf8')).toBe('{}');
				expect(encodeParam(new Map([['a', 1]])).bytes?.toString('utf8')).toBe('{}');
			});

			test('footgun: a Promise serializes to {} (silently bound blank, not thrown)', () => {
				// note: current behavior; a future "throw on thenable" would be a deliberate change
				expect(encodeParam(Promise.resolve(1)).bytes?.toString('utf8')).toBe('{}');
			});

			test('a NUL byte in a text param throws /NUL/ (String path guard)', () => {
				expect(() => encodeParam('a' + NUL + 'b')).toThrow(/NUL/);
			});

			test('order-preserving & 1:1 with input length (no dedup of repeated values)', () => {
				const out = [5, 5, 'x', 5].map(encodeParam);
				expect(out.length).toBe(4);
				expect(out.map((e) => e.bytes?.toString('utf8'))).toEqual(['5', '5', 'x', '5']);
			});

			test('query() does not mutate the caller params array', () => {
				const params: unknown[] = [1, 'two', new Date('2020-01-01T00:00:00Z')];
				const snapshot = [params[0], params[1], params[2]];
				params.map(encodeParam); // same call query() makes internally
				expect(params[0]).toBe(snapshot[0]);
				expect(params[1]).toBe(snapshot[1]);
				expect(params[2]).toBe(snapshot[2]); // same Date reference, not mutated/stringified
			});
		});

		describe('positional placeholders & verbatim transmission', () => {
			test('$1,$2 map positionally', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select $1::int as a, $2::text as b', [7, 'x']);
					expect(cell0(r)).toBe(7);
					expect((r.rows[0] as unknown[])[1]).toBe('x');
				} finally {
					await c.end();
				}
			});

			test('a reused placeholder binds the single value to every occurrence', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select $1::int + $1::int as s', [5]);
					expect(cell0(r)).toBe(10);
				} finally {
					await c.end();
				}
			});

			test('multi-digit indices ($10,$11,...) bind to the correct positions (no $1+0 misparse)', async () => {
				const c = await testConnect();
				try {
					const params = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', 'p11'];
					// reference every placeholder (else $2..$9 are uninferable -> 42P18); the point is
					// that $10/$11 parse as indices 10/11, not $1 followed by a literal 0/1.
					const sql = 'select ' + params.map((_, i) => `$${i + 1}::text`).join(',');
					const r = await c.query(sql, params);
					const row = r.rows[0] as unknown[];
					expect(row[0]).toBe('p1');
					expect(row[9]).toBe('p10');
					expect(row[10]).toBe('p11');
				} finally {
					await c.end();
				}
			});

			test('an embedded $2 inside a string VALUE is data, never a second placeholder', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select $1::text as v', ['$2 not a placeholder']);
					expect(cell0(r)).toBe('$2 not a placeholder');
				} finally {
					await c.end();
				}
			});

			test('? is NOT rewritten to $1: reaches the server verbatim and is a 42601 syntax error', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select 1 where 1=?', [1]));
					expect((err as PgError).code).toBe('42601');
				} finally {
					await c.end();
				}
			});

			test('empty / omitted param list both succeed', async () => {
				const c = await testConnect();
				try {
					expect(cell0(await c.query('select 1', []))).toBe(1);
					expect(cell0(await c.query('select 1'))).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('a verbatim value with quotes / ; / -- is treated as DATA, not SQL', async () => {
				const c = await testConnect();
				try {
					const evil = `Robert'); DROP TABLE students; --`;
					const r = await c.query('select $1::text as v', [evil]);
					expect(cell0(r)).toBe(evil);
				} finally {
					await c.end();
				}
			});
		});

		describe('NULL and undefined binding', () => {
			test('null into integer / uuid / text columns stores SQL NULL (no invalid-input errors)', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table param_null_t (i int, u uuid, t text)');
					await c.query('insert into param_null_t (i,u,t) values ($1,$2,$3)', [null, null, null]);
					const r = await c.query('select i,u,t from param_null_t', [], { mode: 'object' });
					const row = obj0(r);
					expect(row.i).toBeNull();
					expect(row.u).toBeNull();
					expect(row.t).toBeNull();
				} finally {
					await c.end();
				}
			});

			test('undefined binds as SQL NULL (Drizzle Postgres fixed policy = NULL), round-trips as null', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table param_undef_t (t text)');
					await c.query('insert into param_undef_t (t) values ($1)', [undefined]);
					const r = await c.query('select t from param_undef_t');
					expect(cell0(r)).toBeNull();
				} finally {
					await c.end();
				}
			});

			test('select $1::int is null with [null] -> true (explicit cast resolves the type)', async () => {
				const c = await testConnect();
				try {
					expect(cell0(await c.query('select $1::int is null', [null]))).toBe(true);
				} finally {
					await c.end();
				}
			});

			test('bare select $1 with [null] succeeds (server infers text) and returns null', async () => {
				const c = await testConnect();
				try {
					// note: a *bare* `select $1` is inferable as text; `$1 is null` is not (see type-inference group)
					expect(cell0(await c.query('select $1', [null]))).toBeNull();
				} finally {
					await c.end();
				}
			});

			test('a null element inside a jsonb-declared array param is JSON null (params:[jsonb] keeps it JSON)', async () => {
				const c = await testConnect();
				try {
					// untyped, a JS array now encodes as a PG '{…}' literal (Option A); declare jsonb to keep it JSON
					const r = await c.query('select $1 as j', [[1, null, 2]], { paramTypes: ['jsonb'] });
					expect(cell0(r)).toEqual([1, null, 2]);
				} finally {
					await c.end();
				}
			});
		});

		describe('number / bigint / boolean / string scalar encoding', () => {
			test('JS number into ::int binds as integer', async () => {
				const c = await testConnect();
				try {
					expect(cell0(await c.query('select $1::int', [123]))).toBe(123);
				} finally {
					await c.end();
				}
			});

			test('float8 round-trips; integer-valued float stringifies cleanly', async () => {
				const c = await testConnect();
				try {
					expect(cell0(await c.query('select $1::float8', [1.5]))).toBe(1.5);
					expect(cell0(await c.query('select $1::int', [8.0]))).toBe(8); // String(8.0) === '8'
				} finally {
					await c.end();
				}
			});

			test('bigint round-trips through ::int8 as BigInt with no precision loss', async () => {
				const c = await testConnect();
				try {
					// int8 decodes to a JS BigInt in Drizzle Postgres (precision-safe)
					expect(cell0(await c.query('select $1::int8', [9007199254740993n]))).toBe(9007199254740993n);
					expect(cell0(await c.query('select $1::int8', [0n]))).toBe(0n);
					expect(cell0(await c.query('select $1::int8', [-9007199254740993n]))).toBe(-9007199254740993n);
				} finally {
					await c.end();
				}
			});

			test('boolean true/false -> ::bool returns true/false', async () => {
				const c = await testConnect();
				try {
					expect(cell0(await c.query('select $1::bool', [true]))).toBe(true);
					expect(cell0(await c.query('select $1::bool', [false]))).toBe(false);
				} finally {
					await c.end();
				}
			});

			test('strings with quotes/backslash/regex/commas stored verbatim, no escaping/injection', async () => {
				const c = await testConnect();
				try {
					const s = `it's a "test", \\s\\w+$ , 50% off`;
					expect(cell0(await c.query('select $1::text', [s]))).toBe(s);
				} finally {
					await c.end();
				}
			});

			test('the full string is transmitted (first char not stripped)', async () => {
				const c = await testConnect();
				try {
					const s = 'Xhello world';
					const r = await c.query('select $1::text as v, length($1::text) as n', [s]);
					expect(cell0(r)).toBe(s);
					expect((r.rows[0] as unknown[])[1]).toBe(s.length);
				} finally {
					await c.end();
				}
			});

			test('numeric LIMIT $1 binds and limits rows', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select g from generate_series(1,100) g limit $1', [5]);
					expect(r.rows.length).toBe(5);
				} finally {
					await c.end();
				}
			});
		});

		describe('Date / Buffer (binary) encoding', () => {
			test('Date -> ::timestamptz round-trips to the same instant', async () => {
				const c = await testConnect();
				try {
					const d = new Date('2021-07-08T09:10:11.000Z');
					const r = await c.query('select $1::timestamptz = $2::timestamptz as eq', [d, '2021-07-08T09:10:11Z']);
					expect(cell0(r)).toBe(true);
				} finally {
					await c.end();
				}
			});

			test('Buffer -> ::bytea round-trips exact bytes including high bytes', async () => {
				const c = await testConnect();
				try {
					const b = Buffer.from([0x01, 0x10, 0xff, 0x80, 0x7f]);
					const r = await c.query('select $1::bytea as b', [b], { mode: 'object' });
					const out = obj0(r).b as Buffer;
					expect(Buffer.isBuffer(out)).toBe(true);
					expect(Buffer.compare(out, b)).toBe(0);
				} finally {
					await c.end();
				}
			});

			test('a Buffer CONTAINING 0x00 is accepted (binary path skips the NUL guard) and stored byte-exact', async () => {
				const c = await testConnect();
				try {
					const b = Buffer.from([0x00, 0x41, 0x00, 0x42, 0x00]);
					const r = await c.query('select $1::bytea as b', [b], { mode: 'object' });
					const out = obj0(r).b as Buffer;
					expect(Buffer.compare(out, b)).toBe(0);
				} finally {
					await c.end();
				}
			});

			test('encoding is deterministic & does not mutate the input Buffer across two calls', async () => {
				const c = await testConnect();
				try {
					const b = Buffer.from([0x09, 0x08, 0x07]);
					const copy = Buffer.from(b);
					await c.query('select $1::bytea', [b]);
					await c.query('select $1::bytea', [b]);
					expect(Buffer.compare(b, copy)).toBe(0); // unchanged
				} finally {
					await c.end();
				}
			});
		});

		describe('object / JSON & the JS-array footgun', () => {
			test('plain object -> ::jsonb parses back to the same object', async () => {
				const c = await testConnect();
				try {
					const r = await c.query('select $1::jsonb as j', [{ a: 1, b: [2, 3], c: 'x' }]);
					expect(cell0(r)).toEqual({ a: 1, b: [2, 3], c: 'x' });
				} finally {
					await c.end();
				}
			});

			test('a JS array to ::int[] / =ANY($1) now WORKS (Option A: encoded as {1,2,3})', async () => {
				const c = await testConnect();
				try {
					expect(cell0(await c.query('select 2 = any($1::int[])', [[1, 2, 3]]))).toBe(true);
					expect(cell0(await c.query('select 9 = any($1::int[])', [[1, 2, 3]]))).toBe(false);
				} finally {
					await c.end();
				}
			});

			test('the working idiom: pass the literal string {1,2,3} to ::int[] / =ANY($1)', async () => {
				const c = await testConnect();
				try {
					expect(cell0(await c.query('select 2 = any($1::int[])', ['{1,2,3}']))).toBe(true);
					expect(cell0(await c.query('select 9 = any($1::int[])', ['{1,2,3}']))).toBe(false);
				} finally {
					await c.end();
				}
			});

			test('a JS array into a jsonb column: DECLARE jsonb (an untyped array is now a PG literal)', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table param_json_t (j jsonb)');
					// untyped, a JS array is now a PG array literal '{1,2,3}' (invalid jsonb) — declare jsonb to store a JSON array
					await c.query('insert into param_json_t (j) values ($1)', [[1, 2, 3]], { paramTypes: ['jsonb'] });
					const r = await c.query('select j from param_json_t');
					expect(cell0(r)).toEqual([1, 2, 3]);
				} finally {
					await c.end();
				}
			});

			test('a bigint nested in an object param throws cleanly (BigInt) and the connection survives', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select $1::jsonb', [{ a: 1n }]));
					expect((err as Error).message).toMatch(/BigInt/i);
					// queue not wedged: the next query runs fine
					expect(cell0(await c.query('select 42::int4'))).toBe(42);
				} finally {
					await c.end();
				}
			});
		});

		// http hands declared types to the gateway, which declares them in Parse as the wire entries do; neon-http and
		// aurora write each into the SQL as a cast. The cast must be `($1::type)`, wrapping the placeholder alone:
		// `CAST($1 AS type)[2]` is a syntax error, `$1::type[2]` reads `[2]` as array bounds of the type.
		describe('declared params: the type wraps the placeholder alone', () => {
			test('a declared array param can be subscripted and sliced', async () => {
				await withConn(async (c) => {
					const sql = 'select $1[2] as a, $1[2:3] as b, ($1)[3] as c, array_length($1, 1) as n';
					const r = await c.query(sql, [[10, 20, 30]], { paramTypes: ['int4[]'], mode: 'object' });
					expect(r.rows).toEqual([{ a: 20, b: [20, 30], c: 30, n: 3 }]);
				});
			}, TEST_TIMEOUT);

			test('look-alikes in literals, quoted identifiers and comments get no cast', async () => {
				await withConn(async (c) => {
					const sql = `select $1[1] as "$1", '$1 $2' as b /* $1[1] */, $2 || '$2' as c -- $2[1]\n`;
					const r = await c.query(sql, [[10, 20], 'x'], { paramTypes: ['int4[]', 'text'], mode: 'object' });
					expect(r.rows).toEqual([{ $1: 10, b: '$1 $2', c: 'x$2' }]);
				});
			}, TEST_TIMEOUT);

			test("a cast the SQL writes after the placeholder applies to the declared type's value", async () => {
				await withConn(async (c) => {
					const r = await c.query('select $1::text as t, $1[1] + 1 as n, $2::int4 as m', [[1, 2], '7'], {
						paramTypes: ['int4[]', 'text'],
						mode: 'object',
					});
					expect(r.rows).toEqual([{ t: '{1,2}', n: 2, m: 7 }]);
				});
			}, TEST_TIMEOUT);
		});

		describe('parameter count, mismatch & limit', () => {
			test('too FEW params -> 08P01, connection recovers', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select $1,$2', [1]));
					expect((err as PgError).code).toBe('08P01');
					expect(cell0(await c.query('select 1'))).toBe(1); // recovered
				} finally {
					await c.end();
				}
			});

			test('too MANY params -> 08P01 (extras not silently dropped)', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select $1::int', [1, 2]));
					expect((err as PgError).code).toBe('08P01');
				} finally {
					await c.end();
				}
			});

			test('$1 inside a single-quoted literal is 0 placeholders -> 08P01', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query("select '$1'", [1]));
					expect((err as PgError).code).toBe('08P01');
				} finally {
					await c.end();
				}
			});

			test("LIKE: '%$1%' is a count mismatch; '%'||$1||'%' is the correct form", async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query("select 'smith' like '%$1%'", ['smith']));
					expect((err as PgError).code).toBe('08P01');
					expect(cell0(await c.query("select 'smith' like '%'||$1||'%'", ['mit']))).toBe(true);
				} finally {
					await c.end();
				}
			});

			test('exactly N placeholders + N params binds with no mismatch (bulk)', async () => {
				const c = await testConnect();
				try {
					const N = 300;
					const params = Array.from({ length: N }, (_, i) => i + 1);
					const sql = 'select ' + params.map((_, i) => `$${i + 1}::int`).join(',');
					const r = await c.query(sql, params);
					expect((r.rows[0] as unknown[]).length).toBe(N);
					expect(cell0(r)).toBe(1);
					expect((r.rows[0] as unknown[])[N - 1]).toBe(N);
				} finally {
					await c.end();
				}
			});

			test('client-side guard: >65535 params reject with /too many bind parameters/ (not PgError); connection survives', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select 1', new Array(65536).fill(1)));
					expect(err).not.toBeInstanceOf(PgError);
					expect((err as Error).message).toMatch(/too many bind parameters/);
					// note: the driver has a clean client-side max-65535 guard in protocol.ts (W.bind),
					// so no corrupted/truncated 16-bit count is ever written.
					expect(cell0(await c.query('select 7::int4'))).toBe(7);
				} finally {
					await c.end();
				}
			});

			test('boundary: exactly 65535 params reaches the server (08P01 count mismatch vs `select 1`)', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select 1', new Array(65535).fill(1)));
					expect((err as PgError).code).toBe('08P01'); // sent to server, server reports mismatch
				} finally {
					await c.end();
				}
			});

			test('non-array params (e.g. a string) -> TypeError caught in startTask -> reject; queue not wedged', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select 1', 'nope' as unknown as unknown[]));
					expect((err as Error).message).toMatch(/params must be an array/);
					expect(cell0(await c.query('select 8::int4'))).toBe(8);
				} finally {
					await c.end();
				}
			});
		});

		describe('type inference by server & explicit casts', () => {
			test('$1 is null (no cast) -> 42P18; adding ::int succeeds', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select $1 is null', [null]));
					expect((err as PgError).code).toBe('42P18');
					expect(cell0(await c.query('select $1::int is null', [null]))).toBe(true);
				} finally {
					await c.end();
				}
			});

			test('cast must FOLLOW the placeholder: now()+$1::interval works; INTERVAL $1 is 42601', async () => {
				const c = await testConnect();
				try {
					const ok = await c.query('select (now() + $1::interval) > now() as later', ['1 day']);
					expect(cell0(ok)).toBe(true);
					const err = await caught(() => c.query('select INTERVAL $1', ['1 day']));
					expect((err as PgError).code).toBe('42601');
				} finally {
					await c.end();
				}
			});

			test('typed-literal grammar DATE $1 / TIMESTAMP $1 is always 42601 (only $1::date works)', async () => {
				const c = await testConnect({ temporal: 'string' });
				try {
					expect((await caught(() => c.query('select DATE $1', ['2020-01-01'])) as PgError).code).toBe('42601');
					expect((await caught(() => c.query('select TIMESTAMP $1', ['2020-01-01'])) as PgError).code).toBe('42601');
					expect(cell0(await c.query('select $1::date', ['2020-01-01']))).toBe('2020-01-01');
				} finally {
					await c.end();
				}
			});

			test('INSERT ... VALUES ($1) infers the column type (smallint) — no operator-mismatch', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table param_si_t (s smallint)');
					await c.query('insert into param_si_t (s) values ($1)', [42]);
					expect(cell0(await c.query('select s from param_si_t'))).toBe(42);
				} finally {
					await c.end();
				}
			});

			test('to_tsquery(english,$1) binds the value as a real param and runs', async () => {
				const c = await testConnect();
				try {
					const r = await c.query("select to_tsquery('english',$1)::text as q", ['cat']);
					expect(String(cell0(r))).toMatch(/cat/);
				} finally {
					await c.end();
				}
			});

			test('set_config($1,$2,false) binds real params (the SET workaround)', async () => {
				const c = await testConnect();
				try {
					// application_name round-trips the value verbatim (statement_timeout would normalize to "12345ms")
					const r = await c.query("select set_config('application_name',$1,false)", ['param_probe']);
					expect(cell0(r)).toBe('param_probe');
				} finally {
					await c.end();
				}
			});

			test('re-execute the SAME parameterized SQL with different values each binds correctly', async () => {
				const c = await testConnect();
				try {
					for (const v of [1, 2, 99, -5]) {
						expect(cell0(await c.query('select $1::int', [v]))).toBe(v);
					}
				} finally {
					await c.end();
				}
			});

			test('named prepared statement: parse-once / bind-many across different values', async () => {
				const c = await testConnect();
				try {
					const name = 'param_named_ps';
					expect(cell0(await c.query('select $1::int * 2', [3], { name }))).toBe(6);
					expect(cell0(await c.query('select $1::int * 2', [10], { name }))).toBe(20);
				} finally {
					await c.end();
				}
			});
		});

		describe('identifiers / keywords / disallowed contexts are NOT parameterizable', () => {
			test('order by $1 with a column-name string is a constant -> rows NOT reordered', async () => {
				const c = await testConnect();
				try {
					// 'x' is a constant in ORDER BY (not an identifier), so order is unchanged
					const r = await c.query('select * from (values (3),(1),(2)) v(x) order by $1', ['x']);
					expect(r.rows.map((row) => (row as unknown[])[0])).toEqual([3, 1, 2]);
				} finally {
					await c.end();
				}
			});

			test("LIMIT $1 with 'ALL' errors (bigint); IS $1 is 42601", async () => {
				const c = await testConnect();
				try {
					expect((await caught(() => c.query('select 1 limit $1', ['ALL'])) as PgError).code).toBe('22P02');
					expect((await caught(() => c.query('select 1 is $1', [null])) as PgError).code).toBe('42601');
				} finally {
					await c.end();
				}
			});

			test('table/column identifier as a param -> syntax error, never identifier injection', async () => {
				const c = await testConnect();
				try {
					expect((await caught(() => c.query('create table $1 (i int)', ['evil'])) as PgError).code).toBe('42601');
					expect((await caught(() => c.query('select * from $1', ['t'])) as PgError).code).toBe('42601');
				} finally {
					await c.end();
				}
			});

			test('SET search_path TO $1 -> 42601; set_config($1,...) is the workaround', async () => {
				const c = await testConnect();
				try {
					expect((await caught(() => c.query('set search_path to $1', ['public'])) as PgError).code).toBe('42601');
					expect(cell0(await c.query("select set_config('search_path',$1,true)", ['public']))).toBe('public');
				} finally {
					await c.end();
				}
			});

			test('anonymous DO $$ ... $$ block given a param -> 08P01 (0 placeholders)', async () => {
				const c = await testConnect();
				try {
					expect((await caught(() => c.query('do $$ begin end $$', [1])) as PgError).code).toBe('08P01');
				} finally {
					await c.end();
				}
			});

			test('multi-statement string with params -> 42601 (cannot insert multiple commands)', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select $1::int; select $2::int', [1, 2]));
					expect((err as PgError).code).toBe('42601');
					expect(cell0(await c.query('select $1::int', [5]))).toBe(5); // single statement binds fine
				} finally {
					await c.end();
				}
			});
		});

		describe('caller-data integrity & bulk binding', () => {
			test('multi-row INSERT with flattened $1..$n inserts all rows', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table param_bulk_t (a int, b text)');
					const rows: [number, string][] = [[1, 'a'], [2, 'b'], [3, 'c']];
					const flat = rows.flat();
					const tuples = rows.map((_, i) => `($${i * 2 + 1}::int,$${i * 2 + 2}::text)`).join(',');
					await c.query(`insert into param_bulk_t (a,b) values ${tuples}`, flat);
					const r = await c.query('select count(*)::int as n from param_bulk_t');
					expect(cell0(r)).toBe(3);
				} finally {
					await c.end();
				}
			});

			test('INSERT ... SELECT $1 WHERE NOT EXISTS (...) binds and executes', async () => {
				const c = await testConnect();
				try {
					await c.query('create temp table param_ine_t (v int)');
					await c.query(
						'insert into param_ine_t (v) select $1 where not exists (select 1 from param_ine_t where v=$1)',
						[
							7,
						],
					);
					await c.query(
						'insert into param_ine_t (v) select $1 where not exists (select 1 from param_ine_t where v=$1)',
						[
							7,
						],
					);
					const r = await c.query('select count(*)::int as n from param_ine_t');
					expect(cell0(r)).toBe(1); // second insert is a no-op
				} finally {
					await c.end();
				}
			});

			test('NUL-byte text param rejects client-side; nothing is sent; connection still usable', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select $1::text', ['a' + NUL + 'b']));
					expect((err as Error).message).toMatch(/NUL/);
					expect(err).not.toBeInstanceOf(PgError); // client-side, never reached the server
					expect(cell0(await c.query('select 1'))).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('SQL text containing a NUL rejects before any wire write (guardNul on query text)', async () => {
				const c = await testConnect();
				try {
					const err = await caught(() => c.query('select 1 ' + NUL));
					expect((err as Error).message).toMatch(/NUL/);
					expect(cell0(await c.query('select 1'))).toBe(1);
				} finally {
					await c.end();
				}
			});

			test('a NUL inside a STRING value of an OBJECT param is JSON-escaped (no real 0x00), bypasses the primitive guard, and is wire-safe', async () => {
				const c = await testConnect();
				try {
					// object path -> JSON.stringify: encodeParam does NOT throw on the inner NUL
					const enc = encodeParam({ k: 'a' + NUL + 'b' });
					expect(enc.bytes!.includes(0)).toBe(false); // no real 0x00 byte on the wire
					expect(enc.bytes!.toString('utf8')).toBe('{"k":"a\\u0000b"}'); // 6-char \u0000 escape
					// sent as JSON text it round-trips verbatim (jsonb/json reject \u0000 with 22P05)
					const r = await c.query('select $1::text as v', [{ k: 'a' + NUL + 'b' }]);
					expect(String(cell0(r))).toBe('{"k":"a\\u0000b"}');
				} finally {
					await c.end();
				}
			});
		});

		describe('public API surface (out-of-scope guard)', () => {
			// the exported API itself: the 'entry' tests
			// roadmap (pending specs) — written as todos so the suite never goes red:
			test.todo('explicit per-query param type-OID hints (query.types) — Parse currently always sends 0 OIDs', () => {});
			// (SHIPPED) JS-array -> PG-array-literal encoding (Option A) + declared paramTypes:['<t>[]'] — see the
			// 'object / JSON & the JS-array footgun' group above and 'param-arrays'.
			test.todo('throw on a Promise/thenable param instead of silently binding {}', () => {});
		});
	});

	suite.describe('query/pipelining', () => {
		// Domain: "pipelining" — multiple queries in flight on ONE connection (src/connection.ts:
		// processQueue/startTask/finishTask + the inflight FIFO + outbound batch). Default on (depth 'auto');
		// `pipeline:false` gates to one-at-a-time. Read-only: only SELECTs, every connection is ended.
		const { TEST_CONFIG, describe, expect, test, testConnect, withConn } = suite;

		const nums = (n: number) => Array.from({ length: n }, (_, i) => i);

		describe('pipelining (default on)', () => {
			test('Promise.all on one connection keeps many queries in flight, results in request order', async () => {
				await withConn(async (c) => {
					const N = 20;
					const rows = await Promise.all(
						nums(N).map((i) => c.query('select $1::int as n, pg_backend_pid() as pid', [i], { mode: 'object' })),
					);
					// correctness + ORDER: result i is query i (the backend replies in request order)
					rows.forEach((r, i) => expect((r.rows[0] as { n: number }).n).toBe(i));
					// same backend served them all (one connection), and they genuinely overlapped in flight
					const pids = new Set(rows.map((r) => (r.rows[0] as { pid: number }).pid));
					expect(pids.size).toBe(1);
					expect(c.stats.maxInflight).toBeGreaterThan(1);
					expect(c.stats.maxInflight).toBe(N); // all N were dispatched before any result returned
					expect(c.stats.inflight).toBe(0); // fully drained afterward
				});
			});

			// 16 MB of params in one tick: more than the socket's write buffer takes, so a write reports it full, and
			// dispatch waits for 'drain' before sending the rest
			test('pipelined writes past the socket write buffer all arrive, in order', async () => {
				await withConn(async (c) => {
					const big = (i: number) => String.fromCharCode(97 + i).repeat(1 << 20);
					const rs = await Promise.all(
						nums(16).map((i) => c.query('select $1::int4 as i, length($2::text) as n, left($2, 1) as ch', [i, big(i)])),
					);
					expect(rs.map((r) => r.rows[0])).toEqual(nums(16).map((i) => [i, 1 << 20, String.fromCharCode(97 + i)]));
					expect(c.stats.inflight).toBe(0);
				});
			}, 60000);

			test('a serialize failure (NUL in SQL) rejects only its own query via the batch rewind; siblings still succeed', async () => {
				await withConn(async (c) => {
					const settled = await Promise.allSettled([
						c.query('select 1 as n', [], { mode: 'object' }),
						c.query('select 2 as n\0oops', [], { mode: 'object' }), // NUL byte -> serialize throws -> outbuf.rewind(mark)
						c.query('select 3 as n', [], { mode: 'object' }),
					]);
					expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
					const val = (i: number) =>
						(settled[i] as PromiseFulfilledResult<{ rows: Record<string, unknown>[] }>).value.rows[0]!.n;
					expect(val(0)).toBe(1);
					expect(val(2)).toBe(3); // batch not corrupted by the rewound query
				});
			});

			test('a server error mid-pipeline (division by zero) rejects only that query; siblings + connection survive', async () => {
				await withConn(async (c) => {
					const settled = await Promise.allSettled([
						c.query('select 10 as n', [], { mode: 'object' }),
						c.query('select 1/0 as n', [], { mode: 'object' }), // 22012 division_by_zero — its own Sync isolates it
						c.query('select 30 as n', [], { mode: 'object' }),
					]);
					expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
					expect((settled[1] as PromiseRejectedResult).reason).toBeInstanceOf(PgError);
					expect(((settled[1] as PromiseRejectedResult).reason as PgError).code).toBe('22012');
					// connection is still usable after the isolated failure
					const after = await c.query('select 42 as n', [], { mode: 'object' });
					expect((after.rows[0] as { n: number }).n).toBe(42);
				});
			});

			test('microtask flush (default) coalesces a same-tick Promise.all into ONE socket write', async () => {
				await withConn(async (c) => {
					const N = 20;
					const rows = await Promise.all(nums(N).map((i) => c.query('select $1::int as n', [i], { mode: 'object' })));
					rows.forEach((r, i) => expect((r.rows[0] as { n: number }).n).toBe(i)); // correct + ordered
					expect(c.stats.maxInflight).toBe(N); // all N pipelined
					expect(c.stats.writes).toBe(1); // …and sent as a single coalesced socket write
				});
			});

			test("flush:'sync' issues one socket write per query (no coalescing), still correct + pipelined", async () => {
				await withConn(async (c) => {
					const N = 20;
					const rows = await Promise.all(nums(N).map((i) => c.query('select $1::int as n', [i], { mode: 'object' })));
					rows.forEach((r, i) => expect((r.rows[0] as { n: number }).n).toBe(i));
					expect(c.stats.maxInflight).toBe(N); // still fully pipelined (round trips collapsed)
					expect(c.stats.writes).toBe(N); // but N separate writes (no coalescing)
				}, { pipeline: { flush: 'sync' } });
			});

			test('depth caps concurrency: with depth 4, at most 4 are ever in flight', async () => {
				await withConn(async (c) => {
					const rows = await Promise.all(nums(20).map((i) => c.query('select $1::int as n', [i], { mode: 'object' })));
					rows.forEach((r, i) => expect((r.rows[0] as { n: number }).n).toBe(i)); // still correct + ordered
					expect(c.stats.maxInflight).toBe(4);
					expect(c.stats.pipelineDepth).toBe(4);
				}, { pipeline: { depth: 4 } });
			});
		});

		describe('pipeline: false (gated)', () => {
			test('one query in flight at a time even under Promise.all; results still correct', async () => {
				await withConn(async (c) => {
					const rows = await Promise.all(nums(10).map((i) => c.query('select $1::int as n', [i], { mode: 'object' })));
					rows.forEach((r, i) => expect((r.rows[0] as { n: number }).n).toBe(i));
					expect(c.stats.pipelineDepth).toBe(1);
					expect(c.stats.maxInflight).toBe(1); // gated: never more than one in flight
				}, { pipeline: false });
			});
		});

		// A TCP proxy that holds every chunk for `delayMs` in each direction, so the round trip grows by 2x.
		async function delayProxy(delayMs: number): Promise<{ port: number; close: () => void }> {
			const { default: net } = await import('node:net');
			const sockets = new Set<net.Socket>();
			const srv = net.createServer((client) => {
				const server = net.connect({ host: TEST_CONFIG.host!, port: TEST_CONFIG.port! });
				for (const [from, to] of [[client, server], [server, client]] as const) {
					sockets.add(from);
					from.on('data', (d) => setTimeout(() => to.write(d), delayMs));
					from.on('error', () => to.destroy());
					from.on('close', () => to.destroy());
				}
			});
			await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
			return {
				port: (srv.address() as net.AddressInfo).port,
				close: () => {
					for (const s of sockets) s.destroy();
					srv.close();
				},
			};
		}

		describe("depth: 'auto' follows the round trip", () => {
			// Under 1 ms of round trip the depth stays at the floor of 100, and above 41 ms at the ceiling of 4096. A local server is usually that close, but not
			// through Docker's port forwarding or with the suite's parallel workers busy, so the measured round trip decides.
			test('a connection keeps the floor of 100 below 1 ms of round trip, and follows it above', async () => {
				await withConn(async (c) => {
					await c.query('select 1');
					expect(c.stats.pipelineDepth).toBe(Math.min(4096, Math.max(100, Math.ceil(100 * c.rtt.min!))));
				});
			});

			// a TCP proxy delays the round trip: a PGlite has no socket
			test('a 12 ms round trip raises the depth to about 100 per ms', async () => {
				if (TEST_CONFIG.host === undefined) return; // remote URL: no proxy
				const proxy = await delayProxy(6);
				const c = await testConnect({ host: '127.0.0.1', port: proxy.port });
				try {
					await c.query('select 1');
					const rtt = c.rtt.min!;
					expect(rtt).toBeGreaterThanOrEqual(12);
					expect(c.stats.pipelineDepth).toBe(Math.min(4096, Math.ceil(100 * rtt)));
					const rows = await Promise.all(nums(300).map((i) => c.query('select $1::int as n', [i])));
					expect(rows.map((r) => (r.rows[0] as unknown[])[0])).toEqual(nums(300));
					expect(c.stats.maxInflight).toBeGreaterThan(100); // beyond the old fixed default
				} finally {
					await c.end();
					proxy.close();
				}
			});

			test('a fixed depth does not follow the round trip', async () => {
				if (TEST_CONFIG.host === undefined) return;
				const proxy = await delayProxy(6);
				const c = await testConnect({ host: '127.0.0.1', port: proxy.port, pipeline: { depth: 50 } });
				try {
					await c.query('select 1');
					expect(c.stats.pipelineDepth).toBe(50);
				} finally {
					await c.end();
					proxy.close();
				}
			});
		});
	});

	suite.describe('query/pool-batch', () => {
		// Domain: "pool lazy query API" — pool.query() is a lazy thenable, pool.execute() is eager, and
		// pool.batch() runs a set pipelined (one connection) or concurrently (fan-out). Read-only SELECTs.
		const { caught, describe, expect, test, testConnect, testPool, withConn } = suite;

		const cell = (r: { rows: unknown[] }, k: string) => (r.rows[0] as Record<string, unknown>)[k];

		describe('pool.query is lazy; pool.execute is eager', () => {
			test('pool.query() does not run until awaited — no connection acquired before then', async () => {
				const pool = testPool();
				try {
					const q = pool.query('select 1 as n', [], { mode: 'object' });
					expect(pool.size).toBe(0); // lazy: nothing checked out yet
					const r = await q; // awaiting forces execution
					expect(cell(r, 'n')).toBe(1);
					expect(pool.size).toBe(1); // one connection opened by the await
					expect(await q).toBe(r); // memoized: awaiting again runs it once (same result object)
				} finally {
					await pool.end();
				}
			});

			test('toSQL() previews a lazy query without executing it', async () => {
				const pool = testPool();
				try {
					const q = pool.query('select $1::int4 as n', [7], { mode: 'object' });
					expect(q.toSQL()).toEqual({ sql: 'select $1::int4 as n', params: [7], options: { mode: 'object' } });
					expect(pool.size).toBe(0); // still lazy — toSQL() had no side effects
					const r = await q;
					expect(cell(r, 'n')).toBe(7); // and the query still runs normally afterwards
				} finally {
					await pool.end();
				}
			});

			test('pool.execute() runs now and returns a Promise', async () => {
				const pool = testPool();
				try {
					const p = pool.execute('select 42 as n', [], { mode: 'object' });
					expect(p).toBeInstanceOf(Promise);
					expect(cell(await p, 'n')).toBe(42);
				} finally {
					await pool.end();
				}
			});
		});

		describe('connection.query is lazy; connection.batch / pipeline', () => {
			// The same lazy and eager queries as the pool's, and batch / pipeline on one connection

			test('connection.query() does not run until awaited; execute() runs now', async () => {
				await withConn(async (c) => {
					await c.execute('create temp table lazy_conn (n int)');
					const q = c.query('insert into lazy_conn values (1)');
					expect(q.toSQL()).toEqual({ sql: 'insert into lazy_conn values (1)', params: [], options: {} });
					expect(cell(await c.execute('select count(*)::int as n from lazy_conn', [], { mode: 'object' }), 'n')).toBe(
						0,
					);
					const r = await q;
					expect(await q).toBe(r); // memoized: awaiting again runs it once
					expect(cell(await c.execute('select count(*)::int as n from lazy_conn', [], { mode: 'object' }), 'n')).toBe(
						1,
					);
				});
			});

			test('batch runs the set in one transaction on the connection, in input order', async () => {
				await withConn(async (c) => {
					const rs = await c.batch([
						c.query('select txid_current() as x, pg_backend_pid() as pid, $1::int as n', [0], { mode: 'object' }),
						c.query('select txid_current() as x, pg_backend_pid() as pid, $1::int as n', [1], { mode: 'object' }),
					]);
					rs.forEach((r, i) => expect(cell(r, 'n')).toBe(i));
					expect(cell(rs[0]!, 'x')).toBe(cell(rs[1]!, 'x')); // one transaction
					expect(c.inTransaction).toBe(false);
				});
			});

			test('batch is all-or-nothing: a failing query rolls the set back and names its index', async () => {
				await withConn(async (c) => {
					await c.execute('create temp table batch_conn (n int primary key)');
					const e = await caught(() =>
						c.batch([
							c.query('insert into batch_conn values (1)'),
							c.query('insert into batch_conn values (1)'),
						])
					);
					expect((e as { code?: string }).code).toBe('23505');
					expect((e as { failedQueryIndex?: number }).failedQueryIndex).toBe(1);
					expect(cell(await c.execute('select count(*)::int as n from batch_conn', [], { mode: 'object' }), 'n')).toBe(
						0,
					);
				});
			});

			test('batch takes transaction options and metrics, as pool.batch', async () => {
				await withConn(async (c) => {
					const rs = await c.batch([c.query('show transaction_isolation', [], { mode: 'object' })], {
						isolation: 'serializable',
						readOnly: true,
						metrics: true,
					});
					expect(cell(rs[0]!, 'transaction_isolation')).toBe('serializable');
					expect(rs.metrics!.statements).toBe(3);
					expect(rs.metrics!.queries).toHaveLength(1);
				});
			});

			test('inside a transaction, batch runs in a savepoint: a failure rolls back only the batch', async () => {
				await withConn(async (c) => {
					await c.execute('create temp table batch_sp (n int primary key)');
					const counts = await c.transaction(async (tx) => {
						await tx.execute('insert into batch_sp values (1)');
						const e = await caught(() =>
							tx.batch([tx.query('insert into batch_sp values (2)'), tx.query('insert into batch_sp values (1)')])
						);
						expect((e as { failedQueryIndex?: number }).failedQueryIndex).toBe(1);
						await tx.batch([tx.query('insert into batch_sp values (3)')]);
						return (await tx.execute('select n from batch_sp order by n')).rows;
					});
					expect(counts).toEqual([[1], [3]]);
				});
			});

			test('inside a transaction, batch sends its savepoint, statements and release in one round trip', async () => {
				await withConn(async (c) => {
					await c.transaction(async (tx) => {
						await tx.execute('select 1');
						const before = c._wireCounters.roundTrips;
						const rs = await tx.batch([tx.query('select 1'), tx.query('select 2')]);
						expect(rs.map((r) => r.rows)).toEqual([[[1]], [[2]]]);
						expect(c._wireCounters.roundTrips - before).toBe(1);
					});
				});
			});

			test('inside a transaction, a batch statement that never reaches the wire rolls back the savepoint', async () => {
				await withConn(async (c) => {
					await c.execute('create temp table batch_sp_enc (s text)');
					const rows = await c.transaction(async (tx) => {
						await tx.execute(`insert into batch_sp_enc values ('before')`);
						const e = await caught(() =>
							tx.batch([
								tx.query('insert into batch_sp_enc values ($1)', ['sent']),
								tx.query('insert into batch_sp_enc values ($1)', ['nul\0byte']), // fails to encode
							])
						);
						expect((e as { failedQueryIndex?: number }).failedQueryIndex).toBe(1);
						return (await tx.execute('select s from batch_sp_enc')).rows;
					});
					expect(rows).toEqual([['before']]); // the sent insert rolled back with the batch; the transaction went on
				});
			});

			test('inside a transaction, batch takes no options', async () => {
				await withConn(async (c) => {
					await c.transaction(async (tx) => {
						// the callback's `tx` takes no settings in its types; an untyped caller gets the runtime check
						// @ts-expect-error - a batch in a transaction runs in a savepoint, which takes no settings
						const e = await caught(() => tx.batch([tx.query('select 1')], { isolation: 'serializable' }));
						expect((e as Error).message).toMatch(/takes no transaction settings/);
					});
				});
			});

			test('pipeline settles each query on its own: a failure rolls back nothing else', async () => {
				await withConn(async (c) => {
					await c.execute('create temp table pipe_conn (n int primary key)');
					const rs = await c.pipeline([
						c.query('insert into pipe_conn values (1)'),
						c.query('insert into pipe_conn values (1)'),
						c.query('insert into pipe_conn values (2)'),
					]);
					expect(rs.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
					expect((await c.execute('select n from pipe_conn order by n')).rows).toEqual([[1], [2]]);
				});
			});

			test('pipeline is not available in a transaction', async () => {
				await withConn(async (c) => {
					await c.transaction(async (tx) => {
						// @ts-expect-error - a transaction's connection has no pipeline in its types: the runtime check
						const e = await caught(() => tx.pipeline([tx.query('select 1')]));
						expect((e as Error).message).toMatch(/pipeline is not available in transactions/);
					});
				});
			});

			test("a lazy query runs on the batch, pipeline or parallel it's passed to", async () => {
				const pool = testPool({ max: 2 });
				try {
					await withConn(async (c) => {
						await c.execute('select 1'); // past startup: the writes below are the statements' own
						// a statement that runs on `c` is written to its socket; one that runs on a pool connection is not
						const ranOnC = async (run: () => Promise<unknown>) => {
							const before = c.stats.writes;
							await run();
							return c.stats.writes > before;
						};
						expect(await ranOnC(() => c.batch([pool.query('select 1')]))).toBe(true);
						expect(await ranOnC(() => c.pipeline([pool.query('select 1')]))).toBe(true);
						expect(await ranOnC(() => pool.batch([c.query('select 1')]))).toBe(false);
						expect(await ranOnC(() => pool.pipeline([c.query('select 1')]))).toBe(false);
						expect(await ranOnC(() => pool.parallel([c.query('select 1')]))).toBe(false);
					});
				} finally {
					await pool.end();
				}
			});
		});

		describe('statements in object form', () => {
			// batch, pipeline and parallel take `{ sql, params, ...options }` objects, mixed with lazy queries

			test('pool.batch runs objects and lazy queries in order, each decoded by its own mode and shape', async () => {
				const pool = testPool({ max: 1 });
				try {
					const [a, b, c] = await pool.batch([
						{ sql: 'select $1::int4 as n', params: [1] },
						pool.query('select 2::int4 as n', [], { mode: 'object' }),
						{ sql: 'select 3::int8 as n', shape: { n: 'bigint:number' } },
					]);
					expect(a.rows).toEqual([[1]]);
					expect(b.rows).toEqual([{ n: 2 }]);
					expect(c.rows).toEqual([{ n: 3 }]);
				} finally {
					await pool.end();
				}
			});

			test('a lazy query passed to a batch runs in it, and awaited after it gives that result without running again', async () => {
				const pool = testPool({ max: 1 });
				await pool.execute('create table obj_lazy (x int4)'); // regular table: visible across connections
				try {
					const insert = pool.query('insert into obj_lazy values (1) returning x', [], { mode: 'object' });
					const [inserted, count] = await pool.batch([
						insert,
						{ sql: 'select count(*)::int4 as n from obj_lazy', mode: 'object' },
					]);
					expect(inserted.rows).toEqual([{ x: 1 }]);
					expect(count.rows).toEqual([{ n: 1 }]);
					expect(await insert).toBe(inserted);
					expect(cell(await pool.execute('select count(*)::int4 as n from obj_lazy', [], { mode: 'object' }), 'n'))
						.toBe(1);
				} finally {
					await pool.execute('drop table if exists obj_lazy');
					await pool.end();
				}
			});

			test('an object that fails names its index, and the batch rolls back', async () => {
				const pool = testPool({ max: 1 });
				await pool.execute('create table obj_batch (x int4)');
				try {
					const e = await caught(() =>
						pool.batch([{ sql: 'insert into obj_batch values (1)' }, { sql: 'select 1/0' }])
					);
					expect((e as PgError).code).toBe('22012');
					expect((e as PgError).failedQueryIndex).toBe(1);
					expect(cell(await pool.execute('select count(*)::int4 as n from obj_batch', [], { mode: 'object' }), 'n'))
						.toBe(0);
				} finally {
					await pool.execute('drop table if exists obj_batch');
					await pool.end();
				}
			});

			test('pool.parallel takes objects too', async () => {
				const pool = testPool({ max: 2 });
				try {
					const settled = await pool.parallel([
						{ sql: 'select 1::int4 as n' },
						pool.query('select 2::int4 as n'),
						{ sql: 'select 1/0' },
					]);
					expect(settled[0]).toEqual({ status: 'fulfilled', value: expect.objectContaining({ rows: [[1]] }) });
					expect(settled[1]).toEqual({ status: 'fulfilled', value: expect.objectContaining({ rows: [[2]] }) });
					expect(settled[2]!.status).toBe('rejected');
				} finally {
					await pool.end();
				}
			});

			test('pool.pipeline takes objects too', async () => {
				const pool = testPool({ max: 1 });
				try {
					const [a, b] = await pool.pipeline([{ sql: 'select 4::int4 as n', mode: 'object' }, { sql: 'select 1/0' }]);
					expect(a).toEqual({ status: 'fulfilled', value: expect.objectContaining({ rows: [{ n: 4 }] }) });
					expect(b!.status).toBe('rejected');
				} finally {
					await pool.end();
				}
			});

			test('connection.pipeline takes objects too', async () => {
				await withConn(async (c) => {
					const [p] = await c.pipeline([{ sql: 'select 4::int4 as n', mode: 'object' }]);
					expect(p).toEqual({ status: 'fulfilled', value: expect.objectContaining({ rows: [{ n: 4 }] }) });
				});
			});

			test('batch metrics cover objects as they do lazy queries', async () => {
				const pool = testPool({ max: 1 });
				try {
					const r = await pool.batch([{ sql: 'select 1' }, pool.query('select 2')], { metrics: true });
					expect(r.metrics.queries.length).toBe(2);
					expect(r[0]!.metrics).toBeDefined();
					expect(r[1]!.metrics).toBeDefined();
				} finally {
					await pool.end();
				}
			});
		});

		describe('the pool takes what a connection takes', () => {
			// stream, queryTyped and the (sql, options) form, on a connection the pool checks out; a single connection's
			// abort without a CancelRequest; and a nested transaction, which takes no settings

			test('pool.stream iterates rows on a connection it checks out, and releases it when the loop breaks', async () => {
				const pool = testPool({ max: 1 });
				try {
					const rows: unknown[] = [];
					for await (const row of pool.stream('select g from generate_series(1, 5) g', [], { mode: 'object' })) {
						rows.push(row);
						if (rows.length === 2) break;
					}
					expect(rows).toEqual([{ g: 1 }, { g: 2 }]);
					// the only connection is back: the next call gets it
					expect(cell(await pool.execute('select 1 as n', [], { mode: 'object' }), 'n')).toBe(1);
					const all = [];
					for await (const row of pool.stream('select g from generate_series(1, 3) g')) all.push(row);
					expect(all).toEqual([[1], [2], [3]]);
				} finally {
					await pool.end();
				}
			});

			test('pool.queryTyped runs on a connection it checks out', async () => {
				const pool = testPool({ max: 1 });
				try {
					const r = await pool.queryTyped('select 7::int4 as n', [], [{ name: 'n', oid: 23, format: 'text' }], {
						mode: 'object',
					});
					expect(cell(r, 'n')).toBe(7);
					expect(cell(await pool.execute('select 1 as n', [], { mode: 'object' }), 'n')).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('pool.query and pool.execute take options in the params position, with the params as `params`, as a connection does', async () => {
				const pool = testPool();
				try {
					expect((await pool.query('select $1::int4 as n', { params: [1], mode: 'object' })).rows).toEqual([{ n: 1 }]);
					expect((await pool.execute('select 2::int4 as n', { mode: 'object' })).rows).toEqual([{ n: 2 }]);
					expect(String(await caught(() => pool.execute('select 3 as n', { mode: 'object' } as never, {})))).toMatch(
						/params must be an array/,
					);
				} finally {
					await pool.end();
				}
			});

			test('pool.stream takes options in the params position, with the params as `params`', async () => {
				const pool = testPool();
				try {
					const streamed: unknown[] = [];
					for await (const row of pool.stream('select $1::int4 as n', { params: [4], mode: 'object' })) {
						streamed.push(row);
					}
					expect(streamed).toEqual([{ n: 4 }]);
				} finally {
					await pool.end();
				}
			});

			test('a single connection takes timeout and signal with cancel: false', async () => {
				await withConn(async (c) => {
					const r = await c.execute('select 1 as n', [], { mode: 'object', timeout: 5000, cancel: false });
					expect(cell(r, 'n')).toBe(1);
					const lazy = await c.query('select 2 as n', [], {
						mode: 'object',
						signal: new AbortController().signal,
						cancel: false,
					});
					expect(cell(lazy, 'n')).toBe(2);
				});
			});

			test('a nested transaction takes no transaction settings, as a batch in a transaction', async () => {
				await withConn(async (c) => {
					await c.transaction(async (tx) => {
						// the callback's `tx` takes no settings in its types; an untyped caller gets the runtime check
						// @ts-expect-error - a nested transaction runs in a savepoint, which takes no settings
						const e = await caught(() => tx.transaction({ isolation: 'serializable' }, async () => 1));
						expect((e as Error).message).toMatch(/nested transaction runs in a savepoint/);
						// @ts-expect-error - as above, in the string form
						const s = await caught(() => tx.transaction('read only', async () => 1));
						expect((s as Error).message).toMatch(/nested transaction runs in a savepoint/);
						// settings left undefined set nothing, for a caller that passes them through untyped
						const unset = { isolation: undefined, readOnly: undefined } as never;
						expect(await tx.transaction(unset, async () => 2)).toBe(2);
					});
				});
			});
		});

		describe('pool.batch (atomic transaction) / pipeline (one conn) / parallel (fan-out)', () => {
			test('batch runs the set on ONE connection, in input order', async () => {
				const pool = testPool();
				try {
					const rs = await pool.batch([
						pool.query('select pg_backend_pid() as pid, $1::int as n', [0], { mode: 'object' }),
						pool.query('select pg_backend_pid() as pid, $1::int as n', [1], { mode: 'object' }),
						pool.query('select pg_backend_pid() as pid, $1::int as n', [2], { mode: 'object' }),
					]);
					rs.forEach((r, i) => expect(cell(r, 'n')).toBe(i)); // order preserved
					expect(new Set(rs.map((r) => cell(r, 'pid'))).size).toBe(1); // one backend
					expect(pool.size).toBe(1); // one reserved connection
				} finally {
					await pool.end();
				}
			});

			test('batch is ONE round trip: BEGIN, the queries and COMMIT leave in a single socket write', async () => {
				const pool = testPool({ max: 1 });
				try {
					const conn = await pool.acquire(); // the one connection every op on this pool reuses
					await conn.query('select 1'); // past startup, so the counters below measure the batch alone
					const writes = conn.stats.writes;
					pool.release(conn);

					const rs = await pool.batch([
						pool.query('select $1::int as n', [0], { mode: 'object' }),
						pool.query('select $1::int as n', [1], { mode: 'object' }),
						pool.query('select $1::int as n', [2], { mode: 'object' }),
					]);
					rs.forEach((r, i) => expect(cell(r, 'n')).toBe(i));
					expect(conn.stats.writes).toBe(writes + 1); // begin + 3 queries + commit: one socket write
					expect(conn.stats.maxInflight).toBeGreaterThanOrEqual(5); // all five were in flight together
					expect(conn.inTransaction).toBe(false); // COMMIT went out with the set — nothing left open

					// failing, the server skips the rest up to the batch's one Sync, COMMIT included: a ROLLBACK follows
					// it
					const before = conn.stats.writes;
					const e = await caught(() => pool.batch([pool.query('select 1'), pool.query('select 1/0')]));
					expect((e as PgError).code).toBe('22012');
					expect(conn.stats.writes).toBe(before + 2);
					expect(conn.inTransaction).toBe(false);
				} finally {
					await pool.end();
				}
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6828
			describe('one Sync per batch', () => {
				// The frontend messages `c` writes while `fn` runs, by type
				const sent = async <T>(c: Connection, fn: () => Promise<T>) => {
					const sock = (c as unknown as { socket: { write: (b: Buffer) => boolean } }).socket;
					const write = sock.write;
					const types: string[] = [];
					sock.write = ((b: Buffer) => {
						for (let off = 0; off + 5 <= b.length; off += b.readInt32BE(off + 1) + 1) {
							types.push(String.fromCharCode(b[off]!));
						}
						return write.call(sock, b);
					}) as typeof sock.write;
					try {
						return { result: await fn(), types };
					} finally {
						sock.write = write;
					}
				};
				const syncs = (types: string[]) => types.filter((t) => t === 'S').length;

				test('BEGIN, the queries and COMMIT share one Sync, at the end', async () => {
					const pool = testPool({ max: 1 });
					try {
						const conn = await pool.acquire();
						await conn.query('select 1');
						pool.release(conn);
						const { result, types } = await sent(conn, () =>
							pool.batch([
								pool.query('select $1::int as n', [1], { mode: 'object' }),
								{ sql: 'select $1::int as n', params: [2], mode: 'object' },
								pool.query('select 3 as n', [], { mode: 'object', name: 'one_sync_named' }),
							], { isolation: 'serializable' }));
						expect(result.map((r) => cell(r, 'n'))).toEqual([1, 2, 3]);
						expect(syncs(types)).toBe(1);
						expect(types.at(-1)).toBe('S');
						expect(conn.inTransaction).toBe(false);
					} finally {
						await pool.end();
					}
				});

				test('a failure rolls the batch back and fails it with its own error, and the connection goes on', async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.query('create temp table one_sync_fail (n int)');
						const e = await caught(() =>
							pool.batch([
								pool.query('insert into one_sync_fail values (1)'),
								pool.query('select 1/0'),
								pool.query('insert into one_sync_fail values (2)'),
							])
						);
						expect((e as PgError).code).toBe('22012');
						expect((e as PgError).failedQueryIndex).toBe(1);
						expect((await pool.query('select count(*)::int as n from one_sync_fail', [], { mode: 'object' })).rows)
							.toEqual([{ n: 0 }]);
						// a statement that fails at its Parse, and an empty one, which ends without a CommandComplete
						const parse = await caught(() => pool.batch([pool.query(''), pool.query('selec 1')]));
						expect((parse as PgError).code).toBe('42601');
						const rs = await pool.batch([pool.query(''), pool.query('select 1 as n', [], { mode: 'object' })]);
						expect(rs[0]!.command).toBeNull();
						expect(cell(rs[1]!, 'n')).toBe(1);
					} finally {
						await pool.end();
					}
				});

				test('a query queued behind a failing batch runs after its ROLLBACK, outside the transaction', async () => {
					const pool = testPool({ max: 1 });
					try {
						const c = await pool.acquire();
						const batch = caught(() => c.batch([c.query('select 1/0')], { isolation: 'serializable' }));
						const after = c.execute("select current_setting('transaction_isolation') as iso", [], { mode: 'object' });
						expect(((await batch) as PgError).code).toBe('22012');
						expect((await after).rows).toEqual([{ iso: 'read committed' }]);
						expect(c.inTransaction).toBe(false);
						pool.release(c);
					} finally {
						await pool.end();
					}
				});

				test('in a transaction, SAVEPOINT, the queries and RELEASE share one Sync, and a failure rolls back the batch alone', async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.transaction(async (tx) => {
							await tx.query('create temp table one_sync_sp (n int)');
							const { types } = await sent(
								tx,
								() => tx.batch([tx.query('insert into one_sync_sp values (1)'), tx.query('select 2')]),
							);
							expect(syncs(types)).toBe(1);
							const e = await caught(() =>
								tx.batch([tx.query('insert into one_sync_sp values (3)'), tx.query('select 1/0')])
							);
							expect((e as PgError).code).toBe('22012');
							expect((await tx.query('select n from one_sync_sp', [], { mode: 'object' })).rows).toEqual([{ n: 1 }]);
						});
					} finally {
						await pool.end();
					}
				});

				test('`signal` aborts a running batch: it rejects at once, the server cancels it, and nothing commits', async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.query('create table if not exists one_sync_abort (n int)');
						await pool.query('truncate one_sync_abort');
						const ac = new AbortController();
						const started = performance.now();
						const batch = caught(() =>
							pool.batch([
								pool.query('insert into one_sync_abort values (1)'),
								pool.query('select pg_sleep(10)'),
							], { signal: ac.signal })
						);
						setTimeout(() => ac.abort(new Error('stop')), 100);
						expect(((await batch) as Error).message).toBe('stop');
						expect(performance.now() - started).toBeLessThan(2000);
						expect((await pool.query('select count(*)::int as n from one_sync_abort', [], { mode: 'object' })).rows)
							.toEqual([{ n: 0 }]);
						// aborted before it starts, it sends nothing
						const aborted = AbortSignal.abort(new Error('early'));
						expect(((await caught(() => pool.batch([pool.query('select 1')], { signal: aborted }))) as Error).message)
							.toBe('early');
					} finally {
						await pool.query('drop table if exists one_sync_abort');
						await pool.end();
					}
				});

				test('`signal` aborts a batch in a transaction: it rolls back to its savepoint, and the transaction goes on', async () => {
					const pool = testPool({ max: 1 });
					try {
						const rows = await pool.transaction(async (tx) => {
							await tx.query('create temp table one_sync_abort_tx (n int)');
							await tx.query('insert into one_sync_abort_tx values (0)');
							const ac = new AbortController();
							const batch = caught(() =>
								tx.batch([tx.query('insert into one_sync_abort_tx values (1)'), tx.query('select pg_sleep(10)')], {
									signal: ac.signal,
								})
							);
							setTimeout(() => ac.abort(new Error('stop')), 100);
							expect(((await batch) as Error).message).toBe('stop');
							// aborted before it starts, its savepoint never reaches the server
							const early = await caught(() =>
								tx.batch([tx.query('select 1')], { signal: AbortSignal.abort(new Error('early')) })
							);
							expect((early as Error).message).toBe('early');
							return (await tx.query('select n from one_sync_abort_tx', [], { mode: 'object' })).rows;
						});
						expect(rows).toEqual([{ n: 0 }]);
					} finally {
						await pool.end();
					}
				});
			});

			describe('`timeout`, `signal` and `cancel` of batch, pipeline and parallel, as a query takes them', () => {
				const count = async (pool: ReturnType<typeof testPool>, table: string) =>
					(await pool.query(`select count(*)::int as n from ${table}`, [], { mode: 'object' })).rows;

				test('a batch `timeout` rejects with QUERY_TIMEOUT at once, the server cancels it, and nothing commits', async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.query('create table if not exists call_abort_timeout (n int)');
						await pool.query('truncate call_abort_timeout');
						const started = performance.now();
						const e = await caught(() =>
							pool.batch([pool.query('insert into call_abort_timeout values (1)'), pool.query('select pg_sleep(10)')], {
								timeout: 100,
							})
						);
						expect((e as { code?: string }).code).toBe('QUERY_TIMEOUT');
						expect((e as Error).message).toBe('query timed out after 100ms');
						// the one connection is free again: the server canceled the sleep
						expect(await count(pool, 'call_abort_timeout')).toEqual([{ n: 0 }]);
						expect(performance.now() - started).toBeLessThan(2000);
					} finally {
						await pool.query('drop table if exists call_abort_timeout');
						await pool.end();
					}
				});

				test('a batch `signal` with `cancel: false` rejects at once and sends no CancelRequest: what was sent commits', async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.query('create table if not exists call_abort_nocancel (n int)');
						await pool.query('truncate call_abort_nocancel');
						const ac = new AbortController();
						const started = performance.now();
						const batch = caught(() =>
							pool.batch(
								[pool.query('insert into call_abort_nocancel values (1)'), pool.query('select pg_sleep(0.5)')],
								{
									signal: ac.signal,
									cancel: false,
								},
							)
						);
						setTimeout(() => ac.abort(new Error('stop')), 50);
						expect(((await batch) as Error).message).toBe('stop');
						expect(performance.now() - started).toBeLessThan(400);
						// the batch was on the wire, COMMIT included: it runs to the end
						expect(await count(pool, 'call_abort_nocancel')).toEqual([{ n: 1 }]);
						expect(performance.now() - started).toBeGreaterThanOrEqual(450);
					} finally {
						await pool.query('drop table if exists call_abort_nocancel');
						await pool.end();
					}
				});

				test('a connection from connect() takes `timeout` and `signal` on batch and pipeline only with `cancel: false`', async () => {
					const c = await testConnect();
					try {
						const signal = new AbortController().signal;
						const batch = await caught(() => c.batch([c.query('select 1')], { signal } as never));
						expect((batch as { code?: string }).code).toBe('CANCEL_NEEDS_POOL');
						const pipeline = await caught(() => c.pipeline([c.query('select 1')], { timeout: 1000 } as never));
						expect((pipeline as { code?: string }).code).toBe('CANCEL_NEEDS_POOL');
						expect(await c.batch([c.query('select 1 as n', [], { mode: 'object' })], { signal, cancel: false }))
							.toMatchObject([{ rows: [{ n: 1 }] }]);
						const [r] = await c.pipeline([c.query('select 1 as n', [], { mode: 'object' })], {
							timeout: 1000,
							cancel: false,
						});
						expect(r).toMatchObject({ status: 'fulfilled', value: { rows: [{ n: 1 }] } });
					} finally {
						await c.end();
					}
				});

				test('a pipeline `signal` cancels each query sent, and the pipeline gives what each one did', async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.query('create table if not exists call_abort_pipeline (n int)');
						await pool.query('truncate call_abort_pipeline');
						const ac = new AbortController();
						const started = performance.now();
						const lazy = pool.query('select pg_sleep(10)');
						const piped = pool.pipeline([
							pool.query('insert into call_abort_pipeline values (1)'),
							pool.query('select pg_sleep(10)'),
							lazy, // canceled once the server runs it
						], { signal: ac.signal });
						setTimeout(() => ac.abort(new Error('stop')), 100);
						const [inserted, slept, queued] = await piped;
						expect(inserted.status).toBe('fulfilled');
						expect(slept).toMatchObject({ status: 'rejected', reason: { message: 'stop' } });
						expect(queued).toMatchObject({ status: 'rejected', reason: { message: 'stop' } });
						expect(((await caught(() => lazy)) as Error).message).toBe('stop');
						expect(await count(pool, 'call_abort_pipeline')).toEqual([{ n: 1 }]);
						expect(performance.now() - started).toBeLessThan(2000);
						const [timedOut] = await pool.pipeline([pool.query('select pg_sleep(10)')], { timeout: 100 });
						expect(timedOut).toMatchObject({ status: 'rejected', reason: { code: 'QUERY_TIMEOUT' } });
						expect(performance.now() - started).toBeLessThan(4000);
						const early = await caught(() =>
							pool.pipeline([pool.query('select 1')], { signal: AbortSignal.abort(new Error('early')) })
						);
						expect((early as Error).message).toBe('early');
					} finally {
						await pool.query('drop table if exists call_abort_pipeline');
						await pool.end();
					}
				});

				test('parallel gives `timeout` and `signal` to each query that sets none, which settles on its own', async () => {
					const pool = testPool({ max: 3 });
					try {
						const started = performance.now();
						const [slow, own, fast] = await pool.parallel([
							pool.query('select pg_sleep(10)'),
							pool.query('select pg_sleep(0.3) as n', [], { mode: 'object', timeout: 5000 }),
							{ sql: 'select 1 as n', mode: 'object' },
						], { timeout: 100 });
						expect(slow).toMatchObject({ status: 'rejected', reason: { code: 'QUERY_TIMEOUT' } });
						expect(own).toMatchObject({ status: 'fulfilled' }); // its own timeout wins
						expect(fast).toMatchObject({ status: 'fulfilled', value: { rows: [{ n: 1 }] } });
						expect(performance.now() - started).toBeLessThan(2000);
						const ac = new AbortController();
						const run = pool.parallel([pool.query('select pg_sleep(10)'), pool.query('select pg_sleep(10)')], {
							signal: ac.signal,
						});
						setTimeout(() => ac.abort(new Error('stop')), 50);
						expect((await run).map((r) => r.status === 'rejected' && (r.reason as Error).message)).toEqual([
							'stop',
							'stop',
						]);
						expect(performance.now() - started).toBeLessThan(4000);
					} finally {
						await pool.end();
					}
				});

				test('the wait for a connection counts toward `timeout`, and `signal` leaves it: nothing aborted runs', async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.query('create table if not exists call_abort_wait (n int)');
						await pool.query('truncate call_abort_wait');
						const held = await pool.connect();
						const started = performance.now();
						const query = await caught(() =>
							pool.query('insert into call_abort_wait values (1)', [], { timeout: 100 })
						);
						expect((query as { code?: string }).code).toBe('QUERY_TIMEOUT');
						expect((query as Error).message).toBe('query timed out after 100ms');
						const insert = pool.query('insert into call_abort_wait values (2)');
						const batch = await caught(() => pool.batch([insert], { timeout: 100 }));
						expect((batch as { code?: string }).code).toBe('QUERY_TIMEOUT');
						const ac = new AbortController();
						const piped = caught(() =>
							pool.pipeline([pool.query('insert into call_abort_wait values (3)')], { signal: ac.signal })
						);
						setTimeout(() => ac.abort(new Error('stop')), 50);
						expect(((await piped) as Error).message).toBe('stop');
						expect(performance.now() - started).toBeLessThan(1500);
						expect(pool.waiting).toBe(0);
						held.release();
						expect(await count(pool, 'call_abort_wait')).toEqual([{ n: 0 }]);
					} finally {
						await pool.query('drop table if exists call_abort_wait');
						await pool.end();
					}
				});

				test("a connection running other callers' queries runs an abortable call after them: aborted before, it never runs", async () => {
					const pool = testPool({ max: 1 });
					try {
						await pool.query('create table if not exists call_abort_behind (n int)');
						await pool.query('truncate call_abort_behind');
						// another caller's query holds the one connection
						const other = pool.query('select pg_sleep(0.6) as n', [], { mode: 'object' });
						void other.then(() => {}, () => {});
						await new Promise((r) => setTimeout(r, 50));
						const query = await caught(() =>
							pool.query('insert into call_abort_behind values (1)', [], { timeout: 100 })
						);
						expect((query as { code?: string }).code).toBe('QUERY_TIMEOUT');
						const ac = new AbortController();
						const batch = caught(() =>
							pool.batch([pool.query('insert into call_abort_behind values (2)')], { signal: ac.signal })
						);
						const piped = caught(() =>
							pool.pipeline([pool.query('insert into call_abort_behind values (3)')], { signal: ac.signal })
						);
						setTimeout(() => ac.abort(new Error('stop')), 50);
						expect(((await batch) as Error).message).toBe('stop');
						expect(((await piped) as Error).message).toBe('stop');
						// no CancelRequest reached the other caller's query
						expect(await other).toMatchObject({ rows: [{ n: '' }] });
						expect(await count(pool, 'call_abort_behind')).toEqual([{ n: 0 }]);
						// once it reaches the server, its timeout cancels only its own query
						const started = performance.now();
						const mine = await caught(() => pool.query('select pg_sleep(10)', [], { timeout: 200 }));
						expect((mine as { code?: string }).code).toBe('QUERY_TIMEOUT');
						expect(performance.now() - started).toBeLessThan(2000);
						expect(await count(pool, 'call_abort_behind')).toEqual([{ n: 0 }]);
					} finally {
						await pool.query('drop table if exists call_abort_behind');
						await pool.end();
					}
				});
			});

			test('batch metrics: one round trip, every query measured, and what the server parsed or reused', async () => {
				const pool = testPool({ max: 1 });
				try {
					const named = (n: number) => pool.query('select $1::int as n', [n], { name: 'pb_metrics_n', mode: 'object' });
					const first = await pool.batch([named(1), named(2), pool.query('select 3 as n', [], { mode: 'object' })], {
						metrics: true,
					});
					expect(first.map((r) => cell(r, 'n'))).toEqual([1, 2, 3]);
					expect(first.metrics).toMatchObject({
						unit: 'ms',
						statements: 5, // BEGIN, three queries, COMMIT
						writes: 1,
						roundTrips: 1,
						parsed: 1, // the first use of the name
						reused: 1, // the second use, queued behind that Parse
						unnamed: 1,
					});
					expect(typeof first.metrics.backendPid).toBe('number');
					expect(first.metrics.total).toBeGreaterThanOrEqual(first.metrics.acquire);
					// each query's own metrics, as the same objects its result carries
					expect(first.metrics.queries).toHaveLength(3);
					first.forEach((r, i) => expect(first.metrics.queries[i]).toBe(r.metrics!));
					expect(first.metrics.queries.map((m) => [m.statementName, m.prepared])).toEqual([
						['pb_metrics_n', false],
						['pb_metrics_n', true],
						[undefined, false],
					]);

					// the connection now holds the statement: no Parse at all
					const again = await pool.batch([named(4), named(5)], { metrics: 'us' });
					expect(again.metrics).toMatchObject({ unit: 'us', statements: 4, roundTrips: 1, parsed: 0, reused: 2 });
					expect(Number.isInteger(again.metrics.total)).toBe(true);
				} finally {
					await pool.end();
				}
			});

			test('a batch is one write and one round trip even with pipelining off', async () => {
				const pool = testPool({ max: 1, pipeline: false });
				try {
					const rs = await pool.batch([pool.query('select 1'), pool.query('select 2'), pool.query('select 3')], {
						metrics: true,
					});
					expect(rs.metrics).toMatchObject({ statements: 5, writes: 1, roundTrips: 1, unnamed: 3 });
				} finally {
					await pool.end();
				}
			});

			test('batch without metrics carries none', async () => {
				const pool = testPool();
				try {
					const rs = await pool.batch([pool.query('select 1')]);
					expect(rs.metrics).toBeUndefined();
					expect(rs[0]!.metrics).toBeUndefined();
				} finally {
					await pool.end();
				}
			});

			test('batch is ATOMIC but pipeline is NOT: a failing member rolls back a batch, not a pipeline', async () => {
				const pool = testPool();
				const cnt = async () =>
					Number(cell(await pool.execute('select count(*)::int as n from pb_atomic', [], { mode: 'object' }), 'n'));
				await pool.execute('create table pb_atomic(v int)'); // regular table: visible across connections
				try {
					// batch: the two inserts + a failing query -> whole transaction rolls back
					const e1 = await caught(() =>
						pool.batch([
							pool.query('insert into pb_atomic values (1)'),
							pool.query('insert into pb_atomic values (2)'),
							pool.query('select 1/0'),
						])
					);
					expect((e1 as PgError).code).toBe('22012');
					expect((e1 as PgError).failedQueryIndex).toBe(2);
					expect(await cnt()).toBe(0); // rolled back — nothing persisted

					// pipeline: same shape, but each autocommits -> the inserts survive the later failure
					const rs = await pool.pipeline([
						pool.query('insert into pb_atomic values (3)'),
						pool.query('insert into pb_atomic values (4)'),
						pool.query('select 1/0'),
					]);
					expect(rs.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
					expect(((rs[2] as PromiseRejectedResult).reason as PgError).code).toBe('22012');
					expect(await cnt()).toBe(2); // 3 and 4 committed despite the failing sibling
				} finally {
					await pool.execute('drop table if exists pb_atomic');
					await pool.end();
				}
			});

			test('a batch member that fails before it is sent names its index, and nothing of the batch runs', async () => {
				const pool = testPool({ max: 1 });
				await pool.execute('create table pb_unsent(v int4)');
				try {
					const e = await caught(() =>
						pool.batch([{ sql: 'insert into pb_unsent values (1)' }, { sql: 'select 1\0' }])
					);
					expect((e as Error).message).toMatch(/NUL byte/);
					expect((e as PgError).failedQueryIndex).toBe(1);
					expect(cell(await pool.execute('select count(*)::int4 as n from pb_unsent', [], { mode: 'object' }), 'n'))
						.toBe(0);
				} finally {
					await pool.execute('drop table if exists pb_unsent');
					await pool.end();
				}
			});

			test('a pipeline member that fails before it is sent settles alone: the others run', async () => {
				const pool = testPool({ max: 1 });
				try {
					const [a, b, c] = await pool.pipeline([
						{ sql: 'select 1::int4 as n' },
						{ sql: 'select 1\0' },
						pool.query('select 3::int4 as n'),
					]);
					expect(a).toEqual({ status: 'fulfilled', value: expect.objectContaining({ rows: [[1]] }) });
					expect(b!.status).toBe('rejected');
					expect(((b as PromiseRejectedResult).reason as Error).message).toMatch(/NUL byte/);
					expect(c).toEqual({ status: 'fulfilled', value: expect.objectContaining({ rows: [[3]] }) });
				} finally {
					await pool.end();
				}
			});

			test('batch stays ATOMIC when a member fails CLIENT-side and never reaches the server', async () => {
				// A NUL byte can't be encoded into a text param, so the statement is rejected before it is sent; the
				// pre-queued COMMIT would otherwise commit its siblings. Pipelining on: the failure is synchronous
				// (counted as unsent). Pipelining off: the statement is serialized LATER, behind the queued COMMIT,
				// and flips its batch group — both end with ROLLBACK on the wire.
				for (const pipeline of [true, false]) {
					const pool = testPool({ max: 1, pipeline });
					await pool.execute('create table pb_client_fail(v text)');
					try {
						const e = await caught(() =>
							pool.batch([
								pool.query('insert into pb_client_fail values ($1)', ['before']),
								pool.query('insert into pb_client_fail values ($1)', ['bad\0byte']),
								pool.query('insert into pb_client_fail values ($1)', ['after']),
							])
						);
						expect(e).toBeInstanceOf(Error);
						expect((e as PgError).failedQueryIndex).toBe(1);
						const { rows } = await pool.execute('select count(*)::int as n from pb_client_fail', [], {
							mode: 'object',
						});
						expect(rows[0] as unknown).toEqual({ n: 0 }); // neither sibling persisted
						const conn = await pool.acquire();
						expect(conn.inTransaction).toBe(false); // the ROLLBACK closed it; nothing for release() to clean up
						pool.release(conn);
					} finally {
						await pool.execute('drop table if exists pb_client_fail');
						await pool.end();
					}
				}
			});

			test('batch takes transaction options: isolation, readOnly, deferrable', async () => {
				const pool = testPool();
				try {
					const [rs] = await pool.batch([
						pool.query(
							`select current_setting('transaction_isolation') as iso, current_setting('transaction_read_only') as ro, current_setting('transaction_deferrable') as def`,
							[],
							{ mode: 'object' },
						),
					], { isolation: 'serializable', readOnly: true, deferrable: true });
					expect(rs!.rows[0] as unknown).toEqual({ iso: 'serializable', ro: 'on', def: 'on' });

					// readOnly is enforced, not just reported
					const e = await caught(() => pool.batch([pool.query('create temp table pb_ro(v int)')], { readOnly: true }));
					expect((e as PgError).code).toBe('25006');
					expect((e as PgError).failedQueryIndex).toBe(0);

					// no options: the server defaults
					const [def] = await pool.batch([
						pool.query(`select current_setting('transaction_isolation') as iso`, [], { mode: 'object' }),
					]);
					expect(def!.rows[0] as unknown).toEqual({ iso: 'read committed' });
				} finally {
					await pool.end();
				}
			});

			// The type allows only the four levels; an untyped caller's value would otherwise reach the SQL or a header
			test('an unknown isolation level rejects before anything is sent, naming it', async () => {
				const pool = testPool();
				try {
					const e = await caught(() =>
						pool.batch([pool.query('select 1')], { isolation: 'read committed; drop table x' as never })
					);
					expect(String((e as Error).message)).toMatch(
						/the isolation level "read committed; drop table x" is unknown/,
					);
					expect(e).not.toBeInstanceOf(PgError);
					// the pool works on
					const [ok] = await pool.batch([pool.query('select 1 as n', [], { mode: 'object' })]);
					expect(ok!.rows[0] as unknown).toEqual({ n: 1 });
				} finally {
					await pool.end();
				}
			});

			test('batch tags the error with the FIRST failing query, not a later one', async () => {
				const pool = testPool();
				try {
					// batch: query 1 fails; query 2 then fails too, in the aborted transaction (25P02) — not reported
					const e1 = await caught(() =>
						pool.batch([
							pool.query('select 1'),
							pool.query('select 1/0'),
							pool.query('select 2'),
						])
					);
					expect((e1 as PgError).code).toBe('22012');
					expect((e1 as PgError).failedQueryIndex).toBe(1);
				} finally {
					await pool.end();
				}
			});

			test('pipeline settles exactly like parallel: same entries, every query runs', async () => {
				const pool = testPool({ max: 3 });
				await pool.execute('create table pb_pipe_settled (v int)');
				try {
					const set = () => [
						pool.query('select $1::int as n', [0], { mode: 'object' }),
						pool.query('select * from pb_missing_table'),
						pool.query('insert into pb_pipe_settled values (1)'),
						pool.query('select 1/0'),
					];
					const strip = (rs: PromiseSettledResult<{ rows: unknown[]; command: string | null }>[]) =>
						rs.map((r) =>
							r.status === 'fulfilled'
								? { status: r.status, rows: r.value.rows, command: r.value.command }
								: { status: r.status, code: (r.reason as PgError).code, index: (r.reason as PgError).failedQueryIndex }
						);
					const piped = strip(await pool.pipeline(set()));
					const fanned = strip(await pool.parallel(set()));
					expect(piped).toEqual([
						{ status: 'fulfilled', rows: [{ n: 0 }], command: 'SELECT' },
						{ status: 'rejected', code: '42P01', index: undefined },
						{ status: 'fulfilled', rows: [], command: 'INSERT' },
						{ status: 'rejected', code: '22012', index: undefined },
					]);
					expect(fanned).toEqual(piped);
					// the insert ran despite earlier failures, in both
					const { rows } = await pool.execute('select v from pb_pipe_settled', [], { mode: 'object' });
					expect(rows as unknown).toEqual([{ v: 1 }, { v: 1 }]);
				} finally {
					await pool.execute('drop table if exists pb_pipe_settled');
					await pool.end();
				}
			});

			// the snapshot is exported by a second session: a PGlite has one
			test('batch runs on an exported snapshot', async () => {
				const pool = testPool({ max: 3 });
				await pool.execute('create table pb_snapshot (v int)');
				await pool.execute('insert into pb_snapshot values (1)');
				const { client, release } = await pool.connect();
				try {
					await client.begin({ isolation: 'repeatable read' }, async (tx) => {
						const { rows } = await tx.query('select pg_export_snapshot() as s', [], { mode: 'object' });
						const snapshot = (rows[0] as { s: string }).s;
						// committed after the export: invisible to the snapshot
						await pool.execute('insert into pb_snapshot values (2)');

						const [count, iso] = await pool.batch([
							pool.query('select count(*)::int as n from pb_snapshot', [], { mode: 'object' }),
							pool.query(`select current_setting('transaction_isolation') as iso`, [], { mode: 'object' }),
						], { snapshot, isolation: 'repeatable read' });
						expect(count!.rows[0] as unknown).toEqual({ n: 1 }); // the snapshot's view
						expect(iso!.rows[0] as unknown).toEqual({ iso: 'repeatable read' });

						// read committed can't import a snapshot: a type error, and the server refuses it
						const e = await caught(() =>
							// @ts-expect-error - `snapshot` needs `isolation: 'repeatable read' | 'serializable'`
							pool.batch([pool.query('select 1')], { snapshot, isolation: 'read committed' })
						);
						expect((e as PgError).code).toBe('0A000');
						expect((e as PgError).failedQueryIndex).toBeUndefined();
					});
					const [now] = await pool.batch([
						pool.query('select count(*)::int as n from pb_snapshot', [], { mode: 'object' }),
					]);
					expect(now!.rows[0] as unknown).toEqual({ n: 2 });
				} finally {
					release();
					await pool.execute('drop table if exists pb_snapshot');
					await pool.end();
				}
			});

			test('batch: an error from COMMIT belongs to no query and has no failedQueryIndex', async () => {
				const pool = testPool();
				await pool.execute(
					'create table pb_deferred(id int primary key, ref int references pb_deferred(id) deferrable initially deferred)',
				);
				try {
					const e = await caught(() => pool.batch([pool.query('insert into pb_deferred values (1, 9999)')]));
					expect((e as PgError).code).toBe('23503'); // deferred FK checked at COMMIT
					expect((e as PgError).failedQueryIndex).toBeUndefined();
				} finally {
					await pool.execute('drop table if exists pb_deferred');
					await pool.end();
				}
			});

			test('pipeline runs on ONE connection, in input order', async () => {
				const pool = testPool();
				try {
					const rs = await pool.pipeline([
						pool.query('select pg_backend_pid() as pid, $1::int as n', [0], { mode: 'object' }),
						pool.query('select pg_backend_pid() as pid, $1::int as n', [1], { mode: 'object' }),
					]);
					const values = rs.map((r) => (r as PromiseFulfilledResult<{ rows: unknown[] }>).value);
					values.forEach((r, i) => expect(cell(r, 'n')).toBe(i));
					expect(new Set(values.map((r) => cell(r, 'pid'))).size).toBe(1); // one backend, no BEGIN/COMMIT
				} finally {
					await pool.end();
				}
			});

			// a PGlite pool has one connection
			test('parallel fans the set out across connections', async () => {
				const pool = testPool({ max: 5 });
				try {
					const rs = await pool.parallel([
						pool.query('select $1::int as n', [0], { mode: 'object' }),
						pool.query('select $1::int as n', [1], { mode: 'object' }),
						pool.query('select $1::int as n', [2], { mode: 'object' }),
					]);
					rs.forEach((r, i) => {
						expect(r.status).toBe('fulfilled');
						expect(cell((r as PromiseFulfilledResult<{ rows: unknown[] }>).value, 'n')).toBe(i); // order preserved
					});
					expect(pool.size).toBeGreaterThan(1); // opened multiple connections (fan-out)
				} finally {
					await pool.end();
				}
			});

			test('parallel never rejects: waits for EVERY query and returns allSettled-style entries', async () => {
				const pool = testPool({ max: 5 });
				const cnt = async () =>
					Number(cell(await pool.execute('select count(*)::int as n from pb_parallel', [], { mode: 'object' }), 'n'));
				await pool.execute('create table pb_parallel(v int)');
				try {
					const rs = await pool.parallel([
						pool.query('select 1/0'), // fails fast
						pool.query('select pg_sleep(0.2), $1::int as n', [1], { mode: 'object' }),
						pool.query('select * from pb_parallel_missing'),
						// slow success: must have committed by the time parallel() resolves
						pool.query('with s as (select pg_sleep(0.3)) insert into pb_parallel select 1 from s'),
					]);
					expect(rs.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'rejected', 'fulfilled']);

					const [divByZero, sleep, missing, insert] = rs as [
						PromiseRejectedResult,
						PromiseFulfilledResult<{ rows: unknown[]; rowCount: number | null }>,
						PromiseRejectedResult,
						PromiseFulfilledResult<{ rows: unknown[]; rowCount: number | null }>,
					];
					expect(divByZero.reason).toBeInstanceOf(PgError);
					expect((divByZero.reason as PgError).code).toBe('22012');
					expect((missing.reason as PgError).code).toBe('42P01');
					expect(cell(sleep.value, 'n')).toBe(1);
					expect(insert.value.rowCount).toBe(1);
					expect(await cnt()).toBe(1); // resolved only after the slow sibling finished
				} finally {
					await pool.execute('drop table if exists pb_parallel');
					await pool.end();
				}
			});
		});

		// The transaction pool.batch() runs its set in, on a connection of the caller's own
		describe('connection.pipelinedTransaction', () => {
			test('runs the statements in one transaction and resolves with their results, in order', async () => {
				await withConn(async (c) => {
					const rs = await c.pipelinedTransaction(undefined, (conn) => [
						conn.execute('select txid_current() as x', [], { mode: 'array' }),
						conn.execute('select txid_current() as x', [], { mode: 'array' }),
					]);
					expect(rs[0]!.rows).toEqual(rs[1]!.rows); // one transaction
					expect(c.inTransaction).toBe(false);
				});
			});

			test('rejects on a connection already in a transaction, sending nothing', async () => {
				await withConn(async (c) => {
					let issued = false;
					const e = await caught(() =>
						c.begin((tx) =>
							tx.pipelinedTransaction(undefined, (conn) => {
								issued = true;
								return [conn.execute('select 1')];
							})
						)
					);
					expect(String((e as Error).message)).toMatch(/batch needs a fresh transaction/);
					expect(issued).toBe(false);
					expect(c.inTransaction).toBe(false);
				});
			});
		});
	});

	suite.describe('query/prepared-statements', () => {
		// Prepared statements: the extended-query path (Parse/Describe/Bind/Execute/Sync).
		// Naming is opt-in via opts.name; the connection keeps a per-connection cache of
		// {name -> {sql, fields}} populated only after RowDescription ('T') or NoData ('n').
		// Grounded in src/connection.ts (startTask / handle) — see DOMAIN NOTES.
		// Requires a running cluster: `bun run test:setup`. public.t is READ-ONLY.
		// Unique per-process prefix so concurrently-running suites never collide on
		// statement names visible in pg_prepared_statements (names are per-session, but
		// belt-and-suspenders for any shared-session edge cases).
		const { TEST_TIMEOUT, caught, describe, expect, test, testConnect, testPool, withConn } = suite;
		const K = `ps_${process.pid}`;

		describe('named: parse-once, bind-many, cached RowDescription', () => {
			test('same name+SQL run N times with different params returns per-call-correct rows; one cache entry, from_sql=false', async () => {
				await withConn(async (c) => {
					const name = `${K}_byid`;
					const ids = [1, 2, 3, 1, 2];
					for (const id of ids) {
						const r = await c.query('select id, name from public.t where id = $1', [id], { name });
						expect((r.rows[0] as unknown[])[0]).toBe(id); // each call binds its own param, not the first
					}
					const pp = await c.query(
						'select count(*)::int as n, bool_or(from_sql) as anysql from pg_prepared_statements where name = $1',
						[name],
					);
					expect((pp.rows[0] as unknown[])[0]).toBe(1); // exactly one server-side entry for the name
					expect((pp.rows[0] as unknown[])[1]).toBe(false); // protocol-Parse'd, not SQL-level PREPARE
				});
			});

			test('reuse call returns the same columns as the first even though no Describe is sent', async () => {
				await withConn(async (c) => {
					const name = `${K}_cols`;
					const first = await c.query('select id as the_id, name as the_name from public.t where id=$1', [1], { name });
					expect(first.columns).toEqual(['the_id', 'the_name']);
					// 2nd call hits the reuse path (cached fields, no Parse/Describe on the wire)
					const reuse = await c.query('select id as the_id, name as the_name from public.t where id=$1', [2], { name });
					expect(reuse.columns).toEqual(['the_id', 'the_name']);
					expect((reuse.rows[0] as unknown[])[0]).toBe(2);
				});
			});

			test('named INSERT (NoData) caches fields:[] and reuses Bind/Execute with correct rowCount', async () => {
				await withConn(async (c) => {
					await c.query('create temp table ins_nd(x int, y int)');
					const name = `${K}_insnd`;
					const r1 = await c.query('insert into ins_nd(x,y) values($1,$2)', [1, 10], { name });
					expect(r1.columns).toEqual([]); // NoData -> no columns
					expect(r1.rowCount).toBe(1);
					const r2 = await c.query('insert into ins_nd(x,y) values($1,$2)', [2, 20], { name });
					expect(r2.columns).toEqual([]);
					expect(r2.rowCount).toBe(1);
					const all = await c.query('select count(*)::int from ins_nd');
					expect((all.rows[0] as unknown[])[0]).toBe(2);
				});
			});

			test('named SELECT returning zero rows still caches and reuses correctly', async () => {
				await withConn(async (c) => {
					const name = `${K}_zero`;
					const r1 = await c.query('select id from public.t where id = $1', [-999], { name });
					expect(r1.rows).toEqual([]);
					expect(r1.rowCount).toBe(0);
					expect(r1.command).toBe('SELECT');
					const r2 = await c.query('select id from public.t where id = $1', [-1], { name });
					expect(r2.rows).toEqual([]);
					expect(r2.rowCount).toBe(0);
				});
			});
		});

		describe('same name + different SQL -> Close + re-Parse (no client error)', () => {
			test('re-pointing a name to new SQL returns the new result (silent re-prepare, not a "must be unique" error)', async () => {
				await withConn(async (c) => {
					const name = `${K}_q`;
					const a = await c.query('select 1 as a', [], { name });
					expect(a.columns).toEqual(['a']);
					expect((a.rows[0] as unknown[])[0]).toBe(1);
					const b = await c.query('select 2 as b', [], { name }); // same name, different SQL
					expect(b.columns).toEqual(['b']); // re-prepared, not the cached 'a' text
					expect((b.rows[0] as unknown[])[0]).toBe(2);
				});
			});

			test('after re-pointing, pg_prepared_statements still shows one entry with the NEW text', async () => {
				await withConn(async (c) => {
					const name = `${K}_rp`;
					await c.query('select 1 as a', [], { name });
					await c.query('select 42 as zzz', [], { name });
					const pp = await c.query(
						'select count(*)::int as n, max(statement) as stmt from pg_prepared_statements where name=$1',
						[name],
					);
					expect((pp.rows[0] as unknown[])[0]).toBe(1); // old plan was Closed, not leaked
					expect(String((pp.rows[0] as unknown[])[1])).toContain('zzz'); // current text is the new SQL
				});
			});

			test('re-pointing from a SELECT (had fields) to an INSERT (NoData) replaces cached fields with []', async () => {
				await withConn(async (c) => {
					await c.query('create temp table rp_ins(v int)');
					const name = `${K}_s2i`;
					const sel = await c.query('select v from rp_ins where v=$1', [1], { name });
					expect(sel.columns).toEqual(['v']);
					const ins = await c.query('insert into rp_ins(v) values($1)', [5], { name });
					expect(ins.columns).toEqual([]); // stale ['v'] not reused
					expect(ins.rowCount).toBe(1);
				});
			});
		});

		describe('unnamed statement (default path)', () => {
			test('repeated unnamed param queries (50x) never register in pg_prepared_statements', async () => {
				await withConn(async (c) => {
					for (let i = 0; i < 50; i++) {
						const r = await c.query('select id from public.t where id=$1', [(i % 3) + 1]);
						expect((r.rows[0] as unknown[])[0]).toBe((i % 3) + 1);
					}
					const pp = await c.query('select count(*)::int from pg_prepared_statements');
					expect((pp.rows[0] as unknown[])[0]).toBe(0); // empty statement name is never registered
				});
			});

			test('consecutive different unnamed SQLs each work without cross-contamination', async () => {
				await withConn(async (c) => {
					const a = await c.query('select $1::int as one', [11]);
					const b = await c.query('select $1::text as two', ['hi']);
					expect((a.rows[0] as unknown[])[0]).toBe(11);
					expect((b.rows[0] as unknown[])[0]).toBe('hi');
					const pp = await c.query('select count(*)::int from pg_prepared_statements');
					expect((pp.rows[0] as unknown[])[0]).toBe(0);
				});
			});

			test('two unnamed queries with DIFFERENT param counts back-to-back each bind their own count', async () => {
				await withConn(async (c) => {
					const one = await c.query('select $1::int as a', [7]);
					expect((one.rows[0] as unknown[])[0]).toBe(7);
					const two = await c.query('select $1::int + $2::int as s', [3, 4]);
					expect((two.rows[0] as unknown[])[0]).toBe(7); // 3+4, no carried-over count
				});
			});
		});

		describe('many distinct names & texts, no cross-contamination', () => {
			test('prepare 100 distinct names, re-execute shuffled; each correct; 100 entries registered', async () => {
				await withConn(async (c) => {
					const names: string[] = [];
					for (let i = 0; i < 100; i++) {
						const name = `${K}_m${i}`;
						names.push(name);
						const r = await c.query(`select ${i} as v`, [], { name });
						expect((r.rows[0] as unknown[])[0]).toBe(i);
					}
					// shuffle
					for (let i = names.length - 1; i > 0; i--) {
						const j = Math.floor(Math.random() * (i + 1));
						[names[i], names[j]] = [names[j]!, names[i]!];
					}
					for (const name of names) {
						const i = Number(name.slice(`${K}_m`.length));
						const r = await c.query(`select ${i} as v`, [], { name });
						expect((r.rows[0] as unknown[])[0]).toBe(i); // reuse path returns its own cached plan
					}
					const pp = await c.query(`select count(*)::int from pg_prepared_statements where name like $1`, [`${K}_m%`]);
					expect((pp.rows[0] as unknown[])[0]).toBe(100);
				});
			}, TEST_TIMEOUT); // 100 sequential prepare+execute round-trips: needs headroom over a WAN link

			test('two named texts selecting different columns interleaved never reuse each other', async () => {
				await withConn(async (c) => {
					const n1 = `${K}_i1`;
					const n2 = `${K}_i2`;
					await c.query('select id from public.t where id=$1', [1], { name: n1 });
					await c.query('select name from public.t where id=$1', [1], { name: n2 });
					const r1 = await c.query('select id from public.t where id=$1', [2], { name: n1 });
					const r2 = await c.query('select name from public.t where id=$1', [2], { name: n2 });
					expect(r1.columns).toEqual(['id']);
					expect(r2.columns).toEqual(['name']);
					expect((r1.rows[0] as unknown[])[0]).toBe(2);
				});
			});
		});

		describe('parameter count, binding & server-side type inference', () => {
			test('named INSERT with one bound value (Parse declares 0 OIDs, count from SQL)', async () => {
				await withConn(async (c) => {
					await c.query('create temp table p_one(x int)');
					const r = await c.query('insert into p_one(x) values($1)', [99], { name: `${K}_p1` });
					expect(r.rowCount).toBe(1); // no "supplies 1 parameters, but requires 0"
				});
			});

			test('CTE with two params binds both', async () => {
				await withConn(async (c) => {
					const r = await c.query('with v(a,b) as (values($1::int,$2::int)) select a+b as s from v', [10, 5], {
						name: `${K}_cte`,
					});
					expect((r.rows[0] as unknown[])[0]).toBe(15);
				});
			});

			test('$1::int, $2::text cast: values decoded by type (int4->number, text->string)', async () => {
				await withConn(async (c) => {
					const r = await c.query('select $1::int as i, $2::text as t', [123, 'abc'], { name: `${K}_cast` });
					expect((r.rows[0] as unknown[])[0]).toBe(123);
					expect((r.rows[0] as unknown[])[1]).toBe('abc');
				});
			});

			test('NULL param: select $1::int with [null] decodes to null', async () => {
				await withConn(async (c) => {
					const r = await c.query('select $1::int as i', [null], { name: `${K}_null` });
					expect((r.rows[0] as unknown[])[0]).toBeNull();
				});
			});

			test('array param: a JS array binds to a native int[] (Option A: PG array literal)', async () => {
				await withConn(async (c) => {
					// a JS array now encodes as the PG array literal '{1,2}' — works directly against int[]
					const ok = await c.query('select id from public.t where id = any($1::int[]) order by id', [[1, 2]]);
					expect(ok.rows.map((r) => (r as unknown[])[0])).toEqual([1, 2]);
					// the array-literal string form still works too
					const ok2 = await c.query('select id from public.t where id = any($1::int[]) order by id', ['{1,2}']);
					expect(ok2.rows.map((r) => (r as unknown[])[0])).toEqual([1, 2]);
				});
			});
		});

		describe('error during prepare / cache poisoning guards', () => {
			test('invalid SQL under a name (42601) is not cached; same name re-Parses fresh and succeeds', async () => {
				await withConn(async (c) => {
					const name = `${K}_bad`;
					const err = await caught(() => c.query('selct nope', [], { name }));
					expect((err as PgError).code).toBe('42601');
					// No T/n arrived -> nothing cached; a valid query under the same name works.
					const ok = await c.query('select 7 as a', [], { name });
					expect((ok.rows[0] as unknown[])[0]).toBe(7);
				});
			});

			test('execute-time error (23505) keeps the NoData cache entry; next reuse Binds/Executes fine', async () => {
				await withConn(async (c) => {
					await c.query('create temp table uq(id int primary key)');
					const name = `${K}_uq`;
					const r1 = await c.query('insert into uq(id) values($1)', [1], { name });
					expect(r1.rowCount).toBe(1);
					const dup = await caught(() => c.query('insert into uq(id) values($1)', [1], { name }));
					expect((dup as PgError).code).toBe('23505');
					const r2 = await c.query('insert into uq(id) values($1)', [2], { name }); // cache survived, reuse path
					expect(r2.rowCount).toBe(1);
				});
			});

			test('empty SQL resolves promptly (EmptyQueryResponse) without hanging the connection', async () => {
				await withConn(async (c) => {
					const r = await c.query('');
					expect(r.rows).toEqual([]);
					expect(r.rowCount).toBeNull(); // no CommandComplete tag for an empty query
					expect(r.command).toBeNull();
					const live = await c.query('select 1 as a'); // connection still usable
					expect((live.rows[0] as unknown[])[0]).toBe(1);
				});
			});

			test('NUL byte in SQL is rejected client-side without wedging the queue', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select 1\0 -- nul', [], { name: `${K}_nul` }));
					expect((err as Error).message).toMatch(/NUL/);
					const live = await c.query('select 5 as a'); // next queued query proceeds
					expect((live.rows[0] as unknown[])[0]).toBe(5);
				});
			});

			test('NUL byte rejection does not commit current; a query queued behind it still runs', async () => {
				await withConn(async (c) => {
					// Fire a throwing-encode query and a good one without awaiting the first, so the
					// good one is queued behind it (serialize-before-commit invariant).
					const bad = caught(() => c.query('select $1', ['a\0b']));
					const good = c.query('select 8 as a');
					expect((await bad as Error).message).toMatch(/NUL/);
					expect(((await good).rows[0] as unknown[])[0]).toBe(8);
				});
			});
		});

		describe('prepared-statement cache invalidation (self-heal + collisions)', () => {
			test('ALTER selected column type then reuse: transparently re-parses (0A000 swallowed)', async () => {
				await withConn(async (c) => {
					await c.query('create temp table fg_alt(id int, v int)');
					await c.query('insert into fg_alt values(1,10)');
					const name = `${K}_fga`;
					await c.query('select * from fg_alt where id=$1', [1], { name });
					await c.query('select * from fg_alt where id=$1', [1], { name }); // warm to binary
					await c.query('alter table fg_alt alter column v type bigint');
					const r = await c.query('select * from fg_alt where id=$1', [1], { name, mode: 'object', debug: true }); // 0A000 -> auto re-parse
					expect((r.rows[0] as { v: unknown }).v).toBe(10n); // v is int8 now -> BigInt, decoded after the transparent retry
					expect(r.debug!.retries).toBe(1);
					expect(r.debug!.retriedErrors).toEqual(['0A000']);
				});
			});

			test('DEALLOCATE the name via raw SQL then reuse: transparently re-parses (26000 swallowed)', async () => {
				await withConn(async (c) => {
					const name = `${K}_fgd`;
					await c.query('select 1 as a', [], { name });
					await c.query(`deallocate "${name}"`);
					const r = await c.query('select 1 as a', [], { name, mode: 'object', debug: true }); // 26000 -> auto re-parse
					expect((r.rows[0] as { a: unknown }).a).toBe(1);
					expect(r.debug!.retries).toBe(1);
					expect(r.debug!.retriedErrors).toEqual(['26000']);
				});
			});

			// It used to surface 0A000, because the declared int4 mapper would have read the int8 bytes. The shape is now
			// settled against the fresh column types (src/shape-compat.ts), so the re-run reads the int8 as the number.
			test('a shape query is re-run on 0A000 and reads the new column type', async () => {
				await withConn(async (c) => {
					await c.query('create temp table fg_shape(a int4)');
					await c.query('insert into fg_shape values (1000000)');
					const name = `${K}_fgs`;
					const shape = { a: 'int4' } as const;
					await c.query('select a from fg_shape', [], { name, shape });
					await c.query('select a from fg_shape', [], { name, shape });
					await c.query('alter table fg_shape alter column a type bigint'); // shape declares int4 but col is int8 now

					const res1 = await c.query('select a from fg_shape', [], { name, shape });

					expect(res1.rows).toEqual([{ a: 1000000 }]);
				});
			});

			test('0A000 inside a transaction surfaces the real code (a retry would only hit 25P02)', async () => {
				await withConn(async (c) => {
					await c.query('create temp table fg_tx(a int4)');
					await c.query('insert into fg_tx values (1)');
					const name = `${K}_fgtx`;
					await c.query('select a from fg_tx', [], { name });
					await c.query('select a from fg_tx', [], { name });
					await c.query('alter table fg_tx alter column a type bigint');
					await c.query('begin');
					const err = await caught(() => c.query('select a from fg_tx', [], { name }));
					expect((err as PgError).code).toBe('0A000');
					await c.query('rollback');
				});
			});

			test('server-side PREPARE then a driver named query with that name -> 42P05, recovers', async () => {
				await withConn(async (c) => {
					const name = `${K}_fgp`;
					await c.query(`prepare "${name}" as select 1`);
					const err = await caught(() => c.query('select 2', [], { name }));
					expect((err as PgError).code).toBe('42P05'); // already exists
					const live = await c.query('select 3 as a');
					expect((live.rows[0] as unknown[])[0]).toBe(3);
				});
			});

			test('BEGIN; PREPARE; ROLLBACK survives in PG (statement not deallocated) then driver name -> 42P05', async () => {
				await withConn(async (c) => {
					const name = `${K}_fgr`;
					await c.query('begin');
					await c.query(`prepare "${name}" as select 1`);
					await c.query('rollback');
					// note: in this cluster (PG14) the SQL-level PREPARE survives ROLLBACK, so the
					// driver's Parse for the same name collides. Drizzle Postgres keeps no tx-tied belief.
					const survived = await c.query('select count(*)::int from pg_prepared_statements where name=$1', [name]);
					expect((survived.rows[0] as unknown[])[0]).toBe(1);
					const err = await caught(() => c.query('select 9', [], { name }));
					expect((err as PgError).code).toBe('42P05');
				});
			});

			test('parameterized INSERT...SELECT UNION ALL named, executed twice, no stale relation/type error', async () => {
				await withConn(async (c) => {
					await c.query('create temp table ua(v int)');
					const name = `${K}_ua`;
					const sql = 'insert into ua select $1::int union all select $2::int';
					const r1 = await c.query(sql, [1, 2], { name });
					expect(r1.rowCount).toBe(2);
					const r2 = await c.query(sql, [3, 4], { name }); // reuse, no "relation with OID does not exist"
					expect(r2.rowCount).toBe(2);
				});
			});
		});

		describe('spec-correctness guards', () => {
			test('params in a DO block surface the server rejection deterministically (08P01), recovers', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('do $$ begin perform $1; end $$', [1]));
					expect((err as PgError).code).toBe('08P01'); // bind supplies 1 but the block requires 0
					const live = await c.query('select 1 as a');
					expect((live.rows[0] as unknown[])[0]).toBe(1);
				});
			});

			test('CREATE VIEW with a param is rejected (no params allowed in DDL), recovers', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query(`create view ${K}_v as select $1::int as x`));
					expect((err as PgError).code).toBe('42P02'); // there is no parameter $1
					const live = await c.query('select 1 as a');
					expect((live.rows[0] as unknown[])[0]).toBe(1);
				});
			});

			test('reusing a named prepared statement repeatedly inside one transaction (unnamed portal) -> no cursor collision', async () => {
				await withConn(async (c) => {
					const name = `${K}_tx`;
					await c.query('begin');
					for (let i = 1; i <= 4; i++) {
						const r = await c.query('select $1::int as v', [i], { name });
						expect((r.rows[0] as unknown[])[0]).toBe(i); // always Bind('') -> no "cursor already exists"
					}
					await c.query('commit');
				});
			});
		});

		// two connections of one pool at once: a PGlite pool has one
		describe('pool: per-connection statement isolation', () => {
			test('each connection owns its own cache; a name prepared on A is unknown on B', async () => {
				const pool = testPool({ max: 2 });
				try {
					const name = `${K}_iso`;
					const a = await pool.connect();
					const b = await pool.connect(); // forced distinct: A still held
					try {
						await a.client.query('select 1 as a', [], { name });
						// B's own server session never saw a Parse for this name -> it Parses fresh, no error.
						const rb = await b.client.query('select 2 as a', [], { name });
						expect((rb.rows[0] as unknown as unknown[])[0]).toBe(2);
						const ppb = await b.client.query('select count(*)::int from pg_prepared_statements where name=$1', [name]);
						expect((ppb.rows[0] as unknown as unknown[])[0]).toBe(1); // exactly its own entry
					} finally {
						a.release();
						b.release();
					}
				} finally {
					await pool.end();
				}
			});

			test('pool.query with a name, 10x across pooled connections, each correct (no global collision)', async () => {
				const pool = testPool({ max: 4 });
				try {
					const results = await Promise.all(
						Array.from({ length: 10 }, (_, i) => pool.query('select $1::int as v', [i], { name: `${K}_pq` })),
					);
					results.forEach((r, i) => expect((r.rows[0] as unknown as unknown[])[0]).toBe(i));
				} finally {
					await pool.end();
				}
			});

			test('single-conn pool: reacquiring the same connection reuses its cache (release does not clear it)', async () => {
				const pool = testPool({ max: 1 });
				try {
					const name = `${K}_reuse1`;
					const h1 = await pool.connect();
					await h1.client.query('select 1 as a', [], { name });
					h1.release();
					const h2 = await pool.connect(); // same physical connection (max=1)
					try {
						// Cache still holds the name; reuse path returns correct result and the
						// server still has exactly one entry (no re-Parse needed, none leaked).
						const r = await h2.client.query('select 1 as a', [], { name });
						expect((r.rows[0] as unknown as unknown[])[0]).toBe(1);
						const pp = await h2.client.query('select count(*)::int from pg_prepared_statements where name=$1', [name]);
						expect((pp.rows[0] as unknown as unknown[])[0]).toBe(1);
					} finally {
						h2.release();
					}
				} finally {
					await pool.end();
				}
			});

			test('parallel named queries across a max:4 pool: no "already exists", all correct', async () => {
				const pool = testPool({ max: 4 });
				try {
					const work = Array.from(
						{ length: 40 },
						(_, i) => pool.query('select $1::int as v', [i], { name: `${K}_par` }),
					);
					const results = await Promise.all(work);
					results.forEach((r, i) => expect((r.rows[0] as unknown as unknown[])[0]).toBe(i));
				} finally {
					await pool.end();
				}
			});
		});

		// A reused prepared statement (no shape) learns its result OIDs from the first roundtrip's RowDescription,
		// then requests BINARY for the bench-fast types on every subsequent execution — same values, smaller wire.
		describe('prepared-statement reuse auto-upgrades to binary (plain queries, no shape)', () => {
			const norm = (r: unknown) => JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v + 'n' : v));

			test('1st execution text, 2nd+ binary: identical values, smaller wire', async () => {
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const sql = `select (g*98765432109)::int8 as big, (g*1.123456789)::float8 as f,
	        '2021-06-02 12:34:56.789+00'::timestamptz as ts from generate_series(1,50) g`;
					const name = `${K}_bin`;
					const r1 = await c.query(sql, [], { name, mode: 'object', metrics: true });
					const r2 = await c.query(sql, [], { name, mode: 'object', metrics: true });
					expect(norm(r2.rows)).toBe(norm(r1.rows)); // binary decode == text decode for these types
					expect(r2.metrics!.bytesReceived).toBeLessThan(r1.metrics!.bytesReceived); // 2nd exec came back binary (narrower)
				});
			});

			test('temporal:string keeps a reused timestamptz column as exact text (not a binary Date)', async () => {
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const sql = "select '2021-06-02 12:34:56.789+00'::timestamptz as ts";
					const name = `${K}_tstr`;
					await c.query(sql, [], { name, mode: 'object' });
					const r = await c.query(sql, [], { name, mode: 'object' });
					expect(typeof (r.rows[0] as { ts: unknown }).ts).toBe('string');
				}, { temporal: 'string' });
			});

			test('a config.types override survives reuse (not bypassed by the binary upgrade)', async () => {
				const c = await testConnect({ types: { 23: (buf) => 'OV:' + buf.toString('utf8') } }); // override int4
				try {
					const name = `${K}_ov`;
					await c.query('select 42::int4 as i', [], { name, mode: 'object' });
					const r = await c.query('select 42::int4 as i', [], { name, mode: 'object' });
					expect((r.rows[0] as { i: unknown }).i).toBe('OV:42'); // override wins -> stayed text, not binary int4
				} finally {
					await c.end();
				}
			});

			test('reusing a name with DIFFERENT sql re-Parses (debug.repreparedSqlChanged), not the stale plan', async () => {
				await withConn(async (c) => {
					const name = `${K}_swap`;
					await c.query('select 10::int8 as b', [], { name, mode: 'object' }); // caches name -> int8 sql
					const r = await c.query('select 10::int4 as b', [], { name, mode: 'object', debug: true }); // different sql, same name
					expect(r.debug!.reusedPreparedStatement).toBe(false);
					expect(r.debug!.repreparedSqlChanged).toBe(true);
					expect(r.debug!.columns[0]!.oid).toBe(23); // int4, decoded by the re-parsed plan (not the stale int8)
					expect((r.rows[0] as { b: unknown }).b).toBe(10);
					const fresh = await c.query('select 5::int2 as b', [], { name: `${K}_fresh`, mode: 'object', debug: true });
					expect(fresh.debug!.reusedPreparedStatement).toBe(false);
					expect(fresh.debug!.repreparedSqlChanged).toBeUndefined(); // fresh first-use has no reprepare flag
				});
			});

			test('buffer mode reuse stays text (raw cells are the text wire bytes, not binary)', async () => {
				await withConn(async (c) => {
					const name = `${K}_buf`;
					await c.query('select 12345::int8 as v', [], { name, mode: 'buffer' });
					const r = await c.query('select 12345::int8 as v', [], { name, mode: 'buffer' });
					expect((r.rows[0] as (Buffer | null)[])[0]).toEqual(Buffer.from('12345')); // ascii digits, not the int64 bytes
				});
			});

			test('DDL changing the result type: transparently re-parses in ONE call (0A000 swallowed), debug shows it', async () => {
				await withConn(async (c) => {
					await c.query('create temp table stheal(a int4)');
					await c.query('insert into stheal values (1)');
					const name = `${K}_heal`;
					await c.query('select a from stheal', [], { name, mode: 'object' }); // 1st: text, caches a as int4
					await c.query('select a from stheal', [], { name, mode: 'object' }); // 2nd: binary reuse
					await c.query('alter table stheal alter column a type bigint'); // result type int4 -> int8
					const r = await c.query('select a from stheal', [], { name, mode: 'object', debug: true }); // no throw: auto re-parse
					expect((r.rows[0] as { a: unknown }).a).toBe(1n); // int8 now -> BigInt, decoded correctly after the retry
					expect(r.debug!.retries).toBe(1);
					expect(r.debug!.retriedErrors).toEqual(['0A000']);
					expect(r.debug!.columns[0]!.format).toBe('text'); // the retry went out TEXT (new OIDs unknown until re-Describe)
					const r2 = await c.query('select a from stheal', [], { name, mode: 'object', debug: true }); // now stable
					expect(r2.debug!.retries).toBeUndefined();
					expect(r2.debug!.columns[0]!.format).toBe('binary'); // reuse re-upgrades with the fresh int8 OID
				});
			});
		});

		describe('roadmap / not-yet-implemented', () => {
			// startTask always appends Bind+Execute+Sync; there is no Describe-only path.
			test.todo('describe(sql, {name?}): Parse+Describe only, returning param OIDs + columns without Execute', () => {});
			test.todo('describe() on a mutating INSERT must not execute it (zero rows written)', () => {});
			test.todo('prepare(name, sql) issuing Parse only, then execute(name, values) Binding later', () => {});
			test.todo('explicit deallocate(name)/close API that sends Close and clears the client cache', () => {});
			test.todo('prepare:false / simple-protocol switch forcing inlined values for pooler compatibility', () => {});
			test.todo('binary PARAM format (Bind param format 1) from ParameterDescription; params still text-encoded', () => {});
			test.todo('type inference resolved via ParameterDescription for ambiguous uncast params', () => {});
		});
	});

	suite.describe('query/query-protocol', () => {
		// Domain: "query-protocol" — Drizzle Postgres's extended-protocol-only query lifecycle.
		// Grounded in src/connection.ts (startTask/handle/finishTask) and src/protocol.ts (W/Parser).
		// Isolation: public.t is READ-ONLY; all writes/DDL go to CONNECTION-SCOPED TEMP tables
		// or objects prefixed "qp_". Every connection/pool is ended.
		// Extract the sequence of frontend message-type bytes from a buffer the driver
		// wrote to the socket (each msg = 1 type byte + Int32 length covering len+payload).
		const { caught, describe, expect, serverPid, test, testConnect, withConn } = suite;
		function feMessageTypes(buf: Buffer): string[] {
			const types: string[] = [];
			let off = 0;
			while (off + 5 <= buf.length) {
				types.push(String.fromCharCode(buf[off]!));
				off += buf.readInt32BE(off + 1) + 1;
			}
			return types;
		}

		describe('extended-protocol message byte layout (W.*)', () => {
			test('parse(name, sql): P + len + cstr(name) + cstr(sql) + Int16(0) param-oid count', () => {
				const b = W.parse('', 'select 1');
				expect(b[0]).toBe(0x50); // 'P'
				expect(b.readInt32BE(1)).toBe(b.length - 1); // length covers payload + itself, not the type byte
				// payload = cstr('')(=1 NUL) + cstr('select 1')(=9) + Int16(0)(=2)
				expect(b[5]).toBe(0x00); // empty statement name terminator
				expect(b.subarray(6, 6 + 9).toString('latin1')).toBe('select 1\0'); // single trailing NUL on sql cstr
				expect(b.readInt16BE(b.length - 2)).toBe(0); // zero param-type oids -> server infers
			});

			test('bind(empty params): result-format section is Int16(1) then Int16(0) (one text code, all columns)', () => {
				const b = W.bind('', '', [], 0);
				expect(b[0]).toBe(0x42); // 'B'
				expect(b.readInt32BE(1)).toBe(b.length - 1);
				// tail: ...paramFormatCount(0) + valueCount(0) + resultFormatCount(1) + resultFormat(0)
				expect(b.readInt16BE(b.length - 4)).toBe(1); // exactly one result-format code
				expect(b.readInt16BE(b.length - 2)).toBe(0); // text
			});

			test('bind with one Buffer param: format=1, then Int32 len + bytes; a NULL param is Int32(-1) with no bytes', () => {
				const withBytes = W.bind('', 's', [encodeParam(Buffer.from([1, 2, 3]))], 0);
				// payload: cstr('') cstr('s') i16(paramFmtCount=1) i16(fmt=1) i16(valCount=1) i32(len=3) bytes(3) i16(1) i16(0)
				// last 4 bytes are the result-format section; before that 3 value bytes; before that the i32 len.
				const valBytes = withBytes.subarray(withBytes.length - 4 - 3, withBytes.length - 4);
				expect([...valBytes]).toEqual([1, 2, 3]);
				expect(withBytes.readInt32BE(withBytes.length - 4 - 3 - 4)).toBe(3); // value length prefix

				const withNull = W.bind('', 's', [encodeParam(null)], 0);
				// ...i16(valCount=1) i32(-1) i16(1) i16(0)  -> the -1 sits right before the 4-byte result-format tail
				expect(withNull.readInt32BE(withNull.length - 4 - 4)).toBe(-1); // NULL = -1, no value bytes
			});

			test('describe/execute/sync exact framing', () => {
				expect([...W.describe('S', 'st')]).toEqual([0x44, 0, 0, 0, 8, 0x53, 0x73, 0x74, 0x00]); // 'D' 'S' "st\0"
				expect([...W.execute('', 0)]).toEqual([0x45, 0, 0, 0, 9, 0x00, 0, 0, 0, 0]); // 'E' "\0" Int32(0)
				expect([...W.sync()]).toEqual([0x53, 0, 0, 0, 4]); // 'S' empty payload (len 4)
			});

			test('W.parse throws on NUL in SQL before any write (guardNul)', () => {
				expect(() => W.parse('', 'select \0 1')).toThrow(/NUL byte \(0x00\)/);
			});
		});

		describe('on-wire single round trip (P,D,B,E,S in one socket write)', () => {
			test('a single query("select $1::int",[7]) writes one buffer in order P,D,B,E,S', async () => {
				const c = await testConnect();
				try {
					const sock = (c as unknown as { socket: { write: (b: Buffer) => boolean } }).socket;
					const orig = sock.write.bind(sock);
					const writes: Buffer[] = [];
					sock.write = ((b: Buffer) => {
						writes.push(Buffer.from(b));
						return orig(b);
					}) as typeof sock.write;
					const r = await c.query('select $1::int as v', [7]);
					sock.write = orig;
					expect((r.rows[0] as unknown[])[0]).toBe(7); // resolves despite driver ignoring Parse/BindComplete acks
					expect(writes.length).toBe(1); // unnamed statement -> one concatenated write
					expect(feMessageTypes(writes[0]!)).toEqual(['P', 'D', 'B', 'E', 'S']);
				} finally {
					await c.end();
				}
			});
		});

		describe('empty / whitespace / comment-only queries (EmptyQueryResponse)', () => {
			test('"" resolves to {rows:[],columns:[],rowCount:null,command:null}', async () => {
				await withConn(async (c) => {
					const r = await c.query('');
					expect(r.rows).toEqual([]);
					expect(r.columns).toEqual([]);
					expect(r.rowCount).toBeNull();
					expect(r.command).toBeNull();
				});
			});

			test('whitespace-only resolves identically to empty', async () => {
				await withConn(async (c) => {
					const r = await c.query('   \n\t  ');
					expect(r.command).toBeNull();
					expect(r.rowCount).toBeNull();
					expect(r.rows).toEqual([]);
				});
			});

			test('comment-only (line and block) resolve as empty, not an error', async () => {
				await withConn(async (c) => {
					expect((await c.query('-- just a comment')).command).toBeNull();
					expect((await c.query('/* block */')).command).toBeNull();
				});
			});

			test('"select 1;" (trailing semicolon, single command) succeeds', async () => {
				await withConn(async (c) => {
					const r = await c.query('select 1;');
					expect(r.command).toBe('SELECT');
					expect((r.rows[0] as unknown[])[0]).toBe(1);
				});
			});

			test('connection is not desynced by the ignored EmptyQueryResponse', async () => {
				await withConn(async (c) => {
					await c.query('');
					const r = await c.query('select 42 as v');
					expect((r.rows[0] as unknown[])[0]).toBe(42);
				});
			});
		});

		describe('NoData vs RowDescription', () => {
			test('select 1 -> RowDescription: columns ["?column?"], rows present', async () => {
				await withConn(async (c) => {
					const r = await c.query('select 1');
					expect(r.columns).toEqual(['?column?']);
					expect(r.rows.length).toBe(1);
				});
			});

			test('DDL (create temp table) -> NoData: columns [], rowCount null, command "CREATE"', async () => {
				await withConn(async (c) => {
					const r = await c.query('create temp table qp_nodata(id int)');
					expect(r.columns).toEqual([]);
					expect(r.rows).toEqual([]);
					expect(r.rowCount).toBeNull();
					expect(r.command).toBe('CREATE'); // multi-word "CREATE TABLE" truncated to first token
				});
			});

			test('insert without RETURNING -> NoData: rows [], command "INSERT", rowCount = affected', async () => {
				await withConn(async (c) => {
					await c.query('create temp table qp_ins(id int)');
					const r = await c.query('insert into qp_ins(id) values (1),(2),(3)');
					expect(r.rows).toEqual([]);
					expect(r.command).toBe('INSERT');
					expect(r.rowCount).toBe(3);
					expect(r.columns).toEqual([]);
				});
			});

			test('insert ... returning id -> RowDescription with returned ids', async () => {
				await withConn(async (c) => {
					await c.query('create temp table qp_ret(id int)');
					const r = await c.query('insert into qp_ret(id) values (10),(20) returning id');
					expect(r.command).toBe('INSERT');
					expect(r.rowCount).toBe(2);
					expect(r.columns).toEqual(['id']);
					expect(r.rows.map((row) => (row as unknown[])[0])).toEqual([10, 20]);
				});
			});

			test('typed-but-empty result (select ... where false) -> RowDescription, rows [], rowCount 0', async () => {
				await withConn(async (c) => {
					const r = await c.query('select 1 where false');
					expect(r.columns).toEqual(['?column?']); // row set exists (distinct from NoData)
					expect(r.rows).toEqual([]);
					expect(r.rowCount).toBe(0);
				});
			});

			test('utility command (SET) -> NoData, command "SET", rowCount null', async () => {
				await withConn(async (c) => {
					const r = await c.query('set search_path to public');
					expect(r.command).toBe('SET');
					expect(r.rowCount).toBeNull();
					expect(r.columns).toEqual([]);
				});
			});
		});

		describe('CommandComplete tag parsing (command + rowCount)', () => {
			test('SELECT over 3 rows -> command SELECT, rowCount 3', async () => {
				await withConn(async (c) => {
					const r = await c.query('select * from (values (1),(2),(3)) as v(x)');
					expect(r.command).toBe('SELECT');
					expect(r.rowCount).toBe(3);
				});
			});

			test('INSERT 0 5 / DELETE / UPDATE -> last integer is rowCount, not the oid 0', async () => {
				await withConn(async (c) => {
					await c.query('create temp table qp_tags(id int)');
					const ins = await c.query('insert into qp_tags(id) values (1),(2),(3),(4),(5)');
					expect(ins.command).toBe('INSERT');
					expect(ins.rowCount).toBe(5); // tag "INSERT 0 5"
					const upd = await c.query('update qp_tags set id = id + 100 where id <= 4');
					expect(upd.command).toBe('UPDATE');
					expect(upd.rowCount).toBe(4);
					const del = await c.query('delete from qp_tags where id > 100');
					expect(del.command).toBe('DELETE');
					expect(del.rowCount).toBe(4);
				});
			});

			test('FOOTGUN: multi-word "CREATE TABLE" tag truncated to "CREATE", rowCount null', async () => {
				await withConn(async (c) => {
					const r = await c.query('create temp table qp_trunc(id int)');
					expect(r.command).toBe('CREATE'); // not "CREATE TABLE" (tag.split(" ")[0])
					expect(r.rowCount).toBeNull();
				});
			});

			test('rowCount parsed from the CommandComplete tag, not the SQL text (trailing digit in literal)', async () => {
				await withConn(async (c) => {
					const r = await c.query("select 'abc9' as s");
					expect(r.command).toBe('SELECT');
					expect(r.rowCount).toBe(1); // tag "SELECT 1", not influenced by the 9 in 'abc9'
				});
			});

			// MERGE n requires PG15+; this cluster is PG14 -> pending.
			test.todo('MERGE n tag -> command MERGE, rowCount n (PG15+)', () => {});
		});

		describe('multi-statement string is rejected (extended-protocol consequence)', () => {
			test('"select 1; select 2" -> PgError 42601, does not silently run only the first', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select 1; select 2'));
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('42601');
				});
			});

			test('multi-statement WITH a param -> identical 42601; connection recovers', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select $1::int; select 2', [1]));
					expect((err as PgError).code).toBe('42601');
					const ok = await c.query('select 99 as v'); // recovered (Sync -> ReadyForQuery)
					expect((ok.rows[0] as unknown[])[0]).toBe(99);
				});
			});

			test('DDL batch "create ...; create ..." -> 42601 (cannot batch on extended path)', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('create temp table qp_a(i int); create temp table qp_b(i int)'));
					expect((err as PgError).code).toBe('42601');
				});
			});

			test('data-modifying CTE is ONE statement (not split): reports affected rows', async () => {
				await withConn(async (c) => {
					await c.query('create temp table qp_parent(id int primary key)');
					await c.query('create temp table qp_child(id int)');
					const r = await c.query(
						'with ins as (insert into qp_parent values (1) returning id) insert into qp_child select id from ins',
					);
					expect(r.command).toBe('INSERT');
					expect(r.rowCount).toBe(1);
				});
			});

			test('multi-table WITH ... select returns correct rows (single statement)', async () => {
				await withConn(async (c) => {
					const r = await c.query('with a as (select 1 as x), b as (select 2 as y) select x, y from a, b');
					expect(r.rows.length).toBe(1);
					expect(r.rows[0]).toEqual([1, 2]);
				});
			});

			// Pending: a future simple-query path would execute all of these.
			test.todo('simple-query path: "select 1; select 2; select 3" runs all and returns results', () => {});
			test.todo('simple-query path: "insert ...; select 1/0" rolls back the insert (implicit tx)', () => {});
			test.todo('simple-query path: CREATE INDEX CONCURRENTLY as sole statement (no auto BEGIN/COMMIT)', () => {});
		});

		describe('parser framing & chunk reassembly (Parser.push)', () => {
			const Z = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]); // ReadyForQuery 'I'

			test('5-byte header split across two chunks (1 byte then 4) — no read until >=5 buffered', () => {
				const p = new Parser();
				expect(p.push(Z.subarray(0, 1))).toEqual([]); // 1 byte
				expect(p.push(Z.subarray(1, 5))).toEqual([]); // header now complete but body missing
				const out = p.push(Z.subarray(5));
				expect(out.length).toBe(1);
				expect(out[0]!.type).toBe('Z');
			});

			test('a DataRow fed byte-by-byte yields exactly one complete message, no over-read', () => {
				// DataRow 'D': len + Int16(1 col) + Int32(3) + "abc"
				const body = Buffer.concat([Buffer.from([0, 1]), Buffer.from([0, 0, 0, 3]), Buffer.from('abc')]);
				const full = Buffer.concat([
					Buffer.from('D'),
					(() => {
						const b = Buffer.alloc(4);
						b.writeInt32BE(body.length + 4);
						return b;
					})(),
					body,
				]);
				const p = new Parser();
				let out: ReturnType<Parser['push']> = [];
				for (const byte of full) out = out.concat(p.push(Buffer.from([byte])));
				expect(out.length).toBe(1);
				expect(out[0]!.type).toBe('D');
				expect(out[0]!.body.length).toBe(body.length);
			});

			test('two full messages in one chunk emit two; trailing partial of a third is retained', () => {
				const p = new Parser();
				const out = p.push(Buffer.concat([Z, Z, Z.subarray(0, 3)]));
				expect(out.map((m) => m.type)).toEqual(['Z', 'Z']); // third not emitted yet
				const rest = p.push(Z.subarray(3));
				expect(rest.map((m) => m.type)).toEqual(['Z']);
			});

			test('NoticeResponse / ParameterStatus mid-query are absorbed without desync', async () => {
				await withConn(async (c) => {
					// SET emits a ParameterStatus ('S'); a notice can be raised via client_min_messages + a DO that RAISEs.
					await c.query('set client_min_messages to notice');
					const r = await c.query("do $$ begin raise notice 'qp notice'; end $$");
					expect(r.command).toBe('DO');
					const after = await c.query('select 5 as v'); // still ready
					expect((after.rows[0] as unknown[])[0]).toBe(5);
				});
			});
		});

		describe('extended-path error recovery & lifecycle', () => {
			test('undefined table -> 42P01, then connection returns to ready and next query succeeds', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select * from qp_does_not_exist'));
					expect((err as PgError).code).toBe('42P01');
					const ok = await c.query('select 7 as v');
					expect((ok.rows[0] as unknown[])[0]).toBe(7);
				});
			});

			test('runtime error mid-rows rejects (no partial resolve); next query clean', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select 1 union all select 1/0'));
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('22012'); // division_by_zero
					const ok = await c.query('select 3 as v');
					expect((ok.rows[0] as unknown[])[0]).toBe(3);
				});
			});

			test('connection reusable after error without a manual reset (Sync always sent)', async () => {
				await withConn(async (c) => {
					for (let i = 0; i < 3; i++) {
						const err = await caught(() => c.query('select * from qp_nope'));
						expect(err).toBeInstanceOf(PgError);
					}
					const ok = await c.query('select 1 as v');
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				});
			});

			test('failed parse under a NEW named statement leaves no stale cache; a different valid name still works', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select bad syntax here', [], { name: 'qp_bad' }));
					expect(err).toBeInstanceOf(PgError);
					// reusing the SAME name with valid SQL re-prepares cleanly (no poisoned cache entry)
					const reuse = await c.query('select 1 as v', [], { name: 'qp_bad' });
					expect((reuse.rows[0] as unknown[])[0]).toBe(1);
					// a different valid name also works
					const other = await c.query('select 2 as v', [], { name: 'qp_good' });
					expect((other.rows[0] as unknown[])[0]).toBe(2);
				});
			});

			test(
				'socket close mid-query (self-terminate) rejects in-flight; later query rejects "connection is closed"',
				async () => {
					const victim = await testConnect();
					const killer = await testConnect();
					try {
						const pid = await serverPid(victim);
						const inflight = caught(() => victim.query('select pg_sleep(5)'));
						await killer.query('select pg_terminate_backend($1)', [pid]);
						expect(await inflight).toBeInstanceOf(Error); // in-flight settled, not hung
						const later = await caught(() => victim.query('select 1'));
						expect((later as Error).message).toMatch(/connection is closed|terminated/);
					} finally {
						await victim.end();
						await killer.end();
					}
				},
				15000,
			);
		});

		describe('FIFO queueing (serialized pseudo-pipelining)', () => {
			test('N=10 queries fired without awaiting each resolve in submission order', async () => {
				await withConn(async (c) => {
					const promises = Array.from({ length: 10 }, (_, i) => c.query('select $1::int as v', [i]));
					const results = await Promise.all(promises);
					expect(results.map((r) => (r.rows[0] as unknown[])[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
				});
			});

			test('a failing query among queued ones rejects on its own; siblings resolve correctly', async () => {
				await withConn(async (c) => {
					const a = c.query('select 1 as v');
					const bad = caught(() => c.query('select * from qp_missing'));
					const b = c.query('select 2 as v');
					expect((await a).rows[0]).toEqual([1]);
					expect(await bad).toBeInstanceOf(PgError);
					expect((await b).rows[0]).toEqual([2]); // no cross-talk to the wrong promise
				});
			});

			test.todo('true client-side pipelining (multiple Bind/Execute before one Sync) — not supported', () => {});
		});

		describe('large / boundary query text', () => {
			test('~1MB valid SQL round-trips without truncation', async () => {
				await withConn(async (c) => {
					const big = 'x'.repeat(1_000_000);
					const r = await c.query('select length($1::text) as n', [big]);
					expect((r.rows[0] as unknown[])[0]).toBe(1_000_000);
				});
			});

			test('hundreds of bind parameters honored (Int16 param count)', async () => {
				await withConn(async (c) => {
					const n = 300;
					const placeholders = Array.from({ length: n }, (_, i) => `$${i + 1}`).join(',');
					const params = Array.from({ length: n }, (_, i) => i + 1);
					const r = await c.query(`select array[${placeholders}]::int[] as a`, params);
					const arr = (r.rows[0] as unknown[])[0] as number[];
					// int[] decodes to a JS array; assert every bound param landed in order
					expect(Array.isArray(arr)).toBe(true);
					expect(arr).toEqual(params);
				});
			});

			test('streaming generate_series with early break cancels and leaves connection usable', async () => {
				await withConn(async (c) => {
					const it = c.stream<unknown[]>('select g from generate_series(1, 1000000) as g');
					let seen = 0;
					for await (const _row of it) {
						void _row;
						seen++;
						if (seen >= 5) break; // triggers iterator.return -> t.cancelled, socket.resume
					}
					expect(seen).toBe(5);
					const ok = await c.query('select 1 as v'); // connection still usable after cancel
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				});
			}, 20000);
		});

		describe('NUL bytes & C-string fidelity (outbound)', () => {
			test('NUL in SQL is rejected client-side; connection stays usable', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select 1 \0 bad'));
					expect((err as Error).message).toMatch(/NUL/);
					const ok = await c.query('select 1 as v'); // queue advanced
					expect((ok.rows[0] as unknown[])[0]).toBe(1);
				});
			});

			test('NUL in a string param is rejected client-side; queue advances', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select $1::text', ['a\0b']));
					expect((err as Error).message).toMatch(/NUL/);
					const ok = await c.query('select 2 as v');
					expect((ok.rows[0] as unknown[])[0]).toBe(2);
				});
			});
		});

		describe('query-text fidelity (driver passes SQL byte-for-byte)', () => {
			test('quoted identifier "user" is preserved (not folded to current_user)', async () => {
				await withConn(async (c) => {
					await c.query('create temp table "user" (id int)');
					await c.query('insert into "user"(id) values (1)');
					const r = await c.query('select id from "user"'); // literal table named user, not the keyword
					expect((r.rows[0] as unknown[])[0]).toBe(1);
				});
			});

			test('schema-qualified name reaches the server unchanged', async () => {
				await withConn(async (c) => {
					const r = await c.query('select count(*) from pg_catalog.pg_class'); // qualified prefix not dropped
					expect(r.command).toBe('SELECT');
					expect(r.rowCount).toBe(1);
				});
			});

			test('case-sensitive quoted identifier resolves exact-case (not folded)', async () => {
				await withConn(async (c) => {
					await c.query('create temp table "QpMixed" (id int)');
					await c.query('insert into "QpMixed"(id) values (7)');
					const r = await c.query('select id from "QpMixed"');
					expect((r.rows[0] as unknown[])[0]).toBe(7);
					// the unquoted (folded) name does not exist
					const err = await caught(() => c.query('select id from qpmixed'));
					expect((err as PgError).code).toBe('42P01');
				});
			});

			test('::date cast and operator expressions parse identically to plain SQL', async () => {
				await withConn(async (c) => {
					const r = await c.query("select ('2020-01-02'::date = date '2020-01-02') as eq, ('abc' ~ 'b') as m");
					expect(r.rows[0]).toEqual([true, true]);
				});
			});

			test('non-breaking space (U+00A0) in SQL is sent as-is and the server reports a syntax error', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('select 1')); // NBSP is not SQL whitespace
					expect(err).toBeInstanceOf(PgError); // driver does not normalize whitespace
				});
			});

			test('SET cannot bind a parameter -> server syntax error at $1', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('set search_path to $1', ['public']));
					expect(err).toBeInstanceOf(PgError);
				});
			});
		});

		describe('out-of-scope guards', () => {
			test('psql backslash meta-command sent as a query rejects with 42601', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('\\d'));
					expect((err as PgError).code).toBe('42601');
				});
			});

			test('execute() returns a Promise and query() a lazy query, neither an event-emitter', async () => {
				await withConn(async (c) => {
					const p = c.execute('select 1');
					expect(p).toBeInstanceOf(Promise);
					expect((p as unknown as { on?: unknown }).on).toBeUndefined();
					await p; // settle it
					const q = c.query('select 1');
					expect(q).toBeInstanceOf(LazyQuery);
					expect((q as unknown as { on?: unknown }).on).toBeUndefined();
					await q;
				});
			});

			test('LISTEN executes as a utility command; notifications never surface (no LISTEN/NOTIFY)', async () => {
				await withConn(async (c) => {
					const r = await c.query('listen qp_chan');
					expect(r.command).toBe('LISTEN');
					// self-notify: NotificationResponse ('A') is silently ignored by handle()
					const n = await c.query("select pg_notify('qp_chan', 'hi')");
					expect(n.command).toBe('SELECT'); // no error, no surfaced notification
				});
			});
		});

		describe('roadmap pending specs (extended-protocol features not yet built)', () => {
			test.todo('binary result format: Bind result codes = 1 and values decode via binary parsers', () => {});
			test.todo('per-query timeout + AbortSignal + out-of-band CancelRequest using backendKey', () => {});
			test.todo('Execute with maxRows>0 + PortalSuspended (server-side chunked fetch)', () => {});
			test.todo('portal-level Describe / cursor support', () => {});
		});
	});

	suite.describe('query/query-shape-compat', () => {
		// A shape declares each column's type; the server's RowDescription says what the column really is. drizzle's shape
		// comes from the schema in code, which can disagree with the database: a column changed by a migration, or a schema
		// that never matched. The driver then reads the real type (src/shape-compat.ts) and gives the JS value the shape
		// asked for, or throws a ShapeMismatchError. It never returns a value the database didn't hold.
		//
		// The rule follows the JS value the shape promises:
		//   number   any integer, float or numeric column, loss accepted; an int8 beyond 2^53 throws
		//   bigint   any integer column; a float or numeric column when the value is whole
		//   string   the database's own text of the value
		//   boolean  a numeric column as Boolean(number) does it; text t / f / true / false
		//   Date     date, timestamp and timestamptz columns read as each other
		// A text column is parsed strictly as the declared type. Everything else throws.
		const { caught, describe, expect, test } = suite;

		describe('shape int4 (number)', () => {
			test('another integer type gives the number', async ({ c }) => {
				const res1 = await c.query('select 5::int2 as v', [], { shape: { v: 'int4' } });
				const res2 = await c.query('select 5000000000::int8 as v', [], { shape: { v: 'int4' } });
				const res3 = await c.query('select null::int8 as v', [], { shape: { v: 'int4' } });

				expect(res1.rows).toEqual([{ v: 5 }]);
				expect(res2.rows).toEqual([{ v: 5000000000 }]);
				expect(res3.rows).toEqual([{ v: null }]);
			});

			test('an int8 beyond 2^53 throws: a number cannot hold it', async ({ c }) => {
				const res1 = await caught(() => c.query('select 9007199254740993::int8 as v', [], { shape: { v: 'int4' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
			});

			test('a float or numeric column gives the database number, not a trimmed one', async ({ c }) => {
				const res1 = await c.query('select 1.5::float8 as v', [], { shape: { v: 'int4' } });
				const res2 = await c.query('select 0.5::float4 as v', [], { shape: { v: 'int4' } });
				const res3 = await c.query('select 1.50::numeric as v', [], { shape: { v: 'int4' } });
				const res4 = await c.query('select 12345678901234567890.123::numeric as v', [], { shape: { v: 'int4' } });
				const res5 = await c.query(`select 'NaN'::numeric as v`, [], { shape: { v: 'int4' } });

				expect(res1.rows).toEqual([{ v: 1.5 }]);
				expect(res2.rows).toEqual([{ v: 0.5 }]);
				expect(res3.rows).toEqual([{ v: 1.5 }]);
				expect(res4.rows).toEqual([{ v: 12345678901234567000 }]);
				expect(res5.rows).toEqual([{ v: NaN }]);
			});

			test('a text column is parsed as a number', async ({ c }) => {
				const res1 = await c.query(`select '42'::text as v`, [], { shape: { v: 'int4' } });
				const res2 = await c.query(`select '-7'::varchar as v`, [], { shape: { v: 'int4' } });
				const res3 = await c.query(`select '1.5'::text as v`, [], { shape: { v: 'int4' } });
				const res4 = await c.query(`select '5000000000'::text as v`, [], { shape: { v: 'int4' } });

				expect(res1.rows).toEqual([{ v: 42 }]);
				expect(res2.rows).toEqual([{ v: -7 }]);
				expect(res3.rows).toEqual([{ v: 1.5 }]);
				expect(res4.rows).toEqual([{ v: 5000000000 }]);
			});

			test('a text that is not a number throws', async ({ c }) => {
				const res1 = await caught(() => c.query(`select 'café'::text as v`, [], { shape: { v: 'int4' } }));
				const res2 = await caught(() => c.query(`select ''::text as v`, [], { shape: { v: 'int4' } }));
				const res3 = await caught(() => c.query(`select '12abc'::text as v`, [], { shape: { v: 'int4' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
			});

			test('a column that is not numeric or text throws', async ({ c }) => {
				const res1 = await caught(() => c.query('select true as v', [], { shape: { v: 'int4' } }));
				const res2 = await caught(() => c.query(`select '2024-02-03'::date as v`, [], { shape: { v: 'int4' } }));
				const res3 = await caught(() => c.query(`select '\\x01'::bytea as v`, [], { shape: { v: 'int4' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
			});

			test('a named statement gives the same values on its first run and when reused', async ({ c }) => {
				const sql = 'select 5000000000::int8 as v';

				const res1 = await c.query(sql, [], { name: 'compat_int8', shape: { v: 'int4' } });
				const res2 = await c.query(sql, [], { name: 'compat_int8', shape: { v: 'int4' } });

				expect(res1.rows).toEqual([{ v: 5000000000 }]);
				expect(res2.rows).toEqual([{ v: 5000000000 }]);
			});
		});

		describe('shape float8 (number)', () => {
			test('an integer, numeric or float4 column gives the number', async ({ c }) => {
				const res1 = await c.query('select 7::int4 as v', [], { shape: { v: 'float8' } });
				const res2 = await c.query('select 5000000000::int8 as v', [], { shape: { v: 'float8' } });
				const res3 = await c.query('select 0.1::numeric as v', [], { shape: { v: 'float8' } });
				const res4 = await c.query('select 0.5::float4 as v', [], { shape: { v: 'float8' } });
				const res5 = await c.query(`select '1e3'::text as v`, [], { shape: { v: 'float8' } });

				expect(res1.rows).toEqual([{ v: 7 }]);
				expect(res2.rows).toEqual([{ v: 5000000000 }]);
				expect(res3.rows).toEqual([{ v: 0.1 }]);
				expect(res4.rows).toEqual([{ v: 0.5 }]);
				expect(res5.rows).toEqual([{ v: 1000 }]);
			});

			test('an int8 beyond 2^53 throws', async ({ c }) => {
				const res1 = await caught(() => c.query('select 9007199254740993::int8 as v', [], { shape: { v: 'float8' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
			});
		});

		describe('shape int8 (bigint)', () => {
			test('another integer type gives the bigint', async ({ c }) => {
				const res1 = await c.query('select 5::int4 as v', [], { shape: { v: 'int8' } });
				const res2 = await c.query('select 5::int2 as v', [], { shape: { v: 'int8' } });

				expect(res1.rows).toEqual([{ v: 5n }]);
				expect(res2.rows).toEqual([{ v: 5n }]);
			});

			test('a whole value in a float or numeric column gives the bigint', async ({ c }) => {
				const res1 = await c.query('select 5::numeric as v', [], { shape: { v: 'int8' } });
				const res2 = await c.query('select 5.00::numeric as v', [], { shape: { v: 'int8' } });
				const res3 = await c.query('select 5::float8 as v', [], { shape: { v: 'int8' } });

				expect(res1.rows).toEqual([{ v: 5n }]);
				expect(res2.rows).toEqual([{ v: 5n }]);
				expect(res3.rows).toEqual([{ v: 5n }]);
			});

			test('a fractional value throws: a bigint cannot hold it', async ({ c }) => {
				const res1 = await caught(() => c.query('select 1.5::numeric as v', [], { shape: { v: 'int8' } }));
				const res2 = await caught(() => c.query('select 1.5::float8 as v', [], { shape: { v: 'int8' } }));
				const res3 = await caught(() => c.query(`select '1.5'::text as v`, [], { shape: { v: 'int8' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
			});

			test('a text of digits is parsed exactly', async ({ c }) => {
				const res1 = await c.query(`select '9007199254740993'::text as v`, [], { shape: { v: 'int8' } });

				expect(res1.rows).toEqual([{ v: 9007199254740993n }]);
			});

			test('int8:string gives the exact text of the real value', async ({ c }) => {
				const res1 = await c.query('select 5::int4 as v', [], { shape: { v: 'int8:string' } });
				const res2 = await c.query('select 1.50::numeric as v', [], { shape: { v: 'int8:string' } });
				const res3 = await c.query(`select '42'::text as v`, [], { shape: { v: 'int8:string' } });

				expect(res1.rows).toEqual([{ v: '5' }]);
				expect(res2.rows).toEqual([{ v: '1.50' }]);
				expect(res3.rows).toEqual([{ v: '42' }]);
			});
		});

		describe('shape numeric (exact string)', () => {
			test('an integer or float column gives the database text of the value', async ({ c }) => {
				const res1 = await c.query('select 5::int4 as v', [], { shape: { v: 'numeric' } });
				const res2 = await c.query('select 5000000000::int8 as v', [], { shape: { v: 'numeric' } });
				const res3 = await c.query('select 0.1::float8 as v', [], { shape: { v: 'numeric' } });
				const res4 = await c.query('select 1e21::float8 as v', [], { shape: { v: 'numeric' } });
				const res5 = await c.query(`select 'NaN'::float8 as v`, [], { shape: { v: 'numeric' } });

				expect(res1.rows).toEqual([{ v: '5' }]);
				expect(res2.rows).toEqual([{ v: '5000000000' }]);
				expect(res3.rows).toEqual([{ v: '0.1' }]);
				expect(res4.rows).toEqual([{ v: '1e+21' }]);
				expect(res5.rows).toEqual([{ v: 'NaN' }]);
			});

			test('a text column must hold a number', async ({ c }) => {
				const res1 = await c.query(`select '1.50'::text as v`, [], { shape: { v: 'numeric' } });
				const res2 = await caught(() => c.query(`select 'café'::text as v`, [], { shape: { v: 'numeric' } }));

				expect(res1.rows).toEqual([{ v: '1.50' }]);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
			});

			test('numeric:number accepts the loss, as on a numeric column', async ({ c }) => {
				const res1 = await c.query('select 1.5::float8 as v', [], { shape: { v: 'numeric:number' } });
				const res2 = await c.query('select 7::int4 as v', [], { shape: { v: 'numeric:number' } });
				const res3 = await caught(() =>
					c.query('select 9007199254740993::int8 as v', [], { shape: { v: 'numeric:number' } })
				);

				expect(res1.rows).toEqual([{ v: 1.5 }]);
				expect(res2.rows).toEqual([{ v: 7 }]);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
			});

			test('a column that is not numeric or text throws', async ({ c }) => {
				const res1 = await caught(() => c.query('select true as v', [], { shape: { v: 'numeric' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
			});
		});

		describe('shape bool', () => {
			// For now as Boolean(number). A strict mode that accepts only 0 and 1 is to come as an opt-in.
			test('a numeric column reads as Boolean(number)', async ({ c }) => {
				const res1 = await c.query('select 1::int4 as v', [], { shape: { v: 'bool' } });
				const res2 = await c.query('select 0::int4 as v', [], { shape: { v: 'bool' } });
				const res3 = await c.query('select 2::int8 as v', [], { shape: { v: 'bool' } });
				const res4 = await c.query(`select '-0'::float8 as v`, [], { shape: { v: 'bool' } });
				const res5 = await c.query(`select 'NaN'::float8 as v`, [], { shape: { v: 'bool' } });
				const res6 = await c.query('select 1.0::numeric as v', [], { shape: { v: 'bool' } });

				expect(res1.rows).toEqual([{ v: true }]);
				expect(res2.rows).toEqual([{ v: false }]);
				expect(res3.rows).toEqual([{ v: true }]);
				expect(res4.rows).toEqual([{ v: false }]);
				expect(res5.rows).toEqual([{ v: false }]);
				expect(res6.rows).toEqual([{ v: true }]);
			});

			test('a text column holding t, f, true or false', async ({ c }) => {
				const res1 = await c.query(`select 't'::text as v`, [], { shape: { v: 'bool' } });
				const res2 = await c.query(`select 'f'::text as v`, [], { shape: { v: 'bool' } });
				const res3 = await c.query(`select 'true'::text as v`, [], { shape: { v: 'bool' } });
				const res4 = await c.query(`select 'false'::text as v`, [], { shape: { v: 'bool' } });

				expect(res1.rows).toEqual([{ v: true }]);
				expect(res2.rows).toEqual([{ v: false }]);
				expect(res3.rows).toEqual([{ v: true }]);
				expect(res4.rows).toEqual([{ v: false }]);
			});

			test('any other text, or another type, throws', async ({ c }) => {
				const res1 = await caught(() => c.query(`select 'yes'::text as v`, [], { shape: { v: 'bool' } }));
				const res2 = await caught(() => c.query(`select '2024-02-03'::date as v`, [], { shape: { v: 'bool' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
			});
		});

		describe('shape text', () => {
			test('a column of another type gives the text the database prints', async ({ c }) => {
				const res1 = await c.query('select 5::int4 as v', [], { shape: { v: 'text' } });
				const res2 = await c.query('select 1e21::float8 as v', [], { shape: { v: 'text' } });
				const res3 = await c.query('select 1.50::numeric as v', [], { shape: { v: 'text' } });
				const res4 = await c.query('select true as v', [], { shape: { v: 'text' } });
				const res5 = await c.query(`select '2024-02-03'::date as v`, [], { shape: { v: 'text' } });
				const res6 = await c.query(`select '{"a":1}'::json as v`, [], { shape: { v: 'text' } });
				const res7 = await c.query(`select 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid as v`, [], {
					shape: { v: 'text' },
				});
				const res8 = await c.query(`select 'café'::varchar as v`, [], { shape: { v: 'text' } });

				expect(res1.rows).toEqual([{ v: '5' }]);
				expect(res2.rows).toEqual([{ v: '1e+21' }]);
				expect(res3.rows).toEqual([{ v: '1.50' }]);
				expect(res4.rows).toEqual([{ v: 't' }]);
				expect(res5.rows).toEqual([{ v: '2024-02-03' }]);
				expect(res6.rows).toEqual([{ v: '{"a":1}' }]);
				expect(res7.rows).toEqual([{ v: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' }]);
				expect(res8.rows).toEqual([{ v: 'café' }]);
			});

			test('a bytea column throws: bytes have no text value', async ({ c }) => {
				const res1 = await caught(() => c.query(`select '\\x0102'::bytea as v`, [], { shape: { v: 'text' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
			});
		});

		describe('shape uuid, json and bytea', () => {
			test('uuid: a text column must hold a uuid', async ({ c }) => {
				const res1 = await c.query(`select 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::text as v`, [], {
					shape: { v: 'uuid' },
				});
				const res2 = await caught(() => c.query(`select 'café'::text as v`, [], { shape: { v: 'uuid' } }));
				const res3 = await caught(() => c.query('select 5::int4 as v', [], { shape: { v: 'uuid' } }));

				expect(res1.rows).toEqual([{ v: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' }]);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
			});

			test('json: json, jsonb and text columns are parsed; another type throws', async ({ c }) => {
				const res1 = await c.query(`select '{"a":1}'::jsonb as v`, [], { shape: { v: 'json' } });
				const res2 = await c.query(`select '{"a":1}'::text as v`, [], { shape: { v: 'jsonb' } });
				const res3 = await caught(() => c.query('select 5::int4 as v', [], { shape: { v: 'json' } }));

				expect(res1.rows).toEqual([{ v: { a: 1 } }]);
				expect(res2.rows).toEqual([{ v: { a: 1 } }]);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
			});

			test('bytea: only a bytea column', async ({ c }) => {
				const res1 = await caught(() => c.query(`select 'abc'::text as v`, [], { shape: { v: 'bytea' } }));
				const res2 = await caught(() => c.query('select 5::int4 as v', [], { shape: { v: 'bytea' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
			});
		});

		describe('shape date, timestamp and timestamptz', () => {
			test('read as each other, they give the instant as a Date', async ({ c }) => {
				const res1 = await c.query(`select '2024-02-03 12:34:56.789'::timestamp as v`, [], { shape: { v: 'date' } });
				const res2 = await c.query(`select '2024-02-03 12:34:56.789+00'::timestamptz as v`, [], {
					shape: { v: 'date' },
				});
				const res3 = await c.query(`select '2024-02-03'::date as v`, [], { shape: { v: 'timestamptz' } });
				const res4 = await c.query(`select '2024-02-03 12:34:56.789'::timestamp as v`, [], {
					shape: { v: 'timestamptz' },
				});
				const res5 = await c.query(`select '2024-02-03 12:34:56.789+00'::timestamptz as v`, [], {
					shape: { v: 'timestamp' },
				});

				expect(res1.rows).toEqual([{ v: new Date('2024-02-03T12:34:56.789Z') }]);
				expect(res2.rows).toEqual([{ v: new Date('2024-02-03T12:34:56.789Z') }]);
				expect(res3.rows).toEqual([{ v: new Date('2024-02-03T00:00:00.000Z') }]);
				expect(res4.rows).toEqual([{ v: new Date('2024-02-03T12:34:56.789Z') }]);
				expect(res5.rows).toEqual([{ v: new Date('2024-02-03T12:34:56.789Z') }]);
			});

			test(':ms gives the same instant as a number', async ({ c }) => {
				const res1 = await c.query(`select '2024-02-03'::date as v`, [], { shape: { v: 'timestamptz:ms' } });

				expect(res1.rows).toEqual([{ v: Date.UTC(2024, 1, 3) }]);
			});

			test(':string gives the text the database prints for the real type', async ({ c }) => {
				const res1 = await c.query(`select '2024-02-03'::date as v`, [], { shape: { v: 'timestamptz:string' } });
				const res2 = await c.query(`select '2024-02-03 12:34:56.789'::timestamp as v`, [], {
					shape: { v: 'date:string' },
				});

				expect(res1.rows).toEqual([{ v: '2024-02-03' }]);
				expect(res2.rows).toEqual([{ v: '2024-02-03 12:34:56.789' }]);
			});

			test('a text column is parsed as a date or timestamp', async ({ c }) => {
				const res1 = await c.query(`select '2024-02-03'::text as v`, [], { shape: { v: 'date' } });
				const res2 = await c.query(`select '2024-02-03 12:34:56.789+00'::text as v`, [], {
					shape: { v: 'timestamptz' },
				});
				const res3 = await caught(() => c.query(`select 'café'::text as v`, [], { shape: { v: 'timestamptz' } }));
				const res4 = await caught(() =>
					c.query(`select 'café'::text as v`, [], { shape: { v: 'timestamptz:string' } })
				);

				expect(res1.rows).toEqual([{ v: new Date('2024-02-03T00:00:00.000Z') }]);
				expect(res2.rows).toEqual([{ v: new Date('2024-02-03T12:34:56.789Z') }]);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
				expect(res4).toBeInstanceOf(ShapeMismatchError);
			});

			test('a column with no date in it throws', async ({ c }) => {
				const res1 = await caught(() => c.query('select 5::int4 as v', [], { shape: { v: 'timestamptz' } }));
				const res2 = await caught(() => c.query(`select '12:34:56'::time as v`, [], { shape: { v: 'date' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
			});
		});

		describe('shape time, interval and money', () => {
			test('a text column gives its text; another type throws', async ({ c }) => {
				const res1 = await c.query(`select '12:34:56'::text as v`, [], { shape: { v: 'time' } });
				const res2 = await caught(() => c.query('select 5::int4 as v', [], { shape: { v: 'time' } }));
				const res3 = await caught(() => c.query(`select '1 day'::interval as v`, [], { shape: { v: 'time' } }));

				expect(res1.rows).toEqual([{ v: '12:34:56' }]);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
			});

			// money's text is in the server's locale format, so there is no number to read from it
			test('money is its text, and has no :number target', async ({ c }) => {
				const res1 = await c.query('select 12.5::money as v', [], { shape: { v: 'money' } });
				const res2 = await caught(() =>
					c.query('select 12.5::money as v', [], { shape: { v: 'money:number' as never } })
				);

				expect(res1.rows).toEqual([{ v: '$12.50' }]);
				expect((res2 as Error).message).toContain('money has no :number target');
			});
		});

		describe('string targets of a mismatched type', () => {
			// A text column holding 'café' used to come back as 'cafÃ©' under numeric, uuid and timestamptz:string, and as
			// '7161117873040195584' under int8:string. It is not a value of any of those types.
			test('a text that is not a value of the declared type throws', async ({ c }) => {
				const sql = `select 'café'::text as v`;

				const res1 = await caught(() => c.query(sql, [], { shape: { v: 'int4:string' } }));
				const res2 = await caught(() => c.query(sql, [], { shape: { v: 'int8:string' } }));
				const res3 = await caught(() => c.query(sql, [], { shape: { v: 'numeric' } }));
				const res4 = await caught(() => c.query(sql, [], { shape: { v: 'uuid' } }));
				const res5 = await caught(() => c.query(sql, [], { shape: { v: 'timestamptz:string' } }));

				expect(res1).toBeInstanceOf(ShapeMismatchError);
				expect(res2).toBeInstanceOf(ShapeMismatchError);
				expect(res3).toBeInstanceOf(ShapeMismatchError);
				expect(res4).toBeInstanceOf(ShapeMismatchError);
				expect(res5).toBeInstanceOf(ShapeMismatchError);
			});
		});

		describe('a named statement with a shape, across DDL', () => {
			// The statement cached before the DDL fails with 0A000; the driver prepares it again and settles the shape against
			// the new column types.
			test('still works when its result type changes, and reads the new type', async ({ c }) => {
				await c.query('create temp table compat_ddl (v int4)');
				await c.query('insert into compat_ddl values (5)');
				const sql = 'select v from compat_ddl';

				const res1 = await c.query(sql, [], { name: 'compat_ddl_q', shape: { v: 'int4' } });
				await c.query('alter table compat_ddl alter column v type int8');
				await c.query('update compat_ddl set v = 5000000000');
				const res2 = await c.query(sql, [], { name: 'compat_ddl_q', shape: { v: 'int4' } });
				const res3 = await c.query(sql, [], { name: 'compat_ddl_q', shape: { v: 'int4' } });

				expect(res1.rows).toEqual([{ v: 5 }]);
				expect(res2.rows).toEqual([{ v: 5000000000 }]);
				expect(res3.rows).toEqual([{ v: 5000000000 }]);
			});

			test('still works when only the column length changes', async ({ c }) => {
				await c.query('create temp table compat_len (v varchar(10))');
				await c.query(`insert into compat_len values ('a')`);
				const sql = 'select v from compat_len';

				const res1 = await c.query(sql, [], { name: 'compat_len_q', shape: { v: 'varchar' } });
				await c.query('alter table compat_len alter column v type varchar(20)');
				const res2 = await c.query(sql, [], { name: 'compat_len_q', shape: { v: 'varchar' } });

				expect(res1.rows).toEqual([{ v: 'a' }]);
				expect(res2.rows).toEqual([{ v: 'a' }]);
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6712
		describe('shape width', () => {
			test('a shape with fewer or more columns than the result throws instead of reading the wrong column', async ({ c }) => {
				const res1 = await caught(() => c.query('select 1::int4 as a, 2::int4 as b', [], { shape: { a: 'int4' } }));
				const res2 = await caught(() =>
					c.query('select 1::int4 as a', [], { shape: { a: 'int4', b: 'int4', extra: 'text' } })
				);

				expect(res1).toBeInstanceOf(Error);
				expect((res1 as Error).message).toContain('shape declares 1 column(s) but the statement returned 2 (a, b)');
				expect(res2).toBeInstanceOf(Error);
				expect((res2 as Error).message).toContain('shape declares 3 column(s) but the statement returned 1 (a)');
			});

			test('a shape with as many columns as the result decodes it', async ({ c }) => {
				const res1 = await c.query('select 1::int4 as a, 2::int4 as b', [], { shape: { a: 'int4', b: 'int4' } });

				expect(res1.rows).toEqual([{ a: 1, b: 2 }]);
			});
		});
	});

	suite.describe('query/query-shape', () => {
		// query(sql, params, { shape }) — decode a result with a declared column shape (ShapeSpec object or a
		// Shape() mapper), using the SAME cached jit/interpreted mapper as any query. Runs under both decode
		// variants (DRIZZLE_POSTGRES_VARIANT) so the interpreted and jit shape mappers are validated against real PG.
		const { caught, describe, expect, test } = suite;

		describe('query({ shape }) — declared shape decode', () => {
			test('scalar shape spec: typed decode (int8 BigInt, int8:number, bool, float8)', async ({ c }) => {
				const sql = `select 42::int4 as i, 'hi'::text as t, 9223372036854775807::int8 as big,
	                        100::int8 as n, true as b, 3.5::float8 as f`;
				const r = await c.query(sql, [], {
					shape: { i: 'int4', t: 'text', big: 'int8', n: 'int8:number', b: 'bool', f: 'float8' },
				});
				expect(r.rows[0]).toEqual({ i: 42, t: 'hi', big: 9223372036854775807n, n: 100, b: true, f: 3.5 });
				expect(typeof (r.rows[0] as Record<string, unknown>).big).toBe('bigint'); // int8 -> BigInt
				expect(typeof (r.rows[0] as Record<string, unknown>).n).toBe('number'); // int8:number -> number
			});

			test('a Shape() mapper can be passed as the shape (its $cols are reused)', async ({ c }) => {
				const user = Shape({ id: 'int4', name: 'text' });
				const r = await c.query('select 7 as id, $1::text as name', ['ada'], { shape: user, mode: 'object' });
				expect(r.rows[0]).toEqual({ id: 7, name: 'ada' });
			});

			test('array mode with a shape', async ({ c }) => {
				const r = await c.query('select 1::int4, 2::int4', [], { shape: { a: 'int4', b: 'int4' }, mode: 'array' });
				expect(r.rows[0]).toEqual([1, 2]);
			});

			test('text:latin1 decodes an ASCII column identically to text (fast path)', async ({ c }) => {
				const sql = `select 'ada.lovelace@example.com'::text as email`;
				const utf = await c.query(sql, [], { shape: { email: 'text' }, mode: 'object' });
				const lat = await c.query(sql, [], { shape: { email: 'text:latin1' }, mode: 'object' });
				expect(lat.rows[0]).toEqual({ email: 'ada.lovelace@example.com' });
				expect(lat.rows[0]).toEqual(utf.rows[0]); // same result, latin1 just skips the utf8 scan
			});

			test('shaped json column decodes to a typed object', async ({ c }) => {
				const sql = `select '{"id":1,"name":"x","ok":true}'::json as j`;
				const r = await c.query(sql, [], {
					shape: { j: Json({ id: 'int4', name: 'text', ok: 'bool' }) },
					mode: 'object',
				});
				expect((r.rows[0] as { j: unknown }).j).toEqual({ id: 1, name: 'x', ok: true });
			});

			test('the same shape reused across calls stays correct (cached mapper)', async ({ c }) => {
				const shape = { g: 'int4' } as const;
				for (let i = 1; i <= 3; i++) {
					const r = await c.query('select $1::int4 as g', [i], { shape });
					expect(r.rows[0]).toEqual({ g: i });
				}
			});

			test('unknown type in a shape spec throws a helpful error', async ({ c }) => {
				// 'notatype' is ALSO a compile error now (TypeSpec is a typed union) — that's the point; assert the runtime guard too.
				const e = await caught(() =>
					// @ts-expect-error - not a known PG type alias
					c.query('select 1', [], { shape: { x: 'notatype' } })
				);
				expect((e as Error).message).toMatch(/unknown type "notatype".*in shape/);
			});

			// box is PG's one built-in type whose arrays delimit with ';' (box_out itself writes commas). Declared as
			// text[] it used to split inside every box: ["(3","4)","(1","2);(7",…].
			test('box / box[]: arrays split on box\'s own ";" delimiter', async ({ c }) => {
				const sql = `select '(1,2),(3,4)'::box s, array['(1,2),(3,4)'::box, '(5,6),(7,8)'::box] a,
	                        '{{"(1,1),(0,0)"};{"(2,2),(0,0)"}}'::box[] m, '{}'::box[] z, '{"(1,1),(0,0)";NULL}'::box[] n, null::box[] nul`;
				const r = await c.query(sql, [], {
					shape: { s: 'box', a: 'box[]', m: 'box[]', z: 'box[]', n: 'box[]', nul: 'box[]' },
				});
				expect(r.rows[0]).toEqual({
					s: '(3,4),(1,2)',
					a: ['(3,4),(1,2)', '(7,8),(5,6)'],
					m: [['(1,1),(0,0)'], ['(2,2),(0,0)']],
					z: [],
					n: ['(1,1),(0,0)', null],
					nul: null,
				});
				// without a shape box[] stays the raw literal, like every array type with no element decoder
				expect((await c.query(sql, [], { mode: 'object' })).rows[0]).toMatchObject({ a: '{(3,4),(1,2);(7,8),(5,6)}' });
				// a declared box[] param pins the type; the value is a ';' literal (a JS array is encoded with ',')
				const p = await c.query('select $1 as v', ['{(3,4),(1,2);(7,8),(5,6)}'], {
					paramTypes: ['box[]'],
					shape: { v: 'box[]' },
					mode: 'object',
				});
				expect(p.rows[0]).toEqual({ v: ['(3,4),(1,2)', '(7,8),(5,6)'] });
			});
		});

		describe('temporal targets — :ms / :date', () => {
			const ISO = '2022-11-21T14:29:11.987Z';

			test('top-level timestamptz:ms -> number, :date -> Date (both mappers)', async ({ c }) => {
				const sql = `select '2022-11-21 14:29:11.987+00'::timestamptz as ts`;
				const e = await c.query(sql, [], { shape: { ts: 'timestamptz:ms' }, mode: 'object' });
				expect((e.rows[0] as { ts: number }).ts).toBe(Date.parse(ISO));
				const d = await c.query(sql, [], { shape: { ts: 'timestamptz:date' }, mode: 'object' });
				const dt = (d.rows[0] as { ts: Date }).ts;
				expect(dt).toBeInstanceOf(Date);
				expect(dt.toISOString()).toBe(ISO);
			});

			test('json field :ms re-parses the ISO string to epoch ms (both mappers — interpreted walks after JSON.parse)', async ({ c }) => {
				const sql = `select json_build_object('n', 1, 'ts', '2022-11-21T14:29:11.987+00:00'::timestamptz) as j`;
				const r = await c.query(sql, [], { shape: { j: Json({ n: 'int4', ts: 'timestamptz:ms' }) }, mode: 'object' });
				expect((r.rows[0] as { j: { ts: unknown } }).j.ts).toBe(Date.parse(ISO)); // jit scanner OR interpreted post-parse walk
			});

			test('json array over row_to_json(s.*): :ms fields become numbers (both mappers)', async ({ c }) => {
				const sql = `select coalesce(json_agg(row_to_json(t)), '[]') as rows from (
	      select 1::int4 as id, '2022-11-21T14:29:11.987+00:00'::timestamptz as ts) t`;
				const r = await c.query(sql, [], {
					shape: { rows: JsonArray({ id: 'int4', ts: 'timestamptz:ms' }) },
					mode: 'object',
				});
				expect((r.rows[0] as { rows: Array<{ ts: unknown }> }).rows[0]!.ts).toBe(Date.parse(ISO));
			});

			test('regression: two json shapes on one connection do not collide in the mapper cache', async ({ c }) => {
				const sql = `select json_build_object('ts', '2022-11-21T14:29:11.987+00:00'::timestamptz) as j`;
				const asStr = await c.query(sql, [], { shape: { j: Json({ ts: 'timestamptz:string' }) }, mode: 'object' });
				const asEpoch = await c.query(sql, [], { shape: { j: Json({ ts: 'timestamptz:ms' }) }, mode: 'object' });
				expect(typeof (asStr.rows[0] as { j: { ts: unknown } }).j.ts).toBe('string'); // :string shape -> ISO string, not reused below
				expect((asEpoch.rows[0] as { j: { ts: unknown } }).j.ts).toBe(Date.parse(ISO)); // :ms shape -> number, in both mappers
			});
		});

		describe('{ debug: true } surfaces the decode plan', () => {
			test('reports mode, jit/interpreted (+ source), and per-column text/binary format', async ({ c }) => {
				const r = await c.query('select 1::int8 as big, now() as ts, 42::int4 as i, 2.5::float4 as f', [], {
					shape: { big: 'int8', ts: 'timestamptz:ms', i: 'int4', f: 'float4:precise' },
					mode: 'object',
					debug: true,
				});
				const d = r.debug!;
				expect(d.mode).toBe('object');
				expect(['jit', 'interpreted']).toContain(d.decode);
				if (d.decode === 'jit') expect(typeof d.mapperSource).toBe('string'); // the generated per-shape function
				else expect(d.mapperSource).toBeUndefined();
				const byName = Object.fromEntries(d.columns.map((x) => [x.name, x]));
				expect(byName.big).toMatchObject({ oid: 20, format: 'binary' }); // int8 -> binary
				expect(byName.ts).toMatchObject({ oid: 1184, format: 'binary', js: 'ms' }); // timestamptz:ms -> binary
				expect(byName.i!.format).toBe('binary'); // int4 -> binary
				expect(byName.f).toMatchObject({ oid: 700, format: 'binary', js: 'precise' }); // float4:precise -> binary
			});

			test('no debug option -> no .debug', async ({ c }) => {
				expect((await c.query('select 1')).debug).toBeUndefined();
			});
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/6712
		// A shape is positional: one whose column count isn't the result's would read the wrong columns (or past the row), so
		// every driver throws the same error, before decoding anything
		describe('a shape whose column count is not the result’s throws', () => {
			const wider = (n: number) => new RegExp(`shape declares ${n} column\\(s\\) but the statement returned 2\\b`);
			const SQL = `select 1::int4 as a, 'x'::text as b`;

			for (const extra of ['int4', 'text', 'timestamptz'] as const) {
				test(`a shape with an extra ${extra} column`, async ({ c }) => {
					const e = await suite.caught(() => c.query(SQL, [], { shape: { a: 'int4', b: 'text', c: extra } }));
					expect((e as Error).message).toMatch(wider(3));
					// nothing left over on the connection
					expect((await c.query(SQL, [], { shape: { a: 'int4', b: 'text' } })).rows).toEqual([{ a: 1, b: 'x' }]);
				});
			}

			test('a shape with fewer columns than the result', async ({ c }) => {
				const e = await suite.caught(() => c.query(SQL, [], { shape: { a: 'int4' } }));
				expect((e as Error).message).toMatch(wider(1));
				const three = await suite.caught(() =>
					c.query(`select 1::int4 as a, 2::int4 as b, 3::int4 as c`, [], { shape: { a: 'int4', b: 'int4' } })
				);
				expect((three as Error).message).toMatch(/shape declares 2 column\(s\) but the statement returned 3\b/);
			});

			test('in both modes, with params, a Shape() mapper and an unknown column', async ({ c }) => {
				const sql = `select $1::int4 as a, 'x'::text as b`;
				const shape = { a: 'int4', b: 'text', c: 'int4' } as const;
				for (
					const run of [
						() => c.query(sql, [1], { shape, mode: 'object' }),
						() => c.query(sql, [1], { shape, mode: 'array' }),
					]
				) expect(((await suite.caught(run)) as Error).message).toMatch(wider(3));
				const mapper = await suite.caught(() => c.query(SQL, [], { shape: Shape({ a: 'int4' }) }));
				expect((mapper as Error).message).toMatch(wider(1));
				const unknown = await suite.caught(() =>
					c.query(SQL, [], { shape: { a: 'unknown', b: 'unknown', c: 'unknown' } })
				);
				expect((unknown as Error).message).toMatch(wider(3));
			});

			test('a named statement throws on its first run and on reuse, and its right shape still works', async ({ c }) => {
				const name = `shape_width_${Math.random().toString(36).slice(2, 8)}`;
				for (let i = 0; i < 2; i++) {
					const e = await suite.caught(() => c.query(SQL, [], { name, shape: { a: 'int4', b: 'text', c: 'int4' } }));
					expect((e as Error).message).toMatch(wider(3));
				}
				expect((await c.query(SQL, [], { name, shape: { a: 'int4', b: 'text' } })).rows).toEqual([{ a: 1, b: 'x' }]);
				const e = await suite.caught(() => c.query(SQL, [], { name, shape: { a: 'int4' } }));
				expect((e as Error).message).toMatch(wider(1));
			});

			// No result columns: a statement without a row description (NoData) and a select of zero columns
			for (const [what, sql] of [['DO block', 'do $$ begin end $$'], ['zero-column select', 'select']] as const) {
				test(`a ${what}, which returns no columns, fits no shape`, async ({ c }) => {
					const none = /shape declares 1 column\(s\) but the statement returned 0\b/;
					expect(((await suite.caught(() => c.query(sql, [], { shape: { a: 'int4' } }))) as Error).message).toMatch(
						none,
					);
					const name = `shape_none_${Math.random().toString(36).slice(2, 8)}`;
					for (let i = 0; i < 2; i++) { // first run, then reuse of the named statement
						const e = await suite.caught(() => c.query(sql, [], { name, shape: { a: 'int4' } }));
						expect((e as Error).message).toMatch(none);
					}
					expect((await c.query(sql)).rows).toEqual(what === 'DO block' ? [] : [[]]);
				});
			}
		});

		// Type-level checks (no runtime): the shape value union autocompletes + rejects typos.
		{
			const ok: ShapeSpec = {
				a: 'int4',
				b: 'bigint:number',
				c: 'timestamptz:ms',
				d: 'text:latin1',
				e: 'timestamptz:string',
				g: 'float4:precise',
				h: 'float4:pretty',
				f: Json({ n: 'int8:number', ts: 'timestamptz:date' }),
			};
			void ok;
			// @ts-expect-error - 'bignt' is not a PG type alias
			const bad1: ShapeSpec = { a: 'bignt' };
			// @ts-expect-error - ':temporal' is not a valid JS target
			const bad2: ShapeSpec = { a: 'date:temporal' };
			// @ts-expect-error - timestamptz has no :number target (use :ms for epoch ms)
			const bad3: ShapeSpec = { a: 'timestamptz:number' };
			// @ts-expect-error - timestamptz has no :latin1 target
			const bad4: ShapeSpec = { a: 'timestamptz:latin1' };
			// @ts-expect-error - :precise is float4-only, not a float8 target
			const bad5: ShapeSpec = { a: 'float8:precise' };
			void bad1;
			void bad2;
			void bad3;
			void bad4;
			void bad5;
		}
	});

	suite.describe('query/registry', () => {
		// defineType(): the user-extensible type registry. Name-keyed markers usable as shape columns,
		// array elements, and Collect fields; bare = raw text; loud errors for unknown targets and
		// unsupported placements. Dual-variant (jit + interpreted) like every decode-path suite.
		// a toy PG-ish type: 'complex' rendered as 'a+bi'
		const { TEST_TIMEOUT, caught, describe, expect, test, withConn } = suite;
		const complex = defineType('complex', {
			ascii: true,
			targets: {
				obj: (s) => {
					const i = s.indexOf('+');
					return { re: Number(s.slice(0, i)), im: Number(s.slice(i + 1, -1)) };
				},
			},
			rawTargets: { len: (b, o, l) => l }, // zero-copy tier: cell byte length
		});

		describe('defineType registry', () => {
			test('scalar targets, bare raw text, rawTargets, arrays, Collect composition', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select '1.5+2i'::text v, '1.5+2i'::text raw, '1.5+2i'::text len,
	                '{"1+2i","3+4i"}'::text arr, '{"1+2i"}'::text arrraw, 7::int4 id`,
						[],
						{
							shape: {
								v: complex('obj'),
								raw: complex(),
								len: complex('len'),
								arr: complex.array('obj'),
								arrraw: complex.array(),
								grp: Collect({ id: 'int4' }),
							},
						},
					);
					const row = r.rows[0] as Record<string, unknown>;
					expect(row.v).toEqual({ re: 1.5, im: 2 });
					expect(row.raw).toBe('1.5+2i'); // bare = raw text
					expect(row.len).toBe(6); // rawTargets got (b, o, l)
					expect(row.arr).toEqual([{ re: 1, im: 2 }, { re: 3, im: 4 }]);
					expect(row.arrraw).toEqual(['1+2i']); // bare elements = raw text
					expect(row.grp).toEqual({ id: 7 });
				});
			}, TEST_TIMEOUT);

			test('@drizzle-team/postgres/geometry is a registry customer: same machinery end to end', async () => {
				await withConn(async (c) => {
					const PT = '0101000020E6100000000000000000F03F0000000000000040'; // SRID=4326 POINT(1 2)
					const LINE = '010200000002000000' + '0000000000000000'.repeat(2) + '000000000000F03F'.repeat(2); // LINESTRING(0 0,1 1)
					const r = await c.query(
						`select '${PT}'::text g, '${PT}'::text gxy, '${PT}'::text gt, '{"${PT}"}'::text gs`,
						[],
						{
							shape: { g: geometry('geojson'), gxy: geometry('xy'), gt: geometry('tuple'), gs: geometry.array('xy') },
						},
					);
					const row = r.rows[0] as Record<string, unknown>;
					expect(row.g).toEqual({ type: 'Point', coordinates: [1, 2], srid: 4326 });
					expect(row.gxy).toEqual({ x: 1, y: 2 });
					expect(row.gt).toEqual([1, 2]);
					expect(row.gs).toEqual([{ x: 1, y: 2 }]);
					// the declared-Point contract is LOUD: a LineString under :xy rejects, connection survives
					const e = await caught(() => c.query(`select '${LINE}'::text g`, [], { shape: { g: geometry('xy') } }));
					expect(String((e as Error).message)).toMatch(/expect a Point geometry, got LineString/);
					expect((await c.query('select 1', [])).rowCount).toBe(1);
				});
			}, TEST_TIMEOUT);

			// the type is created on one connection and read on a second one: a PGlite has one session
			test('a declared type wins over a config.types override of its real OID', async () => {
				const mood = defineType('mood', { ascii: true, targets: { upper: (s) => s.toUpperCase() } });
				await withConn(async (c) => {
					await c.query('drop type if exists postgres_test_mood');
					await c.query(`create type postgres_test_mood as enum ('happy')`);
					try {
						const oids = await c.query(
							`select 'postgres_test_mood'::regtype::oid::int4 s, 'postgres_test_mood[]'::regtype::oid::int4 a`,
						);
						const [scalar, array] = oids.rows[0] as number[];
						const override = () => 'override';
						await withConn(async (o) => {
							const r = await o.query(`select 'happy'::postgres_test_mood m, '{happy}'::postgres_test_mood[] ms`, [], {
								shape: { m: mood('upper'), ms: mood.array('upper') },
							});
							expect(r.rows).toEqual([{ m: 'HAPPY', ms: ['HAPPY'] }]);
						}, { types: { [scalar!]: override, [array!]: override } });
					} finally {
						await c.query('drop type postgres_test_mood');
					}
				});
			}, TEST_TIMEOUT);

			// An array element reaches a raw target as bytes of its own text, in the def's encoding; `delim` is the
			// type's array separator (PG's typdelim: `;` for box), and only a single character can be one
			test('array elements: rawTargets get the element bytes; delim splits the literal', async () => {
				const word = defineType('word', { rawTargets: { bytes: (b, o, l) => [...b.subarray(o, o + l)] } });
				const semi = defineType('semi', { delim: ';', targets: { n: (t) => Number(t) } });
				await withConn(async (c) => {
					const r = await c.query(
						`select '{"1+2i","10+20i"}'::text lens, '{é,ab}'::text bytes, '{1;2;3}'::text semis`,
						[],
						{ shape: { lens: complex.array('len'), bytes: word.array('bytes'), semis: semi.array('n') } },
					);
					expect(r.rows).toEqual([{ lens: [4, 6], bytes: [[0xc3, 0xa9], [0x61, 0x62]], semis: [1, 2, 3] }]);
				});
				for (const delim of ['', ';;']) {
					expect(() => defineType('bad', { delim })).toThrow(
						`type "bad" delim must be a single character, got ${JSON.stringify(delim)}`,
					);
				}
			}, TEST_TIMEOUT);

			test('loud errors: unknown target at marker creation; markers inside Json() rejected', async () => {
				expect(() => complex('nope' as never)).toThrow(/has no target "nope"/);
				await withConn(async (c) => {
					const e = await caught(() =>
						c.query('select 1 as d', [], { shape: { d: Json({ x: complex('obj') as never }) } })
					);
					expect(String((e as Error).message)).toMatch(/aren't supported inside a json shape/);
				});
			}, TEST_TIMEOUT);
		});
	});

	suite.describe('query/regression', () => {
		// Regression tests pinning the bug fixes found during test planning.
		// Requires a running cluster: `bun run test:setup`.
		const { caught, describe, expect, lacks, TARGET, test, testConnect, testPool } = suite;

		describe('settlement / liveness invariants', () => {
			test('a decoder throw rejects the query instead of crashing, and the connection recovers', async () => {
				const c = await testConnect({
					types: {
						23: () => {
							throw new Error('boom decode');
						},
					},
				}); // int4 decoder throws
				const err = await caught(() => c.query('select 1::int4 as x'));
				expect((err as Error).message).toMatch(/boom decode/);
				const ok = await c.query('select 2::text as y'); // connection still usable
				expect((ok.rows[0] as unknown[])[0]).toBe('2');
				await c.end();
			});

			test('end() settles an in-flight query (no hung promise)', async () => {
				const c = await testConnect();
				const inflight = caught(() => c.execute('select pg_sleep(5)'));
				await c.end();
				expect(await inflight).toBeInstanceOf(Error);
			});
		});

		describe('security', () => {
			test('object mode cannot be prototype-polluted by a __proto__ column', async () => {
				const c = await testConnect();
				const r = await c.query(`select '{"polluted":true}'::jsonb as "__proto__"`, [], { mode: 'object' });
				const row = r.rows[0] as Record<string, unknown>;
				expect((row as { __proto__?: unknown }).__proto__).toEqual({ polluted: true } as unknown); // own key, not the prototype
				expect(({} as Record<string, unknown>).polluted).toBeUndefined(); // global Object prototype untouched
				await c.end();
			});

			test('password is not enumerable on the connection config', async () => {
				const c = await testConnect();
				expect(Object.keys(c.cfg)).not.toContain('password'); // not enumerable
				expect(JSON.stringify(c.cfg)).not.toContain('password'); // no "password" key in serialized form
				expect(c.cfg.password).toBe(TARGET.password); // still readable directly
				await c.end();
			});
		});

		describe('pool', () => {
			test('double release is a no-op (no idle inflation / corruption)', async () => {
				const pool = testPool({ max: 2 });
				const { client, release } = await pool.connect();
				void client;
				release();
				release(); // double
				expect(pool.idleCount).toBe(1);
				const r = await pool.query('select 1');
				expect((r.rows[0] as unknown as unknown[])[0]).toBe(1);
				await pool.end();
			});

			test('end() rejects queued waiters (no hung acquire)', async () => {
				const pool = testPool({ max: 1 });
				const held = await pool.acquire(); // holds the only slot
				void held;
				const waiter = caught(() => pool.acquire()); // queued
				await pool.end();
				expect(await waiter).toBeInstanceOf(Error);
			});

			test('open transaction is rolled back before a connection is reused', async () => {
				const pool = testPool({ max: 1 });
				const h1 = await pool.connect();
				await h1.client.query('begin');
				await h1.client.query('create temp table rb_probe(i int)');
				expect(h1.client.inTransaction).toBe(true);
				h1.release(); // in-tx -> ROLLBACK on release

				const h2 = await pool.connect(); // same physical connection (max=1)
				expect(h2.client.inTransaction).toBe(false);
				const err = await caught(() => h2.client.query('select * from rb_probe')); // creation was rolled back
				expect((err as PgError).code).toBe('42P01');
				h2.release();
				await pool.end();
			});
		});

		describe('out-of-scope COPY does not hang', () => {
			test(
				'COPY TO STDOUT rejects loudly (use copyTo); COPY FROM STDIN rejects (CopyFail); neither hangs',
				async () => {
					const c = await testConnect();
					const to = await caught(() => c.query('copy (select 1) to stdout'));
					// was: resolved while silently discarding the payload. Without a COPY sub-protocol: the service's refusal
					expect((to as Error).message).toMatch(lacks('copy') ? /./ : /use copyTo\(\)/);
					await c.query('create temp table cpy(i int)');
					const err = await caught(() => c.query('copy cpy from stdin'));
					expect(err).toBeInstanceOf(PgError);
					await c.end();
				},
				10000,
			);
		});
	});

	suite.describe('query/results', () => {
		// Domain: "results" — Result Modes & Metadata.
		// Pins the QueryResult shape `{ rows, columns, rowCount, command }` across the
		// four row modes (array/object/buffer/raw), plus command-tag / rowCount /
		// column-metadata semantics. Grounded in src/connection.ts makeRow()/handle().
		// Requires a running cluster: `bun run test:setup`. public.t is READ-ONLY;
		// all writes/DDL go through CONNECTION-SCOPED TEMP tables.
		// Shared read-only connection for the SELECT-only groups.
		const { afterAll, beforeAll, describe, expect, test, testConnect, withConn } = suite;
		let c: Connection;
		beforeAll(async () => {
			c = await testConnect();
		});
		afterAll(async () => {
			await c?.end();
		});

		const arr = (r: { rows: unknown[] }, i = 0) => r.rows[i] as unknown[];
		const obj = (r: { rows: unknown[] }, i = 0) => r.rows[i] as Record<string, unknown>;

		describe('array mode (default) row shape', () => {
			test('select 1 a, 2 b -> positional array [1,2], length == columns.length', async () => {
				const r = await c.query('select 1 a, 2 b');
				expect(arr(r)).toEqual([1, 2]);
				expect(arr(r).length).toBe(r.columns.length);
				expect(Object.getPrototypeOf(r.rows[0])).toBe(Array.prototype);
				expect(r.columns).toEqual(['a', 'b']);
			});

			test('preserves SELECT-list order (no name sorting)', async () => {
				const r = await c.query('select 3 c, 1 a, 2 b');
				expect(arr(r)).toEqual([3, 1, 2]);
				expect(r.columns).toEqual(['c', 'a', 'b']);
			});

			test('duplicate column names preserve BOTH values', async () => {
				const r = await c.query('select 1 as x, 2 as x');
				expect(arr(r)).toEqual([1, 2]);
				expect(r.columns).toEqual(['x', 'x']);
			});

			test('LEFT JOIN same-named columns: NULL from unmatched side does not overwrite the other', async () => {
				const r = await c.query('select l.v, r.v from (values (1)) l(v) left join (values (2)) r(v) on false');
				expect(arr(r)).toEqual([1, null]); // independent positions
				expect(r.columns).toEqual(['v', 'v']);
			});
		});

		describe('object mode row shape & duplicate-column collapse', () => {
			test('plain record with all distinct keys (Object.prototype-backed, like pg/postgres.js)', async () => {
				const r = await c.query('select 1 as a, 2 as b', [], { mode: 'object' });
				const row = obj(r);
				// rows are plain {} (V8 keeps these in fast hidden-class mode; null-proto demotes to dictionary).
				expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
				expect(JSON.stringify(row)).toBe('{"a":1,"b":2}');
			});

			test('a column named __proto__ is set as an OWN property, never a prototype mutation', async () => {
				const r = await c.query(`select 1 as a, 'x' as "__proto__"`, [], { mode: 'object' });
				const row = obj(r) as Record<string, unknown>;
				expect(Object.getPrototypeOf(row)).toBe(Object.prototype); // not polluted
				expect(Object.prototype.hasOwnProperty.call(row, '__proto__')).toBe(true);
				expect(row.a).toBe(1);
			});

			test('duplicate names collapse rightmost-wins: select 1 as x, 2 as x -> {x:2}', async () => {
				const r = await c.query('select 1 as x, 2 as x', [], { mode: 'object' });
				expect(obj(r)).toEqual({ x: 2 });
			});

			test('rightmost-wins is position-based, not value-based', async () => {
				const r1 = await c.query('select 1 as x, null as x', [], { mode: 'object' });
				expect(obj(r1)).toEqual({ x: null }); // rightmost wins even when null
				const r2 = await c.query('select null as x, 2 as x', [], { mode: 'object' });
				expect(obj(r2)).toEqual({ x: 2 });
			});

			test('columns still lists all collapsed names', async () => {
				const r = await c.query('select 1 x, 2 x, 3 x', [], { mode: 'object' });
				expect(r.columns.length).toBe(3);
				expect(Object.keys(obj(r))).toEqual(['x']);
			});

			test('quoted mixed-case identifier preserved exactly as the key', async () => {
				const r = await c.query('select now() as "theTime"', [], { mode: 'object' });
				expect('theTime' in obj(r)).toBe(true);
			});

			test('unquoted identifier folded to lowercase by server; driver does not re-case', async () => {
				const q = await c.query('select 1 as "FirstName"', [], { mode: 'object' });
				const u = await c.query('select 1 as FirstName', [], { mode: 'object' });
				expect(Object.keys(obj(q))).toEqual(['FirstName']);
				expect(Object.keys(obj(u))).toEqual(['firstname']);
			});

			test('special-char column name (apostrophe) becomes a key without crashing', async () => {
				const r = await c.query(`select 1 as "it's a col"`, [], { mode: 'object' });
				expect("it's a col" in obj(r)).toBe(true);
			});

			test('unaliased expression keys: ?column? and count', async () => {
				const a = await c.query('select 1', [], { mode: 'object' });
				expect('?column?' in obj(a)).toBe(true);
				const b = await c.query('select count(*) from t', [], { mode: 'object' });
				expect('count' in obj(b)).toBe(true);
			});
		});

		describe('buffer mode row shape', () => {
			test('each cell is a Buffer of the raw text bytes (undecoded)', async () => {
				const r = await c.query(`select 'alice'::text, 42::int4`, [], { mode: 'buffer' });
				const row = r.rows[0] as (Buffer | null)[];
				expect(Buffer.isBuffer(row[0])).toBe(true);
				expect((row[0] as Buffer).toString()).toBe('alice');
				expect((row[1] as Buffer).toString()).toBe('42'); // ASCII digits, not a number
			});

			test('int8 cell is the ASCII digits of the bigint, not numeric', async () => {
				const r = await c.query(`select 9007199254740993::int8`, [], { mode: 'buffer' });
				const row = r.rows[0] as (Buffer | null)[];
				expect((row[0] as Buffer).toString()).toBe('9007199254740993');
			});

			test('row length == columns.length; each entry is Buffer or null', async () => {
				const r = await c.query(`select 'a'::text, null::int4, 'b'::text`, [], { mode: 'buffer' });
				const row = r.rows[0] as (Buffer | null)[];
				expect(row.length).toBe(r.columns.length);
				for (const cell of row) expect(Buffer.isBuffer(cell) || cell === null).toBe(true);
			});

			test('buffer cells are copies (mutating one does not corrupt later reads)', async () => {
				const r = await c.query(`select 'abc'::text`, [], { mode: 'buffer' });
				const cell = (r.rows[0] as (Buffer | null)[])[0] as Buffer;
				cell.fill(0x58); // mutate the returned copy
				const r2 = await c.query(`select 'abc'::text`, [], { mode: 'buffer' });
				expect(((r2.rows[0] as (Buffer | null)[])[0] as Buffer).toString()).toBe('abc');
			});
		});

		describe('raw mode row shape (whole-DataRow bytes)', () => {
			// Parse a raw DataRow body: u16 column count, then per-cell i32 length (-1 = NULL) + bytes.
			function parseRawBody(body: Buffer): { count: number; lengths: number[] } {
				const count = body.readUInt16BE(0);
				let off = 2;
				const lengths: number[] = [];
				for (let i = 0; i < count; i++) {
					const len = body.readInt32BE(off);
					off += 4;
					lengths.push(len);
					if (len > 0) off += len;
				}
				return { count, lengths };
			}

			test('one Buffer per row equal to the full DataRow body, not a per-cell array', async () => {
				const r = await c.query('select 1, 2', [], { mode: 'raw' });
				const body = r.rows[0] as Buffer;
				expect(Buffer.isBuffer(body)).toBe(true);
				const { count, lengths } = parseRawBody(body);
				expect(count).toBe(2);
				expect(lengths).toEqual([1, 1]); // '1' and '2' each one byte
				// full body (header + length prefixes + cells) is larger than the 2 payload bytes
				expect(body.length).toBeGreaterThan(2);
			});

			test('raw-mode row buffer is independent per row (copy, no aliasing)', async () => {
				const rows: Buffer[] = [];
				for await (const row of c.stream<Buffer>(`select g from generate_series(1,2) g`, [], { mode: 'raw' })) {
					rows.push(row);
				}
				expect(rows.length).toBe(2);
				expect(rows[0]).not.toBe(rows[1]);
				const before = Buffer.from(rows[1] as Buffer);
				(rows[0] as Buffer).fill(0);
				expect(Buffer.compare(rows[1] as Buffer, before)).toBe(0); // second row untouched
			});

			test('NULL cell encodes the -1 length sentinel in the row body', async () => {
				const r = await c.query('select null::int4, 1::int4', [], { mode: 'raw' });
				const { count, lengths } = parseRawBody(r.rows[0] as Buffer);
				expect(count).toBe(2);
				expect(lengths[0]).toBe(-1); // NULL sentinel
				expect(lengths[1]).toBe(1);
			});
		});

		describe('NULL cells across every mode', () => {
			test('all-NULL typed row in array / object / buffer modes', async () => {
				const a = await c.query('select null::int4, null::text, null::jsonb');
				expect(arr(a)).toEqual([null, null, null]);
				const o = await c.query('select null::int4 a, null::text b, null::jsonb d', [], { mode: 'object' });
				expect(obj(o)).toEqual({ a: null, b: null, d: null });
				const b = await c.query('select null::int4, null::text, null::jsonb', [], { mode: 'buffer' });
				expect(b.rows[0]).toEqual([null, null, null]);
			});

			test('mixed NULL/non-NULL decode independently per mode', async () => {
				const a = await c.query(`select 1::int4, null::int4, 'x'::text`);
				expect(arr(a)).toEqual([1, null, 'x']);
				const o = await c.query(`select 1::int4 a, null::int4 b, 'x'::text d`, [], { mode: 'object' });
				expect(obj(o)).toEqual({ a: 1, b: null, d: 'x' });
				const buf = await c.query(`select 1::int4, null::int4, 'x'::text`, [], { mode: 'buffer' });
				const row = buf.rows[0] as (Buffer | null)[];
				expect(Buffer.isBuffer(row[0])).toBe(true);
				expect(row[1]).toBeNull();
				expect(Buffer.isBuffer(row[2])).toBe(true);
			});

			test('an entirely-NULL row is still a real row (rowCount counts it)', async () => {
				const r = await c.query('select null, null');
				expect(r.rowCount).toBe(1);
				expect(r.rows.length).toBe(1);
				expect(arr(r)).toEqual([null, null]);
			});
		});

		describe('columns metadata', () => {
			test('columns is ALWAYS an array — [] for NoData (INSERT without RETURNING)', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table cm_ins(i int)');
					const r = await conn.query('insert into cm_ins values (1)');
					expect(Array.isArray(r.columns)).toBe(true);
					expect(r.columns).toEqual([]);
				});
			});

			test('columns order matches SELECT-list incl. numeric/quoted names', async () => {
				const r = await c.query('select 1 as "2", 2 as "1"');
				expect(r.columns).toEqual(['2', '1']);
			});

			test('composite/record select yields ONE column named "row"; plain select yields two', async () => {
				const comp = await c.query('select (id, name) from t limit 1');
				expect(comp.columns).toEqual(['row']);
				const flat = await c.query('select id, name from t limit 1');
				expect(flat.columns).toEqual(['id', 'name']);
			});

			test('named-prepared reuse serves cached fields and keeps columns correct', async () => {
				await withConn(async (conn) => {
					const sql = 'select 7 as seven, 8 as eight';
					const r1 = await conn.query(sql, [], { name: 'cm_named' });
					const r2 = await conn.query(sql, [], { name: 'cm_named' }); // served from this.prepared cache
					expect(r1.columns).toEqual(['seven', 'eight']);
					expect(r2.columns).toEqual(['seven', 'eight']);
					expect(r2.rows[0]).toEqual(r1.rows[0]);
				});
			});

			test.todo('rich field descriptors (dataTypeID/tableID/format) — not yet exposed; only column names', () => {});
		});

		describe('empty result set (0 rows keeps columns)', () => {
			test('select ... where false resolves with rows:[], SELECT, rowCount:0, columns present', async () => {
				const r = await c.query('select id, name from t where false');
				expect(r.rows).toEqual([]);
				expect(r.command).toBe('SELECT');
				expect(r.rowCount).toBe(0);
				expect(r.columns).toEqual(['id', 'name']);
			});

			test('select * from an empty table returns rows:[] with full column list', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table empty_t(a int, b text)');
					const r = await conn.query('select * from empty_t');
					expect(r.rows).toEqual([]);
					expect(r.columns).toEqual(['a', 'b']);
					expect(r.rowCount).toBe(0);
				});
			});

			test('select * from a view returns the view DATA rows, not an empty array', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp view t_view as select id, name from t');
					const r = await conn.query('select * from t_view');
					expect(r.rows.length).toBe(3);
					expect(r.columns).toEqual(['id', 'name']);
				});
			});

			test('zero-row result never fabricates a row of nulls', async () => {
				const r = await c.query('select 1 where false');
				expect(r.rows.length).toBe(0);
				expect(Array.isArray(r.rows)).toBe(true);
			});
		});

		describe('command tag & rowCount semantics', () => {
			test('SELECT: rowCount === rows.length for a 3-row select', async () => {
				const r = await c.query('select * from t');
				expect(r.command).toBe('SELECT');
				expect(r.rowCount).toBe(r.rows.length);
				expect(r.rowCount).toBe(3);
			});

			test('INSERT without RETURNING: INSERT / rows:[] / columns:[] / rowCount:1', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table ct_ins(i int)');
					const r = await conn.query('insert into ct_ins values (1)');
					expect(r.command).toBe('INSERT');
					expect(r.rows).toEqual([]);
					expect(r.columns).toEqual([]);
					expect(r.rowCount).toBe(1);
				});
			});

			test('UPDATE / DELETE affecting N (and 0) rows report rowCount precisely', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table ct_ud(i int)');
					await conn.query('insert into ct_ud select generate_series(1,3)');
					const upd = await conn.query('update ct_ud set i = i + 10 where i <= 2');
					expect(upd.command).toBe('UPDATE');
					expect(upd.rowCount).toBe(2);
					const noop = await conn.query('update ct_ud set i = 0 where i = 999');
					expect(noop.command).toBe('UPDATE');
					expect(noop.rowCount).toBe(0);
					const del = await conn.query('delete from ct_ud where i > 5');
					expect(del.command).toBe('DELETE');
					expect(del.rowCount).toBe(2);
					const delNone = await conn.query('delete from ct_ud where i = 999');
					expect(delNone.rowCount).toBe(0);
				});
			});

			test('DDL create table: CREATE / rows:[] / columns:[] / rowCount:null', async () => {
				await withConn(async (conn) => {
					const r = await conn.query('create temp table ct_ddl(i int)');
					expect(r.command).toBe('CREATE');
					expect(r.rows).toEqual([]);
					expect(r.columns).toEqual([]);
					expect(r.rowCount).toBeNull();
				});
			});

			test('anonymous DO block: DO / rows:[] / rowCount:null', async () => {
				const r = await c.query('do $$ begin perform 1; end $$');
				expect(r.command).toBe('DO');
				expect(r.rows).toEqual([]);
				expect(r.rowCount).toBeNull();
			});

			test('begin / commit transaction control: BEGIN / COMMIT, rowCount null', async () => {
				await withConn(async (conn) => {
					const b = await conn.query('begin');
					expect(b.command).toBe('BEGIN');
					expect(b.rowCount).toBeNull();
					const cm = await conn.query('commit');
					expect(cm.command).toBe('COMMIT');
					expect(cm.rowCount).toBeNull();
				});
			});

			test('rowCount is always a number or null, never NaN/undefined', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table ct_rc(i int)');
					const ins = await conn.query('insert into ct_rc select generate_series(1,5)');
					expect(ins.rowCount).toBe(5);
					const del = await conn.query('delete from ct_rc');
					expect(del.rowCount).toBe(5);
					const sel0 = await conn.query('select * from ct_rc');
					expect(sel0.rowCount).toBe(0);
					const create = await conn.query('create temp table ct_rc2(i int)');
					expect(create.rowCount).toBeNull();
					for (const v of [ins.rowCount, del.rowCount, sel0.rowCount, create.rowCount]) {
						expect(typeof v === 'number' || v === null).toBe(true);
						expect(Number.isNaN(v as number)).toBe(false);
					}
				});
			});

			test('multi-word tags take only the first token (CREATE/ALTER/DROP)', async () => {
				await withConn(async (conn) => {
					const cr = await conn.query('create temp table ct_mw(i int)');
					expect(cr.command).toBe('CREATE');
					const al = await conn.query('alter table ct_mw add column j int');
					expect(al.command).toBe('ALTER');
					expect(al.rowCount).toBeNull();
					const dr = await conn.query('drop table ct_mw');
					expect(dr.command).toBe('DROP');
					expect(dr.rowCount).toBeNull();
				});
			});

			test.todo('MERGE command tag (PG15+) — cluster is PG14, gated out', () => {});
		});

		describe('RETURNING and affected-row data', () => {
			test('insert ... returning id (serial) surfaces the generated id', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table ins(id serial primary key, v text)');
					const r = await conn.query(`insert into ins (v) values ('a') returning id`);
					expect(r.command).toBe('INSERT');
					expect(r.rowCount).toBe(1);
					expect(r.columns).toContain('id');
					expect((arr(r))[0]).toBe(1);
				});
			});

			test('delete ... where id in ($1,$2) returning * returns ALL matched rows', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table del_t(id int primary key, v text)');
					await conn.query(`insert into del_t values (1,'a'),(2,'b'),(3,'c')`);
					const r = await conn.query('delete from del_t where id in ($1,$2) returning *', [1, 2]);
					expect(r.rows.length).toBe(2);
					expect(r.rowCount).toBe(2);
					expect(r.command).toBe('DELETE');
				});
			});

			test('insert ... select ... returning * returns each inserted row; rowCount == rows.length', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table is_t(id int, v text)');
					const r = await conn.query(`insert into is_t select g, 'x' from generate_series(1,4) g returning *`);
					expect(r.command).toBe('INSERT');
					expect(r.rows.length).toBe(4);
					expect(r.rowCount).toBe(r.rows.length);
				});
			});

			test('insert ... on conflict do update ... returning * returns the upserted row', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table oc_t(id int primary key, v text)');
					await conn.query(`insert into oc_t values (1,'a')`);
					const r = await conn.query(
						`insert into oc_t values (1,'b') on conflict (id) do update set v = excluded.v returning *`,
						[],
						{ mode: 'object' },
					);
					expect(r.rowCount).toBe(1);
					expect(obj(r).v).toBe('b');
				});
			});

			test('same insert with vs without RETURNING', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table wr_t(id serial primary key, v text)');
					const without = await conn.query(`insert into wr_t (v) values ('a')`);
					expect(without.columns).toEqual([]);
					expect(without.rows).toEqual([]);
					expect(without.rowCount).toBe(1);
					const withR = await conn.query(`insert into wr_t (v) values ('b') returning id, v`);
					expect(withR.columns).toEqual(['id', 'v']);
					expect(withR.rows.length).toBe(1);
				});
			});

			test('RETURNING in object mode applies duplicate-collapse/casing identically to SELECT', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table ret_obj(id int, v text)');
					const r = await conn.query(
						`insert into ret_obj values (1,'a') returning id as "Id", v`,
						[],
						{ mode: 'object' },
					);
					expect(Object.keys(obj(r))).toEqual(['Id', 'v']);
				});
			});
		});

		describe('large / numeric rowCount correctness', () => {
			test('insert ... select generate_series(1,5000) -> rowCount 5000 (number)', async () => {
				await withConn(async (conn) => {
					await conn.query('create temp table big_t(i int)');
					const r = await conn.query('insert into big_t select generate_series(1,5000)');
					expect(r.rowCount).toBe(5000);
					expect(typeof r.rowCount).toBe('number');
				});
			});
		});

		describe('result-object shape & destructuring contract', () => {
			test('result is exactly { rows, columns, rowCount, command }; missing props are undefined, not throws', async () => {
				const r = await c.query('select 1 as a');
				expect(Object.keys(r).sort()).toEqual(['columns', 'command', 'rowCount', 'rows']);
				// No symbols either (Vitest's toEqual compares them): column metadata is attached only for compat-prisma7.
				expect(Object.getOwnPropertySymbols(r)).toEqual([]);
				// divergence from node-postgres (`fields`) / postgres.js (array-with-metadata)
				expect((r as unknown as { fields?: unknown }).fields).toBeUndefined();
			});

			test('rows is a plain Array; object-mode rows round-trip through JSON.stringify', async () => {
				const r = await c.query('select 1 as a, 2 as b', [], { mode: 'object' });
				expect(Object.getPrototypeOf(r.rows)).toBe(Array.prototype);
				expect(JSON.parse(JSON.stringify(r.rows))).toEqual([{ a: 1, b: 2 }]);
			});

			test('JSON/array aggregate values surface under their server column key', async () => {
				const r = await c.query(
					`select row_to_json(x) as j from (select id, name from t order by id limit 1) x`,
					[],
					{ mode: 'object' },
				);
				const row = obj(r);
				expect(row.j).toBeDefined();
				expect(typeof row.j).toBe('object'); // json parsed
				// array_agg yields an array type (int4[] here) — the array decoder is bound to that wire OID.
				const agg = await c.query('select array_agg(id order by id) as ids from t', [], { mode: 'object' });
				expect(Array.isArray(obj(agg).ids)).toBe(true);
				expect(obj(agg).ids).toEqual([1, 2, 3]);
				const adv = await c.query('select pg_try_advisory_lock($1,$2) as locked', [1, 2], { mode: 'object' });
				expect(typeof obj(adv).locked).toBe('boolean');
				await c.query('select pg_advisory_unlock($1,$2)', [1, 2]);
			});
		});

		describe('guards: out-of-scope / not-yet-implemented behaviors', () => {
			test('multi-statement string rejects cleanly (PgError 42601), no array of result sets', async () => {
				await withConn(async (conn) => {
					let err: unknown;
					try {
						await conn.query('select 1; select 2');
					} catch (e) {
						err = e;
					}
					expect(err).toBeInstanceOf(PgError);
					expect((err as PgError).code).toBe('42601');
				});
			});

			test('single statement still returns a single result object (never wrapped in array)', async () => {
				const r = await c.query('select 1');
				expect(Array.isArray(r)).toBe(false);
				expect(Array.isArray(r.rows)).toBe(true);
			});

			test('no column-name transform hook: keys are exactly the server names (no snake->camel)', async () => {
				const r = await c.query('select 1 as user_id, 2 as first_name', [], { mode: 'object' });
				expect(Object.keys(obj(r))).toEqual(['user_id', 'first_name']);
			});

			test("unknown mode falls through to the 'array' branch (not a Map)", async () => {
				// mode is typed; cast through unknown to exercise the default branch in makeRow.
				const r = await c.query('select 1 a, 2 b', [], { mode: 'weird' as unknown as 'array' });
				expect(Array.isArray(r.rows[0])).toBe(true);
				expect(r.rows[0]).toEqual([1, 2]);
				expect(r.rows[0] instanceof Map).toBe(false);
			});

			test.todo('binary RESULT format (roadmap) — buffer/raw cells would carry binary wire bytes', () => {});
		});
	});

	suite.describe('query/shape-binary', () => {
		// Shape auto-binary: a declared shape requests the BINARY result wire format for the types whose binary
		// decode is materially faster (bench/per-type-decode.bench.ts -> BINARY_FAST): int2/int4/oid, int8,
		// float4/8, date/timestamp(tz), bytea. Everything else stays TEXT — bool/text (tie), uuid (text wins),
		// numeric/money (no binary decoder), json/jsonb (the scanner needs the JSON text), and `:string` targets
		// on non-int8 types (binary yields the decoded value, never the PG text). Runs under both decode variants.
		const { describe, expect, test, withConn } = suite;

		const fmtOf = (spec: ShapeSpec) => Object.fromEntries(shapeCols(spec).map((c) => [c.name, c.format ?? 'text']));

		// ============================================================================
		describe('shapeCols wire-format resolution', () => {
			test('boost types -> binary, everything else -> text', () => {
				const f = fmtOf({
					i2: 'int2',
					i4: 'int4',
					o: 'oid',
					big: 'int8',
					f8: 'float8',
					dt: 'date',
					ts: 'timestamp',
					tstz: 'timestamptz',
					by: 'bytea', // -> binary
					f4p: 'float4:precise', // float4:precise -> binary (exact f32); bare/:pretty -> text (canonical)
					f4: 'float4',
					f4y: 'float4:pretty',
					b: 'bool',
					u: 'uuid',
					t: 'text',
					v: 'varchar',
					n: 'numeric',
					m: 'money',
					ti: 'time',
					iv: 'interval', // -> text
				});
				for (const k of ['i2', 'i4', 'o', 'big', 'f8', 'dt', 'ts', 'tstz', 'by', 'f4p']) expect(f[k]).toBe('binary');
				for (const k of ['f4', 'f4y', 'b', 'u', 't', 'v', 'n', 'm', 'ti', 'iv']) expect(f[k]).toBe('text');
			});

			test('BINARY_FAST is exactly the auto-binary OID set (guards against drift)', () => {
				expect([...BINARY_FAST].sort((a, b) => a - b)).toEqual([17, 20, 21, 23, 26, 701, 1082, 1114, 1184]);
			});

			test('all binary-eligible targets stay binary (incl. int8:number, float4:precise — accepted imprecision)', () => {
				const f = fmtOf({
					ms: 'timestamptz:ms',
					dd: 'date:date',
					bb: 'int8:bigint',
					ss: 'int8:string', // int8:string -> binary reconstructs the exact decimal string from the int64
					bn: 'int8:number',
					f4: 'float4:precise', // binary returns the exact stored value (diverges from text — OK)
				});
				for (const k of ['ms', 'dd', 'bb', 'ss', 'bn', 'f4']) expect(f[k]).toBe('binary');
			});

			test(":string (non-int8) and bare/:pretty float4 force TEXT (binary can't yield PG canonical text)", () => {
				const f = fmtOf({
					a: 'timestamptz:string',
					b: 'int4:string',
					c: 'date:string',
					d: 'float8:string',
					e: 'bytea:string',
					g: 'float4:string',
					h: 'float4:pretty',
				});
				for (const k of ['a', 'b', 'c', 'd', 'e', 'g', 'h']) expect(f[k]).toBe('text');
			});

			test('shaped json/jsonb columns never go binary (the scanner parses JSON text)', () => {
				const f = fmtOf({ j: Json({ id: 'int4' }), plain: 'jsonb' });
				expect(f.j).toBe('text');
				expect(f.plain).toBe('text');
			});
		});

		// ============================================================================
		describe('shape auto-binary end-to-end (real PG, both variants)', () => {
			// Every binary-eligible type in one row + a few text-only types. The plain query() decodes each column
			// by its DEFAULT TEXT decoder; the shape decodes the boost types via BINARY. Identical rows prove the
			// binary path agrees with the (well-tested) text path for every auto-binary type.
			const SQL = `select
	      1::int2 as i2, -2000000000::int4 as i4, 4294967295::oid as o, 9223372036854775807::int8 as big,
	      1.5::float4 as f4, 3.141592653589793::float8 as f8,
	      '2021-06-02'::date as dt, '2021-06-02 12:34:56.789'::timestamp as ts,
	      '2021-06-02 12:34:56.789+00'::timestamptz as tstz, '\\xdeadbeef00ff'::bytea as by,
	      true as b, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid as u, 'héllo €'::text as t, 1.50::numeric as n`;
			const SHAPE: ShapeSpec = {
				i2: 'int2',
				i4: 'int4',
				o: 'oid',
				big: 'int8',
				f4: 'float4',
				f8: 'float8',
				dt: 'date',
				ts: 'timestamp',
				tstz: 'timestamptz',
				by: 'bytea',
				b: 'bool',
				u: 'uuid',
				t: 'text',
				n: 'numeric',
			};

			test('all-types shape (binary) decodes IDENTICALLY to the plain text query', async () => {
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const binary = (await c.query(SQL, [], { shape: SHAPE, mode: 'object' })).rows[0] as Record<string, unknown>;
					const text = (await c.query(SQL, [], { mode: 'object' })).rows[0] as Record<string, unknown>;
					expect(binary).toEqual(text);
					// and spot-check the actual decoded types/values (not just that both paths agree)
					expect(binary.big).toBe(9223372036854775807n); // int8 -> BigInt (binInt8BigInt)
					expect(binary.i4).toBe(-2000000000); // signed int4 via readInt32BE
					expect(binary.o).toBe(4294967295); // oid unsigned via readUInt32BE
					expect(binary.f8).toBe(3.141592653589793); // float8 exact IEEE
					expect(binary.tstz).toBeInstanceOf(Date);
					expect((binary.tstz as Date).toISOString()).toBe('2021-06-02T12:34:56.789Z');
					expect(binary.dt).toBeInstanceOf(Date);
					expect(Buffer.isBuffer(binary.by)).toBe(true);
					expect((binary.by as Buffer).toString('hex')).toBe('deadbeef00ff');
				});
			});

			test('low-year (0001-0099) temporal: shape binary agrees with plain text AND decodes the true year', async () => {
				// Regression: the text decoder used Date.UTC(Y,..) which remaps years 0-99 to 1900+Y; binary (raw wire
				// int) always decoded the true year -> a shape silently disagreed with a plain query. Now both agree.
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const sql = `select '0099-06-02 12:34:56.789'::timestamp as ts, '0050-01-01'::date as d,
	                          '0001-03-04 05:06:07+00'::timestamptz as tstz`;
					const shape = { ts: 'timestamp', d: 'date', tstz: 'timestamptz' } as const;
					const binary = (await c.query(sql, [], { shape, mode: 'object' })).rows[0] as {
						ts: Date;
						d: Date;
						tstz: Date;
					};
					const text = (await c.query(sql, [], { mode: 'object' })).rows[0] as { ts: Date; d: Date; tstz: Date };
					expect(binary).toEqual(text); // no 1900-year divergence between the two wire formats
					expect(binary.ts.getUTCFullYear()).toBe(99); // NOT 1999
					expect(binary.d.getUTCFullYear()).toBe(50); // NOT 1950
					expect(binary.tstz.getUTCFullYear()).toBe(1); // NOT 1901
				});
			});

			test('temporal:string config downgrades a binary temporal shape column back to text', async () => {
				// resolveCols must clear the binary upgrade AND set :string, or the wire format (binary) and the mapper
				// would disagree — the value would come back a Date instead of the exact PG text.
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const r = await c.query("select '2021-06-02 12:34:56.789+00'::timestamptz as tstz", [], {
						shape: { tstz: 'timestamptz' },
						mode: 'object',
					});
					expect(typeof (r.rows[0] as { tstz: unknown }).tstz).toBe('string');
					expect((r.rows[0] as { tstz: string }).tstz).toContain('2021-06-02 12:34:56.789');
				}, { temporal: 'string' });
			});

			test('float4 targets: :precise (binary, exact f32) vs :pretty/bare (text, canonical) — both variants', async () => {
				// float4:precise -> binary readFloatBE = the exact stored f32 (3.140000104904175). bare/:pretty -> text
				// Number(PG shortest) = the canonical 3.14. int8:number goes binary and is lossy >2^53 by design.
				await withConn(async (c) => {
					const r = await c.query(
						'select 3.14::float4 as p, 3.14::float4 as y, 3.14::float4 as a, 9007199254740993::int8 as n',
						[],
						{ shape: { p: 'float4:precise', y: 'float4:pretty', a: 'float4', n: 'int8:number' }, mode: 'object' },
					);
					const row = r.rows[0] as { p: number; y: number; a: number; n: number };
					expect(row.p).toBe(3.140000104904175); // :precise -> exact f32 (binary)
					expect(row.y).toBe(3.14); // :pretty  -> canonical (text)
					expect(row.a).toBe(3.14); // bare     -> canonical (text)
					expect(typeof row.n).toBe('number');
				});
			});
		});

		// ============================================================================
		describe('{ binary: true } forces the binary wire format for every column', () => {
			test('decodes binary-supported types, exposes raw bytes in buffer mode, errors on unsupported types', async () => {
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const r = await c.query(
						"select 42::int4 as i, 9223372036854775807::int8 as big, 3.5::float8 as f, '2021-06-02 12:34:56+00'::timestamptz as ts, '\\xdeadbeef'::bytea as by, true as ok",
						[],
						{ binary: true, mode: 'object' },
					);
					expect(r.rows[0]).toEqual({
						i: 42,
						big: 9223372036854775807n,
						f: 3.5,
						ts: new Date('2021-06-02T12:34:56Z'),
						by: Buffer.from('deadbeef', 'hex'),
						ok: true,
					});
					// buffer mode + binary -> the raw binary wire bytes (int4 42 = 4 big-endian bytes)
					const raw = await c.query('select 42::int4 as i', [], { binary: true, mode: 'buffer' });
					expect((raw.rows[0] as (Buffer | null)[])[0]).toEqual(Buffer.from('0000002a', 'hex'));
					// a type with no binary decoder errors cleanly, and the connection stays usable
					await expect(c.execute('select 1.5::numeric', [], { binary: true })).rejects.toThrow(
						/no binary decoder for oid 1700/,
					);
					expect((await c.query('select 7::int4')).rows[0]).toEqual([7]);
				});
			});

			// Every type with a binary decoder, as the text format decodes it; a named statement's second run takes its
			// columns from the statement's cached description, not from a new RowDescription
			test('every binary-decodable type decodes as text does, on a first run and on a reused named statement', async () => {
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const sql = `select true as b, 7::int2 as i2, -42::int4 as i4, 9007199254740993::int8 as i8,
						4000000000::oid as o, 1.5::float4 as f4, 0.1::float8 as f8, '2021-06-02 12:34:56.789'::timestamp as ts,
						'2021-06-02 12:34:56+02'::timestamptz as tz, '2021-06-02'::date as d,
						'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid as u, '\\x01ff'::bytea as by, 'c'::"char" as ch,
						'nm'::name as n, 'tx'::text as t, 'bp'::char(3) as bp, 'vc'::varchar as vc`;
					const text = (await c.query(sql, [], { mode: 'object' })).rows[0];
					expect(text).toEqual({
						b: true,
						i2: 7,
						i4: -42,
						i8: 9007199254740993n,
						o: 4000000000,
						f4: 1.5,
						f8: 0.1,
						ts: new Date('2021-06-02T12:34:56.789Z'),
						tz: new Date('2021-06-02T10:34:56Z'),
						d: new Date('2021-06-02T00:00:00Z'),
						u: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
						by: Buffer.from([1, 255]),
						ch: 'c',
						n: 'nm',
						t: 'tx',
						bp: 'bp ',
						vc: 'vc',
					});
					for (const name of [undefined, 'binary_all', 'binary_all']) {
						const r = await c.query(sql, [], { binary: true, mode: 'object', name });
						expect(r.rows[0]).toEqual(text);
						const arrays = await c.query(sql, [], { binary: true, mode: 'array', name });
						expect(arrays.rows[0]).toEqual(Object.values(text as object));
					}
					// buffer mode: the binary bytes, on the reused statement too
					for (let i = 0; i < 2; i++) {
						const raw = await c.query('select 7::int2 as i2', [], { binary: true, mode: 'buffer', name: 'binary_buf' });
						expect((raw.rows[0] as Buffer[])[0]).toEqual(Buffer.from('0007', 'hex'));
					}
				});
			});
		});
	});

	suite.describe('query/shape-entries', () => {
		// Shape ENTRIES form ([['key', spec], …]) + the integer-key guard on the object form.
		// Positional matching relies on declaration order; JS enumerates integer-string object keys
		// ('0', '2024') FIRST in numeric order — an object literal LOSES their written position before
		// Drizzle Postgres sees it. So: object form throws on such keys; the entries array is the order-safe form.
		// Dual-variant (jit + interpreted) like every decode-path suite.
		const { TEST_TIMEOUT, caught, describe, expect, test, withConn } = suite;

		describe('shape entries form + integer-key guard', () => {
			test('entries at top level: integer-string column names decode positionally', async () => {
				await withConn(async (c) => {
					const r = await c.query(`select 7 as "2024", 'x' as name`, [], {
						shape: [['2024', 'int4'], ['name', 'text']],
					});
					expect(r.rows[0]).toEqual({ 2024: 7, name: 'x' });
				});
			}, TEST_TIMEOUT);

			test('object form with an integer-string key throws (position already lost)', async () => {
				await withConn(async (c) => {
					const err = await caught(() =>
						c.query(`select 7 as "2024", 'x' as name`, [], { shape: { '2024': 'int4', name: 'text' } })
					);
					expect((err as Error).message).toMatch(/shape key "2024" is an integer string/);
					// non-canonical numeric-ish keys are ordinary string keys — insertion order holds, no throw
					const ok = await c.query(`select 1 as "01", 2 as "1.5", 3 as "-3"`, [], {
						shape: { '01': 'int4', '1.5': 'int4', '-3': 'int4' },
					});
					expect(ok.rows[0]).toEqual({ '01': 1, '1.5': 2, '-3': 3 });
				});
			}, TEST_TIMEOUT);

			test('entries inside Json()/Jsonb()/Collect(); object guard applies there too', async () => {
				await withConn(async (c) => {
					const r = await c.query(
						`select '{"big":42,"2024":1}'::json j, '{"a":1,"bb":43}'::jsonb jb, 5 as id, 'n' as nm`,
						[],
						{
							shape: [
								['j', Json([['big', 'int8'], ['2024', 'int4']])], // int8 (scanner path in jit) + integer key, declared order
								['jb', Jsonb([['bb', 'int8'], ['a', 'int4']])], // declared order ≠ jsonb sorted wire order
								['grp', Collect([['id', 'int4'], ['nm', 'text']])],
							],
						},
					);
					const row = r.rows[0] as Record<string, unknown>;
					expect(row.j).toEqual({ big: 42n, 2024: 1 }); // int8 -> BigInt, both engines
					expect(row.jb).toEqual({ bb: 43n, a: 1 }); // read in wire order, assembled in declared order
					expect(row.grp).toEqual({ id: 5, nm: 'n' });
					const err = await caught(() =>
						c.query(`select '{"2024":1}'::json j`, [], { shape: { j: Json({ '2024': 'int4' }) } })
					);
					expect((err as Error).message).toMatch(/shape key "2024" is an integer string/);
				});
			}, TEST_TIMEOUT);

			test('Shape() takes entries; duplicate entries keys throw', () => {
				const m = Shape([['2024', 'int4'], ['name', 'text']]);
				expect(m.$cols.map((c) => c.name)).toEqual(['2024', 'name']);
				expect(() => Shape({ '2024': 'int4' })).toThrow(/integer string/);
				expect(() => Shape([['a', 'int4'], ['a', 'text']])).toThrow(/duplicate shape key "a"/);
			});
		});
	});

	suite.describe('query/temporal-edge', () => {
		// Temporal values at the edges of the calendar / Date range, through every decode path: text scalars (no shape),
		// binary scalars (shape), array elements and json shape leaves — on BOTH mappers (jit, interpreted).
		// Regressions: Feb 29 of 1 BC -> Mar 1; end-of-range values with a positive
		// offset or sub-ms digits -> Invalid Date; binary µs rounding across a ms (9999-12-31 23:59:59.999999 ->
		// year 10000); json leaves with 5+ digit years or ' BC'.
		const { afterAll, beforeAll, describe, expect, test, testConnect } = suite;

		const show = (v: unknown): string =>
			Array.isArray(v)
				? `[${v.map(show).join(', ')}]`
				: v instanceof Date
				? (Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString())
				: String(v);

		// [session zone, sql literal, pg type, expected ISO]
		const VALUES: Array<[string, string, 'date' | 'timestamp' | 'timestamptz', string]> = [
			['UTC', '0001-02-29 12:00:00+00 BC', 'timestamptz', '0000-02-29T12:00:00.000Z'],
			['UTC', '0001-02-29 12:00:00 BC', 'timestamp', '0000-02-29T12:00:00.000Z'],
			['UTC', '0001-02-29 BC', 'date', '0000-02-29T00:00:00.000Z'],
			['Europe/Kyiv', '0050-06-15 12:00:00+00', 'timestamptz', '0050-06-15T12:00:00.000Z'],
			['UTC', '0002-12-31 23:59:59.999+00 BC', 'timestamptz', '-000001-12-31T23:59:59.999Z'],
			['UTC', '0002-12-31 BC', 'date', '-000001-12-31T00:00:00.000Z'],
			['Europe/Kyiv', '1880-01-01 00:00:00+00', 'timestamptz', '1880-01-01T00:00:00.000Z'], // LMT +02:02:04
			['Asia/Kathmandu', '2020-06-01 00:00:00+00', 'timestamptz', '2020-06-01T00:00:00.000Z'],
			['America/St_Johns', '2020-06-01 00:00:00+00', 'timestamptz', '2020-06-01T00:00:00.000Z'],
			['UTC', '5000-01-01 00:00:00.999999+00', 'timestamptz', '5000-01-01T00:00:00.999Z'],
			['UTC', '9999-12-31 23:59:59.999999', 'timestamp', '9999-12-31T23:59:59.999Z'],
			['UTC', '1500-01-01 00:00:00.999999', 'timestamp', '1500-01-01T00:00:00.999Z'],
			['UTC', '6000-03-15 10:20:30.125', 'timestamp', '6000-03-15T10:20:30.125Z'], // whole ms (binary used to give .124)
			['UTC', '1000-07-01 08:00:00.001 BC', 'timestamp', '-000999-07-01T08:00:00.001Z'],
			['UTC', '200000-06-01 12:00:08', 'timestamp', '+200000-06-01T12:00:08.000Z'], // whole second (binary used to give 07.999)
			['Europe/Kyiv', '9999-12-31 23:59:59.999+00', 'timestamptz', '9999-12-31T23:59:59.999Z'],
			['UTC', '10000-01-01 00:00:00+00', 'timestamptz', '+010000-01-01T00:00:00.000Z'],
			['UTC', '10000-01-01', 'date', '+010000-01-01T00:00:00.000Z'],
			['Europe/Kyiv', '275760-09-13 00:00:00+00', 'timestamptz', '+275760-09-13T00:00:00.000Z'],
			['UTC', '275760-09-13 00:00:00.000567+00', 'timestamptz', '+275760-09-13T00:00:00.000Z'],
			['UTC', '275760-09-13', 'date', '+275760-09-13T00:00:00.000Z'],
			['America/St_Johns', '4714-11-24 00:00:00+00 BC', 'timestamptz', '-004713-11-24T00:00:00.000Z'], // PG's minimum, LMT offset
		];

		for (const decode of ['jit', 'interpreted'] as const) {
			describe(`temporal edge values (${decode})`, () => {
				let c: Connection;
				beforeAll(async () => {
					c = await testConnect({ decode });
				});
				afterAll(async () => {
					await c?.end();
				});

				const run = async (tz: string, sql: string, opts: { shape?: ShapeSpec }): Promise<Record<string, unknown>> => {
					await c.query(`set time zone '${tz}'`);
					const r = await c.query(sql, [], { mode: 'object', ...opts });
					return r.rows[0] as Record<string, unknown>;
				};

				test.each(VALUES)('%s %s::%s', async (tz, lit, type, want) => {
					const e = `'${lit}'::${type}`;
					const text = await run(tz, `select ${e} as v`, {});
					const bin = await run(tz, `select ${e} as v`, { shape: [['v', `${type}:date`]] });
					const arr = await run(tz, `select array[${e}, ${e}] as v`, {});
					const json = await run(tz, `select json_build_object('t', ${e}) as v`, {
						shape: [['v', Json([['t', `${type}:date`]])]],
					});
					const jsonb = await run(tz, `select jsonb_build_object('t', ${e}) as v`, {
						shape: [['v', Jsonb([['t', `${type}:ms`]])]],
					});
					expect({
						text: show(text.v),
						bin: show(bin.v),
						arr: show(arr.v),
						json: show((json.v as { t: unknown }).t),
						jsonb: show(new Date((jsonb.v as { t: number }).t)),
					}).toEqual({ text: want, bin: want, arr: `[${want}, ${want}]`, json: want, jsonb: want });
				});

				test('±infinity is Invalid Date on every path', async () => {
					for (const lit of ['infinity', '-infinity']) {
						const e = `'${lit}'::timestamptz`;
						expect(show((await run('UTC', `select ${e} as v`, {})).v)).toBe('Invalid Date');
						expect(show((await run('UTC', `select ${e} as v`, { shape: [['v', 'timestamptz:date']] })).v)).toBe(
							'Invalid Date',
						);
						expect(show((await run('UTC', `select array[${e}] as v`, {})).v)).toBe('[Invalid Date]');
						expect(
							show(
								((await run('UTC', `select json_build_object('t', ${e}) as v`, {
									shape: [['v', Json([['t', 'timestamptz:date']])]],
								})).v as { t: unknown }).t,
							),
						).toBe('Invalid Date');
					}
				});

				test('hand-written json strings still go through Date.parse', async () => {
					const r = await run(
						'UTC',
						`select '{"a":"2020-01-01T12:00","b":"2020-01-01T12:00Z","c":"2020-01-01T12:00:00.5Z"}'::json as v`,
						{ shape: [['v', Json([['a', 'timestamp:date'], ['b', 'timestamp:date'], ['c', 'timestamptz:date']])]] },
					);
					const v = r.v as Record<string, Date>;
					expect(v.b!.toISOString()).toBe('2020-01-01T12:00:00.000Z');
					expect(v.c!.toISOString()).toBe('2020-01-01T12:00:00.500Z');
					if (decode === 'interpreted') expect(v.a!.toISOString()).toBe('2020-01-01T12:00:00.000Z'); // naive -> UTC (jit: Date.parse, local)
				});
			});
		}
	});

	suite.describe('query/transaction-api', () => {
		// Domain: "transaction API" — pool.begin/conn.begin (+ transaction alias): auto BEGIN/COMMIT/ROLLBACK,
		// isolation options, nested SAVEPOINTs, and pipelining inside a transaction. The begin() tests write to tables of
		// their own, not temp tables, so a client without a session of its own (the Data API's) runs them too; every
		// connection/pool is ended.
		const { TEST_TIMEOUT, caught, describe, driver, expect, test, testConnect, testPool, withConn } = suite;
		/** Runs `fn` with a table of its own, `cols` its columns, dropped afterwards */
		const withTable = async <T>(
			c: { query: (s: string) => PromiseLike<unknown> },
			cols: string,
			fn: (t: string) => Promise<T>,
		): Promise<T> => {
			const t = `txapi_${Math.random().toString(36).slice(2, 10)}`;
			await c.query(`create table ${t}(${cols})`);
			try {
				return await fn(t);
			} finally {
				await c.query(`drop table if exists ${t}`);
			}
		};

		const cell = (r: { rows: unknown[] }, k: string) => (r.rows[0] as Record<string, unknown>)[k];
		const count = async (
			c: { query: (s: string, p: unknown[], o: { mode: 'object' }) => PromiseLike<{ rows: unknown[] }> },
			t: string,
		) => Number(cell(await c.query(`select count(*)::int as n from ${t}`, [], { mode: 'object' }), 'n'));

		describe('conn.begin — commit / rollback / return value', () => {
			test('commits: work persists, returns the callback value, txStatus tracks I→(T)→I', async () => {
				await withConn((c) =>
					withTable(c, 'v int', async (t) => {
						expect(c.inTransaction).toBe(false);
						const out = await c.begin(async (tx) => {
							await tx.query(`insert into ${t} values (1),(2)`);
							expect(tx.inTransaction).toBe(true); // T inside
							return 'done';
						});
						expect(out).toBe('done');
						expect(c.inTransaction).toBe(false); // I after commit
						expect(await count(c, t)).toBe(2);
					})
				);
			});

			test('rolls back and rethrows the original error when the callback throws', async () => {
				await withConn((c) =>
					withTable(c, 'v int', async (t) => {
						const err = await caught(() =>
							c.begin(async (tx) => {
								await tx.query(`insert into ${t} values (1)`);
								throw new Error('boom');
							})
						);
						expect((err as Error).message).toBe('boom');
						expect(c.inTransaction).toBe(false); // rolled back, connection clean
						expect(await count(c, t)).toBe(0); // nothing persisted
					})
				);
			});

			// Postgres answers COMMIT of an aborted transaction with the ROLLBACK tag. A statement whose error the callback
			// caught aborted it, so begin() must reject: resolving would report as committed work that was rolled back.
			test('rejects when a statement failed inside and the callback caught its error', async () => {
				await withConn((c) =>
					withTable(c, 'v int primary key', async (t) => {
						const err = await caught(() =>
							c.begin(async (tx) => {
								await tx.query(`insert into ${t} values (1)`);
								await tx.query(`insert into ${t} values (1)`).catch(() => undefined);
								return 'done';
							})
						);
						expect(err).toBeInstanceOf(Error);
						expect((err as Error).message).toMatch(/COMMIT rolled back/);
						expect(c.inTransaction).toBe(false);
						expect(await count(c, t)).toBe(0);
					})
				);
			});
		});

		describe('nested begin → SAVEPOINT (partial rollback)', () => {
			test('inner failure rolls back only its work; the outer transaction commits the rest', async () => {
				await withConn((c) =>
					withTable(c, 'v int', async (t) => {
						await c.begin(async (tx) => {
							await tx.query(`insert into ${t} values (1)`); // keep
							await caught(() =>
								tx.begin(async (inner) => { // nested savepoint
									await inner.query(`insert into ${t} values (2)`); // roll back
									throw new Error('inner');
								})
							);
							await tx.query(`insert into ${t} values (3)`); // keep (savepoint rollback left tx usable)
						});
						const rows = await c.query(`select v from ${t} order by v`, [], { mode: 'array' });
						expect(rows.rows).toEqual([[1], [3]]);
					})
				);
			});
		});

		// Nested transactions started at the same time on one transaction. Each is a SAVEPOINT, and Postgres nests savepoints
		// in the order they are created, not by caller: releasing or rolling back to the first one also ends every savepoint
		// made after it. So a nested transaction must not start while a sibling is still open.
		describe('concurrent nested begin', () => {
			const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

			test('both commit their work', async () => {
				await withConn((c) =>
					withTable(c, 'v int', async (t) => {
						await c.begin(async (tx) => {
							await Promise.all([
								tx.begin(async (a) => {
									await a.query(`insert into ${t} values (1)`);
								}),
								tx.begin(async (b) => {
									await b.query(`insert into ${t} values (2)`);
								}),
							]);
						});
						expect((await c.query(`select v from ${t} order by v`, [], { mode: 'array' })).rows).toEqual([[1], [2]]);
					})
				);
			});

			test("a failing one rolls back only its own work, not a sibling's that already committed", async () => {
				await withConn((c) =>
					withTable(c, 'v int', async (t) => {
						const outcome: { a?: string; b?: string } = {};
						await c.begin(async (tx) => {
							await Promise.all([
								tx.begin(async (a) => {
									await a.query(`insert into ${t} values (1)`);
									await sleep(50);
									throw new Error('a fails');
								}).then(() => (outcome.a = 'committed'), () => (outcome.a = 'rolled back')),
								tx.begin(async (b) => {
									await sleep(10);
									await b.query(`insert into ${t} values (2)`);
								}).then(() => (outcome.b = 'committed'), () => (outcome.b = 'rolled back')),
							]);
						});
						expect(outcome).toEqual({ a: 'rolled back', b: 'committed' });
						expect((await c.query(`select v from ${t} order by v`, [], { mode: 'array' })).rows).toEqual([[2]]);
					})
				);
			});
		});

		describe('concurrent nested begin, each with a nested begin of its own', () => {
			// Siblings wait for each other; a nested begin inside one of them must not wait for its own parent.
			test('all four commit their work', async () => {
				await withConn((c) =>
					withTable(c, 'v int', async (t) => {
						await c.begin(async (tx) => {
							await Promise.all([
								tx.begin(async (a) => {
									await a.query(`insert into ${t} values (1)`);
									await a.begin((inner) => inner.query(`insert into ${t} values (2)`));
								}),
								tx.begin(async (b) => {
									await b.query(`insert into ${t} values (3)`);
									await b.begin((inner) => inner.query(`insert into ${t} values (4)`));
								}),
							]);
						});

						const res1 = await c.query(`select v from ${t} order by v`, [], { mode: 'array' });

						expect(res1.rows).toEqual([[1], [2], [3], [4]]);
					})
				);
			});
		});

		describe('begin with { snapshot }', () => {
			// The exporter holds its snapshot open in a transaction of its own: a connection of the driver's, or the reference
			// connection to the same database for a client without a session (the Data API's)
			test('the transaction sees the exported snapshot, not later commits', async () => {
				await withConn((c) =>
					withTable(c, 'id int4', async (t) => {
						await c.query(`insert into ${t} select generate_series(1, 3)`);
						const exporter = driver.reference ? await driver.reference() : await testConnect();
						try {
							await exporter.query('begin isolation level repeatable read');
							const snap =
								((await exporter.query('select pg_export_snapshot()', [], { mode: 'array' })).rows[0] as string[])[0]!;
							await c.query(`insert into ${t} values (4)`); // after the snapshot
							const seen = await c.begin({ isolation: 'repeatable read', snapshot: snap }, async (tx) =>
								cell(await tx.query(`select count(*)::int as n from ${t}`, [], { mode: 'object' }), 'n'));
							expect(seen).toBe(3);
							expect(c.inTransaction).toBe(false);
							expect(await count(c, t)).toBe(4); // outside the snapshot, the later row is there
						} finally {
							await exporter.end();
						}
					})
				);
			}, TEST_TIMEOUT);

			test('an invalid snapshot rejects, and the transaction is rolled back', async () => {
				await withConn(async (c) => {
					const e = await caught(() =>
						c.begin({ isolation: 'repeatable read', snapshot: '00000099-00000001-1' }, (tx) => tx.query('select 1'))
					);
					expect(String((e as Error).message)).toMatch(/snapshot/i);
					expect(c.inTransaction).toBe(false);
					expect(cell(await c.query('select 1 as n', [], { mode: 'object' }), 'n')).toBe(1);
				});
			}, TEST_TIMEOUT);
		});

		describe('pool.begin / pool.transaction', () => {
			test('pool.begin commits on a reserved connection and returns the value', async () => {
				const pool = testPool();
				try {
					const v = await pool.begin(async (tx) => {
						await tx.query('create temp table pb(v int)');
						await tx.query('insert into pb values (7)');
						return cell(await tx.query('select v from pb', [], { mode: 'object' }), 'v');
					});
					expect(v).toBe(7);
				} finally {
					await pool.end();
				}
			});

			test('pool.transaction is an alias for begin', async () => {
				const pool = testPool();
				try {
					const n = await pool.transaction(async (tx) =>
						cell(await tx.query('select 5 as n', [], { mode: 'object' }), 'n')
					);
					expect(n).toBe(5);
				} finally {
					await pool.end();
				}
			});

			test('rethrows on throw (and the pool stays usable afterward)', async () => {
				const pool = testPool();
				try {
					const err = await caught(() =>
						pool.begin(async () => {
							throw new Error('nope');
						})
					);
					expect((err as Error).message).toBe('nope');
					const r = await pool.query('select 1 as n', [], { mode: 'object' }); // pool still works
					expect(cell(r, 'n')).toBe(1);
				} finally {
					await pool.end();
				}
			});
		});

		describe('options', () => {
			test('readOnly (object form) makes a write reject 25006', async () => {
				const pool = testPool();
				try {
					const err = await caught(() =>
						pool.begin({ readOnly: true }, async (tx) => {
							await tx.query('create temp table ro_fail(i int)');
						})
					);
					expect((err as PgError).code).toBe('25006');
				} finally {
					await pool.end();
				}
			});

			test("string form ('read only') also rejects a write", async () => {
				const pool = testPool();
				try {
					const err = await caught(() =>
						pool.begin('read only', async (tx) => {
							await tx.query('create temp table ro_fail2(i int)');
						})
					);
					expect((err as PgError).code).toBe('25006');
				} finally {
					await pool.end();
				}
			});

			test('isolation: serializable runs a normal transaction', async () => {
				const pool = testPool();
				try {
					const n = await pool.begin(
						{ isolation: 'serializable' },
						async (tx) => cell(await tx.query('select 9 as n', [], { mode: 'object' }), 'n'),
					);
					expect(n).toBe(9);
				} finally {
					await pool.end();
				}
			});
		});

		describe('pipelining inside a transaction', () => {
			test('concurrent queries in the callback pipeline on the one reserved connection', async () => {
				const pool = testPool();
				try {
					const out = await pool.begin(async (tx) => {
						const rs = await Promise.all([
							tx.query('select 1 as n', [], { mode: 'object' }),
							tx.query('select 2 as n', [], { mode: 'object' }),
							tx.query('select 3 as n', [], { mode: 'object' }),
						]);
						expect(tx.stats.maxInflight).toBeGreaterThan(1); // they overlapped in flight
						return rs.map((r) => cell(r, 'n'));
					});
					expect(out).toEqual([1, 2, 3]);
				} finally {
					await pool.end();
				}
			});
		});
	});

	suite.describe('query/transform-copies', () => {
		// A second module instance stands in for a second copy of the package in one process, for example the
		// copy bundled in drizzle-orm next to the standalone package.
		const { afterAll, beforeAll, expect, test, testConnect } = suite;
		const secondCopyPath = '../../src/json.ts?second-copy';
		let secondCopy: typeof json;

		let conn: Connection;
		beforeAll(async () => {
			secondCopy = (await import(secondCopyPath)) as typeof json;
			conn = await testConnect();
		});
		afterAll(async () => {
			await conn?.end();
		});

		test('Transform markers from two copies of the package keep their own fn on one connection', async () => {
			expect(secondCopy.Transform).not.toBe(Transform);
			const sql = `SELECT 'hi'::text AS note`;
			const upper = await conn.query(sql, [], {
				shape: { note: Transform('text', (s: string) => s.toUpperCase()) } as never,
			});
			const doubled = await conn.query(sql, [], {
				shape: { note: secondCopy.Transform('text', (s: string) => s + s) } as never,
			});
			expect(upper.rows).toEqual([{ note: 'HI' }]);
			expect(doubled.rows).toEqual([{ note: 'hihi' }]);
		});
	});

	suite.describe('query/types-advanced', () => {
		// Domain: types-advanced — arrays, ranges, enums, composite/record, domains,
		// network (inet/cidr/macaddr/macaddr8), geometric, hstore, tsvector/xml/pg_lsn/
		// bit, "char", plus the all-common-types round-trip matrix.
		//
		// Grounded in src/encode.ts: defaultDecoders only registers
		// bool/bytea/int2/int4/oid/float4/float8/json/jsonb; decoderFor falls back to
		// asString for everything else. So ranges/composites/enums/network/geometric/
		// hstore all decode to the raw PG text literal STRING today. The exception is
		// BUILT-IN ARRAY types: tagArrayCol binds the array decoder to those wire OIDs,
		// so int4[]/text[]/jsonb[]/... come back as JS arrays with no shape declared —
		// arrays of PER-DATABASE element types (enum[], domain[], composite[]) still
		// don't, since the wire OID alone can't identify the element. These tests
		// assert that baseline and mark roadmap rich-decoder features as test.todo.
		// One shared connection that owns the pg_temp enum/composite/domain types.
		// pg_temp objects are connection-scoped and auto-dropped on disconnect, so we
		// never mutate shared/global schema.
		const { afterAll, beforeAll, caught, describe, expect, test, testConnect } = suite;
		let c: Connection;
		let hstoreOk = false;

		// Helpers for strict, noUncheckedIndexedAccess-safe cell access.
		const cell0 = (r: { rows: unknown[] }): unknown => (r.rows[0] as unknown[])[0];
		const cellN = (r: { rows: unknown[] }, i: number): unknown => (r.rows[0] as unknown[])[i];

		beforeAll(async () => {
			c = await testConnect();
			await c.query("create type pg_temp.mood as enum('sad','ok','happy')");
			await c.query('create type pg_temp.cplx as (r float8, i float8)');
			await c.query('create domain pg_temp.posint as integer check(value>0)');
			await c.query('create domain pg_temp.email as text');
			await c.query('create domain pg_temp.mydom as text');
			try {
				await c.query('create extension if not exists hstore');
				hstoreOk = true;
			} catch {
				hstoreOk = false;
			}
		});

		afterAll(async () => {
			if (c) await c.end();
		});

		// ---------------------------------------------------------------------------
		// A PLAIN (unshaped) query binds the array decoder off the wire array OID (tagArrayCol), so built-in
		// array columns arrive as JS arrays with the same element semantics a declared shape gives. Full
		// element-precision + grammar coverage lives in array-output.test.ts (dual-variant); this block is the
		// no-shape contract.
		describe('array decode — built-in array OIDs decode to JS arrays with no shape', () => {
			test("int4[] '{1,2,3}' decodes to a JS array, not the raw literal", async () => {
				const r = await c.query("select '{1,2,3}'::int4[] as a");
				expect(cell0(r)).toEqual([1, 2, 3]);
				expect(Array.isArray(cell0(r))).toBe(true);
			});

			test('float8[] elements parse to numbers', async () => {
				const r = await c.query("select '{1.5,2.25}'::float8[] as a");
				expect(cell0(r)).toEqual([1.5, 2.25]);
			});

			test('text[] with an embedded comma: PG quoting is unwrapped, not surfaced', async () => {
				const r = await c.query("select array['a,b','c']::text[] as a");
				expect(cell0(r)).toEqual(['a,b', 'c']);
			});

			test('int2[] bare NULL token -> a real null element', async () => {
				const r = await c.query("select '{1,NULL,3}'::int2[] as a");
				expect(cell0(r)).toEqual([1, null, 3]);
			});

			test('empty arrays decode to [], never null/undefined', async () => {
				const r1 = await c.query('select array[]::text[] as a');
				const r2 = await c.query("select '{}'::int4[] as a");
				expect(cell0(r1)).toEqual([]);
				expect(cell0(r2)).toEqual([]);
			});

			test('element precision follows the scalar defaults: int8[] -> BigInt, numeric[] -> exact string', async () => {
				expect(cell0(await c.query("select '{9223372036854775807,1}'::int8[] as a"))).toEqual([
					9223372036854775807n,
					1n,
				]);
				expect(cell0(await c.query("select '{1.50,2.00}'::numeric[] as a"))).toEqual(['1.50', '2.00']);
			});

			test('a config.types entry for the array OID still overrides the built-in parser', async () => {
				const o = await testConnect({ types: { 1007: (b: Buffer) => 'RAW:' + b.toString('utf8') } });
				try {
					expect(cell0(await o.query("select '{1,2,3}'::int4[] as a"))).toBe('RAW:{1,2,3}');
				} finally {
					await o.end();
				}
			});

			test('element types with per-database OIDs (enum[]) are NOT recognised from the wire OID — still text', async () => {
				expect(cell0(await c.query("select '{happy,sad}'::pg_temp.mood[] as a"))).toBe('{happy,sad}');
			});
		});

		// These assert the ENCODE direction (JS array -> PG array literal param). The server echoes an array
		// column back, which now DECODES to a JS array, so each round-trip lands on the input value.
		describe('array encode — JS array -> PG array literal (Option A / declared params)', () => {
			test("JS ['a','b','c'] -> text[] '{a,b,c}' round-trips", async () => {
				expect(cell0(await c.query('select $1::text[] as a', [['a', 'b', 'c']]))).toEqual(['a', 'b', 'c']);
				expect(cell0(await c.query('select ($1::text[])::text as a', [['a', 'b', 'c']]))).toBe('{a,b,c}'); // the literal actually sent
			});

			test('escape hatch still works: a PG array literal STRING casts', async () => {
				expect(cell0(await c.query('select $1::int4[] as a', ['{1,2,3}']))).toEqual([1, 2, 3]);
			});

			test('array of bigints -> int8[] (arrayLiteral handles BigInt, no throw)', async () => {
				expect(cell0(await c.query('select $1::int8[] as a', [[1n, 9223372036854775807n]]))).toEqual([
					1n,
					9223372036854775807n,
				]);
			});

			test("null elements & empty: ['A',null,'B'] -> {A,NULL,B}; [] -> {}", async () => {
				expect(cell0(await c.query('select $1::text[] as a', [['A', null, 'B']]))).toEqual(['A', null, 'B']);
				expect(cell0(await c.query('select ($1::text[])::text as a', [['A', null, 'B']]))).toBe('{A,NULL,B}'); // bare NULL token, not the string "NULL"
				expect(cell0(await c.query('select $1::int4[] as a', [[]]))).toEqual([]);
			});

			test("nested [['a'],['b']] -> {{a},{b}}", async () => {
				expect(cell0(await c.query('select $1::text[] as a', [[['a'], ['b']]]))).toEqual([['a'], ['b']]);
				expect(cell0(await c.query('select ($1::text[])::text as a', [[['a'], ['b']]]))).toBe('{{a},{b}}');
			});

			test('= ANY($1::int4[]) membership with a JS array param', async () => {
				expect(cell0(await c.query('select 2 = any($1::int4[]) as a', [[1, 2, 3]]))).toBe(true);
			});
		});

		// ---------------------------------------------------------------------------
		describe('range & multirange', () => {
			test("int4range '[1,10)' decodes to the literal string", async () => {
				const r = await c.query("select '[1,10)'::int4range as a");
				expect(cell0(r)).toBe('[1,10)');
			});

			test('range bounds/inclusivity asserted server-side via lower()/upper()', async () => {
				const r = await c.query(
					"select lower('[1,10)'::int4range), upper('[1,10)'::int4range), lower_inc('[1,10)'::int4range), upper_inc('[1,10)'::int4range)",
				);
				expect(cellN(r, 0)).toBe(1);
				expect(cellN(r, 1)).toBe(10);
				expect(cellN(r, 2)).toBe(true);
				expect(cellN(r, 3)).toBe(false);
			});

			test('empty and unbounded ranges round-trip as their literal strings', async () => {
				const r1 = await c.query("select 'empty'::tsrange as a");
				const r2 = await c.query("select '[2020-01-01,)'::tsrange as a");
				expect(cell0(r1)).toBe('empty');
				expect(typeof cell0(r2)).toBe('string');
				expect(cell0(r2) as string).toContain('2020-01-01');
			});

			test('daterange @> $1::date returns boolean (no 22P02 malformed range)', async () => {
				const inside = await c.query("select daterange('2020-01-01','2020-12-31') @> $1::date as x", ['2020-06-01']);
				const lo = await c.query("select daterange('2020-01-01','2020-12-31') @> $1::date as x", ['2020-01-01']);
				const hi = await c.query("select daterange('2020-01-01','2020-12-31') @> $1::date as x", ['2020-12-31']);
				expect(cell0(inside)).toBe(true);
				expect(cell0(lo)).toBe(true);
				expect(cell0(hi)).toBe(false); // upper bound exclusive
			});

			test('tstzrange @> $1::timestamptz with a Date param resolves to boolean', async () => {
				// encodeParam(Date) -> ISO text; explicit ::timestamptz cast disambiguates.
				const r = await c.query("select '[2020-01-01,2021-01-01)'::tstzrange @> $1::timestamptz as x", [
					new Date('2020-06-01T00:00:00Z'),
				]);
				expect(cell0(r)).toBe(true);
			});

			test('explicit param cast $1::timestamptz lets the user disambiguate', async () => {
				const r = await c.query('select $1::timestamptz = $1::timestamptz as x', [new Date('2020-06-01T00:00:00Z')]);
				expect(cell0(r)).toBe(true);
			});

			test.todo('registered int4range decoder -> {lower,upper,lowerInc,upperInc}', () => {});
			test.todo('int4multirange decoder -> array of ranges (PG14+)', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('enum', () => {
			test("scalar enum 'happy'::mood round-trips to the exact JS string", async () => {
				const r = await c.query("select 'happy'::pg_temp.mood as m");
				expect(cell0(r)).toBe('happy');
			});

			test('unknown enum OID falls back to text decode, no throw', async () => {
				const r = await c.query("select 'sad'::pg_temp.mood as m");
				expect(cell0(r)).toBe('sad');
			});

			test('enum param sent as text round-trips through a cast', async () => {
				const r = await c.query('select $1::pg_temp.mood as m', ['ok']);
				expect(cell0(r)).toBe('ok');
			});

			test('mood[] working path: bind a PG array literal STRING -> raw string back', async () => {
				const r = await c.query('select $1::pg_temp.mood[] as a', ['{happy,sad}']);
				expect(cell0(r)).toBe('{happy,sad}');
			});

			test.todo("array encode + enum-array decode: ['happy','sad'] round-trips", () => {});
			test.todo('enum labels needing quoting round-trip through mood[]', () => {});
			test.todo("server-built ARRAY['ok','happy']::mood[] -> ['ok','happy']", () => {});
		});

		// ---------------------------------------------------------------------------
		describe('composite / record', () => {
			test('ROW(1,2)::cplx decodes to the raw literal string, not an object', async () => {
				const r = await c.query('select ROW(1,2)::pg_temp.cplx as c');
				expect(cell0(r)).toBe('(1,2)');
			});

			test('row-expression yields ONE record column, vs two scalar columns', async () => {
				const one = await c.query('select (a.x, a.y) from (select 1 x, 2 y) a');
				const two = await c.query('select a.x, a.y from (select 1 x, 2 y) a');
				expect(one.columns.length).toBe(1);
				expect(cell0(one)).toBe('(1,2)');
				expect(two.columns.length).toBe(2);
				expect(cellN(two, 0)).toBe(1);
				expect(cellN(two, 1)).toBe(2);
			});

			test('JS object bound to a composite fails (JSON, not a record literal)', async () => {
				const err = await caught(() => c.query('select $1::pg_temp.cplx as c', [{ r: 1, i: 2 }]));
				expect((err as PgError).code).toBe('22P02');
			});

			test('composite working path: bind a (..) record literal STRING and cast', async () => {
				const r = await c.query('select $1::pg_temp.cplx as c', ['(1,2)']);
				expect(cell0(r)).toBe('(1,2)');
			});

			test.todo("record grammar: ('a,b','he said \"\"hi\"\"',,42) -> ['a,b','he said \"hi\"',null,'42']", () => {});
			test.todo('registered composite decoder -> {r:1,i:2} with typed fields', () => {});
			test.todo('composite encode: {r,i} or [r,i] -> (1,2)', () => {});
			test.todo('array_agg(t)::complex[] -> array of structured objects', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('domain', () => {
			test('posint reports base OID int4 -> decodes to a JS number', async () => {
				const r = await c.query('select 5::pg_temp.posint as id');
				expect(cell0(r)).toBe(5);
				expect(typeof cell0(r)).toBe('number');
			});

			test('email domain over text decodes via base text decoder', async () => {
				const r = await c.query("select 'a@b.com'::pg_temp.email as e");
				expect(cell0(r)).toBe('a@b.com');
			});

			test('CHECK violation surfaces as PgError 23514 and connection recovers', async () => {
				const err = await caught(() => c.query('select (-1)::pg_temp.posint as id'));
				expect((err as PgError).code).toBe('23514');
				const ok = await c.query('select 1 as x'); // still usable
				expect(cell0(ok)).toBe(1);
			});

			test('a parser keyed on the BASE OID (text/25) fires for a domain-over-text column', async () => {
				// server reports the base OID (25) for mydom, so a text-OID parser fires;
				// a parser keyed on the domain's own OID would NOT (corrected semantics).
				const c2 = await testConnect({ types: { 25: (b) => `wrapped:${b.toString('utf8')}` } });
				try {
					await c2.query('create domain pg_temp.mydom as text');
					const r = await c2.query("select 'hi'::pg_temp.mydom as d");
					expect(cell0(r)).toBe('wrapped:hi');
				} finally {
					await c2.end();
				}
			});

			test.todo('encode domain-over-array: JS array serializes to {a,b,c} (roadmap)', () => {});
			test.todo('domain-over-domain resolves transitively to base integer', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('network types — inet / cidr / macaddr / macaddr8 (MISSING family)', () => {
			test('inet/cidr/macaddr/macaddr8 decode to their raw text strings', async () => {
				const r = await c.query(
					"select '192.168.0.1'::inet, '10.0.0.0/8'::cidr, '08:00:2b:01:02:03'::macaddr, '08:00:2b:01:02:03:04:05'::macaddr8",
				);
				expect(cellN(r, 0)).toBe('192.168.0.1');
				expect(cellN(r, 1)).toBe('10.0.0.0/8');
				expect(cellN(r, 2)).toBe('08:00:2b:01:02:03');
				expect(cellN(r, 3)).toBe('08:00:2b:01:02:03:04:05');
			});

			test('inet round-trip via string param + host()', async () => {
				const r = await c.query('select host($1::inet) as h', ['192.168.0.1']);
				expect(cell0(r)).toBe('192.168.0.1');
			});

			test('IPv6 and netmask suffix preserved in inet text', async () => {
				const r = await c.query("select '2001:db8::1'::inet, '192.168.1.5/24'::inet");
				expect(cellN(r, 0)).toBe('2001:db8::1');
				expect(cellN(r, 1)).toBe('192.168.1.5/24');
			});

			test('inet[] decodes to the raw array string (array OID unregistered)', async () => {
				const r = await c.query("select '{192.168.0.1,10.0.0.1}'::inet[] as a");
				expect(cell0(r)).toBe('{192.168.0.1,10.0.0.1}');
			});

			test.todo('opt-in inet decoder -> {address,netmask,family}', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('geometric types', () => {
			test('point/box/circle/lseg/polygon/path/line decode to text literals', async () => {
				const r = await c.query(
					"select '(1,2)'::point, '(2,2),(0,0)'::box, '<(0,0),5>'::circle, '[(0,0),(1,1)]'::lseg, '((0,0),(1,1),(2,0))'::polygon, '[(0,0),(1,1)]'::path, '{1,-1,0}'::line",
				);
				expect(cellN(r, 0)).toBe('(1,2)');
				expect(cellN(r, 1)).toBe('(2,2),(0,0)');
				expect(typeof cellN(r, 2)).toBe('string');
				expect(typeof cellN(r, 3)).toBe('string');
				expect(typeof cellN(r, 4)).toBe('string');
				expect(typeof cellN(r, 5)).toBe('string');
				expect(typeof cellN(r, 6)).toBe('string');
			});

			test('point param round-trips via string literal; <@ box is geometric', async () => {
				const rt = await c.query('select $1::point as p', ['(1,2)']);
				expect(cell0(rt)).toBe('(1,2)');
				const contained = await c.query("select '(1,1)'::point <@ $1::box as x", ['(2,2),(0,0)']);
				const outside = await c.query("select '(5,5)'::point <@ $1::box as x", ['(2,2),(0,0)']);
				expect(cell0(contained)).toBe(true);
				expect(cell0(outside)).toBe(false);
			});

			test('JS object {x,y} bound to point fails 22P02 (no encoder yet)', async () => {
				const err = await caught(() => c.query('select $1::point as p', [{ x: 1, y: 2 }]));
				expect((err as PgError).code).toBe('22P02');
			});

			// The public QueryResult exposes column NAMES only (columns: string[]); field
			// dataTypeOid is not surfaced today -> consumer-side OID routing is roadmap.
			test.todo('field descriptor exposes dataTypeOid (e.g. point === 600)', () => {});
			test.todo('PostGIS geometry returns raw WKB hex string', () => {});
			test.todo('opt-in point decoder/encoder round-trip {x,y} <-> (1,2)', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('hstore (extension, dynamic OID)', () => {
			test('hstore decodes to its raw text literal (dynamic OID unregistered)', async () => {
				if (!hstoreOk) return; // extension unavailable -> skip baseline
				const r = await c.query("select 'a=>1, b=>2'::hstore as h");
				expect(cell0(r)).toBe('"a"=>"1", "b"=>"2"');
			});

			test('hstore round-trip via text param + cast', async () => {
				if (!hstoreOk) return;
				const r = await c.query('select ($1::hstore -> $2) as v', ['a=>1, b=>2', 'a']);
				expect(cell0(r)).toBe('1');
			});

			test.todo("hstore parser: 'a=>1, b=>2' -> {a:'1',b:'2'}; '' -> {}", () => {});
			test.todo('hstore quoting: embedded ,/=> inside quotes not delimiters', () => {});
			test.todo("hstore NULL: 'a=>NULL' -> {a:null}; 'a=>\"NULL\"' -> {a:'NULL'}", () => {});
			test.todo('hstore round-trip of JS object with quotes/backslash/=>', () => {});
			test.todo('dynamic OID resolution + hstore[] element-wise decode', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('misc advanced scalars — string baseline', () => {
			test('"char" (oid 18) decodes to a 1-char string', async () => {
				const r = await c.query('select \'x\'::"char" as c');
				expect(cell0(r)).toBe('x');
			});

			test('bit/varbit decode to their bit-string text', async () => {
				const r = await c.query("select B'101'::bit(3), B'101'::varbit");
				expect(cellN(r, 0)).toBe('101');
				expect(cellN(r, 1)).toBe('101');
			});

			test('pg_lsn decodes to its text form', async () => {
				const r = await c.query("select '0/16B6B50'::pg_lsn as l");
				expect(cell0(r)).toBe('0/16B6B50');
			});

			test('tsvector / tsquery decode to text', async () => {
				const r = await c.query(
					"select to_tsvector('english','the quick fox')::text as v, 'quick & fox'::tsquery::text as q",
				);
				expect(typeof cellN(r, 0)).toBe('string');
				expect(cellN(r, 0) as string).toContain('quick');
				expect(typeof cellN(r, 1)).toBe('string');
			});

			test('xml decodes to text', async () => {
				const r = await c.query("select '<a>1</a>'::xml as x");
				expect(cell0(r)).toBe('<a>1</a>');
			});

			test('money decodes to a formatted string', async () => {
				const r = await c.query("select '3.50'::money as m");
				expect(typeof cell0(r)).toBe('string');
				expect(cell0(r) as string).toContain('3.50');
			});
		});

		// ---------------------------------------------------------------------------
		describe('custom-type registration & scope isolation', () => {
			test('buildDecoders returns a NEW map and does not mutate defaultDecoders', () => {
				const before = defaultDecoders.get(1700);
				const m = buildDecoders({ 1700: (b) => `BN:${b.toString('utf8')}` });
				expect(m).not.toBe(defaultDecoders);
				expect(m.get(1700)).toBeDefined();
				expect(defaultDecoders.get(1700)).toBe(before); // unchanged (was undefined)
				expect(before).toBeUndefined();
			});

			test('buildDecoders() with no overrides returns the shared default map', () => {
				expect(buildDecoders()).toBe(defaultDecoders);
			});

			test('decoderFor always returns a callable, never undefined', () => {
				const fn = decoderFor(999999, defaultDecoders); // unknown oid
				expect(typeof fn).toBe('function');
				expect(fn(Buffer.from('hello', 'utf8'))).toBe('hello'); // asString fallback
			});

			test('a registered numeric (1700) decoder fires for every row of a result', async () => {
				const c2 = await testConnect({ types: { 1700: (b) => `N(${b.toString('utf8')})` } });
				try {
					const r = await c2.query('select g::numeric as n from generate_series(1,3) g');
					expect(r.rows.length).toBe(3);
					expect((r.rows[0] as unknown[])[0]).toBe('N(1)');
					expect((r.rows[1] as unknown[])[0]).toBe('N(2)');
					expect((r.rows[2] as unknown[])[0]).toBe('N(3)');
				} finally {
					await c2.end();
				}
			});

			test('a parser returning a non-primitive object yields that instance unchanged', async () => {
				const marker = { kind: 'bignum' };
				const c2 = await testConnect({ types: { 1700: () => marker } });
				try {
					const r = await c2.query('select 3.14::numeric as n');
					expect(cell0(r)).toBe(marker);
				} finally {
					await c2.end();
				}
			});

			test('decoder registry isolation: conn A override does not affect conn B', async () => {
				const a = await testConnect({ types: { 1700: () => 'A' } });
				const b = await testConnect(); // defaults
				try {
					const ra = await a.query('select 1.5::numeric as n');
					const rb = await b.query('select 1.5::numeric as n');
					expect(cell0(ra)).toBe('A');
					expect(cell0(rb)).toBe('1.5'); // default: numeric -> string
				} finally {
					await a.end();
					await b.end();
				}
			});

			test('custom decoder receives the raw column Buffer (text bytes)', async () => {
				let seen: Buffer | null = null;
				const c2 = await testConnect({
					types: {
						1700: (b) => {
							seen = b;
							return b.toString('utf8');
						},
					},
				});
				try {
					await c2.query('select 3.14::numeric as n');
					expect(Buffer.isBuffer(seen)).toBe(true);
					expect((seen as unknown as Buffer).toString('utf8')).toBe('3.14');
				} finally {
					await c2.end();
				}
			});

			test('mode:buffer returns (Buffer|null)[] cells so callers can self-parse', async () => {
				const r = await c.query('select 3.14::numeric as n, null::int4 as z', [], { mode: 'buffer' });
				const row = r.rows[0] as (Buffer | null)[];
				expect(Buffer.isBuffer(row[0])).toBe(true);
				expect((row[0] as Buffer).toString('utf8')).toBe('3.14');
				expect(row[1]).toBeNull();
			});

			test.todo('per-query types override applies only to that query', () => {});
			test.todo('custom SERIALIZER (encode hook) per-OID invoked on bind', () => {});
			test.todo('pgvector end-to-end register-by-name round-trip', () => {});
		});

		// ---------------------------------------------------------------------------
		describe('ALL-COMMON-TYPES round-trip matrix', () => {
			// Scalars that HAVE a non-string decoder in defaultDecoders.
			type DecCase = { oid: number; sql: string; param: unknown; expect: (v: unknown) => void };
			const decoded: DecCase[] = [
				{ oid: 16, sql: 'bool', param: true, expect: (v) => expect(v).toBe(true) },
				{ oid: 21, sql: 'int2', param: '7', expect: (v) => expect(v).toBe(7) },
				{ oid: 23, sql: 'int4', param: '12345', expect: (v) => expect(v).toBe(12345) },
				{ oid: 26, sql: 'oid', param: '42', expect: (v) => expect(v).toBe(42) },
				{ oid: 700, sql: 'float4', param: '1.5', expect: (v) => expect(v).toBe(1.5) },
				{ oid: 701, sql: 'float8', param: '2.25', expect: (v) => expect(v).toBe(2.25) },
				{ oid: 114, sql: 'json', param: '{"a":1}', expect: (v) => expect(v).toEqual({ a: 1 }) },
				{ oid: 3802, sql: 'jsonb', param: '{"b":2}', expect: (v) => expect(v).toEqual({ b: 2 }) },
			];
			for (const tc of decoded) {
				test(`decoded scalar ${tc.sql} (oid ${tc.oid}) round-trips to its JS type`, async () => {
					const r = await c.query(`select $1::${tc.sql} as v`, [tc.param]);
					tc.expect(cell0(r));
				});
			}

			test('bytea param (Buffer) uses binary format and round-trips byte-exact', async () => {
				const buf = Buffer.from([0x00, 0x01, 0x02, 0xff]);
				const r = await c.query('select $1::bytea as v', [buf]);
				expect(Buffer.isBuffer(cell0(r))).toBe(true);
				expect(Buffer.compare(cell0(r) as Buffer, buf)).toBe(0);
			});

			// Scalars that default to STRING (precision-safe / lossless text). int8 -> BigInt, temporal -> Date (below).
			const stringCases: { sql: string; param: string; eq: string }[] = [
				{ sql: 'numeric', param: '1.50', eq: '1.50' },
				{ sql: 'text', param: 'hello', eq: 'hello' },
				{ sql: 'varchar', param: 'world', eq: 'world' },
				{ sql: 'uuid', param: '00000000-0000-0000-0000-000000000001', eq: '00000000-0000-0000-0000-000000000001' },
				{ sql: 'time', param: '12:34:56', eq: '12:34:56' }, // date/timestamp default to Date now — asserted below
				{ sql: 'interval', param: '1 day', eq: '1 day' },
			];
			for (const tc of stringCases) {
				test(`string-default scalar ${tc.sql} returns exact text`, async () => {
					const r = await c.query(`select $1::${tc.sql} as v`, [tc.param]);
					expect(cell0(r)).toBe(tc.eq);
				});
			}

			test('date / timestamp / timestamptz default to a JS Date', async () => {
				for (const t of ['date', 'timestamp', 'timestamptz']) {
					const r = await c.query(`select $1::${t} as v`, ['2020-01-02 03:04:05']);
					expect(cell0(r)).toBeInstanceOf(Date);
					expect((cell0(r) as Date).toISOString()).toContain('2020-01-02');
				}
			});

			test('int8 / bigint default to a JS BigInt', async () => {
				const r = await c.query('select $1::int8 as v', ['123456789012345']);
				expect(cell0(r)).toBe(123456789012345n);
				expect(typeof cell0(r)).toBe('bigint');
			});

			test('NULL column for each representative type is strictly null, key present', async () => {
				const types = ['bool', 'int4', 'int8', 'numeric', 'text', 'float8', 'json', 'jsonb', 'uuid', 'date'];
				for (const t of types) {
					const r = await c.query(`select null::${t} as a`, [], { mode: 'object' });
					const row = r.rows[0] as Record<string, unknown>;
					expect('a' in row).toBe(true);
					expect(row.a).toBeNull();
				}
			});

			test('param NULL symmetry: JS null binds to SQL NULL and reads back null', async () => {
				const r = await c.query('select $1::int4 as a', [null]);
				expect(cell0(r)).toBeNull();
			});

			test('= ANY($1::int4[]) membership via a STRING array-literal param', async () => {
				const hit = await c.query('select 2 = ANY($1::int4[]) as x', ['{1,2,3}']);
				const miss = await c.query('select 9 = ANY($1::int4[]) as x', ['{1,2,3}']);
				expect(cell0(hit)).toBe(true);
				expect(cell0(miss)).toBe(false);
			});

			test('NUL-byte param is rejected client-side before hitting the socket', async () => {
				const err = await caught(() => c.query('select $1::text as a', [String.fromCharCode(97, 0, 98)]));
				expect((err as Error).message).toMatch(/NUL byte/);
			});
		});

		// ---------------------------------------------------------------------------
		describe('out-of-scope guards', () => {
			test('multi-statement string errors cleanly (single-statement extended protocol)', async () => {
				const err = await caught(() => c.query('select 1; select 2'));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('42601'); // syntax error at end of input
			});
		});
	});

	suite.describe('query/types-core', () => {
		// types-core — core scalar type decode/encode/NULL round-trips for Drizzle Postgres.
		// Grounded in src/encode.ts: text-format decode only; int8/numeric/money default
		// to STRING (precision-safe), bool->boolean, bytea->Buffer, ints/floats->number,
		// everything else (uuid, name, money, bit, arrays, ...) -> UTF-8 string.
		// Requires a running cluster: `bun run test:setup`. public.t is READ-ONLY.
		// --- tiny accessors honoring noUncheckedIndexedAccess ---------------------
		const { TEST_TIMEOUT, afterAll, beforeAll, caught, describe, expect, test, testConnect } = suite;
		const aCell = (r: { rows: unknown[] }, i = 0, j = 0): unknown => (r.rows[i] as unknown[])[j];

		let c: Connection;
		beforeAll(async () => {
			c = await testConnect();
		});
		afterAll(async () => {
			await c.end();
		});

		// ===========================================================================
		describe('int2 / int4 — number decode', () => {
			test('positive/negative + int2 bounds decode to JS number with exact values', async () => {
				const r = await c.query('select 1::int4 a, (-5)::int4 b, 32767::int2 c, (-32768)::int2 d');
				const row = r.rows[0] as unknown[];
				expect(row.map((x) => typeof x)).toEqual(['number', 'number', 'number', 'number']);
				expect(row).toEqual([1, -5, 32767, -32768]);
			});

			test('NULL::int4 / NULL::int2 decode to JS null, never 0/NaN', async () => {
				const r = await c.query('select NULL::int4 a, NULL::int2 b');
				expect(aCell(r, 0, 0)).toBeNull();
				expect(aCell(r, 0, 1)).toBeNull();
			});

			test('int4 boundary values round-trip exactly as numbers', async () => {
				const r = await c.query('select 2147483647::int4 a, (-2147483648)::int4 b');
				expect(aCell(r, 0, 0)).toBe(2147483647);
				expect(aCell(r, 0, 1)).toBe(-2147483648);
			});

			test('param-bind: JS 0 to $1::int4 returns 0 (not null/empty)', async () => {
				const r = await c.query('select $1::int4 a', [0]);
				expect(aCell(r)).toBe(0);
				expect(typeof aCell(r)).toBe('number');
			});

			test('beyond-int4 value rejects with PgError 22003; connection stays usable', async () => {
				const err = await caught(() => c.query('select $1::int4 a', [2147483648]));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('22003');
				const ok = await c.query('select 7::int4 a');
				expect(aCell(ok)).toBe(7);
			});

			test('oid (OID 26) decodes via asNumber to a JS number', async () => {
				const r = await c.query("select 'int4'::regtype::oid a");
				expect(typeof aCell(r)).toBe('number');
				expect(aCell(r)).toBe(23);
			});
		});

		// ===========================================================================
		describe('int8 -> BigInt; numeric / money -> precision-safe string', () => {
			test('max bigint returns a BigInt, not a rounded Number', async () => {
				const r = await c.query('select 9223372036854775807::int8 a');
				expect(typeof aCell(r)).toBe('bigint');
				expect(aCell(r)).toBe(9223372036854775807n);
			});

			test('2^53+1 round-trips as BigInt with no precision loss', async () => {
				const r = await c.query('select 9007199254740993::int8 a');
				expect(aCell(r)).toBe(9007199254740993n);
				// sanity: the Number path WOULD corrupt this; BigInt is exact
				expect(Number('9007199254740993')).toBe(9007199254740992);
			});

			test('small-scale numeric is not truncated to 0', async () => {
				const r = await c.query('select 0.0268::numeric a');
				expect(aCell(r)).toBe('0.0268');
			});

			test('huge numeric round-trips losslessly as canonical PG text', async () => {
				const r = await c.query('select 12345678901234567890.12345::numeric a');
				expect(aCell(r)).toBe('12345678901234567890.12345');
			});

			test('numeric(8,2) preserves trailing-zero scale', async () => {
				const r = await c.query('select 0.3::numeric(8,2) a');
				expect(aCell(r)).toBe('0.30');
			});

			test('COUNT(*) over t returns int8 as a BigInt', async () => {
				const r = await c.query('select count(*) a from public.t');
				expect(typeof aCell(r)).toBe('bigint');
				expect(aCell(r)).toBe(3n);
			});

			test('SUM over an int8 column returns a precision-preserving string', async () => {
				// n8 row1 = 9007199254740993, row2 = 42 -> sum 9007199254741035
				const r = await c.query('select sum(n8) a from public.t');
				expect(typeof aCell(r)).toBe('string');
				expect(aCell(r)).toBe('9007199254741035');
			});

			test('money (OID 790) falls back to raw locale string', async () => {
				const r = await c.query('select 1234.56::money a');
				expect(typeof aCell(r)).toBe('string');
				expect(aCell(r)).toMatch(/1[.,]?234[.,]56/);
			});

			test('NULL::int8 / NULL::numeric decode to JS null, never NaN', async () => {
				const r = await c.query('select NULL::int8 a, NULL::numeric b');
				expect(aCell(r, 0, 0)).toBeNull();
				expect(aCell(r, 0, 1)).toBeNull();
			});

			test('JS null param for numeric/int8 stores SQL NULL, not literal NaN', async () => {
				const r = await c.query('select ($1::numeric IS NULL) a, ($2::int8 IS NULL) b', [null, null]);
				expect(aCell(r, 0, 0)).toBe(true);
				expect(aCell(r, 0, 1)).toBe(true);
			});

			test("'NaN'::numeric returns the string 'NaN' under default decoder", async () => {
				const r = await c.query("select 'NaN'::numeric a");
				expect(aCell(r)).toBe('NaN');
				expect(typeof aCell(r)).toBe('string');
			});

			test('bigserial/int8 PK column comes back as BigInt (via temp table)', async () => {
				await c.query('create temp table tc_bs(id bigserial primary key, v text)');
				const r = await c.query("insert into tc_bs(v) values ('x') returning id");
				expect(typeof aCell(r)).toBe('bigint');
				expect(aCell(r)).toBe(1n);
				await c.query('drop table tc_bs');
			});
		});

		// ===========================================================================
		describe('float4 / float8 — number decode incl. special values', () => {
			test('float8 decodes to JS number', async () => {
				const r = await c.query('select 1.5::float8 a');
				expect(typeof aCell(r)).toBe('number');
				expect(aCell(r)).toBe(1.5);
			});

			test('MAX_SAFE_INTEGER float8 round-trips exactly', async () => {
				const r = await c.query('select 9007199254740991::float8 a');
				expect(aCell(r)).toBe(9007199254740991);
			});

			test("'NaN'::float8 decodes to JS NaN", async () => {
				const r = await c.query("select 'NaN'::float8 a");
				expect(Number.isNaN(aCell(r) as number)).toBe(true);
			});

			test("'Infinity' / '-Infinity'::float8 decode to JS Infinities", async () => {
				const r = await c.query("select 'Infinity'::float8 a, '-Infinity'::float8 b");
				expect(aCell(r, 0, 0)).toBe(Infinity);
				expect(aCell(r, 0, 1)).toBe(-Infinity);
			});

			test('NULL::float8 decodes to JS null (not NaN)', async () => {
				const r = await c.query('select NULL::float8 a');
				expect(aCell(r)).toBeNull();
			});

			test('float4 narrowing: 0.1::float4 equals Number of its emitted text', async () => {
				const r = await c.query('select 0.1::float4 a');
				expect(typeof aCell(r)).toBe('number');
				expect(aCell(r)).toBe(Number('0.1'));
			});
		});

		// ===========================================================================
		describe('bool — t/f decode and JS-boolean encode', () => {
			test('true/false decode to JS booleans', async () => {
				const r = await c.query('select true a, false b');
				expect(aCell(r, 0, 0)).toBe(true);
				expect(aCell(r, 0, 1)).toBe(false);
			});

			test('NULL::bool decodes to JS null (not false)', async () => {
				const r = await c.query('select NULL::bool a');
				expect(aCell(r)).toBeNull();
			});

			test('binding JS true/false round-trips to booleans', async () => {
				const r = await c.query('select $1::bool a, $2::bool b', [true, false]);
				expect(aCell(r, 0, 0)).toBe(true);
				expect(aCell(r, 0, 1)).toBe(false);
			});

			test('null to a boolean column stores SQL NULL, reads back null', async () => {
				await c.query('create temp table tc_bool(b boolean)');
				await c.query('insert into tc_bool(b) values ($1)', [null]);
				const r = await c.query('select b from tc_bool');
				expect(aCell(r)).toBeNull();
				await c.query('drop table tc_bool');
			});

			test('truthy/falsy bool literals are cast by PG (driver passes verbatim)', async () => {
				for (const v of ['t', 'true', 'yes', 'on', '1']) {
					const r = await c.query('select $1::bool a', [v]);
					expect(aCell(r)).toBe(true);
				}
				for (const v of ['f', 'false', 'no', 'off', '0']) {
					const r = await c.query('select $1::bool a', [v]);
					expect(aCell(r)).toBe(false);
				}
			});

			test("unrecognized 'maybe' into bool rejects with 22P02 (not silent false)", async () => {
				const err = await caught(() => c.query('select $1::bool a', ['maybe']));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('22P02');
			});

			test('bit / bit(n) fall back to asString', async () => {
				const r = await c.query("select B'101'::bit(3) a, B'1'::bit b");
				expect(aCell(r, 0, 0)).toBe('101');
				expect(aCell(r, 0, 1)).toBe('1');
			});
		});

		// ===========================================================================
		describe('text / varchar / char(n) / name — string fidelity', () => {
			test('backslash sequence "a\\nb" survives as 4 literal chars', async () => {
				const input = 'a\\nb'; // a, backslash, n, b
				const r = await c.query('select $1::text a', [input]);
				expect(aCell(r)).toBe(input);
				expect((aCell(r) as string).length).toBe(4);
			});

			test('real newline (0x0A) round-trips as a real newline byte', async () => {
				const input = 'line1\nline2';
				const r = await c.query('select $1::text a', [input]);
				expect(aCell(r)).toBe(input);
				expect((aCell(r) as string).charCodeAt(5)).toBe(0x0a);
			});

			test('multiple consecutive backslashes survive', async () => {
				const input = 'C:\\\\path';
				const r = await c.query('select $1::text a', [input]);
				expect(aCell(r)).toBe(input);
			});

			test('NULL::text -> JS null, never the string "null"', async () => {
				const r = await c.query('select NULL::text a');
				expect(aCell(r)).toBeNull();
			});

			test("empty string '' is distinct from null", async () => {
				const r = await c.query("select ''::text a, NULL::text b");
				expect(aCell(r, 0, 0)).toBe('');
				expect(aCell(r, 0, 1)).toBeNull();
			});

			test('no numeric coercion: leading zeros / digits kept as strings', async () => {
				const r = await c.query("select '007'::text a, '3'::varchar b");
				expect(aCell(r, 0, 0)).toBe('007');
				expect(aCell(r, 0, 1)).toBe('3');
				expect(typeof aCell(r, 0, 1)).toBe('string');
			});

			test("char(5) of 'ab' keeps 3 trailing blank-pad spaces", async () => {
				const r = await c.query("select 'ab'::char(5) a");
				expect(aCell(r)).toBe('ab   ');
				expect((aCell(r) as string).length).toBe(5);
			});

			test('name (OID 19) falls back to asString', async () => {
				const r = await c.query("select 'public'::name a");
				expect(aCell(r)).toBe('public');
			});

			test.todo('citext extension value -> string (extension not creatable here)', () => {});

			test('chaos: concat+varchar-cast shape returns correct rows regardless of select order', async () => {
				for (let i = 0; i < 50; i++) {
					const r = await c.query("select ('x'||$1)::varchar a, $1::int4 b", [i]);
					expect(aCell(r, 0, 0)).toBe('x' + i);
					expect(aCell(r, 0, 1)).toBe(i);
				}
			});
		});

		// ===========================================================================
		describe('bytea — hex in/out, NUL bytes, large blobs', () => {
			// a real table of the run's own, so a stateless driver keeps it between statements
			const TC_BYTEA = `tc_bytea_${Math.random().toString(36).slice(2, 8)}`;
			beforeAll(async () => {
				await c.query(`create table ${TC_BYTEA}(id serial, b bytea)`);
			});
			afterAll(async () => {
				await c.query(`drop table ${TC_BYTEA}`);
			});

			test('random ~64-byte Buffer round-trips byte-for-byte via a bytea column', async () => {
				const buf = randomBytes(64);
				const ins = await c.query(`insert into ${TC_BYTEA}(b) values ($1) returning b`, [buf]);
				const got = aCell(ins) as Buffer; // default mode runs asBytea decoder
				expect(Buffer.isBuffer(got)).toBe(true);
				expect(got.equals(buf)).toBe(true);
			});

			test('\\xdeadbeef decodes via asBytea to the right bytes', async () => {
				const r = await c.query("select '\\xdeadbeef'::bytea a");
				const got = aCell(r) as Buffer;
				expect(Buffer.isBuffer(got)).toBe(true);
				expect(got.equals(Buffer.from([0xde, 0xad, 0xbe, 0xef]))).toBe(true);
			});

			test('Buffer with NUL bytes round-trips full length (binary fmt, guard not fired)', async () => {
				const buf = Buffer.from([1, 0, 2, 0, 3]);
				const r = await c.query('select $1::bytea a', [buf]);
				const got = aCell(r) as Buffer;
				expect(got.equals(buf)).toBe(true);
				expect(got.length).toBe(5);
			});

			test('Buffer with backslash byte stores literal bytes, not bytea escape', async () => {
				const buf = Buffer.from('\\x123f', 'utf8'); // literal backslash-x-1-2-3-f text bytes
				const r = await c.query('select $1::bytea a', [buf]);
				expect((aCell(r) as Buffer).equals(buf)).toBe(true);
			});

			test('large ~80KB random Buffer round-trips (length + sha256)', async () => {
				// two halves: workerd's getRandomValues takes at most 64 KiB at a time
				const buf = Buffer.concat([randomBytes(40 * 1024), randomBytes(40 * 1024)]);
				const ins = await c.query(`insert into ${TC_BYTEA}(b) values ($1) returning b`, [buf]);
				const got = aCell(ins) as Buffer;
				expect(got.length).toBe(buf.length);
				expect(createHash('sha256').update(got).digest('hex')).toBe(createHash('sha256').update(buf).digest('hex'));
			});

			test('Buffer param and \\x hex literal produce byte-identical stored bytea', async () => {
				const buf = Buffer.from([0xab, 0xcd, 0xef, 0x01]);
				const viaParam = await c.query('select $1::bytea a', [buf]);
				const viaLiteral = await c.query("select '\\xabcdef01'::bytea a");
				expect((aCell(viaParam) as Buffer).equals(aCell(viaLiteral) as Buffer)).toBe(true);
			});

			test('NULL::bytea -> JS null', async () => {
				const r = await c.query('select NULL::bytea a');
				expect(aCell(r)).toBeNull();
			});

			test('asBytea legacy branch: a non-\\x value is decoded via utf8', async () => {
				// exercise the decoder directly (bytea_output=hex on this cluster)
				const dec = defaultDecoders.get(17)!;
				expect((dec(Buffer.from('hello', 'utf8')) as Buffer).toString('utf8')).toBe('hello');
				expect((dec(Buffer.from('\\xff00', 'utf8')) as Buffer).equals(Buffer.from([0xff, 0x00]))).toBe(true);
			});

			// A Uint8Array that is not a Buffer is how Deno, Workers and browsers hold bytes: it must reach a bytea as those
			// bytes, as a Buffer does, not as the JSON text of an object.
			test('Uint8Array param -> bytea, the same bytes', async () => {
				const r = await c.query(
					'select $1::bytea a, octet_length($1::bytea) n',
					[new Uint8Array([0xab, 0xcd, 0x00, 0x01])],
					{
						mode: 'object',
					},
				);
				const row = r.rows[0] as { a: Buffer; n: number };
				expect([...row.a]).toEqual([0xab, 0xcd, 0x00, 0x01]);
				expect(row.n).toBe(4);
			});

			test('a Uint8Array view sends only the bytes it covers', async () => {
				const view = new Uint8Array([9, 1, 2, 9]).subarray(1, 3);
				const r = await c.query('select $1::bytea a', [view]);
				expect([...(aCell(r) as Buffer)]).toEqual([1, 2]);
			});

			test('ArrayBuffer param -> bytea, the same bytes', async () => {
				const r = await c.query('select $1::bytea a', [new Uint8Array([7, 8]).buffer]);
				expect([...(aCell(r) as Buffer)]).toEqual([7, 8]);
			});
		});

		// ===========================================================================
		describe('uuid — canonical string default + override + invalid input', () => {
			const U = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';

			test('uuid decodes to canonical lowercase string (asString fallback)', async () => {
				const r = await c.query(`select '${U}'::uuid a`);
				expect(aCell(r)).toBe(U);
				expect(typeof aCell(r)).toBe('string');
			});

			test('uppercase input returns canonical lowercase (PG normalizes)', async () => {
				const r = await c.query('select $1::uuid a', [U.toUpperCase()]);
				expect(aCell(r)).toBe(U);
			});

			test("empty string '' rejects 22P02 (no ''->NULL coercion)", async () => {
				const err = await caught(() => c.query('select $1::uuid a', ['']));
				expect(err).toBeInstanceOf(PgError);
				expect((err as PgError).code).toBe('22P02');
				expect((err as PgError).message).toMatch(/invalid input syntax for type uuid/);
			});

			test("'not-a-uuid' and short uuid both reject 22P02", async () => {
				for (const bad of ['not-a-uuid', U.slice(0, -1)]) {
					const err = await caught(() => c.query('select $1::uuid a', [bad]));
					expect((err as PgError).code).toBe('22P02');
				}
			});

			test('JS null to $1::uuid -> SQL NULL, no error', async () => {
				const r = await c.query('select $1::uuid a', [null]);
				expect(aCell(r)).toBeNull();
			});

			test('braced form accepted by PG, round-trips unbraced', async () => {
				const r = await c.query(`select '{${U}}'::uuid a`);
				expect(aCell(r)).toBe(U);
			});

			test('override: register OID 2950 -> 16-byte Buffer decoder (scope isolated)', async () => {
				const uconn = await testConnect({
					types: { 2950: (b) => Buffer.from(b.toString('utf8').replace(/-/g, ''), 'hex') },
				});
				try {
					const r = await uconn.query(`select '${U}'::uuid a, 5::int4 b`);
					const got = aCell(r, 0, 0) as Buffer;
					expect(Buffer.isBuffer(got)).toBe(true);
					expect(got.length).toBe(16);
					expect(got.toString('hex')).toBe(U.replace(/-/g, ''));
					expect(aCell(r, 0, 1)).toBe(5); // other types unaffected
				} finally {
					await uconn.end();
				}
			});
		});

		// ===========================================================================
		describe('oid type values & numeric handling (unit)', () => {
			test('buildDecoders clones default map; override does not mutate defaults', () => {
				const before = defaultDecoders.get(26);
				const m = buildDecoders({ 26: () => 'custom' });
				expect(m.get(26)!(Buffer.from('1'))).toBe('custom');
				expect(defaultDecoders.get(26)).toBe(before); // untouched
				expect(m.get(23)).toBe(defaultDecoders.get(23)); // other OIDs retain defaults
			});

			test('a column whose OID has no registered decoder falls back to asString', async () => {
				// inet (OID 869) is not in the map
				const r = await c.query("select '10.0.0.1'::inet a");
				expect(aCell(r)).toBe('10.0.0.1');
			});

			test.todo('OID value above signed-int4 max handled as unsigned (roadmap probe)', () => {});
		});

		// ===========================================================================
		describe('UTF-8 fidelity, multibyte & NUL guards', () => {
			test('accented Latin + Euro sign round-trips identically', async () => {
				const s = 'café résumé naïve ÆØÅ €';
				const r = await c.query('select $1::text a', [s]);
				expect(aCell(r)).toBe(s);
			});

			test('4-byte emoji round-trips with identical codepoints', async () => {
				const s = '😀';
				const r = await c.query('select $1::text a', [s]);
				expect(aCell(r)).toBe(s);
				expect(Array.from(aCell(r) as string).length).toBe(1);
				expect((aCell(r) as string).codePointAt(0)).toBe(0x1f600);
			});

			test('parameterized accented WHERE matches the right rows', async () => {
				await c.query('create temp table tc_utf(name text)');
				await c.query("insert into tc_utf(name) values ('José'),('Jose')");
				const r = await c.query('select count(*) a from tc_utf where name = $1', ['José']);
				expect(aCell(r)).toBe(1n);
				await c.query('drop table tc_utf');
			});

			test('chaos: many rapid multibyte queries never desync/decode-error', async () => {
				const s = 'données café 日本語 😀';
				for (let i = 0; i < 300; i++) {
					const r = await c.query('select $1::text a', [s]);
					expect(aCell(r)).toBe(s);
				}
			}, TEST_TIMEOUT); // 300 sequential round-trips: needs headroom over a WAN link (see DRIZZLE_POSTGRES_TEST_TIMEOUT_MS)

			test('NUL-byte param rejected client-side with /NUL/; connection stays usable', async () => {
				const err = await caught(() => c.query('select $1::text a', ['a\0b']));
				expect((err as Error).message).toMatch(/NUL/);
				const ok = await c.query("select 'fine'::text a");
				expect(aCell(ok)).toBe('fine');
			});

			test('embedded NUL in SQL text rejected client-side; connection usable after', async () => {
				const err = await caught(() => c.query('select 1 /*\0*/ as a'));
				expect((err as Error).message).toMatch(/NUL/);
				const ok = await c.query('select 9::int4 a');
				expect(aCell(ok)).toBe(9);
			});

			test.todo('client_encoding configurable (latin1) — hardcoded utf8 today', () => {});
			test.todo('SQL_ASCII high-bit bytes without client-side decode error — roadmap', () => {});
		});

		// ===========================================================================
		describe('override hook & BigInt (config.types)', () => {
			test('int8 -> BigInt override returns a BigInt', async () => {
				const bconn = await testConnect({ types: { 20: (b) => BigInt(b.toString('utf8')) } });
				try {
					const r = await bconn.query('select 9223372036854775807::int8 a');
					expect(typeof aCell(r)).toBe('bigint');
					expect(aCell(r)).toBe(9223372036854775807n);
				} finally {
					await bconn.end();
				}
			});

			test('default int8 is a BigInt (override can still remap it)', async () => {
				const r = await c.query('select 9223372036854775807::int8 a');
				expect(aCell(r)).toBe(9223372036854775807n);
			});

			test('BigInt param encodes implicitly via String(v) (no explicit branch)', async () => {
				expect(String(9223372036854775807n)).toBe('9223372036854775807');
				const r = await c.query('select $1::int8 a', [9223372036854775807n]);
				expect(aCell(r)).toBe(9223372036854775807n);
			});

			test('int8[] / numeric[] elements keep the scalar precision defaults (BigInt / exact string)', async () => {
				const r = await c.query("select '{1,9007199254740993}'::int8[] a, '{0.1,0.2}'::numeric[] b");
				expect(aCell(r, 0, 0)).toEqual([1n, 9007199254740993n]); // past 2^53 — a Number would round to ...92
				expect(aCell(r, 0, 1)).toEqual(['0.1', '0.2']);
			});
		});

		// ===========================================================================
		describe('out-of-scope guards', () => {
			test('numeric-string into numeric(9,6) via $1::numeric succeeds (no type-deduction error)', async () => {
				await c.query('create temp table tc_num(v numeric(9,6))');
				await c.query('insert into tc_num(v) values ($1::numeric)', ['0.123456']);
				const r = await c.query('select v from tc_num');
				expect(aCell(r)).toBe('0.123456');
				await c.query('drop table tc_num');
			});

			test('overrides are raw numeric-OID keyed (no types.builtins map required)', () => {
				// The documented surface is config.types: Record<number, Decoder>.
				const m = buildDecoders({ 20: (b) => b.toString('utf8') });
				expect(m.get(20)).toBeInstanceOf(Function);
				expect((defaultDecoders as { builtins?: unknown }).builtins).toBeUndefined();
			});
		});
	});

	suite.describe('query/types-temporal-json', () => {
		// Domain: types-temporal-json
		// Pins Drizzle Postgres's decode/encode behavior for temporal (date/time/timetz/timestamp/
		// timestamptz/interval) and JSON (json/jsonb/jsonb[]) types. Grounded in
		// src/encode.ts: temporal types have no entry in defaultDecoders so they fall back
		// to asString (verbatim UTF-8 passthrough — sidesteps the TZ-shift bug class);
		// json(114)/jsonb(3802) decode via JSON.parse; params encode object/array via a
		// single JSON.stringify, Date via toISOString().
		// ---------- helpers ----------
		const { afterAll, beforeAll, caught, describe, expect, test, testConnect, testPool, withConn } = suite;
		const cell = (r: { rows: unknown[] }): unknown => (r.rows[0] as unknown[])[0];
		const objRow = (r: { rows: unknown[] }): Record<string, unknown> => r.rows[0] as Record<string, unknown>;

		// ============================================================================
		describe('temporal decode — string passthrough (ISO/UTC session)', () => {
			let c: Connection;
			beforeAll(async () => {
				c = await testConnect({ temporal: 'string' }); // this block pins the exact-text decode (now the opt-in)
				await c.query("SET datestyle = 'ISO, YMD'");
				await c.query("SET TIME ZONE 'UTC'");
				await c.query("SET intervalstyle = 'postgres'");
			});
			afterAll(async () => {
				await c.end();
			});

			test('timestamp returns the exact literal string (no Date coercion)', async () => {
				const r = await c.query("SELECT '2020-06-01 13:45:00'::timestamp");
				expect(typeof cell(r)).toBe('string');
				expect(cell(r)).toBe('2020-06-01 13:45:00');
			});

			test('generate_series over timestamp yields 4 verbatim string rows, no DST distortion', async () => {
				const r = await c.query(
					"SELECT g::timestamp AS t FROM generate_series('2020-01-01'::timestamp, '2020-01-01 03:00', '1 hour') g",
					[],
					{ mode: 'object' },
				);
				expect(r.rows.length).toBe(4);
				const vals = r.rows.map((row) => (row as Record<string, unknown>).t);
				expect(vals).toEqual([
					'2020-01-01 00:00:00',
					'2020-01-01 01:00:00',
					'2020-01-01 02:00:00',
					'2020-01-01 03:00:00',
				]);
				for (const v of vals) expect(typeof v).toBe('string');
			});

			test('large non-null timestamp select never yields spurious null', async () => {
				const r = await c.query(
					"SELECT (timestamp '2020-01-01' + (g || ' minutes')::interval)::timestamp AS t FROM generate_series(1, 200) g",
					[],
					{ mode: 'object' },
				);
				expect(r.rows.length).toBe(200);
				for (const row of r.rows) {
					const v = (row as Record<string, unknown>).t;
					expect(typeof v).toBe('string');
					expect((v as string).length).toBeGreaterThan(0);
				}
			});

			test('date returns the calendar day string verbatim (no rollover)', async () => {
				const r = await c.query("SELECT '1975-05-11'::date");
				expect(typeof cell(r)).toBe('string');
				expect(cell(r)).toBe('1975-05-11');
			});

			test('date and timestamp::date are internally consistent (no acquired time suffix)', async () => {
				const r = await c.query(
					"SELECT '2020-03-15'::date AS a, ('2020-03-15 09:00'::timestamp)::date AS b",
					[],
					{ mode: 'object' },
				);
				const row = objRow(r);
				expect(row.a).toBe('2020-03-15');
				expect(row.b).toBe('2020-03-15');
			});

			test('time (1083) returns string verbatim', async () => {
				const r = await c.query("SELECT '12:34:56'::time");
				expect(cell(r)).toBe('12:34:56');
			});

			test('timetz (1266) is handled via string fallback, not dropped', async () => {
				const r = await c.query("SELECT '12:34:56+05:30'::timetz");
				expect(typeof cell(r)).toBe('string');
				expect(cell(r)).toBe('12:34:56+05:30');
			});

			test('interval text form survives verbatim incl. leading-zero fields', async () => {
				const r = await c.query(
					"SELECT '1 year 2 mons 3 days 04:05:06'::interval AS a, '00:00:08'::interval AS b",
					[],
					{
						mode: 'object',
					},
				);
				const row = objRow(r);
				expect(row.a).toBe('1 year 2 mons 3 days 04:05:06');
				expect(row.b).toBe('00:00:08');
			});

			test('negative interval keeps full negative text, no per-component sign flip', async () => {
				const r = await c.query("SELECT '-1 day -02:00:00'::interval");
				expect(cell(r)).toBe('-1 days -02:00:00');
			});

			test('BC era is preserved in timestamp text', async () => {
				const r = await c.query("SELECT '0063-01-01 00:00:00 BC'::timestamp");
				expect(cell(r) as string).toContain('BC');
			});

			test('5-digit year survives without truncation', async () => {
				const r = await c.query("SELECT '12020-01-01'::date");
				expect(cell(r)).toBe('12020-01-01');
			});

			test('infinity / -infinity timestamps pass through as strings', async () => {
				const pos = await c.query("SELECT 'infinity'::timestamp");
				const neg = await c.query("SELECT '-infinity'::timestamp");
				expect(pos.rows[0] && cell(pos)).toBe('infinity');
				expect(cell(neg)).toBe('-infinity');
			});

			test('microsecond precision is lossless (no truncation to ms)', async () => {
				const r = await c.query("SELECT '2020-01-01 00:00:00.123456'::timestamp");
				expect(cell(r)).toBe('2020-01-01 00:00:00.123456');
			});

			test('pre-2000 timestamp decodes correctly as string', async () => {
				const r = await c.query("SELECT '1970-01-01 00:00:01'::timestamp");
				expect(cell(r)).toBe('1970-01-01 00:00:01');
			});

			test('interval with iso_8601 style renders P3M', async () => {
				const c2 = await testConnect();
				try {
					await c2.query("SET intervalstyle = 'iso_8601'");
					const r = await c2.query("SELECT '3 months'::interval");
					expect(cell(r)).toBe('P3M');
				} finally {
					await c2.end();
				}
			});
		});

		// ============================================================================
		describe('timestamptz decode — instant preserved, session-zone controls text', () => {
			test('same instant renders with the session TimeZone offset; Drizzle Postgres passes text through', async () => {
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const utc = await c.query("SELECT '2020-01-01 00:00:00+05:30'::timestamptz");
					expect(typeof cell(utc)).toBe('string');
					expect(cell(utc) as string).toContain('2019-12-31 18:30:00');

					await c.query("SET TIME ZONE 'Asia/Kolkata'");
					const ist = await c.query("SELECT '2020-01-01 00:00:00+05:30'::timestamptz");
					expect(cell(ist) as string).toContain('2020-01-01 00:00:00');

					// same instant regardless of textual offset
					expect(Date.parse(cell(utc) as string)).toBe(Date.parse(cell(ist) as string));
				}, { temporal: 'string' });
			});

			test('the same timestamptz literal selected twice decodes identically', async () => {
				await withConn(async (c) => {
					await c.query("SET TIME ZONE 'UTC'");
					const a = await c.query("SELECT '2020-06-01 12:00:00+00'::timestamptz");
					const b = await c.query("SELECT '2020-06-01 12:00:00+00'::timestamptz");
					expect(cell(a)).toBe(cell(b));
				}, { temporal: 'string' });
			});

			test('SET TIME ZONE on a pooled client affects subsequent timestamptz text', async () => {
				const pool = testPool({ max: 1, temporal: 'string' });
				try {
					const { client, release } = await pool.connect();
					try {
						await client.query("SET TIME ZONE 'UTC'");
						const utc = await client.query("SELECT '2020-01-01 00:00:00+05:30'::timestamptz");
						expect(cell(utc) as string).toContain('2019-12-31 18:30:00');
						await client.query("SET TIME ZONE 'Asia/Kolkata'");
						const ist = await client.query("SELECT '2020-01-01 00:00:00+05:30'::timestamptz");
						expect(cell(ist) as string).toContain('2020-01-01 00:00:00');
					} finally {
						release();
					}
				} finally {
					await pool.end();
				}
			});
		});

		// ============================================================================
		describe('temporal param round-trips (Date / strings)', () => {
			test('JS Date round-trips through a timestamp column as its ISO wall clock', async () => {
				await withConn(async (c) => {
					await c.query("SET datestyle = 'ISO, YMD'");
					await c.query('CREATE TEMP TABLE rt_ts(id int4 primary key, ts timestamp)');
					const d = new Date(Date.UTC(2020, 5, 1, 13, 45, 0));
					await c.query('INSERT INTO rt_ts VALUES (1, $1)', [d]);
					const r = await c.query('SELECT ts FROM rt_ts WHERE id = 1');
					// stored text is the ISO calendar/wall-clock (timestamp drops the Z offset)
					expect(cell(r)).toBe('2020-06-01 13:45:00');
				}, { temporal: 'string' });
			});

			test('JS Date round-trips through timestamptz preserving the instant under any session zone', async () => {
				await withConn(async (c) => {
					await c.query('CREATE TEMP TABLE rt_tstz(id int4 primary key, ts timestamptz)');
					const d = new Date(Date.UTC(2020, 5, 1, 13, 45, 0));
					await c.query('INSERT INTO rt_tstz VALUES (1, $1)', [d]);
					await c.query("SET TIME ZONE 'Asia/Kolkata'");
					const r = await c.query('SELECT ts FROM rt_tstz WHERE id = 1');
					expect(d.getTime()).toBe(Date.parse(cell(r) as string));
				});
			});

			test('Date bound to timestamptz works under DateStyle MDY and YMD (ISO is unambiguous)', async () => {
				for (const style of ['MDY', 'YMD']) {
					await withConn(async (c) => {
						await c.query(`SET datestyle = 'ISO, ${style}'`);
						await c.query('CREATE TEMP TABLE ds_t(id int4 primary key, ts timestamptz)');
						const d = new Date(Date.UTC(2020, 5, 1, 13, 45, 0));
						await c.query('INSERT INTO ds_t VALUES (1, $1)', [d]);
						const r = await c.query('SELECT ts FROM ds_t WHERE id = 1');
						expect(Date.parse(cell(r) as string)).toBe(d.getTime());
					});
				}
			});

			test('date-string params in BETWEEN match the same rows as the literal form', async () => {
				await withConn(async (c) => {
					await c.query('CREATE TEMP TABLE dr(id int4 primary key, d date)');
					await c.query("INSERT INTO dr VALUES (1,'2019-12-31'),(2,'2020-06-15'),(3,'2021-01-01')");
					const param = await c.query('SELECT id FROM dr WHERE d BETWEEN $1 AND $2 ORDER BY id', [
						'2020-01-01',
						'2020-12-31',
					], { mode: 'object' });
					const literal = await c.query(
						"SELECT id FROM dr WHERE d BETWEEN '2020-01-01' AND '2020-12-31' ORDER BY id",
						[],
						{
							mode: 'object',
						},
					);
					expect(param.rows).toEqual(literal.rows);
					expect(param.rows.length).toBe(1);
				});
			});

			test('ISO string with explicit offset stored to timestamptz preserves the instant; fractional seconds not split', async () => {
				await withConn(async (c) => {
					await c.query('CREATE TEMP TABLE so(id int4 primary key, ts timestamptz)');
					await c.query('INSERT INTO so VALUES (1, $1), (2, $2)', [
						'2020-01-01T00:00:00+05:00',
						'2020-01-01 00:00:00.123',
					]);
					const r = await c.query('SELECT ts FROM so WHERE id = 1');
					expect(Date.parse(cell(r) as string)).toBe(Date.parse('2020-01-01T00:00:00+05:00'));
					const r2 = await c.query('SELECT ts FROM so WHERE id = 2');
					expect(cell(r2) as string).toContain('.123');
				}, { temporal: 'string' });
			});

			test('a bogus string bound as ::timestamptz yields a clean PgError, not an encoder crash', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('SELECT $1::timestamptz', ['to_timestamp(now())']));
					expect(err).toBeInstanceOf(PgError);
				});
			});
		});

		// ============================================================================
		describe('temporal param encoding (unit, encode.ts)', () => {
			test('encodeParam(Date) yields text-format ISO bytes', () => {
				const e = encodeParam(new Date('2020-06-01T13:45:00.000Z'));
				expect(e.format).toBe(0);
				expect(e.bytes?.toString('utf8')).toBe('2020-06-01T13:45:00.000Z');
			});

			test('encodeParam(invalid Date) throws (RangeError from toISOString), not NaN bytes', () => {
				expect(() => encodeParam(new Date(undefined as unknown as number))).toThrow();
			});

			test('Date param equals the same ISO string embedded in jsonb (encoder consistency)', async () => {
				await withConn(async (c) => {
					const d = new Date('2020-06-01T13:45:00.000Z');
					const r = await c.query("SELECT ($1::text) AS a, (($2::jsonb)->>'t') AS b", [d, { t: d }], {
						mode: 'object',
					});
					const row = objRow(r);
					expect(row.a).toBe('2020-06-01T13:45:00.000Z');
					expect(row.b).toBe('2020-06-01T13:45:00.000Z');
				});
			});
		});

		// ============================================================================
		describe('temporal custom decoder override (opt-in)', () => {
			test('config.types {1114: ...} makes timestamp columns return JS Date', async () => {
				const c = await testConnect({ types: { 1114: (b) => new Date(b.toString('utf8') + 'Z') } });
				try {
					await c.query("SET datestyle = 'ISO, YMD'");
					const r = await c.query("SELECT '2020-06-01 13:45:00'::timestamp");
					const v = cell(r);
					expect(v).toBeInstanceOf(Date);
					expect((v as Date).getTime()).toBe(Date.UTC(2020, 5, 1, 13, 45, 0));
				} finally {
					await c.end();
				}
			});

			test('a timestamp inside json_build_object bypasses the OID-1114 decoder; bare column does not', async () => {
				const c = await testConnect({ types: { 1114: () => 'DECODED' } });
				try {
					await c.query("SET datestyle = 'ISO, YMD'");
					const nested = await c.query("SELECT json_build_object('t', '2020-01-01 00:00:00'::timestamp) AS j", [], {
						mode: 'object',
					});
					// nested value is plain parsed JSON string, NOT 'DECODED'
					expect((objRow(nested).j as Record<string, unknown>).t).toBe('2020-01-01T00:00:00');
					const bare = await c.query("SELECT '2020-01-01 00:00:00'::timestamp");
					expect(cell(bare)).toBe('DECODED');
				} finally {
					await c.end();
				}
			});

			test('custom timestamp decoder applies to both literal and computed-expression columns', async () => {
				const c = await testConnect({ types: { 1114: () => 'X' } });
				try {
					const r = await c.query(
						"SELECT '2020-01-01'::timestamp AS a, ('2020-01-01'::timestamp + '1 day'::interval) AS b",
						[],
						{ mode: 'object' },
					);
					const row = objRow(r);
					expect(row.a).toBe('X');
					expect(row.b).toBe('X');
				} finally {
					await c.end();
				}
			});
		});

		// ============================================================================
		describe('[roadmap] built-in temporal Date decoders', () => {
			test.todo('built-in timestamptz(1184)->Date at correct instant regardless of host TZ', () => {});
			test.todo('built-in date(1082)->Date with no negative-offset rollover', () => {});
			test.todo('parse-as-UTC option: timestamp wall clock maps to getUTCHours()', () => {});
			test.todo('sub-ms rounding rule pinned for the built-in Date decoder', () => {});
			test.todo('interval(1186) structured decoder yields a fully-zeroed object for 00:00:00', () => {});
			test.todo('Temporal.Instant / Temporal.PlainDate round-trip equivalently to Date', () => {});
		});

		// ============================================================================
		describe('json / jsonb decode to JS values', () => {
			let c: Connection;
			beforeAll(async () => {
				c = await testConnect();
			});
			afterAll(async () => {
				await c.end();
			});

			test('jsonb object and json array decode to JS values, not strings', async () => {
				const o = await c.query(`SELECT '{"a":1,"b":"x"}'::jsonb`);
				expect(cell(o)).toEqual({ a: 1, b: 'x' });
				const a = await c.query(`SELECT '[1,2,3]'::json`);
				expect(cell(a)).toEqual([1, 2, 3]);
			});

			test('empty json arrays decode to JS [] not the string "[]"', async () => {
				const r = await c.query(
					`SELECT to_jsonb(ARRAY[]::int[]) AS a, COALESCE(array_to_json(ARRAY[]::int[]),'[]')::json AS b`,
					[],
					{ mode: 'object' },
				);
				const row = objRow(r);
				expect(row.a).toEqual([]);
				expect(row.b).toEqual([]);
			});

			test('a SQL-NULL jsonb path decodes to JS null', async () => {
				const r = await c.query(`SELECT ('{"a":1}'::jsonb)->'missing'`);
				expect(cell(r)).toBeNull();
			});

			test("the JSON literal null ('null'::jsonb) decodes to JS null via JSON.parse", async () => {
				const r = await c.query(`SELECT 'null'::jsonb`);
				expect(cell(r)).toBeNull();
			});

			test('scalar JSON decodes through JSON.parse (string / boolean)', () => {
				const dec = decoderFor(3802, defaultDecoders);
				expect(dec(Buffer.from('"x"'))).toBe('x');
				expect(dec(Buffer.from('true'))).toBe(true);
			});
		});

		// ============================================================================
		describe('json / jsonb param serialization', () => {
			test('object binds to $1::jsonb and reads back deep-equal (no manual stringify)', async () => {
				await withConn(async (c) => {
					const r = await c.query('SELECT $1::jsonb AS j', [{ a: 1, b: 'x' }], { mode: 'object' });
					expect(objRow(r).j).toEqual({ a: 1, b: 'x' });
				});
			});

			// NOTE: since Option A, an UNTYPED JS array encodes as a PG '{…}' literal, so binding a JS array to jsonb
			// must DECLARE it (params:['jsonb']) — otherwise '{1,2,3}' is invalid jsonb.
			test('a jsonb-declared array binds as a JSON array [1,2,3] (params:[jsonb])', async () => {
				await withConn(async (c) => {
					const r = await c.query('SELECT $1 AS j', [[1, 2, 3]], { paramTypes: ['jsonb'], mode: 'object' });
					expect(objRow(r).j).toEqual([1, 2, 3]);
				});
			});

			test('empty jsonb-declared array reads back as JS [] (params:[jsonb])', async () => {
				await withConn(async (c) => {
					const r = await c.query('SELECT $1 AS j', [[]], { paramTypes: ['jsonb'], mode: 'object' });
					expect(objRow(r).j).toEqual([]);
				});
			});

			test('nested/object/boolean jsonb-declared arrays round-trip as proper JSON (params:[jsonb])', async () => {
				await withConn(async (c) => {
					const r1 = await c.query('SELECT $1 AS j', [[{ x: 1 }, { y: 2 }]], { paramTypes: ['jsonb'], mode: 'object' });
					expect(objRow(r1).j).toEqual([{ x: 1 }, { y: 2 }]);
					const r2 = await c.query('SELECT $1 AS j', [[true, false]], { paramTypes: ['jsonb'], mode: 'object' });
					expect(objRow(r2).j).toEqual([true, false]);
				});
			});

			test('bare JS string is sent as raw text: invalid JSON errors, pre-quoted JSON works', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('SELECT $1::jsonb', ['hello']));
					expect((err as PgError).code).toBe('22P02');
					const ok = await c.query('SELECT $1::jsonb AS j', ['"hello"'], { mode: 'object' });
					expect(objRow(ok).j).toBe('hello');
				});
			});

			test('JS boolean true bound to ::jsonb emits text "t" -> 22P02 (footgun)', async () => {
				await withConn(async (c) => {
					const err = await caught(() => c.query('SELECT $1::jsonb', [true]));
					expect((err as PgError).code).toBe('22P02');
				});
			});

			// the same text on every driver: neon-http's JSON params went as 'true'/'false', which the ::jsonb above parsed
			test('a JS boolean bound as text reads "t" / "f"', async () => {
				await withConn(async (c) => {
					const r = await c.query('SELECT $1::text AS a, $2::text AS b', [true, false], { mode: 'object' });
					expect(objRow(r)).toEqual({ a: 't', b: 'f' });
				});
			});

			test('null / undefined bound to a jsonb param send SQL NULL', async () => {
				await withConn(async (c) => {
					const r1 = await c.query('SELECT $1::jsonb AS j', [null], { mode: 'object' });
					expect(objRow(r1).j).toBeNull();
					const r2 = await c.query('SELECT $1::jsonb AS j', [undefined], { mode: 'object' });
					expect(objRow(r2).j).toBeNull();
				});
			});

			test('empty object {} binds without invalid-input error', async () => {
				await withConn(async (c) => {
					const r = await c.query('SELECT $1::jsonb AS j', [{}], { mode: 'object' });
					expect(objRow(r).j).toEqual({});
				});
			});

			test('undefined-valued keys are omitted per JSON.stringify semantics', async () => {
				await withConn(async (c) => {
					const r = await c.query('SELECT $1::jsonb AS j', [{ a: 1, b: undefined }], { mode: 'object' });
					expect(objRow(r).j).toEqual({ a: 1 });
				});
			});
		});

		// ============================================================================
		describe('bigint-in-json precision', () => {
			test('default JSON.parse loses precision above 2^53 (documented lossy behavior)', async () => {
				await withConn(async (c) => {
					const r = await c.query("SELECT json_build_object('big', 9007199254740993::int8) AS j", [], {
						mode: 'object',
					});
					expect((objRow(r).j as Record<string, unknown>).big).toBe(9007199254740992);
				});
			});

			test('column-level int8 is lossless (decodes to BigInt)', async () => {
				await withConn(async (c) => {
					const r = await c.query('SELECT 9007199254740993::int8');
					expect(cell(r)).toBe(9007199254740993n);
				});
			});

			test('numeric/timestamp nested in row_to_json are raw JSON, not re-run through per-OID parsers', async () => {
				const c = await testConnect({ types: { 1700: () => 'NUM_DECODED' } });
				try {
					await c.query("SET datestyle = 'ISO, YMD'");
					const r = await c.query('SELECT row_to_json(t) AS j FROM (SELECT 1.5::numeric AS n) t', [], {
						mode: 'object',
					});
					// nested numeric is the raw JSON number 1.5, NOT 'NUM_DECODED'
					expect((objRow(r).j as Record<string, unknown>).n).toBe(1.5);
				} finally {
					await c.end();
				}
			});

			test('overriding OID 3802 with a raw-text parser preserves a bigint exactly', async () => {
				const c = await testConnect({ types: { 3802: (b) => b.toString('utf8') } });
				try {
					const r = await c.query("SELECT jsonb_build_object('big', 9007199254740993::int8)");
					expect(cell(r) as string).toContain('9007199254740993');
				} finally {
					await c.end();
				}
			});
		});

		// ============================================================================
		describe('json parser override / raw passthrough', () => {
			test('config.types {3802: raw} returns exact raw JSON text incl. scalar JSON', async () => {
				const c = await testConnect({ types: { 3802: (b) => b.toString('utf8') } });
				try {
					const r = await c.query(`SELECT '"x"'::jsonb`);
					expect(cell(r)).toBe('"x"');
				} finally {
					await c.end();
				}
			});

			test('buildDecoders merges per-OID overrides without clobbering base map', () => {
				const id = (b: Buffer): unknown => b;
				const m = buildDecoders({ 114: id, 3802: id });
				// overrides are applied (wrapped to the internal offset form), so they run instead of the
				// default json decoder — verify by behavior rather than function identity.
				expect((decoderFor(114, m)(Buffer.from('hi')) as Buffer).toString()).toBe('hi');
				expect((decoderFor(3802, m)(Buffer.from('yo')) as Buffer).toString()).toBe('yo');
				// unrelated OIDs keep defaults: int4 still decodes to number
				expect(decoderFor(23, m)(Buffer.from('42'))).toBe(42);
				// and the base map itself is untouched
				expect(decoderFor(114, defaultDecoders)).not.toBe(id);
			});
		});

		// ============================================================================
		describe('double-encoding footgun guard', () => {
			test('object inserted into a jsonb column round-trips as object (no double-escape), incl. concurrent pool inserts', async () => {
				const pool = testPool({ max: 4 });
				try {
					const setup = await pool.connect();
					try {
						await setup.client.query('CREATE TABLE IF NOT EXISTS de_probe(id int4 primary key, j jsonb)');
					} finally {
						setup.release();
					}
					// unique id space to avoid collisions; clean up after.
					const base = 900000;
					await Promise.all(
						Array.from(
							{ length: 8 },
							(_, i) =>
								pool.query('INSERT INTO de_probe(id, j) VALUES ($1, $2)', [base + i, { a: i, nested: { b: 'x' } }]),
						),
					);
					for (let i = 0; i < 8; i++) {
						const r = await pool.query('SELECT j FROM de_probe WHERE id = $1', [base + i], { mode: 'object' });
						expect((r.rows[0] as unknown as Record<string, unknown>).j).toEqual({ a: i, nested: { b: 'x' } });
					}
					await pool.query('DELETE FROM de_probe WHERE id >= $1 AND id < $2', [base, base + 100]);
					const drop = await pool.connect();
					try {
						await drop.client.query('DROP TABLE IF EXISTS de_probe');
					} finally {
						drop.release();
					}
				} finally {
					await pool.end();
				}
			});

			test('a pre-stringified JSON string via the string param path is single-encoded', async () => {
				await withConn(async (c) => {
					const r = await c.query('SELECT $1::jsonb AS j', [JSON.stringify({ a: 1 })], { mode: 'object' });
					expect(objRow(r).j).toEqual({ a: 1 });
				});
			});
		});

		// ============================================================================
		describe('jsonb[] (array-of-json column)', () => {
			test('a JS array of objects now binds to a jsonb[] column (Option A + object-element JSON)', async () => {
				await withConn(async (c) => {
					await c.query('CREATE TEMP TABLE ja(id int4 primary key, jba jsonb[])');
					// untyped array -> arrayLiteral, object elements JSON.stringify'd -> {"{\"x\":1}","{\"y\":2}"}; the INSERT target types $1 as jsonb[]
					await c.query('INSERT INTO ja VALUES (1, $1)', [[{ x: 1 }, { y: 2 }]]);
					expect((await c.query('SELECT cardinality(jba) FROM ja WHERE id = 1')).rows[0]![0]).toBe(2);
				});
			});

			test('reading a jsonb[] column parses each element (wire OID 3807 binds the array decoder)', async () => {
				await withConn(async (c) => {
					await c.query('CREATE TEMP TABLE ja2(id int4 primary key, jba jsonb[])');
					await c.query(`INSERT INTO ja2 VALUES (1, ARRAY['{"a":1}'::jsonb, '{"b":2}'::jsonb])`);
					const r = await c.query('SELECT jba FROM ja2 WHERE id = 1');
					expect(cell(r)).toEqual([{ a: 1 }, { b: 2 }]);
				});
			});
		});

		// ============================================================================
		describe('comparison / cast ergonomics + out-of-scope guards', () => {
			test('= $1::json fails (no json equality op); ::jsonb succeeds', async () => {
				await withConn(async (c) => {
					await c.query('CREATE TEMP TABLE jc(id int4 primary key, j json)');
					await c.query(`INSERT INTO jc VALUES (1, '{"a":1}')`);
					const err = await caught(() => c.query('SELECT id FROM jc WHERE j = $1::json', [{ a: 1 }]));
					expect((err as PgError).code).toBe('42883');
					const ok = await c.query('SELECT id FROM jc WHERE j::jsonb = $1::jsonb', [{ a: 1 }], { mode: 'object' });
					expect(ok.rows.length).toBe(1);
				});
			});

			test('jsonb keys are never rewritten — returned verbatim incl. underscores and backslashes', async () => {
				await withConn(async (c) => {
					const r = await c.query(`SELECT '{"a_b":1,"c\\\\d":2}'::jsonb AS j`, [], { mode: 'object' });
					const j = objRow(r).j as Record<string, unknown>;
					expect(j.a_b).toBe(1);
					expect(j['c\\d']).toBe(2);
				});
			});

			test('temporal/JSON decoding flows only through the extended-protocol query path', async () => {
				await withConn(async (c) => {
					const r = await c.query(`SELECT '{"a":1}'::jsonb AS j`, [], { mode: 'object' });
					expect(objRow(r).j).toEqual({ a: 1 });
				});
			});
		});
	});
}

/** Runs the shared driver tests on `driver`, then its own tests */
export function runCommonTests(driver: Driver, { runner, skipTests, addTests }: SuiteOptions<Suite>): void {
	const suite = suiteFor(driver, runner, skipTests);
	if (driver.setup) runner.beforeAll(() => driver.setup!(), 120_000);
	if (driver.teardown) runner.afterAll(() => driver.teardown!(), 120_000);
	tests(suite);
	// the driver's own tests are never skipped
	addTests?.(suiteFor(driver, runner));
	suite.checkSkips();
}
