// The compat entries under the clients they stand in for: Kysely's PostgresDialect, @prisma/adapter-pg (Prisma 7) and
// Prisma 8's own Postgres driver.
import { PrismaPg as AdapterPg } from '@prisma/adapter-pg';
import postgresDriver from '@prisma/orm-target-postgres/driver/runtime';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AbortedTransactionError, type Generated, Kysely, PostgresDialect, sql } from 'kysely';
import { type Migration, Migrator } from 'kysely/migration';
import pg from 'pg';
import { createPool, Cursor, type KyselyPool, type KyselyPoolOptions } from '../../src/compat/kysely-node.ts';
import { PrismaPg, type PrismaPgAdapter, type SqlQuery } from '../../src/compat/prisma7-node.ts';
import { createPool as createPrismaPool, type PrismaPgPool } from '../../src/compat/prisma8-node.ts';
import { TEST_CONFIG, VARIANT, withConn } from '../helpers/db.ts';

describe('compat-kysely', () => {
	// @drizzle-team/postgres/compat-kysely under Kysely's own PostgresDialect: queries, results and errors as
	// Kysely expects them; standalone queries shared across the pool; transactions, savepoints, streams and the
	// abort strategies on one held connection.
	const T = `kysely_${process.pid}`;
	interface DB {
		[T]: {
			id: Generated<number>;
			name: string;
			n8: string | null;
			amount: string | null;
			at: Date | null;
			tags: string[] | null;
			data: unknown;
		};
	}
	const appName = () => `kysely-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
	const backends = async (app: string) =>
		withConn(async (c) =>
			Number(
				((await c.query('select count(*) from pg_stat_activity where application_name = $1', [app]))
					.rows[0] as unknown[])[0],
			)
		);
	const kysely = (o: Parameters<typeof createPool>[0] & object = {}, options?: KyselyPoolOptions) => {
		const pool = createPool({ ...TEST_CONFIG, decode: VARIANT, ...o }, options);
		return { pool, db: new Kysely<DB>({ dialect: new PostgresDialect({ pool, cursor: Cursor }) }) };
	};
	let pool: KyselyPool;
	let db: Kysely<DB>;
	beforeAll(async () => {
		({ pool, db } = kysely({ max: 4 }));
		await db.schema.createTable(T)
			.addColumn('id', 'serial', (c) => c.primaryKey())
			.addColumn('name', 'text', (c) => c.notNull())
			.addColumn('n8', 'int8')
			.addColumn('amount', 'numeric')
			.addColumn('at', 'timestamptz')
			.addColumn('tags', sql`text[]`)
			.addColumn('data', 'jsonb')
			.execute();
		await db.insertInto(T).values([
			{
				name: 'a',
				n8: '9007199254740993',
				amount: '12.50',
				at: new Date('2024-02-03T12:34:56.789Z'),
				tags: ['x'],
				data: { k: [1] },
			},
			{ name: 'b' },
		]).execute();
	});
	afterAll(async () => {
		await db?.schema.dropTable(T).ifExists().execute();
		await db?.destroy();
	});

	test('rows are objects, int8 is a string, other types as the driver decodes them', async () => {
		const r = await db.selectFrom(T).selectAll().where('name', '=', 'a').executeTakeFirstOrThrow();
		expect(r).toEqual({
			id: 1,
			name: 'a',
			n8: '9007199254740993',
			amount: '12.50',
			at: new Date('2024-02-03T12:34:56.789Z'),
			tags: ['x'],
			data: { k: [1] },
		});
	});

	test('the int8 config wins over the string default', async () => {
		const { db: big } = kysely({ int8: 'bigint' });
		try {
			const r = await big.selectFrom(T).select('n8').where('name', '=', 'a').executeTakeFirstOrThrow();
			expect(r.n8 as unknown).toBe(9007199254740993n);
		} finally {
			await big.destroy();
		}
	});

	test('affected rows and returning', async () => {
		const ins = await db.insertInto(T).values({ name: 'c' }).returning('id').executeTakeFirstOrThrow();
		const up = await db.updateTable(T).set({ name: 'c2' }).where('id', '=', ins.id).executeTakeFirstOrThrow();
		expect(up.numUpdatedRows).toBe(1n);
		const del = await db.deleteFrom(T).where('id', '=', ins.id).executeTakeFirstOrThrow();
		expect(del.numDeletedRows).toBe(1n);
	});

	test('errors keep their SQLSTATE', async () => {
		const e = await sql`select * from missing_${sql.raw(T)}`.execute(db).catch((x) => x);
		expect((e as { code?: string }).code).toBe('42P01');
	});

	test('standalone queries share connections: no checkout per query', async () => {
		const app = appName();
		const { pool: p, db: k } = kysely({ max: 2, applicationName: app });
		try {
			const rs = await Promise.all(
				Array.from({ length: 200 }, (_, i) => sql<{ v: number }>`select ${i}::int4 v`.execute(k)),
			);
			expect(rs.map((r) => r.rows[0]!.v)).toEqual(Array.from({ length: 200 }, (_, i) => i));
			expect(await backends(app)).toBe(2);
			const held = [await p.pool.connect(), await p.pool.connect()];
			expect(Math.max(...held.map((h) => h.client.stats.maxInflight))).toBeGreaterThan(1);
			for (const h of held) h.release();
		} finally {
			await k.destroy();
		}
	});

	test('a transaction holds one backend from begin to commit, alongside shared queries', async () => {
		const pids = await db.transaction().execute(async (tx) => {
			const a = await sql<{ pid: number; x: string }>`select pg_backend_pid() pid, txid_current()::text x`.execute(tx);
			await Promise.all(Array.from({ length: 20 }, () => sql`select 1`.execute(db))); // shared, meanwhile
			await tx.insertInto(T).values({ name: 'tx' }).execute();
			const b = await sql<{ pid: number; x: string }>`select pg_backend_pid() pid, txid_current()::text x`.execute(tx);
			return [a.rows[0], b.rows[0]];
		});
		expect(pids[1]).toEqual(pids[0]);
		expect(await db.selectFrom(T).select('name').where('name', '=', 'tx').execute()).toEqual([{ name: 'tx' }]);
		await db.deleteFrom(T).where('name', '=', 'tx').execute();
	});

	test('rollback on throw, isolation level and access mode', async () => {
		await db.transaction().execute(async (tx) => {
			await tx.insertInto(T).values({ name: 'gone' }).execute();
			throw new Error('boom');
		}).catch(() => {});
		expect(await db.selectFrom(T).select('name').where('name', '=', 'gone').execute()).toEqual([]);
		const iso = await db.transaction().setIsolationLevel('serializable').setAccessMode('read only').execute((tx) =>
			sql<
				{ i: string; ro: string }
			>`select current_setting('transaction_isolation') i, current_setting('transaction_read_only') ro`
				.execute(tx)
		);
		expect(iso.rows[0]).toEqual({ i: 'serializable', ro: 'on' });
	});

	test('controlled transaction with a savepoint rolled back', async () => {
		const tx = await db.startTransaction().execute();
		await tx.insertInto(T).values({ name: 'sp1' }).execute();
		const sp = await tx.savepoint('s1').execute();
		await sp.insertInto(T).values({ name: 'sp2' }).execute();
		await sp.rollbackToSavepoint('s1').execute();
		await tx.commit().execute();
		expect((await db.selectFrom(T).select('name').where('name', 'in', ['sp1', 'sp2']).execute()).map((r) => r.name))
			.toEqual(['sp1']);
		await db.deleteFrom(T).where('name', '=', 'sp1').execute();
	});

	test('committing an aborted transaction throws AbortedTransactionError', async () => {
		const tx = await db.startTransaction().execute();
		await sql`select 1/0`.execute(tx).catch(() => {});
		expect(await tx.commit().execute().catch((e) => e)).toBeInstanceOf(AbortedTransactionError);
	});

	test('stream outside a transaction', async () => {
		const ids: number[] = [];
		for await (const r of db.selectFrom(T).select('id').orderBy('id').stream(1)) ids.push(r.id);
		expect(ids).toEqual([1, 2]);
	});

	test('stream inside a transaction sees its uncommitted rows', async () => {
		const names = await db.transaction().execute(async (tx) => {
			await tx.insertInto(T).values({ name: 'uncommitted' }).execute();
			const out: string[] = [];
			for await (const r of tx.selectFrom(T).select('name').orderBy('id').stream(2)) out.push(r.name);
			throw Object.assign(new Error('rollback'), { out });
		}).catch((e: { out: string[] }) => e.out);
		expect(names).toEqual(['a', 'b', 'uncommitted']);
	});

	// Kysely's 'cancel query' / 'kill session' read the lease's backend pid, then signal that backend from another
	// lease. The pid query pins the lease, so the pid is the backend its next query runs on.
	test('pg_backend_pid() pins the lease to the backend it reports', async () => {
		const client = await pool.connect();
		try {
			const r = await client.query('select pg_backend_pid() pid');
			const pid = (r.rows[0] as { pid: number }).pid;
			expect(client._conn?.backendKey?.pid).toBe(pid);
			await Promise.all(Array.from({ length: 20 }, () => sql`select 1`.execute(db))); // shared, meanwhile
			expect(((await client.query('select pg_backend_pid() pid')).rows[0] as { pid: number }).pid).toBe(pid);
		} finally {
			client.release();
		}
	});

	test("'cancel query' stops the query on the server", async () => {
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 200);
		const err = await sql`select pg_sleep(5) /* cancel-me */`
			.execute(db, { signal: ac.signal, inflightQueryAbortStrategy: 'cancel query' })
			.catch((e) => e as Error);
		expect(err).toBeInstanceOf(Error);
		let running = 1;
		for (let i = 0; i < 50 && running; i++) {
			await new Promise((r) => setTimeout(r, 20));
			running = (await sql<{ n: number }>`
				select count(*)::int4 n from pg_stat_activity where query like '%cancel-me%' and state = 'active' and pid <> pg_backend_pid()`
				.execute(db)).rows[0]!.n;
		}
		expect(running).toBe(0);
	});

	test("'cancel query' twice in a row cancels the right query both times", async () => {
		for (let round = 0; round < 2; round++) {
			const ac = new AbortController();
			setTimeout(() => ac.abort(), 150);
			const tag = `twice-${round}`;
			await sql`select pg_sleep(5), ${tag}::text`
				.execute(db, { signal: ac.signal, inflightQueryAbortStrategy: 'cancel query' })
				.catch(() => {});
			let running = 1;
			for (let i = 0; i < 50 && running; i++) {
				await new Promise((r) => setTimeout(r, 20));
				running = (await sql<{ n: number }>`
					select count(*)::int4 n from pg_stat_activity
					where query like 'select pg_sleep(5), $1%' and state = 'active' and pid <> pg_backend_pid()`
					.execute(db)).rows[0]!.n;
			}
			expect(running).toBe(0);
		}
	});

	// autoName: each distinct SQL gets a statement name, so the server keeps it prepared on the connection.
	test('autoName (the default) prepares each distinct SQL once per connection', async () => {
		const text = db.selectFrom(T).select(['name', 'n8']).where('id', '=', 0).compile().sql; // only this test runs it
		const prepared = await db.transaction().execute(async (tx) => {
			for (let i = 1; i <= 3; i++) await tx.selectFrom(T).select(['name', 'n8']).where('id', '=', i).execute();
			return sql<{ name: string }>`select name from pg_prepared_statements where statement = ${text}`.execute(tx);
		});
		expect(prepared.rows).toHaveLength(1); // three executions, one statement
		expect(prepared.rows[0]!.name).toMatch(/^_k/);
	});

	test('autoName: false sends every query unnamed', async () => {
		const { db: k } = kysely({}, { autoName: false });
		try {
			const prepared = await k.transaction().execute(async (tx) => {
				await tx.selectFrom(T).select('name').where('id', '=', 1).execute();
				return sql<{ n: number }>`select count(*)::int4 n from pg_prepared_statements`.execute(tx);
			});
			expect(prepared.rows[0]!.n).toBe(0);
		} finally {
			await k.destroy();
		}
	});

	// autoName's default is the pool's own `prepare`: behind a pooler no names are attached at all (not
	// attached and then dropped by the driver), and a pooled URL with an explicit prepare: true names again.
	test('autoName follows pool.prepare', async () => {
		const url =
			`postgres://${TEST_CONFIG.user}:${TEST_CONFIG.password}@${TEST_CONFIG.host}:${TEST_CONFIG.port}/${TEST_CONFIG.database}?pgbouncer=true`;
		for (const [extra, wantNamed] of [[{}, false], [{ prepare: true }, true]] as const) {
			const pool = createPool({ url, decode: VARIANT, ...extra });
			expect([pool.pool.behindPooler, pool.pool.prepare]).toEqual([true, wantNamed]);
			const names: Array<string | undefined> = [];
			const execute = pool.pool.execute.bind(pool.pool);
			pool.pool.execute = ((sql: string, params: unknown[], opts?: { name?: string }) => {
				names.push(opts?.name);
				return execute(sql, params, opts as never);
			}) as typeof pool.pool.execute;
			const k = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
			try {
				await k.selectFrom(T).select('name').where('id', '=', 1).execute();
				expect(names).toHaveLength(1);
				expect(names[0] === undefined).toBe(!wantNamed);
			} finally {
				await k.destroy();
			}
		}
	});

	test('a pooled URL (?pgbouncer=true) sends every query unnamed, autoName or not', async () => {
		const url =
			`postgres://${TEST_CONFIG.user}:${TEST_CONFIG.password}@${TEST_CONFIG.host}:${TEST_CONFIG.port}/${TEST_CONFIG.database}?pgbouncer=true`;
		const k = new Kysely<DB>({ dialect: new PostgresDialect({ pool: createPool({ url, decode: VARIANT }) }) });
		try {
			const prepared = await k.transaction().execute(async (tx) => {
				await tx.selectFrom(T).select('name').where('id', '=', 1).execute();
				return sql<{ n: number }>`select count(*)::int4 n from pg_prepared_statements`.execute(tx);
			});
			expect(prepared.rows[0]!.n).toBe(0);
		} finally {
			await k.destroy();
		}
	});

	test('introspection', async () => {
		const t = (await db.introspection.getTables()).find((x) => x.name === T)!;
		expect(t.columns.map((c) => `${c.name}:${c.dataType}`)).toEqual([
			'id:int4',
			'name:text',
			'n8:int8',
			'amount:numeric',
			'at:timestamptz',
			'tags:_text',
			'data:jsonb',
		]);
	});

	test('migrator', async () => {
		const migrations: Record<string, Migration> = {
			'001': {
				up: (k) => k.schema.createTable(`${T}_m`).addColumn('id', 'integer').execute(),
				down: (k) => k.schema.dropTable(`${T}_m`).execute(),
			},
		};
		const m = new Migrator({
			db,
			provider: { getMigrations: async () => migrations },
			migrationTableName: `${T}_migrations`,
			migrationLockTableName: `${T}_lock`,
		});
		const up = await m.migrateToLatest();
		expect(up.error).toBeUndefined();
		expect(up.results?.map((r) => r.status)).toEqual(['Success']);
		expect((await m.migrateDown()).error).toBeUndefined();
		await db.schema.dropTable(`${T}_migrations`).execute();
		await db.schema.dropTable(`${T}_lock`).execute();
	});

	test('a lease released with destroy closes its held connection', async () => {
		const client = await pool.connect();
		await client.query('begin');
		const conn = client._conn!;
		client.release(true);
		for (let i = 0; i < 50 && conn.state !== 'closed'; i++) await new Promise((r) => setTimeout(r, 10));
		expect(conn.state).toBe('closed');
		expect(await sql<{ one: number }>`select 1 one`.execute(db).then((r) => r.rows)).toEqual([{ one: 1 }]);
	});
});

