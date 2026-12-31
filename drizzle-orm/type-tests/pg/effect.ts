import { DrizzlePostgresClient } from '#postgres/effect/core';
import { PgClient } from '@effect/sql-pg/PgClient';
import { PgliteClient } from '@effect/sql-pglite/PgliteClient';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import type { SqlClient } from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import type { Equal } from 'type-tests/utils.ts';
import { Expect } from 'type-tests/utils.ts';
import type { EffectDrizzleQueryError, MigratorInitError } from '~/effect-core/errors.ts';
import { QueryEffectHKTBase } from '~/effect-core/query-effect.ts';
import { makeWithDefaults as makePgliteWithDefaults } from '~/effect-pglite/index.ts';
import type { EffectPgDatabase, EffectPgQueryResult } from '~/effect-postgres/index.ts';
import { make, makeWithDefaults } from '~/effect-postgres/index.ts';
import { migrate } from '~/effect-postgres/migrator.ts';
import type { MigrateError } from '~/errors.ts';
import { PgEffectDatabase } from '~/pg-core/effect/db.ts';
import { PgQueryResultHKT } from '~/pg-core/session.ts';
import { makeWithDefaults as makeDrizzlePostgresWithDefaults } from '~/postgres/effect/index.ts';
import type { EmptyRelations } from '~/relations.ts';
import { eq } from '~/sql/expressions/index.ts';
import { cities, users } from './tables.ts';

type AsEffect<T> = T extends Effect.Effect<infer A, infer E, infer R> ? Effect.Effect<A, E, R> : T;

{
	const dbEffect = makeWithDefaults();
	type DbEffect = typeof dbEffect;

	Expect<
		Equal<
			DbEffect,
			Effect.Effect<EffectPgDatabase<EmptyRelations> & { $client: PgClient & SqlClient }, never, PgClient>
		>
	>;
}

{
	const dbEffect = make();
	type DbEffect = typeof dbEffect;

	Expect<
		Equal<
			DbEffect,
			Effect.Effect<
				EffectPgDatabase<EmptyRelations> & { $client: PgClient & SqlClient },
				never,
				import('~/effect-core/logger.ts').EffectLogger | PgClient
			>
		>
	>;
}

declare const db: EffectPgDatabase<Record<string, never>>;

{
	const selectAll = db.select().from(users);
	type SelectAllEffect = AsEffect<typeof selectAll>;

	Expect<Equal<SelectAllEffect, Effect.Effect<(typeof users.$inferSelect)[], EffectDrizzleQueryError, never>>>;
}

{
	const selectColumns = db.select({
		id: users.id,
		name: users.text,
	}).from(users);
	type SelectColumnsEffect = AsEffect<typeof selectColumns>;

	Expect<
		Equal<
			SelectColumnsEffect,
			Effect.Effect<{ id: number; name: string | null }[], EffectDrizzleQueryError, never>
		>
	>;
}

{
	const selectWithJoin = db
		.select()
		.from(users)
		.leftJoin(cities, eq(users.homeCity, cities.id));
	type SelectWithJoinEffect = AsEffect<typeof selectWithJoin>;

	Expect<
		Equal<
			SelectWithJoinEffect,
			Effect.Effect<
				{
					users_table: typeof users.$inferSelect;
					cities_table: typeof cities.$inferSelect | null;
				}[],
				EffectDrizzleQueryError,
				never
			>
		>
	>;
}

{
	const insertOne = db.insert(users).values({
		homeCity: 1,
		class: 'A',
		age1: 25,
		enumCol: 'a',
		arrayCol: ['test'],
	});
	type InsertOneEffect = AsEffect<typeof insertOne>;

	Expect<Equal<InsertOneEffect, Effect.Effect<EffectPgQueryResult<never>, EffectDrizzleQueryError, never>>>;
}

{
	const insertReturning = db.insert(users).values({
		homeCity: 1,
		class: 'A',
		age1: 25,
		enumCol: 'a',
		arrayCol: ['test'],
	}).returning();
	type InsertReturningEffect = AsEffect<typeof insertReturning>;

	Expect<
		Equal<InsertReturningEffect, Effect.Effect<(typeof users.$inferSelect)[], EffectDrizzleQueryError, never>>
	>;
}

