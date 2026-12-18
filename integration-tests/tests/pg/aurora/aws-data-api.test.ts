import { and, eq, getColumns, gt, inArray, not, sql } from 'drizzle-orm';
import type { AwsDataApiPgDatabase, AwsDataApiPgQueryResult } from 'drizzle-orm/aws-data-api/pg';
import { migrate } from 'drizzle-orm/aws-data-api/pg/migrator';
import {
	bigint,
	boolean,
	date,
	foreignKey,
	getTableConfig,
	index,
	inet,
	integer,
	json,
	jsonb,
	numeric,
	pgEnum,
	pgSchema,
	pgTable,
	pgView,
	serial,
	snakeCase,
	text,
	time,
	timestamp,
	uniqueIndex,
	uuid,
} from 'drizzle-orm/pg-core';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { drizzle as drizzleOrm045 } from 'orm045/aws-data-api/pg';
import { migrate as migrateOrm045 } from 'orm045/aws-data-api/pg/migrator';
import { drizzle as drizzleOrmRc6 } from 'ormRc6/aws-data-api/pg';
import { migrate as migrateOrmRc6 } from 'ormRc6/aws-data-api/pg/migrator';
import { describe, expect, expectTypeOf } from 'vitest';
import { randomString } from '~/utils';
import { tests } from '../common';
import { awsDataApiTest as test, hostedDataApiConfig } from '../instrumentation';
import { tests as migratorTests } from '../migrator';
import { usersMigratorTable } from '../schema';
import { assertSnapshotIsolatesTransaction } from '../snapshot';
import { allTypesWithReplacementsSkips, allTypesWithReplacementsTests } from '../unsupported-types';
import { dataApiRejectedColumns, dataApiReplacements, dataApiTemporalBoundsData } from './all-types';
import { dataApiNoLongerUnsupported } from './unsupported';

// Local only: the suite runs on a hosted Aurora cluster and throws without its credentials
const credentials = hostedDataApiConfig();

const skips = [
	// Data API dialect uses `:N` placeholders with type casts instead of `$N`, redefined below
	'2 consecutive use of .toSQL',
	'Issue No3856',
	'mySchema :: build query insert with onConflict do update / multiple columns',
	'mySchema :: build query insert with onConflict do nothing + target',
	'casing in sql``',
	'comments',
	'RQB v2 find many - $count',
	'issue #4169',
	// Data API rejects results holding all-types tables' `interval`, `line`, `macaddr`, `macaddr8`, `point` columns,
	// whatever their values, and some of their arrays; redefined as `all types (with replacements)` below
	...allTypesWithReplacementsSkips,
	// Null-element tables also hold multidimensional arrays and custom-type arrays, whose params Data API types as `text`
	'all types ~codecs~ - null array elements',
	'all types ~codecs~ - custom type null array elements',
	'time zones are preserved',
	'time zones are preserved - non-UTC session',
	'all types ~codecs~ - non-UTC session',
	'network types',
	'array types',
	'array mapping and parsing',
	// Data API returns json as text, results without codecs (raw, untyped `sql`) keep it as a string, redefined in
	// `driver-specific`
	'raw jsons',
	'set json/jsonb fields with objects and retrieve with the -> operator',
	'set json/jsonb fields with strings and retrieve with the -> operator',
	// Queries decoded by codecs request `longReturnType: 'STRING'`, integer `sql` fields without `.mapWith()` are text,
	// redefined in `driver-specific`
	'select count()',
	'with ... select',
	'having',
	// Data API types string params as `text`: untyped `sql` params don't convert to the column's or operator's type
	'set json/jsonb fields with strings and retrieve with the ->> operator',
	'placeholder + sql dates',
	'arrayContains',
	// Hundreds of sequential round trips to the hosted Data API exceed the test timeout
	'RQB v2 values that change the query, in sequences',
];

