import { createPool, type Pool } from '@drizzle-team/postgres';
import { sql } from 'drizzle-orm';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { integer, pgTable, text } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres';
import { DrizzlePostgresClient } from 'drizzle-orm/postgres/client/effect';
import * as PostgresDrizzle from 'drizzle-orm/postgres/effect';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as ManagedRuntime from 'effect/ManagedRuntime';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';

const connectionString = process.env['PG_CONNECTION_STRING'];

// No `query`: it builds a lazy query, which runs through `execute`, `batch`, `pipeline` or `parallel`
const POOL_METHODS = [
	'execute',
	'batch',
	'pipeline',
	'parallel',
	'transaction',
	'begin',
	'bulkInsert',
	'bulkUpdate',
	'copyMany',
	'copyFrom',
	'cursor',
	'connect',
	'release',
] as const;
const CONNECTION_METHODS = [
	'execute',
	'transaction',
	'begin',
	'bulkInsert',
	'bulkUpdate',
	'copyMany',
	'copyFrom',
	'stream',
	'pipelinedTransaction',
	'batch',
] as const;

type Options = { name?: string; signal?: AbortSignal; cancel?: boolean; timeout?: number } | undefined;

const describeCall = (method: string, args: unknown[]) => {
	if (method !== 'execute') return method;
	const options = args[2] as Options;
	const extra = [
		options?.name === undefined ? '' : ` name=${options.name}`,
		options?.signal === undefined ? '' : ' signal',
		options?.cancel === undefined ? '' : ` cancel=${options.cancel}`,
		options?.timeout === undefined ? '' : ` timeout=${options.timeout}`,
	].join('');
	return `${method} ${args[0] as string}${extra}`;
};

/** Records the calls on `pool`, and on each connection while it is checked out of it. */
const record = (pool: Pool) => {
	const calls: string[] = [];
	let on = false;
	const out = new Set<object>();
	const wrapped = new WeakSet<object>();
	const wrap = (target: any, methods: readonly string[], prefix: string, active: () => boolean) => {
		for (const method of methods) {
			const original = target[method];
			if (typeof original !== 'function') continue;
			target[method] = function(this: unknown, ...args: unknown[]) {
				if (on && active()) calls.push(`${prefix}.${describeCall(method, args)}`);
				return original.apply(this, args);
			};
		}
	};
	wrap(pool, POOL_METHODS, 'pool', () => true);
	// Every checkout adds the connection to the pool's set of checked-out ones: `acquire()`, and a call with a
	// `signal` (as the Effect driver's carry), which takes a connection without `acquire()`
	const checkedOut = (pool as unknown as { out: Set<object> }).out;
	const add = checkedOut.add.bind(checkedOut);
	checkedOut.add = (conn: any) => {
		if (on) calls.push('pool.acquire');
		if (!wrapped.has(conn)) {
			wrapped.add(conn);
			wrap(conn, CONNECTION_METHODS, 'conn', () => out.has(conn));
		}
		out.add(conn);
		return add(conn);
	};
	const release = pool.release;
	pool.release = function(this: Pool, conn) {
		out.delete(conn);
		return release.call(this, conn);
	};
	return {
		run: async (body: () => Promise<unknown>) => {
			calls.length = 0;
			on = true;
			try {
				await body();
			} finally {
				on = false;
			}
			return [...calls];
		},
	};
};

const users = pgTable(`parity_users_${Math.random().toString(36).slice(2, 8)}`, {
	id: integer().primaryKey(),
	name: text().notNull(),
});