{
	const insertReturningColumns = db.insert(users).values({
		homeCity: 1,
		class: 'A',
		age1: 25,
		enumCol: 'a',
		arrayCol: ['test'],
	}).returning({ id: users.id, text: users.text });
	type InsertReturningColumnsEffect = AsEffect<typeof insertReturningColumns>;

	Expect<
		Equal<
			InsertReturningColumnsEffect,
			Effect.Effect<{ id: number; text: string | null }[], EffectDrizzleQueryError, never>
		>
	>;
}

{
	const updateAll = db.update(users).set({ text: 'updated' });
	type UpdateAllEffect = AsEffect<typeof updateAll>;

	Expect<Equal<UpdateAllEffect, Effect.Effect<EffectPgQueryResult<never>, EffectDrizzleQueryError, never>>>;
}

{
	const updateWithReturning = db.update(users)
		.set({ text: 'updated' })
		.where(eq(users.id, 1))
		.returning();
	type UpdateWithReturningEffect = AsEffect<typeof updateWithReturning>;

	Expect<
		Equal<
			UpdateWithReturningEffect,
			Effect.Effect<(typeof users.$inferSelect)[], EffectDrizzleQueryError, never>
		>
	>;
}

{
	const deleteAll = db.delete(users);
	type DeleteAllEffect = AsEffect<typeof deleteAll>;

	Expect<Equal<DeleteAllEffect, Effect.Effect<EffectPgQueryResult<never>, EffectDrizzleQueryError, never>>>;
}

{
	const deleteWithReturning = db.delete(users)
		.where(eq(users.id, 1))
		.returning();
	type DeleteWithReturningEffect = AsEffect<typeof deleteWithReturning>;

	Expect<
		Equal<
			DeleteWithReturningEffect,
			Effect.Effect<(typeof users.$inferSelect)[], EffectDrizzleQueryError, never>
		>
	>;
}

// https://github.com/drizzle-team/drizzle-orm/issues/6403
{
	const txResult = db.transaction((tx) => tx.select().from(users));
	type TxResultType = typeof txResult;

	Expect<
		Equal<TxResultType, Effect.Effect<(typeof users.$inferSelect)[], EffectDrizzleQueryError | SqlError, never>>
	>;
}

{
	const count = db.$count(users);
	type CountEffect = AsEffect<typeof count>;

	Expect<Equal<CountEffect, Effect.Effect<number, EffectDrizzleQueryError, never>>>;
}

{
	const countFiltered = db.$count(users, eq(users.class, 'A'));
	type CountFilteredEffect = AsEffect<typeof countFiltered>;

	Expect<Equal<CountFilteredEffect, Effect.Effect<number, EffectDrizzleQueryError, never>>>;
}

{
	const prepared = db.select().from(users).prepare('get_users');
	const executed = prepared.execute();
	type ExecutedEffect = AsEffect<typeof executed>;

	Expect<Equal<ExecutedEffect, Effect.Effect<(typeof users.$inferSelect)[], EffectDrizzleQueryError, never>>>;
}

{
	const migrateResult = migrate(db, { migrationsFolder: './migrations' });
	type MigrateEffect = typeof migrateResult;

	Expect<
		Equal<
			MigrateEffect,
			Effect.Effect<undefined, SqlError | EffectDrizzleQueryError | MigratorInitError | MigrateError, never>
		>
	>;
}