describe('aws-data-api/pg', () => {
	tests(test, skips);
	migratorTests(test, {
		migrate,
		migrateV0: (client, config, database) =>
			migrateOrm045(
				drizzleOrm045({
					client,
					database: database!,
					resourceArn: credentials.resourceArn,
					secretArn: credentials.secretArn,
				}),
				config,
			),
		migrateV1: (client, config, database) =>
			migrateOrmRc6(
				drizzleOrmRc6({
					client,
					database: database!,
					resourceArn: credentials.resourceArn,
					secretArn: credentials.secretArn,
				}),
				config,
			),
	});
	allTypesWithReplacementsTests(test, {
		// Data API converts `timestamptz` to UTC dropping the session's offset
		// and has no binary arrays: those column types throw an unsupported column type error, `null`s never reach a decoder
		timestampTzstr: null,
		arrtimestampTzstr: null,
		arrbytea: null,
		mtxbytea: null,
		// local-data-api ignores `longReturnType`, returning `int8` as JSON numbers that lose precision past 2^53;
		// `serial` types can't be `null`
		bigserial: 1n,
		bigint: 1n,
		bigintstr: '1',
		arrbigint: [1n],
		arrbigintstr: ['1'],
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/661
	test('raw db.execute type matches returned data', async ({ db: fixtureDb }) => {
		const db = fixtureDb as unknown as AwsDataApiPgDatabase;
		const table = sql.identifier('raw_execute_types');

		await db.execute<never>(sql`drop table if exists ${table}`);

		// DDL
		const created = await db.execute<never>(
			sql`create table ${table} ("id" integer primary key, "name" text not null)`,
		);
		expectTypeOf(created).toEqualTypeOf<AwsDataApiPgQueryResult<never>>();
		expect(created).toEqual(expect.objectContaining({ numberOfRecordsUpdated: 0, rows: [] }));

		// `insert` without returning
		const inserted = await db.execute<never>(sql`insert into ${table} values (1, 'John')`);
		expectTypeOf(inserted).toEqualTypeOf<AwsDataApiPgQueryResult<never>>();
		expect(inserted).toEqual(expect.objectContaining({ numberOfRecordsUpdated: 1, rows: [] }));

		// Simple select
		const selected = await db.execute<{ id: number; name: string }>(
			sql`select "id", "name" from ${table} order by "id"`,
		);
		expectTypeOf(selected).toEqualTypeOf<AwsDataApiPgQueryResult<{ id: number; name: string }>>();
		expect(selected).toEqual(expect.objectContaining({
			numberOfRecordsUpdated: 0,
			rows: [{ id: 1, name: 'John' }],
			columnMetadata: [expect.objectContaining({ name: 'id' }), expect.objectContaining({ name: 'name' })],
		}));

		// Any response
		const any = await db.execute(sql`select "id", "name" from ${table} order by "id"`);
		expectTypeOf(any).toEqualTypeOf<AwsDataApiPgQueryResult<Record<string, unknown>>>();
		expect(any).toEqual(expect.objectContaining({ rows: [{ id: 1, name: 'John' }] }));

		await db.execute<never>(sql`drop table ${table}`);
	});

	describe(':N placeholders', () => {
		test('2 consecutive use of .toSQL - :N placeholders', async ({ db }) => {
			const t1 = pgTable('table', (t) => ({
				id: t.text().primaryKey(),
			}));
			const query1 = db.insert(t1).values({ id: '1' }).toSQL();
			expect(query1).toStrictEqual({ sql: 'insert into "table" ("id") values (:1::text)', params: ['1'] });

			const t2 = pgTable('table', (t) => ({
				id: t.text().primaryKey(),
				name: t.text(),
			}));
			const query2 = db.insert(t2).values({ id: '1', name: 'test' }).toSQL();
			expect(query2).toStrictEqual({
				sql: 'insert into "table" ("id", "name") values (:1::text, :2::text)',
				params: ['1', 'test'],
			});
		});

		test('Issue No3856 - :N placeholders', async ({ push, db }) => {
			const code = snakeCase.table(
				'code',
				{
					id: uuid().defaultRandom().primaryKey(),
					personId: uuid().notNull(),
					code: text().notNull(),
				},
				(table) => [
					foreignKey({
						columns: [table.personId],
						foreignColumns: [person.id],
						name: 'person_code_fk',
					}),
				],
			);

			const person = snakeCase.table('person', {
				id: uuid().defaultRandom().primaryKey(),
				email: text().notNull(),
				firstName: text().notNull(),
				lastName: text().notNull(),
			});

			const personWithCode = pgView('person_with_code').as((queryBuilder) => {
				const personColumns = getColumns(person);

				return queryBuilder
					.select({
						...personColumns,
						code: code.code,
					})
					.from(person)
					.innerJoin(code, eq(code.personId, person.id));
			});

			await push({ person, code, personWithCode });

			await db.insert(person).values({
				id: '11111111-1111-1111-1111-111111111111',
				email: 'test@gmail.com',
				firstName: 'first_name',
				lastName: 'last_name',
			});
			await db.insert(code).values({
				id: '21111111-1111-1111-1111-111111111111',
				personId: '11111111-1111-1111-1111-111111111111',
				code: 'code value',
			});

			const query = db
				.select()
				.from(personWithCode)
				.where(eq(personWithCode.code, 'code value'));

			const res = await query;

			expect(res).toStrictEqual([{
				code: 'code value',
				email: 'test@gmail.com',
				firstName: 'first_name',
				id: '11111111-1111-1111-1111-111111111111',
				lastName: 'last_name',
			}]);

			expect(query.toSQL()).toStrictEqual({
				sql:
					'select "id", "email", "first_name", "last_name", "code" from "person_with_code" where "person_with_code"."code" = :1::text',
				params: ['code value'],
			});
		});

		test('mySchema :: build query insert with onConflict do update / multiple columns - :N placeholders', async ({ db }) => {
			const mySchema = pgSchema('mySchema_15');
			const users = mySchema.table('users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				verified: boolean('verified').notNull().default(false),
				jsonb: jsonb('jsonb').$type<string[]>(),
				createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
			});

			const query = db
				.insert(users)
				.values({ name: 'John', jsonb: ['foo', 'bar'] })
				.onConflictDoUpdate({
					target: [users.id, users.name],
					set: { name: 'John1' },
				})
				.toSQL();

			expect(query).toEqual({
				sql:
					'insert into "mySchema_15"."users" ("id", "name", "verified", "jsonb", "created_at") values (default, :1::text, default, :2::jsonb, default) on conflict ("id","name") do update set "name" = :3::text',
				params: ['John', JSON.stringify(['foo', 'bar']), 'John1'],
			});
		});

		test('mySchema :: build query insert with onConflict do nothing + target - :N placeholders', async ({ db }) => {
			const mySchema = pgSchema('mySchema_16');
			const users = mySchema.table('users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				verified: boolean('verified').notNull().default(false),
				jsonb: jsonb('jsonb').$type<string[]>(),
				createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
			});

			const query = db
				.insert(users)
				.values({ name: 'John', jsonb: ['foo', 'bar'] })
				.onConflictDoNothing({ target: users.id })
				.toSQL();

			expect(query).toEqual({
				sql:
					'insert into "mySchema_16"."users" ("id", "name", "verified", "jsonb", "created_at") values (default, :1::text, default, :2::jsonb, default) on conflict ("id") do nothing',
				params: ['John', JSON.stringify(['foo', 'bar'])],
			});
		});

		test('casing in sql`` - :N placeholders', async ({ db, push }) => {
			const payments = snakeCase.table('payments', {
				id: integer().primaryKey(),
				amount: numeric(),
				completedAt: timestamp(),
			});
			await push({ payments });
			await db.insert(payments).values({
				id: 1,
				amount: '10.12',
				completedAt: new Date(),
			});

			const query = db
				.insert(payments)
				.values({ id: 1, amount: '12.14', completedAt: new Date() })
				.onConflictDoUpdate({
					target: [payments.id],
					set: {
						completedAt: sql`excluded.${sql.identifier(payments.completedAt.name)}`,
						amount: sql`excluded.${sql.identifier(payments.amount.name)}`,
					},
				});

			expect(query.toSQL().sql).toEqual(
				'insert into "payments" ("id", "amount", "completed_at") values (:1::integer, :2::numeric, :3::timestamp) on conflict ("id") do update set "amount" = excluded."amount", "completed_at" = excluded."completed_at"',
			);
			await query;

			const result = await db
				.select({ amount: payments.amount })
				.from(payments)
				.where(eq(payments.id, 1));

			expect(result).toStrictEqual([{ amount: '12.14' }]);
		});

		test('comments - :N placeholders', async ({ createDB, push }) => {
			const ctbl = pgTable('comments_test', (t) => ({
				id: t.integer('id').primaryKey(),
				name: t.text('name').notNull(),
			}));

			await push({ ctbl });
			const db = createDB({ ctbl });

			const insertQ = db
				.insert(ctbl)
				.values([{ id: 1, name: 'First' }, { id: 2, name: 'Second' }])
				.comment({ insert: '*/ comment /*', '/* n': 1 });
			expect(insertQ.toSQL().sql).toStrictEqual(
				`insert into "comments_test" ("id", "name") values (:1::integer, :2::text), (:3::integer, :4::text) /*%2F*%20n='1',insert='*%2F%20comment%20%2F*'*/`,
			);

			const deleteQ = db
				.delete(ctbl)
				.where(eq(ctbl.id, 2))
				.comment({ "del ' ete": '*/ comment /*' });
			expect(deleteQ.toSQL().sql).toStrictEqual(
				`delete from "comments_test" where "comments_test"."id" = :1::integer /*del%20\\'%20ete='*%2F%20comment%20%2F*'*/`,
			);

			const updateQ = db
				.update(ctbl)
				.set({ name: 'Updated' })
				.where(eq(ctbl.id, 1))
				.comment({ update: 'here /**' });
			expect(updateQ.toSQL().sql).toStrictEqual(
				`update "comments_test" set "name" = :1::text where "comments_test"."id" = :2::integer /*update='here%20%2F**'*/`,
			);

			const selectQ = db
				.select()
				.from(ctbl)
				.comment({ select: 'co\'m"m`/* ent*/ "' });
			expect(selectQ.toSQL().sql).toStrictEqual(
				`select "id", "name" from "comments_test" /*select='co\\'m%22m%60%2F*%20ent*%2F%20%22'*/`,
			);

			const rqbQ = db.query.ctbl.findFirst({
				columns: { id: true },
				comment: { fieldOne: '_valueOne', _fieldTwo: 'value two' },
			});
			expect(rqbQ.toSQL().sql).toStrictEqual(
				`select "d0"."id" as "id" from "comments_test" as "d0" limit :1 /*_fieldTwo='value%20two',fieldOne='_valueOne'*/`,
			);

			await insertQ;
			await updateQ;
			await deleteQ;

			expect(await selectQ).toStrictEqual([{ id: 1, name: 'Updated' }]);
			expect(await rqbQ).toStrictEqual({ id: 1 });
		});

		test('RQB v2 find many - $count - :N placeholders', async ({ push, createDB }) => {
			const users = pgTable('rqb_users_18', {
				id: serial('id').primaryKey(),
			});

			const statusEnum = pgEnum('status', ['IN_PROGRESS', 'CANCELED', 'CLOSED']);

			const orders = pgTable('rqb_orders_18', {
				id: serial('id').primaryKey(),
				userId: integer('user_id').references(() => users.id).notNull(),
				status: statusEnum('status'),
			});

			await push({ users, orders, statusEnum });
			const db = createDB({ users, orders }, (r) => ({
				orders: {
					user: r.one.users({
						from: [r.orders.userId],
						to: [r.users.id],
					}),
				},
			}));

			await db.insert(users).values([{ id: 1 }, { id: 2 }]);
			await db.insert(orders).values([{ userId: 1, status: 'CANCELED' }, { userId: 2, status: 'IN_PROGRESS' }]);

			const recordsQuery = db.query.users.findMany({
				extras: {
					activeOrders: (users) =>
						db
							.$count(orders, and(eq(orders.userId, users.id), not(inArray(orders.status, ['CANCELED', 'CLOSED']))))
							.as('activeOrders'),
					allOrders: db.$count(orders),
				},
			});

			const result = await recordsQuery;
			expect(result).toStrictEqual([{ id: 1, activeOrders: 0, allOrders: 2 }, {
				id: 2,
				activeOrders: 1,
				allOrders: 2,
			}]);
			expect(recordsQuery.toSQL()).toStrictEqual({
				sql:
					'select "d0"."id" as "id", ((select count(*) from "rqb_orders_18" where (("rqb_orders_18"."user_id" = "d0"."id") and (not ("rqb_orders_18"."status" in (:1::status, :2::status)))))) as "activeOrders", ((select count(*) from "rqb_orders_18")) as "allOrders" from "rqb_users_18" as "d0"',
				params: ['CANCELED', 'CLOSED'],
			});
		});

		test('issue #4169 - :N placeholders', async ({ createDB }) => {
			const candidates = pgTable(
				'candidates',
				{
					id: uuid().defaultRandom().primaryKey(),
					createdOn: timestamp('created_on', { mode: 'date' }).notNull().defaultNow(),
					email: text().notNull(),
					firstName: text('first_name').notNull(),
					lastName: text('last_name').notNull(),
					phone: text('phone').notNull(),
					profileLink: text('profile_link'),
				},
				(table) => [
					index('created_on_candidates_idx').on(table.createdOn),
					uniqueIndex('email_candidates_idx').on(table.email),
				],
			);

			const candicacyStatusEnum = pgEnum('candidacy_status', ['IN_PROGRESS', 'CANCELED', 'CLOSED']);

			const jobCandidacies = pgTable('job_candidacy', {
				id: uuid().defaultRandom().primaryKey(),
				createdOn: timestamp('created_on', { mode: 'date' }).notNull().defaultNow(),
				candidateId: uuid('candidate_id')
					.notNull()
					.references(() => candidates.id),
				status: candicacyStatusEnum().notNull(),
			});

			const db = createDB({ candidates, jobCandidacies }, (r) => ({
				candidates: {
					jobCandidacies: r.many.jobCandidacies(),
				},
				jobCandidacies: {
					candidate: r.one.candidates({
						from: r.jobCandidacies.candidateId,
						to: r.candidates.id,
					}),
				},
			}));

			const recordsQuery = db.query.candidates.findMany({
				extras: {
					activeJobs: db
						.$count(
							jobCandidacies,
							and(
								eq(jobCandidacies.candidateId, candidates.id),
								not(inArray(jobCandidacies.status, ['CANCELED', 'CLOSED'])),
							),
						)
						.as('activeJobs'),
				},
			}).toSQL();

			expect(recordsQuery).toStrictEqual({
				params: ['CANCELED', 'CLOSED'],
				sql:
					'select "d0"."id" as "id", "d0"."created_on" as "createdOn", "d0"."email" as "email", "d0"."first_name" as "firstName", "d0"."last_name" as "lastName", "d0"."phone" as "phone", "d0"."profile_link" as "profileLink", ((select count(*) from "job_candidacy" where (("job_candidacy"."candidate_id" = "candidates"."id") and (not ("job_candidacy"."status" in (:1::candidacy_status, :2::candidacy_status)))))) as "activeJobs" from "candidates" as "d0"',
			});
		});
	});

	describe('migrator', () => {
		test('migrator : default migration strategy', async ({ db }) => {
			await db.execute(sql`drop table if exists all_columns`);
			await db.execute(sql`drop table if exists users12`);
			await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

			await migrate(db as any as AwsDataApiPgDatabase<any>, { migrationsFolder: './drizzle2/pg' });

			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });

			const result = await db.select().from(usersMigratorTable);

			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

			await db.execute(sql`drop table all_columns`);
			await db.execute(sql`drop table users12`);
			await db.execute(sql`drop table "drizzle"."__drizzle_migrations"`);
		});

		test('migrator : migrate with custom schema', async ({ db }) => {
			const customSchema = randomString();
			await db.execute(sql`drop table if exists all_columns`);
			await db.execute(sql`drop table if exists users12`);
			await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

			await migrate(db as any as AwsDataApiPgDatabase<any>, {
				migrationsFolder: './drizzle2/pg',
				migrationsSchema: customSchema,
			});

			// test if the custom migrations table was created
			const { rows } = await db.execute(sql`select * from ${sql.identifier(customSchema)}."__drizzle_migrations";`);
			expect(rows.length).toBeGreaterThan(0);

			// test if the migrated table are working as expected
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

			await db.execute(sql`drop table all_columns`);
			await db.execute(sql`drop table users12`);
			await db.execute(sql`drop table ${sql.identifier(customSchema)}."__drizzle_migrations"`);
		});

		test('migrator : migrate with custom table', async ({ db }) => {
			const customTable = randomString();
			await db.execute(sql`drop table if exists all_columns`);
			await db.execute(sql`drop table if exists users12`);
			await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

			await migrate(db as any as AwsDataApiPgDatabase<any>, {
				migrationsFolder: './drizzle2/pg',
				migrationsTable: customTable,
			});

			// test if the custom migrations table was created
			const { rows } = await db.execute(sql`select * from "drizzle".${sql.identifier(customTable)};`);
			expect(rows.length).toBeGreaterThan(0);

			// test if the migrated table are working as expected
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

			await db.execute(sql`drop table all_columns`);
			await db.execute(sql`drop table users12`);
			await db.execute(sql`drop table "drizzle".${sql.identifier(customTable)}`);
		});

		test('migrator : migrate with custom table and custom schema', async ({ db }) => {
			const customTable = randomString();
			const customSchema = randomString();
			await db.execute(sql`drop table if exists all_columns`);
			await db.execute(sql`drop table if exists users12`);
			await db.execute(sql`drop table if exists "drizzle"."__drizzle_migrations"`);

			await migrate(db as any as AwsDataApiPgDatabase<any>, {
				migrationsFolder: './drizzle2/pg',
				migrationsTable: customTable,
				migrationsSchema: customSchema,
			});

			// test if the custom migrations table was created
			const { rows } = await db.execute(
				sql`select * from ${sql.identifier(customSchema)}.${sql.identifier(customTable)};`,
			);
			expect(rows.length).toBeGreaterThan(0);

			// test if the migrated table are working as expected
			await db.insert(usersMigratorTable).values({ name: 'John', email: 'email' });
			const result = await db.select().from(usersMigratorTable);
			expect(result).toEqual([{ id: 1, name: 'John', email: 'email' }]);

			await db.execute(sql`drop table all_columns`);
			await db.execute(sql`drop table users12`);
			await db.execute(sql`drop table ${sql.identifier(customSchema)}.${sql.identifier(customTable)}`);
		});

		test('migrator : --init', async ({ db }) => {
			const migrationsSchema = 'drzl_migrations_init';
			const migrationsTable = 'drzl_init';

			await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
			await db.execute(sql`drop schema if exists public cascade`);
			await db.execute(sql`create schema public`);

			const migratorRes = await migrate(db as any as AwsDataApiPgDatabase<any>, {
				migrationsFolder: './drizzle2/pg-init',
				migrationsTable,
				migrationsSchema,
				// @ts-ignore - internal param
				init: true,
			});

			const meta = await db.select({
				hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
				createdAt: sql<number>`${sql.identifier('created_at')}`.mapWith(Number).as('created_at'),
			}).from(sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`);

			const res = await db.execute<{ tableExists: boolean }>(sql`SELECT EXISTS (
						SELECT 1
						FROM pg_tables
						WHERE schemaname = ${getTableConfig(usersMigratorTable).schema ?? 'public'} AND tablename = ${
				getTableConfig(usersMigratorTable).name
			}) as ${sql.identifier('tableExists')};`);

			expect(migratorRes).toStrictEqual(undefined);
			expect(meta.length).toStrictEqual(1);
			expect(res.rows[0]?.tableExists).toStrictEqual(false);
		});

		test('migrator : --init - local migrations error', async ({ db }) => {
			const migrationsSchema = 'drzl_migrations_init';
			const migrationsTable = 'drzl_init';

			await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
			await db.execute(sql`drop schema if exists public cascade`);
			await db.execute(sql`create schema public`);

			const migratorRes = await migrate(db as any as AwsDataApiPgDatabase<any>, {
				migrationsFolder: './drizzle2/pg',
				migrationsTable,
				migrationsSchema,
				// @ts-ignore - internal param
				init: true,
			});

			const meta = await db.select({
				hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
				createdAt: sql<number>`${sql.identifier('created_at')}`.mapWith(Number).as('created_at'),
			}).from(sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`);

			const res = await db.execute<{ tableExists: boolean }>(sql`SELECT EXISTS (
				SELECT 1
				FROM pg_tables
				WHERE schemaname = ${getTableConfig(usersMigratorTable).schema ?? 'public'} AND tablename = ${
				getTableConfig(usersMigratorTable).name
			}) as ${sql.identifier('tableExists')};`);

			expect(migratorRes).toStrictEqual({ exitCode: 'localMigrations' });
			expect(meta.length).toStrictEqual(0);
			expect(res.rows[0]?.tableExists).toStrictEqual(false);
		});

		test('migrator : --init - db migrations error', async ({ db }) => {
			const migrationsSchema = 'drzl_migrations_init';
			const migrationsTable = 'drzl_init';

			await db.execute(sql`drop schema if exists ${sql.identifier(migrationsSchema)} cascade;`);
			await db.execute(sql`drop schema if exists public cascade`);
			await db.execute(sql`create schema public`);

			await migrate(db as any as AwsDataApiPgDatabase<any>, {
				migrationsFolder: './drizzle2/pg-init',
				migrationsSchema,
				migrationsTable,
			});

			const migratorRes = await migrate(db as any as AwsDataApiPgDatabase<any>, {
				migrationsFolder: './drizzle2/pg',
				migrationsTable,
				migrationsSchema,
				// @ts-ignore - internal param
				init: true,
			});

			const meta = await db.select({
				hash: sql<string>`${sql.identifier('hash')}`.as('hash'),
				createdAt: sql<number>`${sql.identifier('created_at')}`.mapWith(Number).as('created_at'),
			}).from(sql`${sql.identifier(migrationsSchema)}.${sql.identifier(migrationsTable)}`);

			const res = await db.execute<{ tableExists: boolean }>(sql`SELECT EXISTS (
				SELECT 1
				FROM pg_tables
				WHERE schemaname = ${getTableConfig(usersMigratorTable).schema ?? 'public'} AND tablename = ${
				getTableConfig(usersMigratorTable).name
			}) as ${sql.identifier('tableExists')};`);

			expect(migratorRes).toStrictEqual({ exitCode: 'databaseMigrations' });
			expect(meta.length).toStrictEqual(1);
			expect(res.rows[0]?.tableExists).toStrictEqual(true);
		});

		test('migrator: local migration is unapplied. Migrations timestamp is less than last db migration', async ({ db }) => {
			const users = pgTable('migration_users', {
				id: serial('id').primaryKey(),
				name: text().notNull(),
				email: text().notNull(),
				age: integer(),
			});

			const users2 = pgTable('migration_users2', {
				id: serial('id').primaryKey(),
				name: text().notNull(),
				email: text().notNull(),
				age: integer(),
			});

			await db.execute(sql`drop schema if exists "drizzle" cascade;`);
			await db.execute(sql`drop table if exists ${users}`);
			await db.execute(sql`drop table if exists ${users2}`);

			// create migration directory
			const migrationDir = './migrations/aws-data-api';
			if (existsSync(migrationDir)) rmSync(migrationDir, { recursive: true });
			mkdirSync(migrationDir, { recursive: true });

			// first branch
			mkdirSync(`${migrationDir}/20240101010101_initial`, { recursive: true });
			writeFileSync(
				`${migrationDir}/20240101010101_initial/migration.sql`,
				`CREATE TABLE "migration_users" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n);`,
			);
			mkdirSync(`${migrationDir}/20240303030303_third`, { recursive: true });
			writeFileSync(
				`${migrationDir}/20240303030303_third/migration.sql`,
				`ALTER TABLE "migration_users" ADD COLUMN "age" integer;`,
			);

			await migrate(db as any as AwsDataApiPgDatabase<any>, { migrationsFolder: migrationDir });
			const res1 = await db.insert(users).values({ name: 'John', email: '', age: 30 }).returning();

			// second migration was not applied yet
			await expect(db.insert(users2).values({ name: 'John', email: '', age: 30 })).rejects.toThrow();

			// insert migration with earlier timestamp
			mkdirSync(`${migrationDir}/20240202020202_second`, { recursive: true });
			writeFileSync(
				`${migrationDir}/20240202020202_second/migration.sql`,
				`CREATE TABLE "migration_users2" (\n"id" serial PRIMARY KEY NOT NULL,\n"name" text NOT NULL,\n"email" text NOT NULL\n,"age" integer\n);`,
			);
			await migrate(db as any as AwsDataApiPgDatabase<any>, { migrationsFolder: migrationDir });

			const res2 = await db.insert(users2).values({ name: 'John', email: '', age: 30 }).returning();

			const expected = [{ id: 1, name: 'John', email: '', age: 30 }];
			expect(res1).toStrictEqual(expected);
			expect(res2).toStrictEqual(expected);

			rmSync(migrationDir, { recursive: true });
		});
	});

	describe('driver-specific', () => {
		test('raw jsons - json as text', async ({ db, push }) => {
			const allTypesTable = pgTable('all_types_raw_jsons', {
				json: json('json'),
				jsonb: jsonb('jsonb'),
				arrjson: json('arrjson').array(),
				arrjsonb: jsonb('arrjsonb').array(),
			});

			await push({ allTypesTable });

			await db.insert(allTypesTable).values({
				json: { str: 'strval', arr: ['str', 10] },
				jsonb: { str: 'strvalb', arr: ['strb', 11] },
				arrjson: [{ str: 'strval', arr: ['str', 10] }],
				arrjsonb: [{ str: 'strvalb', arr: ['strb', 11] }],
			});

			const queryRes1 = await db.execute(sql`select * from ${allTypesTable};`);

			expect(queryRes1.rows).toStrictEqual([
				{
					json: '{"str":"strval","arr":["str",10]}',
					// Data API writes `jsonb` compact, `jsonb[]` elements in the binary format: PostgreSQL's text prefixed with the
					// format version byte
					jsonb: '{"arr":["strb",11],"str":"strvalb"}',
					arrjson: ['{"str":"strval","arr":["str",10]}'],
					arrjsonb: ['\x01{"arr": ["strb", 11], "str": "strvalb"}'],
				},
			]);

			await db.update(allTypesTable).set({
				json: { str: 'strval', arr: ['str', 100] },
				jsonb: { str: 'strvalb', arr: ['strb', 110] },
				arrjson: [{ str: 'strval', arr: ['str', 100] }],
				arrjsonb: [{ str: 'strvalb', arr: ['strb', 110] }],
			});

			const queryRes2 = await db.execute(sql`select * from ${allTypesTable};`);

			expect(queryRes2.rows).toStrictEqual([
				{
					json: '{"str":"strval","arr":["str",100]}',
					jsonb: '{"arr":["strb",110],"str":"strvalb"}',
					arrjson: ['{"str":"strval","arr":["str",100]}'],
					arrjsonb: ['\x01{"arr": ["strb", 110], "str": "strvalb"}'],
				},
			]);
		});

		test('set json/jsonb fields with objects and retrieve with the -> operator - json as text', async ({ db, push }) => {
			const jsonTestTable = pgTable('json_test_26', {
				id: serial('id').primaryKey(),
				json: json('json').notNull(),
				jsonb: jsonb('jsonb').notNull(),
			});

			await push({ jsonTestTable });

			const obj = { string: 'test', number: 123 };

			await db.insert(jsonTestTable).values({
				json: obj,
				jsonb: obj,
			});

			const result = await db
				.select({
					jsonStringField: sql<string>`${jsonTestTable.json}->'string'`,
					jsonNumberField: sql<number>`${jsonTestTable.json}->'number'`,
					jsonbStringField: sql<string>`${jsonTestTable.jsonb}->'string'`,
					jsonbNumberField: sql<number>`${jsonTestTable.jsonb}->'number'`,
				})
				.from(jsonTestTable);

			expect(result).toStrictEqual([
				{
					jsonStringField: '"test"',
					jsonNumberField: '123',
					jsonbStringField: '"test"',
					jsonbNumberField: '123',
				},
			]);
		});

		test('set json/jsonb fields with strings and retrieve with the -> operator - json as text', async ({ db, push }) => {
			const jsonTestTable = pgTable('json_test_27', {
				id: serial('id').primaryKey(),
				json: json('json').notNull(),
				jsonb: jsonb('jsonb').notNull(),
			});

			await push({ jsonTestTable });

			const obj = { string: 'test', number: 123 };

			// Data API types string params as `text`
			await db.insert(jsonTestTable).values({
				json: sql`${JSON.stringify(obj)}::json`,
				jsonb: sql`${JSON.stringify(obj)}::jsonb`,
			});

			const result = await db
				.select({
					jsonStringField: sql<string>`${jsonTestTable.json}->'string'`,
					jsonNumberField: sql<number>`${jsonTestTable.json}->'number'`,
					jsonbStringField: sql<string>`${jsonTestTable.jsonb}->'string'`,
					jsonbNumberField: sql<number>`${jsonTestTable.jsonb}->'number'`,
				})
				.from(jsonTestTable);

			expect(result).toStrictEqual([
				{
					jsonStringField: '"test"',
					jsonNumberField: '123',
					jsonbStringField: '"test"',
					jsonbNumberField: '123',
				},
			]);
		});

		test('select count() - integers as text', async ({ db, push }) => {
			const usersTable = pgTable('users_62', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ usersTable });

			await db.insert(usersTable).values([{ name: 'John' }, { name: 'Jane' }]);

			const res = await db.select({ count: sql`count(*)::int` }).from(usersTable);

			expect(res).toEqual([{ count: '2' }]);
		});

		test('with ... select - integers as text', async ({ db, push }) => {
			const orders = pgTable('orders_55', {
				region: text('region').notNull(),
				product: text('product').notNull(),
				amount: integer('amount').notNull(),
				quantity: integer('quantity').notNull(),
			});

			await push({ orders });

			await db.insert(orders).values([
				{ region: 'Europe', product: 'A', amount: 10, quantity: 1 },
				{ region: 'Europe', product: 'A', amount: 20, quantity: 2 },
				{ region: 'Europe', product: 'B', amount: 20, quantity: 2 },
				{ region: 'Europe', product: 'B', amount: 30, quantity: 3 },
				{ region: 'US', product: 'A', amount: 30, quantity: 3 },
				{ region: 'US', product: 'A', amount: 40, quantity: 4 },
				{ region: 'US', product: 'B', amount: 40, quantity: 4 },
				{ region: 'US', product: 'B', amount: 50, quantity: 5 },
			]);

			const regionalSales = db
				.$with('regional_sales')
				.as(
					db
						.select({
							region: orders.region,
							totalSales: sql<number>`sum(${orders.amount})`.as('total_sales'),
						})
						.from(orders)
						.groupBy(orders.region),
				);

			const topRegions = db
				.$with('top_regions')
				.as(
					db
						.select({
							region: regionalSales.region,
						})
						.from(regionalSales)
						.where(
							gt(
								regionalSales.totalSales,
								db.select({ sales: sql`sum(${regionalSales.totalSales})/10` }).from(regionalSales),
							),
						),
				);

			const result1 = await db
				.with(regionalSales, topRegions)
				.select({
					region: orders.region,
					product: orders.product,
					productUnits: sql<number>`sum(${orders.quantity})::int`,
					productSales: sql<number>`sum(${orders.amount})::int`,
				})
				.from(orders)
				.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
				.groupBy(orders.region, orders.product)
				.orderBy(orders.region, orders.product);
			const result2 = await db
				.with(regionalSales, topRegions)
				.selectDistinct({
					region: orders.region,
					product: orders.product,
					productUnits: sql<number>`sum(${orders.quantity})::int`,
					productSales: sql<number>`sum(${orders.amount})::int`,
				})
				.from(orders)
				.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
				.groupBy(orders.region, orders.product)
				.orderBy(orders.region, orders.product);
			const result3 = await db
				.with(regionalSales, topRegions)
				.selectDistinctOn([orders.region], {
					region: orders.region,
					productUnits: sql<number>`sum(${orders.quantity})::int`,
					productSales: sql<number>`sum(${orders.amount})::int`,
				})
				.from(orders)
				.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
				.groupBy(orders.region)
				.orderBy(orders.region);

			expect(result1).toEqual([
				{
					region: 'Europe',
					product: 'A',
					productUnits: '3',
					productSales: '30',
				},
				{
					region: 'Europe',
					product: 'B',
					productUnits: '5',
					productSales: '50',
				},
				{
					region: 'US',
					product: 'A',
					productUnits: '7',
					productSales: '70',
				},
				{
					region: 'US',
					product: 'B',
					productUnits: '9',
					productSales: '90',
				},
			]);
			expect(result2).toEqual(result1);
			expect(result3).toEqual([
				{
					region: 'Europe',
					productUnits: '8',
					productSales: '80',
				},
				{
					region: 'US',
					productUnits: '16',
					productSales: '160',
				},
			]);
		});

		test('having - integers as text', async ({ db, push }) => {
			const citiesTable = pgTable('cities_85', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			const users2Table = pgTable('users2_85', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: integer('city_id').notNull(),
			});

			await push({ citiesTable, users2Table });

			await db.insert(citiesTable).values([{ name: 'London' }, { name: 'Paris' }, { name: 'New York' }]);

			await db.insert(users2Table).values([{ name: 'John', cityId: 1 }, { name: 'Jane', cityId: 1 }, {
				name: 'Jack',
				cityId: 2,
			}]);

			const result = await db
				.select({
					id: citiesTable.id,
					name: sql<string>`upper(${citiesTable.name})`.as('upper_name'),
					usersCount: sql<number>`count(${users2Table.id})::int`.as('users_count'),
				})
				.from(citiesTable)
				.leftJoin(users2Table, eq(users2Table.cityId, citiesTable.id))
				.where(({ name }) => sql`length(${name}) >= 3`)
				.groupBy(citiesTable.id)
				.having(({ usersCount }) => sql`${usersCount} > 0`)
				.orderBy(({ name }) => name);

			expect(result).toEqual([
				{
					id: 1,
					name: 'LONDON',
					usersCount: '2',
				},
				{
					id: 2,
					name: 'PARIS',
					usersCount: '1',
				},
			]);
		});

		test('all date and time columns without timezone first case mode string', async ({ db }) => {
			const table = pgTable('all_columns', {
				id: serial('id').primaryKey(),
				timestamp: timestamp('timestamp_string', { mode: 'string', precision: 6 }).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);

			await db.execute(sql`
			create table ${table} (
						id serial primary key,
						timestamp_string timestamp(6) not null
				)
		`);

			// 1. Insert date in string format without timezone in it
			await db.insert(table).values([
				{ timestamp: '2022-01-01 02:00:00.123456' },
			]);

			// 2, Select in string format and check that values are the same
			const result = await db.select().from(table);

			expect(result).toEqual([{ id: 1, timestamp: '2022-01-01 02:00:00.123456' }]);

			// 3. Select as raw query and check that values are the same
			const result2 = await db.execute<{
				id: number;
				timestamp_string: string;
			}>(sql`select * from ${table}`);

			expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

			await db.execute(sql`drop table if exists ${table}`);
		});

		test('all date and time columns without timezone second case mode string', async ({ db }) => {
			const table = pgTable('all_columns', {
				id: serial('id').primaryKey(),
				timestamp: timestamp('timestamp_string', { mode: 'string', precision: 6 }).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);

			await db.execute(sql`
			create table ${table} (
						id serial primary key,
						timestamp_string timestamp(6) not null
				)
		`);

			// 1. Insert date in string format with timezone in it
			await db.insert(table).values([
				{ timestamp: '2022-01-01T02:00:00.123456-02' },
			]);

			// 2, Select as raw query and check that values are the same
			const result = await db.execute<{
				id: number;
				timestamp_string: string;
			}>(sql`select * from ${table}`);

			expect(result.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

			await db.execute(sql`drop table if exists ${table}`);
		});

		test('all date and time columns without timezone third case mode date', async ({ db }) => {
			const table = pgTable('all_columns', {
				id: serial('id').primaryKey(),
				timestamp: timestamp('timestamp_string', { mode: 'date', precision: 3 }).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);

			await db.execute(sql`
			create table ${table} (
						id serial primary key,
						timestamp_string timestamp(3) not null
				)
		`);

			const insertedDate = new Date('2022-01-01 20:00:00.123+04');

			// 1. Insert date as new date
			await db.insert(table).values([
				{ timestamp: insertedDate },
			]);

			// 2, Select as raw query as string
			const result = await db.execute<{
				id: number;
				timestamp_string: string;
			}>(sql`select * from ${table}`);

			// 3. Compare both dates using orm mapping - Need to add 'Z' to tell JS that it is UTC
			expect(new Date(result.rows[0]!.timestamp_string + 'Z').getTime()).toBe(insertedDate.getTime());

			await db.execute(sql`drop table if exists ${table}`);
		});

		test('test mode string for timestamp with timezone', async ({ db }) => {
			const table = pgTable('all_columns', {
				id: serial('id').primaryKey(),
				timestamp: timestamp('timestamp_string', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);

			await db.execute(sql`
			create table ${table} (
						id serial primary key,
						timestamp_string timestamp(6) with time zone not null
				)
		`);

			const timestampString = '2022-01-01 00:00:00.123456-0200';

			// 1. Insert date in string format with timezone in it
			await db.insert(table).values([
				{ timestamp: timestampString },
			]);

			// 2. Data API converts `timestamptz` to UTC, dropping the offset the server formats in the session's time zone,
			// with no per-query alternative - selecting string-mode values throws
			await expect(db.select().from(table)).rejects.toThrow(
				'Column type "timestamp with time zone" is not supported with the aws-data-api driver',
			);

			// 3. Select as raw query and checke that values are the same
			const result2 = await db.execute<{
				id: number;
				timestamp_string: string;
			}>(sql`select * from ${table}`);

			// 3.1 Data API sends timestamptz in UTC without an offset
			expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.123456' }]);

			await db.execute(sql`drop table if exists ${table}`);
		});

		test('test mode date for timestamp with timezone', async ({ db }) => {
			const table = pgTable('all_columns', {
				id: serial('id').primaryKey(),
				timestamp: timestamp('timestamp_string', { mode: 'date', withTimezone: true, precision: 3 }).notNull(),
			});

			await db.execute(sql`drop table if exists ${table}`);

			await db.execute(sql`
			create table ${table} (
						id serial primary key,
						timestamp_string timestamp(3) with time zone not null
				)
		`);

			const timestampString = new Date('2022-01-01 00:00:00.456-0200');

			// 1. Insert date in string format with timezone in it
			await db.insert(table).values([
				{ timestamp: timestampString },
			]);

			// 2. Select date in string format and check that the values are the same
			const result = await db.select().from(table);

			// 2.1 Notice that postgres will return the date in UTC, but it is exactly the same
			expect(result).toEqual([{ id: 1, timestamp: timestampString }]);

			// 3. Select as raw query and checke that values are the same
			const result2 = await db.execute<{
				id: number;
				timestamp_string: string;
			}>(sql`select * from ${table}`);

			// 3.1 Data API sends timestamptz in UTC without an offset
			expect(result2.rows).toEqual([{ id: 1, timestamp_string: '2022-01-01 02:00:00.456' }]);

			await db.execute(sql`drop table if exists ${table}`);
		});

		test('insert via db.execute + select via db.execute', async ({ db, push }) => {
			const usersTable = pgTable('users_execute_raw_aws_data_api_1', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ usersTable });

			await db.execute(
				sql`insert into ${usersTable} (${sql.identifier(usersTable.name.name)}) values (${'John'})`,
			);

			const result = await db.execute<{ id: number; name: string }>(
				sql`select id, name from ${usersTable}`,
			);
			expect(result.rows).toEqual([{ id: 1, name: 'John' }]);
		});

		test('insert via db.execute + returning', async ({ db, push }) => {
			const usersTable = pgTable('users_execute_raw_aws_data_api_2', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ usersTable });

			const inserted = await db.execute<{ id: number; name: string }>(
				sql`insert into ${usersTable} (${
					sql.identifier(
						usersTable.name.name,
					)
				}) values (${'John'}) returning ${usersTable.id}, ${usersTable.name}`,
			);
			expect(inserted.rows).toEqual([{ id: 1, name: 'John' }]);
		});

		test('insert via db.execute w/ query builder', async ({ db, push }) => {
			const usersTable = pgTable('users_execute_raw_aws_data_api_3', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});

			await push({ usersTable });

			const inserted = await db.execute<Pick<typeof usersTable.$inferSelect, 'id' | 'name'>>(
				db
					.insert(usersTable)
					.values({ name: 'John' })
					.returning({ id: usersTable.id, name: usersTable.name }),
			);
			expect(inserted.rows).toEqual([{ id: 1, name: 'John' }]);
		});

		allTypesWithReplacementsTests(test, {
			...dataApiReplacements,
			// AWS SDK parses `bigint[]` elements as JSON numbers: ones past 2^53 throw, see `int8[] past 2^53 throws`
			arrbigint: [9007199254740991n, -9007199254740991n],
			arrbigintstr: ['9007199254740991', '-9007199254740991'],
		}, { omit: dataApiRejectedColumns, temporalBounds: dataApiTemporalBoundsData });

		test('int8[] past 2^53 throws', async ({ db, push }) => {
			const big = pgTable('data_api_big_arrays', {
				arr: bigint('arr', { mode: 'bigint' }).array().notNull(),
				arrstr: bigint('arrstr', { mode: 'string' }).array().notNull(),
			});

			await push({ big });
			await db.insert(big).values({ arr: [9007199254740993n], arrstr: ['9007199254740993'] });

			const message = 'Column type "bigint" is not supported with the aws-data-api driver: the driver returned '
				+ '9007199254740992, an integer outside of the safe integer range (±9007199254740991), as a number, which has '
				+ 'already lost precision; Data API returns `bigint[]` elements as JSON numbers, select the column cast to '
				+ '`text[]` instead';
			await expect(db.select({ arr: big.arr }).from(big)).rejects.toThrow(message);
			await expect(db.select({ arrstr: big.arrstr }).from(big)).rejects.toThrow(message);
		});

		test('Expected unsupported types remain unsupported', async ({ db }) => {
			expect(await dataApiNoLongerUnsupported((query) => db.execute(sql.raw(query)))).toStrictEqual([]);
		});
	});

	describe('inet', () => {
		test('inet omits only full-width netmask', async ({ db, push }) => {
			const network = pgTable('network_arrays', {
				inet: inet('inet').notNull(),
				arr: inet('arr').array().notNull(),
			});

			await push({ network });

			const value = {
				inet: '127.0.0.1',
				arr: ['127.0.0.1', '192.168.0.1/24', '::1', '2001:4f8:3:ba::/64'],
			};

			await db.insert(network).values(value);

			expect(await db.select().from(network)).toStrictEqual([value]);
		});
	});

	describe('transaction snapshot', () => {
		test('isolates the transaction', async ({ db, peer }) => {
			await assertSnapshotIsolatesTransaction(db, peer!, expect, 'awsdataapi');
		});

		test('rejects a malformed id - wrapped error', async ({ db }) => {
			const e = await db
				.transaction(async () => {}, { isolationLevel: 'repeatable read', snapshot: 'not-a-snapshot' })
				.catch((e) => e);
			expect(e?.cause?.message).toContain('invalid snapshot identifier: "not-a-snapshot"');
		});

		test('does not let the id inject SQL - wrapped error', async ({ db }) => {
			const table = sql.identifier('awsdataapi_snapshot_injection');

			await db.execute(sql`drop table if exists ${table}`);
			await db.execute(sql`create table ${table} (id integer)`);

			const payload = `x'; drop table awsdataapi_snapshot_injection; --`;
			const e = await db
				.transaction(async () => {}, { isolationLevel: 'repeatable read', snapshot: payload })
				.catch((e) => e);
			expect(e?.cause?.message).toContain(`invalid snapshot identifier: "${payload}"`);

			const res = await db.execute<{ c: number }>(sql`select count(*)::int as c from ${table}`);
			expect(res.rows[0]?.c).toBe(0);

			await db.execute(sql`drop table ${table}`);
		});
	});
});