describe('compat-prisma7 matches @prisma/adapter-pg', () => {
	// @drizzle-team/postgres/compat-prisma7 against @prisma/adapter-pg (on pg) — the adapter it replaces: the same
	// SQL through both must give the same columnNames, columnTypes, rows and error causes. Plus transactions as
	// Prisma drives them, and standalone statements shared across the pool.
	const T = `prisma7_${process.pid}`;
	const ENUM = `${T}_mood`;
	type Adapter = Pick<PrismaPgAdapter, 'queryRaw' | 'executeRaw' | 'startTransaction' | 'executeScript'>;
	const q = (sql: string, args: unknown[] = [], argTypes?: SqlQuery['argTypes']): SqlQuery => ({
		sql,
		args,
		argTypes: argTypes ?? args.map(() => ({ scalarType: 'unknown', arity: 'scalar' })),
	});
	const caught = async (p: Promise<unknown>) =>
		p.then(() => undefined, (e: unknown) => e as Error & { cause?: unknown });
	// One row per type family; each value also appears NULL-free and, for arrays, with a NULL element.
	const MATRIX: Array<[string, string]> = [
		['integers', 'select 1::int2 a, 2147483647::int4 b, 9223372036854775807::int8 c, 26::oid d'],
		['floats', "select 3.25::float4 a, 2.718281828459045::float8 b, 'NaN'::float8 c, '-Infinity'::float8 d"],
		['numeric, money', 'select 12345.6789::numeric a, 0.1::numeric(10,2) b, 12.34::money c'],
		['bool', 'select true a, false b, null::bool c'],
		['text family', "select 'hi'::text a, 'v'::varchar b, 'abc'::char(5) c, 'nm'::name d, 'café ☕ 😀'::text e"],
		['bytea', "select '\\xdeadbeef'::bytea a, ''::bytea b"],
		['uuid', "select 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid a"],
		[
			'date, time',
			"select '2024-02-03'::date a, '12:34:56.789'::time b, '12:34:56+02'::timetz c, '0044-03-15 BC'::date d",
		],
		['timestamp', "select '2024-02-03 12:34:56.789'::timestamp a, '2024-02-03 12:34:56'::timestamp b"],
		['timestamptz', "select '2024-02-03 12:34:56.789+00'::timestamptz a, '2024-02-03 23:59:59+05'::timestamptz b"],
		[
			'json',
			`select '{"a":[1,2,{"b":null}],"big":9007199254740993}'::json a, '{"z":1,"a":2}'::jsonb b, 'null'::jsonb c`,
		],
		[
			'network, bit, xml',
			"select '10.0.0.1'::inet a, '10.0.0.0/8'::cidr b, B'101'::bit(3) c, B'1101'::varbit d, '<a>1</a>'::xml e",
		],
		[
			'int arrays',
			'select array[1,2,null]::int2[] a, array[1,2]::int4[] b, array[9223372036854775807,null]::int8[] c, array[26]::oid[] d',
		],
		[
			'float, numeric arrays',
			'select array[1.5,null]::float4[] a, array[2.5]::float8[] b, array[1.10,null]::numeric[] c, array[1.5]::money[] d',
		],
		[
			'bool, text arrays',
			`select array[true,null] a, array['a','b "q"','c,d',null,'']::text[] b, array['x']::varchar[] c, array['ab']::char(3)[] d, array['n']::"char"[] e`,
		],
		[
			'uuid, bytea arrays',
			"select array['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11']::uuid[] a, array['\\xdead'::bytea, null] b",
		],
		[
			'temporal arrays',
			"select array['2024-02-03'::date,null] a, array['12:00'::time] b, array['2024-02-03 12:00'::timestamp] c, array['2024-02-03 12:00+00'::timestamptz] d",
		],
		['json arrays', `select array['{"a":1}'::json, null] a, array['[1,"x"]'::jsonb] b`],
		[
			'network, bit, xml arrays',
			"select array['10.0.0.1'::inet] a, array['10.0.0.0/8'::cidr] b, array[B'1'::bit(1)] c, array[B'10'::varbit] d",
		],
		['enums', `select 'happy'::${ENUM} a, array['happy','sad']::${ENUM}[] b`],
		['nulls', 'select null::int4 a, null::text b, null::timestamptz c, null::jsonb d, null::int4[] e'],
		['empty result', 'select 1 a where false'],
	];
	let theirs: Adapter;
	let ours: PrismaPgAdapter;
	beforeAll(async () => {
		theirs = (await new AdapterPg({ ...TEST_CONFIG, max: 4 } as never).connect()) as unknown as Adapter;
		ours = await new PrismaPg({ ...TEST_CONFIG, decode: VARIANT, max: 4 }).connect();
		await withConn(async (c) => {
			await c.query(`drop type if exists ${ENUM} cascade`);
			await c.query(`create type ${ENUM} as enum ('happy', 'sad')`);
			await c.query(
				`create table ${T} (id int primary key, name text not null unique, parent int references ${T}(id))`,
			);
		});
	});
	afterAll(async () => {
		await withConn(async (c) => {
			await c.query(`drop table if exists ${T}`);
			await c.query(`drop type if exists ${ENUM}`);
		});
		await (theirs as unknown as { dispose(): Promise<void> } | undefined)?.dispose();
		await ours?.dispose();
	});

	for (const [name, sql] of MATRIX) {
		test(`queryRaw: ${name}`, async () => {
			const [a, b] = [await theirs.queryRaw(q(sql)), await ours.queryRaw(q(sql))];
			expect(b).toEqual(a);
		});
	}

	test('the same values from a re-executed (prepared) statement', async () => {
		const sql = "select $1::int8 a, $2::timestamptz b, '2024-02-03'::date c, 12.5::numeric d";
		const args = ['9007199254740993', '2024-02-03 12:00:00+00'];
		for (let i = 0; i < 3; i++) expect(await ours.queryRaw(q(sql, args))).toEqual(await theirs.queryRaw(q(sql, args)));
	});

	test('arguments convert alike: datetime, date, time, bytes, lists', async () => {
		const d = new Date('2024-02-03T12:34:56.789Z');
		const query = q('select $1::timestamptz a, $2::date b, $3::time c, $4::bytea d, $5::int4[] e, $6::text f', [
			d,
			d.toISOString(),
			d,
			Buffer.from([1, 2, 255]).toString('base64'),
			[1, 2, 3],
			'x',
		], [
			{ scalarType: 'datetime', dbType: 'TIMESTAMPTZ', arity: 'scalar' },
			{ scalarType: 'datetime', dbType: 'DATE', arity: 'scalar' },
			{ scalarType: 'datetime', dbType: 'TIME', arity: 'scalar' },
			{ scalarType: 'bytes', arity: 'scalar' },
			{ scalarType: 'int', arity: 'list' },
			{ scalarType: 'string', arity: 'scalar' },
		]);
		expect(await ours.queryRaw(query)).toEqual(await theirs.queryRaw(query));
	});

	test('unsupported column types fail alike', async () => {
		for (const sql of ["select '1 day'::interval a", 'select point(1,2) a', 'select \'x\'::"char" a']) {
			const [a, b] = [await caught(theirs.queryRaw(q(sql))), await caught(ours.queryRaw(q(sql)))];
			expect(a?.name).toBe('DriverAdapterError');
			expect(b?.name).toBe('DriverAdapterError');
			expect(b?.cause).toEqual(a?.cause);
		}
	});

	test('database errors map to the same causes', async () => {
		await theirs.executeRaw(q(`insert into ${T} values (1, 'a', null)`));
		const cases = [
			`insert into ${T} values (1, 'b', null)`, // unique (pkey)
			`insert into ${T} values (2, 'a', null)`, // unique (name)
			`insert into ${T} values (3, null, null)`, // not null
			`insert into ${T} values (4, 'd', 99)`, // foreign key
			`select * from missing_${T}`, // no table
			`select nope from ${T}`, // no column
			"select 'x'::int", // invalid input
			'select 2147483647::int4 + 1', // out of range
			'selec 1', // syntax error: the generic postgres kind
			'select 1/0', // the generic postgres kind
		];
		for (const sql of cases) {
			const [a, b] = [await caught(theirs.executeRaw(q(sql))), await caught(ours.executeRaw(q(sql)))];
			expect(b?.name).toBe(a?.name);
			expect(b?.cause).toEqual(a?.cause);
		}
		await theirs.executeRaw(q(`delete from ${T}`));
	});

	// 28000 (access denied) and 53300 (too many connections) are not here: the test role is a superuser, which no
	// connection limit stops, and refusing its login would take a pg_hba entry of the server's own
	test('more errors map alike: value too long, missing and duplicate database, an unreachable server', async () => {
		const len = `${T}_len`;
		await theirs.executeRaw(q(`create table ${len} (v varchar(3))`));
		try {
			const sql = `insert into ${len} values ('abcdef')`;
			const [a, b] = [await caught(theirs.executeRaw(q(sql))), await caught(ours.executeRaw(q(sql)))];
			expect((b?.cause as { kind: string } | undefined)?.kind).toBe('LengthMismatch');
			expect(b?.cause).toEqual(a?.cause);
		} finally {
			await theirs.executeRaw(q(`drop table ${len}`));
		}

		const dup = `create database "${TEST_CONFIG.database}"`;
		const [a, b] = [await caught(theirs.executeScript(dup)), await caught(ours.executeScript(dup))];
		expect((b?.cause as { kind: string } | undefined)?.kind).toBe('DatabaseAlreadyExists');
		expect(b?.cause).toEqual(a?.cause);

		// a missing database, and a port nothing listens on, fail at the first statement's connect
		for (const o of [{ database: `missing_${T}` }, { host: '127.0.0.1', port: 1 }]) {
			const t = (await new AdapterPg({ ...TEST_CONFIG, ...o, max: 1 } as never).connect()) as unknown as Adapter;
			const m = await new PrismaPg({ ...TEST_CONFIG, ...o, max: 1, reconnect: false }).connect();
			try {
				const [x, y] = [await caught(t.queryRaw(q('select 1'))), await caught(m.queryRaw(q('select 1')))];
				expect(y?.name).toBe('DriverAdapterError');
				expect(y?.cause).toEqual(x?.cause);
			} finally {
				await (t as unknown as { dispose(): Promise<void> }).dispose();
				await m.dispose();
			}
		}
	});

	test('userDefinedTypeParser converts the values of user-defined types, and only those, as adapter-pg does', async () => {
		const seen: number[] = [];
		const parser = async (oid: number, value: unknown) => (seen.push(oid), `<${String(value)}>`);
		const t = (await new AdapterPg({ ...TEST_CONFIG, max: 1 } as never, { userDefinedTypeParser: parser })
			.connect()) as unknown as Adapter;
		const m = await new PrismaPg({ ...TEST_CONFIG, decode: VARIANT, max: 1 }, { userDefinedTypeParser: parser })
			.connect();
		try {
			const sql = `select 'happy'::${ENUM} a, 1::int4 b, 'x'::text c`;
			const theirRows = (await t.queryRaw(q(sql))).rows;
			const theirSeen = seen.splice(0);
			const r = await m.queryRaw(q(sql));
			expect(r.rows).toEqual([['<happy>', 1, 'x']]);
			expect(r.rows).toEqual(theirRows);
			expect(seen).toEqual(theirSeen);
			expect(seen).toHaveLength(1);
			expect(seen[0]).toBeGreaterThanOrEqual(16384);
		} finally {
			await (t as unknown as { dispose(): Promise<void> }).dispose();
			await m.dispose();
		}
	});

	test('statementNameGenerator names the statement it returns a name for; undefined sends it unnamed', async () => {
		const m = await new PrismaPg({ ...TEST_CONFIG, decode: VARIANT, max: 1 }, {
			statementNameGenerator: (query) => query.sql.includes('named') ? 'prisma_named_stmt' : undefined,
		}).connect();
		try {
			const tx = await m.startTransaction(); // one connection, to read its prepared statements
			await tx.queryRaw(q("select 'named' as x"));
			await tx.queryRaw(q("select 'plain' as x"));
			const names = await tx.queryRaw(q('select name from pg_prepared_statements order by name'));
			expect(names.rows).toEqual([['prisma_named_stmt']]);
			await tx.executeRaw(q('ROLLBACK'));
			await tx.rollback();
		} finally {
			await m.dispose();
		}
	});

	test('connectToShadowDb: a database of its own, dropped on dispose(); underlyingDriver is the pool', async () => {
		const shadow = await new PrismaPg({ ...TEST_CONFIG, decode: VARIANT, max: 1 }).connectToShadowDb();
		const name = (await shadow.queryRaw(q('select current_database()'))).rows[0]![0] as string;
		expect(name).toMatch(/^prisma_migrate_shadow_db_[0-9a-f-]{36}$/);
		const pool = shadow.underlyingDriver();
		expect(((await pool.query('select current_database()')).rows[0] as unknown as unknown[])[0]).toBe(name);
		await shadow.dispose();
		const left = await ours.queryRaw(q('select count(*)::int from pg_database where datname = $1', [name]));
		expect(left.rows).toEqual([[0]]);
	});

	test('executeRaw returns the affected row count', async () => {
		expect(await ours.executeRaw(q(`insert into ${T} values (10, 'x', null), (11, 'y', 10)`))).toBe(2);
		expect(await ours.executeRaw(q(`update ${T} set name = name || '!' where id >= $1`, [10]))).toBe(2);
		expect(await ours.executeRaw(q(`delete from ${T} where id >= 10`))).toBe(2);
	});

	test('a transaction as Prisma drives it: BEGIN, statements, COMMIT through executeRaw, then commit()', async () => {
		const tx = await ours.startTransaction();
		expect(tx.options).toEqual({ usePhantomQuery: false });
		await tx.executeRaw(q(`insert into ${T} values (20, 'tx', null)`));
		const inside = await tx.queryRaw(q('select txid_current() x, pg_backend_pid() p'));
		const again = await tx.queryRaw(q('select txid_current() x, pg_backend_pid() p'));
		expect(again.rows).toEqual(inside.rows); // one backend, one transaction
		await tx.executeRaw(q('COMMIT'));
		await tx.commit();
		expect((await ours.queryRaw(q(`select name from ${T} where id = 20`))).rows).toEqual([['tx']]);
		await ours.executeRaw(q(`delete from ${T} where id = 20`));
	});

	test('rollback, isolation level and savepoints', async () => {
		const tx = await ours.startTransaction('SERIALIZABLE');
		expect((await tx.queryRaw(q("select current_setting('transaction_isolation')"))).rows).toEqual([['serializable']]);
		await tx.executeRaw(q(`insert into ${T} values (30, 'kept', null)`));
		await tx.createSavepoint('s1');
		await tx.executeRaw(q(`insert into ${T} values (31, 'undone', null)`));
		await tx.rollbackToSavepoint('s1');
		await tx.releaseSavepoint('s1');
		expect((await tx.queryRaw(q(`select id from ${T} where id >= 30 order by id`))).rows).toEqual([[30]]);
		await tx.executeRaw(q('ROLLBACK'));
		await tx.rollback();
		expect((await ours.queryRaw(q(`select id from ${T} where id >= 30`))).rows).toEqual([]);
	});

	test('executeScript runs every statement', async () => {
		await ours.executeScript(`insert into ${T} values (40, 's1', null); insert into ${T} values (41, 's2', 40);`);
		expect((await ours.queryRaw(q(`select id from ${T} where id >= 40 order by id`))).rows).toEqual([[40], [41]]);
		await ours.executeRaw(q(`delete from ${T} where id >= 40`));
	});

	test('getConnectionInfo reports the schema option', async () => {
		const a = await new PrismaPg(TEST_CONFIG, { schema: 'app' }).connect();
		try {
			expect(a.getConnectionInfo()).toEqual({ schemaName: 'app', supportsRelationJoins: true });
		} finally {
			await a.dispose();
		}
	});

	test('a connection string reports column types like a config does', async () => {
		const c = TEST_CONFIG;
		const url = c.url
			?? `postgres://${encodeURIComponent(c.user!)}:${
				encodeURIComponent(String(c.password ?? ''))
			}@${c.host}:${c.port}/${c.database}`;
		const a = await new PrismaPg(url).connect();
		try {
			const sql = "select 1::int4 a, 'x'::text b, now() c, '{}'::jsonb d";
			const [r, want] = [await a.queryRaw(q(sql)), await ours.queryRaw(q(sql))];
			expect(r.columnTypes).toEqual(want.columnTypes);
			expect(r.columnTypes.length).toBe(4);
		} finally {
			await a.dispose();
		}
	});

	test('explicitly set decoders are picked over defaults', async () => {
		const a = await new PrismaPg({
			...TEST_CONFIG,
			decode: VARIANT,
			types: {
				1114: (b) => `timestamp ${b.toString()}`, // Prisma decodes timestamp itself
				3802: (b) => JSON.parse(b.toString()), // and jsonb, unparsed
				1700: (b) => `numeric ${b.toString()}`, // Prisma leaves numeric to the driver
			},
		}).connect();
		try {
			const own = "select '2024-02-03 12:34:56.789'::timestamp a, '{\"z\":1}'::jsonb b, 12.5::numeric c";
			const prismas = "select '2024-02-03 12:34:56.789+00'::timestamptz d, '{\"y\":2}'::json e";
			const r = await a.queryRaw(q(`${own}, ${prismas.slice('select '.length)}`));
			const want = await ours.queryRaw(q(prismas));
			expect(r.rows).toEqual([['timestamp 2024-02-03 12:34:56.789', { z: 1 }, 'numeric 12.5', ...want.rows[0]!]]);
			// the column types Prisma reads the values by stay what they are
			expect(r.columnTypes.slice(3)).toEqual(want.columnTypes);
			// the same rows from a re-executed (prepared) statement
			expect((await a.queryRaw(q(`${own}, ${prismas.slice('select '.length)}`))).rows).toEqual(r.rows);
		} finally {
			await a.dispose();
		}
	});

	test('standalone statements share connections; a transaction gets one of its own', async () => {
		const a = await new PrismaPg({ ...TEST_CONFIG, decode: VARIANT, max: 2 }).connect();
		try {
			const tx = await a.startTransaction();
			const txPid = (await tx.queryRaw(q('select pg_backend_pid()'))).rows[0]![0];
			const rs = await Promise.all(
				Array.from({ length: 100 }, (_, i) => a.queryRaw(q('select $1::int4, pg_backend_pid()', [i]))),
			);
			expect(rs.map((r) => r.rows[0]![0])).toEqual(Array.from({ length: 100 }, (_, i) => i));
			expect(new Set(rs.map((r) => r.rows[0]![1])).has(txPid)).toBe(false); // none ran on the transaction's
			await tx.executeRaw(q('COMMIT'));
			await tx.commit();
			const held = [await a.pool.connect(), await a.pool.connect()];
			expect(Math.max(...held.map((h) => h.client.stats.maxInflight))).toBeGreaterThan(1);
			for (const h of held) h.release();
		} finally {
			await a.dispose();
		}
	});
});