{
	type RunResult = { $brand: 'RUN' };
	const db = {} as PgEffectDatabase<
		QueryEffectHKTBase & {
			readonly error: EffectDrizzleQueryError;
			readonly context: never;
		},
		PgQueryResultHKT & {
			type: RunResult;
		},
		EmptyRelations
	>;

	const p1 = db.insert(users).values({
		homeCity: 1,
		class: 'A',
		age1: 25,
		enumCol: 'a',
		arrayCol: ['test'],
	}).prepare()
		.execute();
	const p2 = db.update(users).set({
		homeCity: 1,
		class: 'A',
		age1: 25,
		enumCol: 'a',
		arrayCol: ['test'],
	}).prepare()
		.execute();
	const p3 = db.delete(users).prepare()
		.execute();

	const r1 = db.insert(users).values({
		homeCity: 1,
		class: 'A',
		age1: 25,
		enumCol: 'a',
		arrayCol: ['test'],
	}).execute();
	const r2 = db.update(users).set({
		homeCity: 1,
		class: 'A',
		age1: 25,
		enumCol: 'a',
		arrayCol: ['test'],
	}).execute();
	const r3 = db.delete(users).execute();

	const d1 = Effect.suspend(() =>
		db.insert(users).values({
			homeCity: 1,
			class: 'A',
			age1: 25,
			enumCol: 'a',
			arrayCol: ['test'],
		})
	);
	const d2 = Effect.suspend(() =>
		db.update(users).set({
			homeCity: 1,
			class: 'A',
			age1: 25,
			enumCol: 'a',
			arrayCol: ['test'],
		})
	);
	const d3 = Effect.suspend(() => db.delete(users));
	const d4 = Effect.suspend(() => db.execute(`somequery`));

	type Expected = Effect.Effect<RunResult, EffectDrizzleQueryError, never>;

	Expect<Equal<typeof p1, Expected>>;
	Expect<Equal<typeof p2, Expected>>;
	Expect<Equal<typeof p3, Expected>>;

	Expect<Equal<typeof r1, Expected>>;
	Expect<Equal<typeof r2, Expected>>;
	Expect<Equal<typeof r3, Expected>>;

	Expect<Equal<typeof d1, Expected>>;
	Expect<Equal<typeof d2, Expected>>;
	Expect<Equal<typeof d3, Expected>>;
	Expect<Equal<typeof d4, Expected>>;
}

// https://github.com/drizzle-team/drizzle-orm/issues/661
// https://github.com/drizzle-team/drizzle-orm/issues/6382
{
	interface UserInterface {
		id: number;
		name: string;
	}

	const objects = db.execute<UserInterface>(`select 1 as id, 'a' as name`, 'objects');
	type ObjectsEffect = AsEffect<typeof objects>;

	Expect<Equal<ObjectsEffect, Effect.Effect<UserInterface[], EffectDrizzleQueryError, never>>>;
}

// https://github.com/drizzle-team/drizzle-orm/issues/661
// https://github.com/drizzle-team/drizzle-orm/issues/6382
{
	interface UserInterface {
		id: number;
		name: string;
	}

	type Raw<T> = Effect.Effect<T, EffectDrizzleQueryError, never>;

	// `never` - statement returns no rows
	const none = db.execute<never>(`insert into t values (1)`);
	Expect<Equal<AsEffect<typeof none>, Raw<EffectPgQueryResult<never>>>>;

	// `'unknown'` - any response (default)
	const unknownRows = db.execute<'unknown'>(`select 1 as id, 'a' as name`);
	Expect<Equal<AsEffect<typeof unknownRows>, Raw<EffectPgQueryResult<Record<string, unknown>>>>>;

	// @ts-expect-error - rows must be objects
	db.execute<number>(`select 1 as id, 'a' as name`);

	// concrete shape - rows of given shape
	const typed = db.execute<UserInterface>(`select 1 as id, 'a' as name`);
	Expect<Equal<AsEffect<typeof typed>, Raw<EffectPgQueryResult<UserInterface>>>>;
}

// https://github.com/drizzle-team/drizzle-orm/issues/6685
// `$client` must keep the full service shape so it can be re-provided via the native Effect service API
{
	Effect.gen(function*() {
		const db = yield* makeWithDefaults();
		return Context.make(PgClient, db.$client);
	});
	Effect.gen(function*() {
		const db = yield* makePgliteWithDefaults();
		return Context.make(PgliteClient, db.$client);
	});
	Effect.gen(function*() {
		const db = yield* makeDrizzlePostgresWithDefaults();
		return Context.make(DrizzlePostgresClient.DrizzlePostgresClient, db.$client);
	});
}