describe.skipIf(!connectionString)('async and Effect drivers call the pool the same way', () => {
	// Each side runs on a fresh pool: a connection's state, such as its savepoint counter and the names it gives
	// repeated VALUES statements, then starts the same for both.
	let pools: Pool[] = [];
	let runtimes: ManagedRuntime.ManagedRuntime<any, any>[] = [];
	let adb: ReturnType<typeof drizzle>;
	let edb: PostgresDrizzle.EffectPostgresDatabase;
	let asyncRecorder: ReturnType<typeof record>;
	let effectRecorder: ReturnType<typeof record>;
	let effectRuntime: ManagedRuntime.ManagedRuntime<any, any>;

	const newPool = () => {
		const pool = createPool({ url: connectionString!, max: 2 });
		pools.push(pool);
		return pool;
	};

	beforeAll(async () => {
		const setup = drizzle({ client: newPool() });
		await setup.execute(sql`drop table if exists ${users}`);
		await setup.execute(sql`create table ${users} (id integer primary key, name text not null)`);
	});

	beforeEach(async () => {
		const asyncPool = newPool();
		adb = drizzle({ client: asyncPool });
		await adb.execute(sql`truncate ${users}`);
		const effectPool = newPool();
		effectRuntime = ManagedRuntime.make(DrizzlePostgresClient.layerFromPool(effectPool));
		runtimes.push(effectRuntime);
		edb = await effectRuntime.runPromise(PostgresDrizzle.makeWithDefaults());
		asyncRecorder = record(asyncPool);
		effectRecorder = record(effectPool);
	});

	afterAll(async () => {
		await drizzle({ client: pools[0]! }).execute(sql`drop table if exists ${users}`);
		for (const runtime of runtimes) await runtime.dispose();
		for (const pool of pools) await pool.end();
		pools = [];
		runtimes = [];
	});

	const both = async (
		asyncBody: () => Promise<unknown>,
		effectBody: () => Effect.Effect<unknown, unknown, never>,
	) => {
		const asyncCalls = await asyncRecorder.run(asyncBody);
		await adb.execute(sql`truncate ${users}`);
		// A statement on a connection of its own carries its interrupt's signal, which cancels it: a pool call with one
		// would run on a connection of its own, so only a connection's is left out
		const effectCalls = (await effectRecorder.run(() => effectRuntime.runPromise(effectBody()))).map((call) =>
			call.startsWith('conn.') ? call.replace(/ signal$/, '') : call
		);
		return { asyncCalls, effectCalls };
	};
	// A transaction's statements, as its connection gets them: the async client opens it with the driver's
	// `transaction`, and the Effect one with SqlClient's own, which names its savepoints differently
	const sent = async (
		asyncBody: () => Promise<unknown>,
		effectBody: () => Effect.Effect<unknown, unknown>,
	) => {
		const statements = (calls: string[]) =>
			calls.filter((call) => !/^(pool\.transaction|conn\.begin|conn\.transaction)$/.test(call)).map((call) =>
				call.replace(/\b(postgres_sp|effect_sql)_(\d+)\b/g, 'sp_$2')
			);
		const { asyncCalls, effectCalls } = await both(asyncBody, effectBody);
		return { asyncCalls: statements(asyncCalls), effectCalls: statements(effectCalls) };
	};

	test('select, insert and db.execute', async () => {
		const { asyncCalls, effectCalls } = await both(
			async () => {
				await adb.insert(users).values({ id: 1, name: 'John' }).returning();
				await adb.select().from(users);
				await adb.execute(sql`select count(*) from ${users}`);
			},
			() =>
				Effect.gen(function*() {
					yield* edb.insert(users).values({ id: 1, name: 'John' }).returning();
					yield* edb.select().from(users);
					yield* edb.execute(sql`select count(*) from ${users}`);
				}),
		);
		expect(asyncCalls.length).toBe(3);
		expect(effectCalls).toStrictEqual(asyncCalls);
	});

	test('a named prepared statement', async () => {
		const { asyncCalls, effectCalls } = await both(
			async () => {
				const byId = adb.select().from(users).where(sql`${users.id} = ${sql.placeholder('id')}`).prepare(
					'parity_by_id',
				);
				await byId.execute({ id: 1 });
			},
			() =>
				Effect.gen(function*() {
					const byId = edb.select().from(users).where(sql`${users.id} = ${sql.placeholder('id')}`).prepare(
						'parity_by_id',
					);
					yield* byId.execute({ id: 1 });
				}),
		);
		expect(asyncCalls).toStrictEqual([expect.stringContaining('name=parity_by_id')]);
		expect(effectCalls).toStrictEqual(asyncCalls);
	});

	test('a transaction with settings and a nested transaction', async () => {
		const { asyncCalls, effectCalls } = await sent(
			() =>
				adb.transaction(async (tx) => {
					await tx.insert(users).values({ id: 1, name: 'John' });
					await tx.transaction(async (inner) => {
						await inner.insert(users).values({ id: 2, name: 'Jane' });
					});
					await tx.select().from(users);
				}, { isolationLevel: 'serializable', accessMode: 'read write' }),
			() =>
				edb.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.insert(users).values({ id: 1, name: 'John' });
						yield* tx.transaction((inner) => inner.insert(users).values({ id: 2, name: 'Jane' }));
						yield* tx.select().from(users);
					}), { isolationLevel: 'serializable', accessMode: 'read write' }),
		);
		expect(asyncCalls).toContain('conn.execute begin isolation level serializable read write');
		expect(effectCalls).toStrictEqual(asyncCalls);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/6717
	test('a transaction without settings opens with a plain begin, which takes the server default access mode', async () => {
		const { asyncCalls, effectCalls } = await sent(
			() => adb.transaction((tx) => tx.select().from(users)),
			() => edb.transaction((tx) => tx.select().from(users)),
		);
		// `begin read write` overrides the default, which a hot standby refuses: "cannot set transaction read-write mode
		// during recovery"
		expect(asyncCalls).toContain('conn.execute begin');
		expect(asyncCalls.filter((call) => call.includes('read write'))).toStrictEqual([]);
		expect(effectCalls).toStrictEqual(asyncCalls);
	});

	test('a transaction that fails rolls back the same way', async () => {
		const { asyncCalls, effectCalls } = await sent(
			() =>
				adb.transaction(async (tx) => {
					await tx.insert(users).values({ id: 1, name: 'John' });
					await tx.insert(users).values({ id: 1, name: 'Duplicate' });
				}).catch(() => undefined),
			() =>
				edb.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.insert(users).values({ id: 1, name: 'John' });
						yield* tx.insert(users).values({ id: 1, name: 'Duplicate' });
					})
				).pipe(Effect.ignore),
		);
		expect(asyncCalls).toContain('conn.execute rollback');
		expect(effectCalls).toStrictEqual(asyncCalls);
	});

	test('batch and pipeline', async () => {
		const { asyncCalls, effectCalls } = await both(
			async () => {
				const byId = adb.select().from(users).where(sql`${users.id} = ${sql.placeholder('id')}`).prepare(
					'parity_batch_by_id',
				);
				await adb.batch([adb.insert(users).values({ id: 1, name: 'John' }), byId.bind({ id: 1 })]);
				await adb.pipeline([adb.insert(users).values({ id: 2, name: 'Jane' }), adb.select().from(users)]);
			},
			() =>
				Effect.gen(function*() {
					const byId = edb.select().from(users).where(sql`${users.id} = ${sql.placeholder('id')}`).prepare(
						'parity_batch_by_id',
					);
					yield* edb.batch([edb.insert(users).values({ id: 1, name: 'John' }), byId.bind({ id: 1 })]);
					yield* edb.pipeline([edb.insert(users).values({ id: 2, name: 'Jane' }), edb.select().from(users)]);
				}),
		);
		expect(asyncCalls).toContain('pool.batch');
		expect(asyncCalls).toContain('pool.pipeline');
		expect(effectCalls).toStrictEqual(asyncCalls);
	});

	test('batch inside a transaction', async () => {
		const { asyncCalls, effectCalls } = await sent(
			() =>
				adb.transaction(async (tx) => {
					await tx.batch([tx.insert(users).values({ id: 1, name: 'John' }), tx.select().from(users)]);
					await tx.batch([tx.insert(users).values({ id: 1, name: 'Duplicate' })]).catch(() => undefined);
				}),
			() =>
				edb.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.batch([tx.insert(users).values({ id: 1, name: 'John' }), tx.select().from(users)]);
						yield* tx.batch([tx.insert(users).values({ id: 1, name: 'Duplicate' })]).pipe(Effect.ignore);
					})
				),
		);
		expect(asyncCalls).toContain('conn.batch');
		expect(effectCalls).toStrictEqual(asyncCalls);
	});

	test('a transaction on an exported snapshot logs the same statements', async () => {
		const exporter = await pools[0]!.connect();
		try {
			await exporter.client.query('begin isolation level repeatable read');
			const { rows } = await exporter.client.query('select pg_export_snapshot() as s', [], { mode: 'object' });
			const snapshot = (rows[0] as { s: string }).s;

			const asyncLogged: string[] = [];
			const logged = drizzle({ client: newPool(), logger: { logQuery: (query) => asyncLogged.push(query) } });
			await logged.transaction(async (tx) => {
				await tx.select().from(users);
			}, { isolationLevel: 'repeatable read', snapshot });

			const effectLogged: string[] = [];
			const runtime = ManagedRuntime.make(DrizzlePostgresClient.layerFromPool(newPool()));
			runtimes.push(runtime);
			await runtime.runPromise(Effect.gen(function*() {
				const db = yield* PostgresDrizzle.make().pipe(
					Effect.provide(Layer.succeed(EffectLogger, {
						logQuery: (query: string) => Effect.sync(() => void effectLogged.push(query)),
					})),
					Effect.provide(PostgresDrizzle.DefaultServices),
				);
				yield* db.transaction((tx) => tx.select().from(users), { isolationLevel: 'repeatable read', snapshot });
			}));

			expect(asyncLogged[0]).toBe(`set transaction snapshot '${snapshot}'`);
			expect(effectLogged).toStrictEqual(asyncLogged);
		} finally {
			await exporter.client.query('commit');
			exporter.release();
		}
	});

	test('bulkInsert and bulkUpdate, also inside a transaction', async () => {
		const { asyncCalls, effectCalls } = await sent(
			async () => {
				await adb.bulkInsert(users, [{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);
				await adb.bulkUpdate(users, [{ id: 1, name: 'Johnny' }], { by: users.id });
				await adb.transaction((tx) => tx.bulkInsert(users, [{ id: 3, name: 'Jim' }]));
			},
			() =>
				Effect.gen(function*() {
					yield* edb.bulkInsert(users, [{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);
					yield* edb.bulkUpdate(users, [{ id: 1, name: 'Johnny' }], { by: users.id });
					yield* edb.transaction((tx) => tx.bulkInsert(users, [{ id: 3, name: 'Jim' }]));
				}),
		);
		expect(asyncCalls).toContain('pool.bulkInsert');
		expect(effectCalls).toStrictEqual(asyncCalls);
	});
});