describe("compat-prisma8 under Prisma 8's driver", () => {
	// @drizzle-team/postgres/compat-prisma8 under Prisma 8's own Postgres driver, side by side with that driver on
	// a node-postgres pool: the same rows (server text) for every type, prepared statements, transactions, errors;
	// statements shared across the pool, and Prisma's session-settings check run once per lease, not per statement.
	const T = `prisma8_${process.pid}`;
	// The settings Prisma 8's Postgres target declares (orm-target-postgres), which its driver ensures per connection.
	const SESSION = { DateStyle: 'ISO', lc_monetary: 'C' };
	type Driver = ReturnType<typeof postgresDriver.create>;
	async function driverOn(pool: unknown): Promise<Driver> {
		const d = postgresDriver.create({ sessionSettings: SESSION, cursor: { disabled: true } });
		await d.connect({ kind: 'pgPool', pool: pool as never, ownedByDriver: false }); // Prisma pins its own @types/pg
		return d;
	}
	async function rows(
		q: { query(r: { sql: string; params?: readonly unknown[] }): AsyncIterable<unknown> },
		sql: string,
		params?: unknown[],
	) {
		const out: unknown[] = [];
		for await (const r of q.query({ sql, params })) out.push(r);
		return out;
	}
	const handle = () => {
		let v: unknown;
		return { get: () => v, set: (x: unknown) => void (v = x) };
	};
	const MATRIX: Array<[string, string]> = [
		[
			'numbers',
			"select 1::int2 a, 9223372036854775807::int8 b, 3.25::float4 c, 'NaN'::float8 d, 12.50::numeric e, 12.34::money f",
		],
		['text and bool', "select 'café ☕'::text a, 'abc'::char(5) b, true c, null::text d"],
		['bytea, uuid', "select '\\xdeadbeef'::bytea a, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid b"],
		[
			'temporal',
			"select '2024-02-03'::date a, '12:34:56.789'::time b, '2024-02-03 12:34:56.789'::timestamp c, '2024-02-03 12:34:56+00'::timestamptz d, '1 day 02:00'::interval e",
		],
		['json', `select '{"a":[1,2],"big":9007199254740993}'::json a, '{"z":1,"a":2}'::jsonb b`],
		[
			'arrays',
			`select array[1,null]::int4[] a, array['a','b "q"',null]::text[] b, array['{"a":1}'::jsonb] c, array['2024-02-03'::date] d`,
		],
		['several rows', 'select g a, g::text b from generate_series(1, 3) g'],
	];
	let pgPool: pg.Pool;
	let ours: PrismaPgPool;
	let theirs: Driver;
	let mine: Driver;
	beforeAll(async () => {
		pgPool = new pg.Pool({ ...TEST_CONFIG, max: 4 } as pg.PoolConfig);
		ours = createPrismaPool({ ...TEST_CONFIG, decode: VARIANT, max: 4 });
		[theirs, mine] = [await driverOn(pgPool), await driverOn(ours)];
		await withConn((c) => c.query(`create table ${T} (id int primary key, name text not null)`));
	});
	afterAll(async () => {
		await withConn((c) => c.query(`drop table if exists ${T}`));
		await theirs?.close();
		await mine?.close();
		await pgPool?.end();
		await ours?.end();
	});

	for (const [name, sql] of MATRIX) {
		test(`rows: ${name}`, async () => {
			expect(await rows(mine, sql)).toEqual(await rows(theirs, sql));
		});
	}

	test("every session starts with Prisma's settings", async () => {
		expect(await rows(mine, "select current_setting('datestyle') d, current_setting('lc_monetary') m")).toEqual([
			{ d: expect.stringMatching(/^ISO, /), m: 'C' },
		]);
	});

	test('prepared statements: the same rows on first and later executions', async () => {
		const h = handle();
		const sql = 'select $1::int8 a, $2::timestamptz b, $3::numeric c';
		const params = ['9007199254740993', '2024-02-03 12:34:56+00', '1.50'];
		const want = await rows(theirs, sql, params);
		for (let i = 0; i < 3; i++) {
			const out: unknown[] = [];
			for await (const r of mine.query({ sql, params, preparedStatementHandle: h })) out.push(r);
			expect(out).toEqual(want);
		}
		expect(typeof h.get()).toBe('string'); // Prisma named it
	});

	test('execute returns affected rows', async () => {
		expect(await mine.execute({ sql: `insert into ${T} values (1, 'a'), (2, 'b')` })).toEqual({ affectedRows: 2 });
		expect(await mine.execute({ sql: `delete from ${T}` })).toEqual({ affectedRows: 2 });
	});

	test('errors reach Prisma as they do from pg', async () => {
		await mine.execute({ sql: `insert into ${T} values (1, 'a')` });
		for (const sql of [`insert into ${T} values (1, 'b')`, `select * from missing_${T}`, 'select 1/0', 'selec 1']) {
			const [a, b] = [
				await theirs.execute({ sql }).catch((e: Error) => e),
				await mine.execute({ sql }).catch((e: Error) => e),
			];
			expect(b).toBeInstanceOf(Error);
			expect([(b as Error).name, (b as Error).message, (b as { code?: string }).code]).toEqual([
				(a as Error).name,
				(a as Error).message,
				(a as { code?: string }).code,
			]);
		}
		await mine.execute({ sql: `delete from ${T}` });
	});

	test('a transaction holds one connection from BEGIN to COMMIT', async () => {
		const conn = await mine.acquireConnection();
		const tx = await conn.beginTransaction();
		await tx.execute({ sql: `insert into ${T} values (10, 'tx')` });
		const a = await rows(tx, 'select txid_current()::text x, pg_backend_pid() p');
		await Promise.all(Array.from({ length: 20 }, () => rows(mine, 'select 1'))); // shared statements meanwhile
		expect(await rows(tx, 'select txid_current()::text x, pg_backend_pid() p')).toEqual(a);
		await tx.commit();
		await conn.release();
		expect(await rows(mine, `select name from ${T} where id = 10`)).toEqual([{ name: 'tx' }]);
		const conn2 = await mine.acquireConnection();
		const tx2 = await conn2.beginTransaction();
		await tx2.execute({ sql: `delete from ${T}` });
		await tx2.rollback();
		await conn2.release();
		expect(await rows(mine, `select count(*)::int n from ${T}`)).toEqual([{ n: '1' }]);
		await mine.execute({ sql: `delete from ${T}` });
	});

	// What a pg Pool reports, read from the driver pool underneath; the listener methods only answer `this`
	test("the pool's counts and options are the driver pool's; a lease refuses a cursor", async () => {
		const pool = createPrismaPool({ ...TEST_CONFIG, decode: VARIANT, max: 1 });
		try {
			expect(pool.options).toBe(pool.pool.options);
			expect([pool.totalCount, pool.idleCount, pool.waitingCount]).toEqual([0, 0, 0]);
			const held = await pool.pool.acquire();
			const waiter = pool.pool.acquire();
			await new Promise((r) => setTimeout(r, 20));
			expect([pool.totalCount, pool.idleCount, pool.waitingCount]).toEqual([1, 0, 1]);
			pool.pool.release(held);
			pool.pool.release(await waiter);
			expect([pool.totalCount, pool.idleCount, pool.waitingCount]).toEqual([1, 1, 0]);

			const lease = await pool.connect();
			const listener = () => {};
			expect(lease.on('error', listener)).toBe(lease);
			expect(lease.off('error', listener)).toBe(lease);
			expect(lease.removeListener('end', listener)).toBe(lease);
			expect(pool.on('error', listener)).toBe(pool);
			// pg-cursor's shape: an object with submit()
			const cursor = { text: 'select 1', submit() {} };
			await expect(lease.query(cursor as never)).rejects.toThrow(/does not support cursors/);
			expect((await lease.query('select 1 as n')).rows as unknown[]).toEqual([{ n: '1' }]);
			lease.release();
		} finally {
			await pool.end();
		}
	});

	test('statements share connections, and Prisma confirms its settings once per lease', async () => {
		const pool = createPrismaPool({ ...TEST_CONFIG, decode: VARIANT, max: 2 });
		const d = await driverOn(pool);
		let setConfig = 0;
		const execute = pool.pool.execute.bind(pool.pool);
		pool.pool.execute = ((sql: string, params?: never, options?: never) => {
			if (sql.includes('set_config(')) setConfig++;
			return execute(sql, params, options);
		}) as typeof pool.pool.execute;
		try {
			for (let i = 0; i < 50; i++) await rows(d, 'select $1::int4 v', [i]); // one statement at a time: one lease
			expect(setConfig).toBe(1);
			const rs = await Promise.all(Array.from({ length: 200 }, (_, i) => rows(d, 'select $1::int4 v', [i])));
			expect(rs.map((r) => (r[0] as { v: string }).v)).toEqual(Array.from({ length: 200 }, (_, i) => String(i)));
			// A burst makes a lease per concurrent statement, and Prisma confirms its settings on each new one; the
			// free list keeps them, so the next burst reuses them and confirms nothing.
			const afterFirstBurst = setConfig;
			expect(afterFirstBurst).toBeLessThanOrEqual(201);
			await Promise.all(Array.from({ length: 200 }, (_, i) => rows(d, 'select $1::int4 v', [i])));
			expect(setConfig).toBe(afterFirstBurst);
			const held = [await pool.pool.connect(), await pool.pool.connect()];
			expect(Math.max(...held.map((h) => h.client.stats.maxInflight))).toBeGreaterThan(1);
			for (const h of held) h.release();
		} finally {
			await d.close();
			await pool.end();
		}
	});
});
