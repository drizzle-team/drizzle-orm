import { postponed } from '@drizzle/test-utils';
import { and, eq, gt, or, sql } from 'drizzle-orm';
import {
	alias,
	camelCase,
	integer,
	pgMaterializedView,
	pgSchema,
	pgTable,
	pgView,
	serial,
	snakeCase,
	text,
	timestamp,
} from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { diff, prepareTestDatabase, push, TestDatabase } from './mocks';

// @vitest-environment-options {"max-concurrency":1}
let _: TestDatabase;
let db: TestDatabase['db'];

beforeAll(async () => {
	_ = await prepareTestDatabase();
	db = _.db;
});

afterAll(async () => {
	await _.close();
});

beforeEach(async () => {
	await _.clear();
});

test('create view', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
	};

	const schema2 = {
		test: table,
		view: pgView('view').as((qb) => qb.selectDistinct().from(table)),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({
		db,
		to: schema2,
	});

	const st0: string[] = [
		'CREATE VIEW "view" AS (select distinct "id" from "test");',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view: pgView('some_view').as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`CREATE TABLE "users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE VIEW "some_view" AS (select "id" from "users");`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and view #2', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`CREATE TABLE "users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE VIEW "some_view" AS (SELECT * FROM "users");`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and view #3', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view1: pgView('some_view1', { id: integer('id') }).with({
			checkOption: 'local',
			securityBarrier: false,
			securityInvoker: true,
		}).as(sql`SELECT * FROM ${users}`),
		view2: pgView('some_view2').with({
			checkOption: 'cascaded',
			securityBarrier: true,
			securityInvoker: false,
		}).as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`CREATE TABLE "users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE VIEW "some_view1" WITH (check_option = local, security_barrier = false, security_invoker = true) AS (SELECT * FROM "users");`,
		`CREATE VIEW "some_view2" WITH (check_option = cascaded, security_barrier = true, security_invoker = false) AS (select "id" from "users");`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and view #4', async () => {
	const schema = pgSchema('new_schema');

	const users = schema.table('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		schema,
		users: users,
		view1: schema.view('some_view1', { id: integer('id') }).with({
			checkOption: 'local',
			securityBarrier: false,
			securityInvoker: true,
		}).as(sql`SELECT * FROM ${users}`),
		view2: schema.view('some_view2').with({
			checkOption: 'cascaded',
			securityBarrier: true,
			securityInvoker: false,
		}).as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`CREATE SCHEMA "new_schema";\n`,
		`CREATE TABLE "new_schema"."users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE VIEW "new_schema"."some_view1" WITH (check_option = local, security_barrier = false, security_invoker = true) AS (SELECT * FROM "new_schema"."users");`,
		`CREATE VIEW "new_schema"."some_view2" WITH (check_option = cascaded, security_barrier = true, security_invoker = false) AS (select "id" from "new_schema"."users");`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and view #5', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view1: pgView('some_view', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
		view2: pgView('some_view', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
	};

	// view_name_duplicate
	await expect(diff({}, to, [])).rejects.toThrow();
	await expect(push({ db, to })).rejects.toThrow();
});

test('create table and view #6', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view1: pgView('some_view', { id: integer('id') }).with({ checkOption: 'cascaded' }).as(sql`SELECT * FROM ${users}`),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`CREATE TABLE "users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE VIEW "some_view" WITH (check_option = cascaded) AS (SELECT * FROM "users");`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
	};

	const to = {
		users: users,
		view1: pgView('some_view', { id: integer('id') }).with({ checkOption: 'cascaded' }).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create materialized view', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
	};

	const schema2 = {
		test: table,
		view: pgMaterializedView('view')
			.withNoData()
			.using('drizzle_heap')
			.as((qb) => qb.selectDistinct().from(table)),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({
		db,
		to: schema2,
	});

	const st0: string[] = [
		'CREATE MATERIALIZED VIEW "view" USING "drizzle_heap" AS (select distinct "id" from "test") WITH NO DATA;',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and materialized view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view: pgMaterializedView('some_view').as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`CREATE TABLE "users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE MATERIALIZED VIEW "some_view" AS (select "id" from "users");`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and materialized view #2', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view: pgMaterializedView('some_view', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`CREATE TABLE "users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE MATERIALIZED VIEW "some_view" AS (SELECT * FROM "users");`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and materialized view #3', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view1: pgMaterializedView('some_view1', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
		view2: pgMaterializedView('some_view2').tablespace('pg_default').using('drizzle_heap').withNoData().with({
			autovacuumEnabled: true,
			autovacuumFreezeMaxAge: 1000000,
			autovacuumFreezeMinAge: 1000000,
			autovacuumFreezeTableAge: 1,
			autovacuumMultixactFreezeMaxAge: 1000000,
			autovacuumMultixactFreezeMinAge: 1000000,
			autovacuumMultixactFreezeTableAge: 1000000,
			autovacuumVacuumCostDelay: 1,
			autovacuumVacuumCostLimit: 1,
			autovacuumVacuumScaleFactor: 1,
			autovacuumVacuumThreshold: 1,
			fillfactor: 10,
			logAutovacuumMinDuration: 1,
			parallelWorkers: 1,
			toastTupleTarget: 128,
			userCatalogTable: true,
			vacuumIndexCleanup: 'off',
			vacuumTruncate: false,
		}).as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({ db, to });

	const st0 = [
		`CREATE TABLE "users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE MATERIALIZED VIEW "some_view1" AS (SELECT * FROM "users");`,
		`CREATE MATERIALIZED VIEW "some_view2" USING "drizzle_heap" WITH (autovacuum_enabled = true, autovacuum_freeze_max_age = 1000000, autovacuum_freeze_min_age = 1000000, autovacuum_freeze_table_age = 1, autovacuum_multixact_freeze_max_age = 1000000, autovacuum_multixact_freeze_min_age = 1000000, autovacuum_multixact_freeze_table_age = 1000000, autovacuum_vacuum_cost_delay = 1, autovacuum_vacuum_cost_limit = 1, autovacuum_vacuum_scale_factor = 1, autovacuum_vacuum_threshold = 1, fillfactor = 10, log_autovacuum_min_duration = 1, parallel_workers = 1, toast_tuple_target = 128, user_catalog_table = true, vacuum_index_cleanup = off, vacuum_truncate = false) TABLESPACE pg_default AS (select "id" from "users") WITH NO DATA;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create table and materialized view #4', async () => {
	// same names
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view1: pgMaterializedView('some_view', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
		view2: pgMaterializedView('some_view', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
	};

	// view_name_duplicate
	await expect(diff({}, to, [])).rejects.toThrow();
	await expect(push({ db, to })).rejects.toThrow();
});

test('create table and materialized view #5', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});
	const to = {
		users: users,
		view1: pgMaterializedView('some_view', { id: integer('id') }).with({ autovacuumFreezeMinAge: 14 }).as(
			sql`SELECT * FROM ${users}`,
		),
	};

	const { sqlStatements: st } = await diff({}, to, []);

	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`CREATE TABLE "users" (\n\t"id" integer PRIMARY KEY\n);\n`,
		`CREATE MATERIALIZED VIEW "some_view" WITH (autovacuum_freeze_min_age = 14) AS (SELECT * FROM "users");`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('create materialized view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
	};

	const to = {
		users: users,
		view1: pgMaterializedView('some_view', { id: integer('id') }).with({ autovacuumEnabled: true }).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
	};

	const to = {
		users: users,
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`DROP VIEW "some_view";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop view #2', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgView('view').as((qb) => qb.selectDistinct().from(table)),
	};

	const schema2 = {
		test: table,
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({
		db,
		to: schema2,
	});

	const st0: string[] = [
		'DROP VIEW "view";',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view', { id: integer('id') }).existing(),
	};

	const to = {
		users: users,
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop view with data', async () => {
	const table = pgTable('table', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgView('view', {}).as(sql`SELECT * FROM ${table}`),
	};

	const schema2 = {
		test: table,
	};

	const seedStatements = [`INSERT INTO "table" ("id") VALUES (1), (2), (3)`];

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst, hints: phints } = await push({
		db,
		to: schema2,
	});

	// seeding
	for (const seedSt of seedStatements) {
		await db.query(seedSt);
	}

	const st0: string[] = [
		`DROP VIEW "view";`,
	];
	const hints0: string[] = [];

	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
	expect(phints).toStrictEqual(hints0);
});

test('drop materialized view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).as(sql`SELECT * FROM ${users}`),
	};

	const to = {
		users: users,
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`DROP MATERIALIZED VIEW "some_view";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop materialized view #2', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgMaterializedView('view').as((qb) => qb.selectDistinct().from(table)),
	};

	const schema2 = {
		test: table,
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({
		db,
		to: schema2,
	});

	const st0: string[] = [
		'DROP MATERIALIZED VIEW "view";',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop materialized view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).existing(),
	};

	const to = {
		users: users,
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop materialized view with data', async () => {
	const table = pgTable('table', {
		id: serial('id').primaryKey(),
	});

	const schema1 = {
		test: table,
		view: pgMaterializedView('view', {}).as(sql`SELECT * FROM ${table}`),
	};

	const schema2 = {
		test: table,
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	await db.query(`INSERT INTO "table" ("id") VALUES (1), (2), (3)`);

	const { sqlStatements: pst, hints } = await push({ db, to: schema2 });

	const st0: string[] = [
		`DROP MATERIALIZED VIEW "view";`,
	];

	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);

	expect(hints).toStrictEqual([]);
});

test('drop materialized view without data', async () => {
	const table = pgTable('table', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgMaterializedView('view', {}).as(sql`SELECT * FROM ${table}`),
	};

	const schema2 = {
		test: table,
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst, hints: phints } = await push({
		db,
		to: schema2,
	});

	const st0: string[] = [
		`DROP MATERIALIZED VIEW "view";`,
	];
	const hints0: string[] = [];

	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
	expect(phints).toStrictEqual(hints0);
});

test('rename view #1', async () => {
	const from = {
		users: pgTable('users', { id: serial() }),
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const to = {
		users: pgTable('users', { id: serial() }),
		view: pgView('new_some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const renames = ['public.some_view->public.new_some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0 = [
		`ALTER VIEW "some_view" RENAME TO "new_some_view";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('rename view with existing flag', async () => {
	const from = {
		view: pgView('some_view', { id: integer('id') }).existing(),
	};

	const to = {
		view: pgView('new_some_view', { id: integer('id') }).existing(),
	};

	const renames = ['public.some_view->public.new_some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
		renames,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('rename materialized view #1', async () => {
	const from = {
		users: pgTable('users', { id: serial() }),
		view: pgMaterializedView('some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const to = {
		users: pgTable('users', { id: serial() }),
		view: pgMaterializedView('new_some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const renames = ['public.some_view->public.new_some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0 = [
		`ALTER MATERIALIZED VIEW "some_view" RENAME TO "new_some_view";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('rename materialized view with existing flag', async () => {
	const from = {
		view: pgMaterializedView('some_view', { id: integer('id') }).existing(),
	};

	const to = {
		view: pgMaterializedView('new_some_view', { id: integer('id') }).existing(),
	};

	const renames = ['public.some_view->public.new_some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
		renames,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('view alter schema', async () => {
	const schema = pgSchema('new_schema');

	const from = {
		users: pgTable('users', { id: serial() }),
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const to = {
		schema,
		users: pgTable('users', { id: serial() }),
		view: schema.view('some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const renames = ['public.some_view->new_schema.some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0 = [
		`CREATE SCHEMA "new_schema";\n`,
		`ALTER VIEW "some_view" SET SCHEMA "new_schema";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('view alter schema with existing flag', async () => {
	const schema = pgSchema('new_schema');

	const from = {
		view: pgView('some_view', { id: integer('id') }).existing(),
	};

	const to = {
		schema,
		view: schema.view('some_view', { id: integer('id') }).existing(),
	};

	const renames = ['public.some_view->new_schema.some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
		renames,
	});

	const st0 = [
		`CREATE SCHEMA "new_schema";\n`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('view alter schema for materialized', async () => {
	const schema = pgSchema('new_schema');

	const from = {
		users: pgTable('users', { id: serial() }),
		view: pgMaterializedView('some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const to = {
		schema,
		users: pgTable('users', { id: serial() }),
		view: schema.materializedView('some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const renames = ['public.some_view->new_schema.some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0 = [
		`CREATE SCHEMA "new_schema";\n`,
		`ALTER MATERIALIZED VIEW "some_view" SET SCHEMA "new_schema";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('view alter schema for materialized with existing flag', async () => {
	const schema = pgSchema('new_schema');

	const from = {
		view: pgMaterializedView('some_view', { id: integer('id') }).existing(),
	};

	const to = {
		schema,
		view: schema.materializedView('some_view', { id: integer('id') }).existing(),
	};

	const renames = ['public.some_view->new_schema.some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
		renames,
	});

	const st0 = [
		`CREATE SCHEMA "new_schema";\n`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add with option to view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view').as((qb) => qb.select().from(users)),
	};

	const to = {
		users,
		view: pgView('some_view').with({ checkOption: 'cascaded', securityBarrier: true }).as((qb) =>
			qb.select().from(users)
		),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`ALTER VIEW "some_view" SET (check_option = cascaded, security_barrier = true);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add with option to view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view', {}).existing(),
	};

	const to = {
		users,
		view: pgView('some_view', {}).with({ checkOption: 'cascaded', securityBarrier: true }).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add with option to materialized view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view').as((qb) => qb.select().from(users)),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view').with({ autovacuumMultixactFreezeMaxAge: 1_000_000 }).as((qb) =>
			qb.select().from(users)
		),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0 = [
		`ALTER MATERIALIZED VIEW "some_view" SET (autovacuum_multixact_freeze_max_age = 1000000);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add with option to materialized view #1_2', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view').as((qb) => qb.select().from(users)),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view').tablespace('pg_default').as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0 = [
		`ALTER MATERIALIZED VIEW "some_view" SET TABLESPACE \"pg_default\";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual([]);
});

test('add with options for materialized view #2', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgMaterializedView('view').as((qb) => qb.selectDistinct().from(table)),
	};

	const schema2 = {
		test: table,
		view: pgMaterializedView('view')
			.with({ autovacuumFreezeTableAge: 1, autovacuumEnabled: false })
			.as((qb) => qb.selectDistinct().from(table)),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({
		db,
		to: schema2,
	});

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "view" SET (autovacuum_enabled = false, autovacuum_freeze_table_age = 1);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add with options for materialized view #3', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgMaterializedView('view').as((qb) => qb.selectDistinct().from(table)),
	};

	const schema2 = {
		test: table,
		view: pgMaterializedView('view')
			.with({ autovacuumVacuumCostDelay: 100, vacuumTruncate: false })
			.as((qb) => qb.selectDistinct().from(table)),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({
		db,
		to: schema2,
	});

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "view" SET (autovacuum_vacuum_cost_delay = 100, vacuum_truncate = false);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add with option to materialized view with existing flag #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', {}).existing(),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', {}).with({ autovacuumMultixactFreezeMaxAge: 3 }).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('add with options to materialized view with existing flag #2', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgMaterializedView('view', {}).as(sql`SELECT id FROM "test"`),
	};

	const schema2 = {
		test: table,
		view: pgMaterializedView('view', {}).with({ autovacuumVacuumCostDelay: 100, vacuumTruncate: false }).existing(),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({
		db,
		to: schema2,
	});

	expect(st).toStrictEqual(['DROP MATERIALIZED VIEW "view";']);
	expect(pst).toStrictEqual([]);
});

test('drop with option from view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view').with({ checkOption: 'cascaded', securityBarrier: true, securityInvoker: true }).as((qb) =>
			qb.select().from(users)
		),
	};

	const to = {
		users,
		view: pgView('some_view').as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`ALTER VIEW "some_view" RESET (check_option, security_barrier, security_invoker);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop with option from view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view', {}).with({ checkOption: 'cascaded', securityBarrier: true, securityInvoker: true })
			.existing(),
	};

	const to = {
		users,
		view: pgView('some_view', {}).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop with option from materialized view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view').with({ autovacuumEnabled: true, autovacuumFreezeMaxAge: 1_000_000 }).as((
			qb,
		) => qb.select().from(users)),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view').as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0 = [
		`ALTER MATERIALIZED VIEW "some_view" RESET (autovacuum_enabled, autovacuum_freeze_max_age);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop with option from materialized view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', {}).with({ autovacuumEnabled: true, autovacuumFreezeMaxAge: 10 }).existing(),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', {}).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter with option in view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view').with({ securityBarrier: true, securityInvoker: true }).as((qb) =>
			qb.select().from(users)
		),
	};

	const to = {
		users,
		view: pgView('some_view').with({ securityBarrier: true }).as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		`ALTER VIEW "some_view" RESET (security_invoker);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter with option in view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view', {}).with({ securityBarrier: true, securityInvoker: true }).existing(),
	};

	const to = {
		users,
		view: pgView('some_view', {}).with({ securityBarrier: true }).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter with option in materialized view #1', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view').with({ autovacuumEnabled: true, autovacuumVacuumScaleFactor: 1 }).as((qb) =>
			qb.select().from(users)
		),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view').with({ autovacuumEnabled: true }).as((qb) => qb.select().from(users)),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "some_view" RESET (autovacuum_vacuum_scale_factor);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter with option in materialized view with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', {}).with({ autovacuumEnabled: true, autovacuumVacuumScaleFactor: 1 })
			.existing(),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', {}).with({ autovacuumEnabled: true }).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter with option in view #2', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view').with({ checkOption: 'local', securityBarrier: true, securityInvoker: true }).as((qb) =>
			qb.select().from(users).where(gt(users.id, 10))
		),
	};

	const to = {
		users,
		view: pgView('some_view').with({ checkOption: 'cascaded', securityBarrier: true, securityInvoker: true }).as((qb) =>
			qb.select().from(users).where(gt(users.id, 10))
		),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER VIEW "some_view" SET (check_option = cascaded);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter with option in materialized view #2', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view').with({ autovacuumEnabled: true, fillfactor: 10 }).as((qb) =>
			qb.select().from(users)
		),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view').with({ autovacuumEnabled: false, fillfactor: 10 }).as((qb) =>
			qb.select().from(users)
		),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "some_view" SET (autovacuum_enabled = false);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter view ".as" value', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view', { id: integer('id') }).with({
			checkOption: 'local',
			securityBarrier: true,
			securityInvoker: true,
		}).as(sql`select * from users where id > 100`),
	};

	const to = {
		users,
		view: pgView('some_view', { id: integer('id') }).with({
			checkOption: 'local',
			securityBarrier: true,
			securityInvoker: true,
		}).as(sql`select * from users where id > 101`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		'DROP VIEW "some_view";',
		`CREATE VIEW "some_view" WITH (check_option = local, security_barrier = true, security_invoker = true) AS (select * from users where id > 101);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter view ".as" value with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view', { id: integer('id') }).with({
			checkOption: 'local',
			securityBarrier: true,
			securityInvoker: true,
		}).existing(),
	};

	const to = {
		users,
		view: pgView('some_view', { id: integer('id') }).with({
			checkOption: 'local',
			securityBarrier: true,
			securityInvoker: true,
		}).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter materialized view ".as" value', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT '123'`),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT '1234'`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		'DROP MATERIALIZED VIEW "some_view";',
		`CREATE MATERIALIZED VIEW "some_view" WITH (autovacuum_vacuum_cost_limit = 1) AS (SELECT '1234');`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter materialized view ".as" value with existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).existing(),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).existing(),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop existing flag', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).existing(),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		`CREATE MATERIALIZED VIEW "some_view" WITH (autovacuum_vacuum_cost_limit = 1) AS (SELECT 'asd');`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter tablespace - materialize', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).tablespace('pg_default').with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "some_view" SET TABLESPACE "pg_default";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual([]); // commutative
});

test('set tablespace - materialize', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).tablespace('pg_default').with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "some_view" SET TABLESPACE "pg_default";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual([]); // commutative
});

test('drop tablespace - materialize', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).tablespace('pg_default').with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 1`),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 1`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "some_view" SET TABLESPACE "pg_default";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual([]); // commutative
});

test('set existing - materialized', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).tablespace('pg_default').with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const to = {
		users,
		view: pgMaterializedView('new_some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
			autovacuumFreezeMinAge: 1,
		}).withNoData().existing(),
	};

	const renames = ['public.some_view->public.new_some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
		renames,
	});

	const st0: string[] = ['DROP MATERIALIZED VIEW "some_view";'];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop existing - materialized', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('view', { id: integer('id') }).tablespace('pg_default').with({
			autovacuumVacuumCostLimit: 1,
		}).existing(),
	};

	const to = {
		users,
		view: pgMaterializedView('view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
			autovacuumFreezeMinAge: 1,
		}).withNoData().as(sql`SELECT * FROM users WHERE id > 100`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`CREATE MATERIALIZED VIEW "view" WITH (autovacuum_freeze_min_age = 1, autovacuum_vacuum_cost_limit = 1) AS (SELECT * FROM users WHERE id > 100) WITH NO DATA;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('set existing', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgView('some_view', { id: integer('id') }).with({
			checkOption: 'cascaded',
		}).as(sql`SELECT * from users where id > 100`),
	};

	const to = {
		users,
		view: pgView('new_some_view', { id: integer('id') }).with({
			checkOption: 'cascaded',
			securityBarrier: true,
		}).existing(),
	};

	const renames = ['public.some_view->public.new_some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0: string[] = ['DROP VIEW "some_view";'];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('alter using - materialize', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).tablespace('pg_default').using('heap').with(
			{
				autovacuumVacuumCostLimit: 1,
			},
		).as(sql`SELECT 1`),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).tablespace('pg_default').using('drizzle_heap').with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 1`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "some_view" SET ACCESS METHOD "drizzle_heap";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('set using - materialize', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).using('drizzle_heap').with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "some_view" SET ACCESS METHOD "drizzle_heap";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop using - materialize', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().notNull(),
	});

	const from = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).using('drizzle_heap').with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const to = {
		users,
		view: pgMaterializedView('some_view', { id: integer('id') }).with({
			autovacuumVacuumCostLimit: 1,
		}).as(sql`SELECT 'asd'`),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0: string[] = [
		`ALTER MATERIALIZED VIEW "some_view" SET ACCESS METHOD "heap";`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('rename view and alter view', async () => {
	const from = {
		users: pgTable('users', { id: serial() }),
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const to = {
		users: pgTable('users', { id: serial() }),
		view: pgView('new_some_view', { id: integer('id') }).with({ checkOption: 'cascaded' }).as(
			sql`SELECT * FROM "users"`,
		),
	};

	const renames = ['public.some_view->public.new_some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0: string[] = [
		`ALTER VIEW "some_view" RENAME TO "new_some_view";`,
		`ALTER VIEW "new_some_view" SET (check_option = cascaded);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('moved schema and alter view', async () => {
	const schema = pgSchema('my_schema');
	const from = {
		schema,
		users: pgTable('users', { id: serial() }),
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT * FROM "users"`),
	};

	const to = {
		schema,
		users: pgTable('users', { id: serial() }),
		view: schema.view('some_view', { id: integer('id') }).with({ checkOption: 'cascaded' }).as(
			sql`SELECT * FROM "users"`,
		),
	};

	const renames = ['public.some_view->my_schema.some_view'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0: string[] = [
		`ALTER VIEW "some_view" SET SCHEMA "my_schema";`,
		`ALTER VIEW "my_schema"."some_view" SET (check_option = cascaded);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('move view to a new schema and change its definition', async () => {
	const users = pgTable('users', { id: serial() });
	const schema = pgSchema('my_schema');
	const from = {
		users,
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT 1 AS "id" FROM "users"`),
	};
	const to = {
		users,
		schema,
		view: schema.view('some_view', { id: integer('id') }).as(sql`SELECT 2 AS "id" FROM "users"`),
	};

	const { sqlStatements: st } = await diff(from, to, ['public.some_view->my_schema.some_view']);

	expect(st).toStrictEqual([
		'CREATE SCHEMA "my_schema";\n',
		'ALTER VIEW "some_view" SET SCHEMA "my_schema";',
		'DROP VIEW "my_schema"."some_view";',
		'CREATE VIEW "my_schema"."some_view" AS (SELECT 2 AS "id" FROM "users");',
	]);
	await push({ db, to: from });
	for (const statement of st) await db.query(statement);
});

test('a view that moves to another schema with a new name and a new definition writes SQL that runs', async () => {
	const users = pgTable('users', { id: serial() });
	const schema = pgSchema('my_schema');
	const from = {
		users,
		schema,
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT 1 AS "id" FROM "users"`),
	};
	const to = {
		users,
		schema,
		view: schema.view('new_view', { id: integer('id') }).as(sql`SELECT 2 AS "id" FROM "users"`),
	};
	const renames = ['public.some_view->my_schema.new_view'];

	const { sqlStatements: st } = await diff(from, to, renames);
	await push({ db, to: from });
	await db.query('INSERT INTO "users" DEFAULT VALUES;');
	// The test runs `st` itself because push does not compare the definition of a view.
	for (const statement of st) await db.query(statement);

	expect(st).toStrictEqual([
		'ALTER VIEW "some_view" RENAME TO "new_view";',
		'ALTER VIEW "new_view" SET SCHEMA "my_schema";',
		'DROP VIEW "my_schema"."new_view";',
		'CREATE VIEW "my_schema"."new_view" AS (SELECT 2 AS "id" FROM "users");',
	]);
	expect(await db.query('SELECT "id" FROM "my_schema"."new_view";')).toStrictEqual([{ id: 2 }]);
	expect((await push({ db, to })).sqlStatements).toStrictEqual([]);
});

test('a view that moves to another schema and becomes a materialized view writes SQL that runs', async () => {
	const users = pgTable('users', { id: serial() });
	const schema = pgSchema('my_schema');
	const from = {
		users,
		schema,
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT 1 AS "id" FROM "users"`),
	};
	const to = {
		users,
		schema,
		view: schema.materializedView('some_view', { id: integer('id') }).as(sql`SELECT 1 AS "id" FROM "users"`),
	};
	const renames = ['public.some_view->my_schema.some_view'];

	const { sqlStatements: st } = await diff(from, to, renames);
	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0 = [
		'ALTER VIEW "some_view" SET SCHEMA "my_schema";',
		'DROP VIEW "my_schema"."some_view";',
		'CREATE MATERIALIZED VIEW "my_schema"."some_view" AS (SELECT 1 AS "id" FROM "users");',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
	expect((await push({ db, to })).sqlStatements).toStrictEqual([]);
});

test('rename view and change its definition', async () => {
	const users = pgTable('users', { id: serial() });
	const from = {
		users,
		view: pgView('some_view', { id: integer('id') }).as(sql`SELECT 1 AS "id" FROM "users"`),
	};
	const to = {
		users,
		view: pgView('new_some_view', { id: integer('id') }).as(sql`SELECT 2 AS "id" FROM "users"`),
	};

	const { sqlStatements: st } = await diff(from, to, ['public.some_view->public.new_some_view']);

	expect(st).toStrictEqual([
		'ALTER VIEW "some_view" RENAME TO "new_some_view";',
		'DROP VIEW "new_some_view";',
		'CREATE VIEW "new_some_view" AS (SELECT 2 AS "id" FROM "users");',
	]);
	await push({ db, to: from });
	for (const statement of st) await db.query(statement);
});

test('push view with same name', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgView('view').as((qb) => qb.selectDistinct().from(table)),
	};

	const schema2 = {
		test: table,
		view: pgView('view').as((qb) => qb.selectDistinct().from(table).where(eq(table.id, 1))),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [
		'DROP VIEW "view";',
		'CREATE VIEW "view" AS (select distinct "id" from "test" where "test"."id" = 1);',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('push materialized view with same name', async () => {
	const table = pgTable('test', {
		id: serial('id').primaryKey(),
	});
	const schema1 = {
		test: table,
		view: pgMaterializedView('view').as((qb) => qb.selectDistinct().from(table)),
	};

	const schema2 = {
		test: table,
		view: pgMaterializedView('view').as((qb) => qb.selectDistinct().from(table).where(eq(table.id, 1))),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [
		'DROP MATERIALIZED VIEW "view";',
		'CREATE MATERIALIZED VIEW "view" AS (select distinct "id" from "test" where "test"."id" = 1);',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4265
test('.as in view select', async () => {
	const user = pgTable('user', {
		id: serial().primaryKey(),
		email: text(),
		name: text(),
	});

	const userSubscription = pgTable('user_subscription', {
		id: serial().primaryKey(),
		userId: integer().references(() => user.id),
		status: text(),
	});
	const userSubscriptionView = pgView('user_subscription_view').as(
		(qb) => {
			return qb
				.select({
					userId: user.id.as('userId'),
					email: user.email,
					name: user.name,
					subscriptionId: userSubscription.id.as('subscriptionId'),
					status: userSubscription.status,
				})
				.from(user)
				.leftJoin(
					userSubscription,
					sql`((${user.id} = ${userSubscription.userId}) and (((${userSubscription.status} = 'active') or (${userSubscription.status} = 'trialing'))))`,
				);
		},
	);

	const userSubscriptionView1 = pgView('user_subscription_view1').as(
		(qb) => {
			return qb
				.select({
					userId: user.id.as('userId'),
					email: user.email,
					name: user.name,
					subscriptionId: userSubscription.id.as('subscriptionId'),
					status: userSubscription.status,
				})
				.from(user)
				.leftJoin(
					userSubscription,
					and(
						eq(user.id, userSubscription.userId),
						or(eq(userSubscription.status, 'active'), eq(userSubscription.status, 'trialing')),
					),
				);
		},
	);

	const schema = {
		user,
		userSubscription,
		userSubscriptionView,
		userSubscriptionView1,
	};

	const { sqlStatements: st1, next: n1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });

	const expectedSt1View = (viewName: string) =>
		`CREATE VIEW "${viewName}" AS `
		+ `(select "user"."id" as "userId", "user"."email", "user"."name", "user_subscription"."id" as "subscriptionId", "user_subscription"."status" `
		+ `from "user" left join "user_subscription" on (("user"."id" = "user_subscription"."userId") `
		+ `and ((("user_subscription"."status" = 'active') or ("user_subscription"."status" = 'trialing')))));`;
	const expectedSt1 = [
		'CREATE TABLE "user" (\n\t"id" serial PRIMARY KEY,\n\t"email" text,\n\t"name" text\n);\n',
		'CREATE TABLE "user_subscription" (\n\t"id" serial PRIMARY KEY,\n\t"userId" integer,\n\t"status" text\n);\n',
		'ALTER TABLE "user_subscription" ADD CONSTRAINT "user_subscription_userId_user_id_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id");',
		expectedSt1View('user_subscription_view'),
		expectedSt1View('user_subscription_view1'),
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);

	const { sqlStatements: st2 } = await diff(n1, schema, []);
	const { sqlStatements: pst2 } = await push({ db, to: schema });

	expect(st2).toStrictEqual([]);
	expect(pst2).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4181
// https://github.com/drizzle-team/drizzle-orm/issues/3332
// casing bug
test('create view with snake_case', async () => {
	const test = snakeCase.table('test', {
		testId: serial().primaryKey(),
		testName: text().notNull(),
	});

	const testView = pgView('test_view').as((qb) => {
		return qb
			.select({
				testId1: test.testId,
				testName1: test.testName,
			})
			.from(test);
	});
	const schema = { test, testView };

	const { sqlStatements: st1, next: n1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });
	const expectedSt1 = [
		'CREATE TABLE "test" (\n'
		+ '\t"test_id" serial PRIMARY KEY,\n'
		+ '\t"test_name" text NOT NULL\n'
		+ ');\n',
		'CREATE VIEW "test_view" AS (select "test_id", "test_name" from "test");',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);

	const { sqlStatements: st2 } = await diff(n1, schema, []);
	const { sqlStatements: pst2 } = await push({ db, to: schema });
	expect(st2).toStrictEqual([]);
	expect(pst2).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4181
// casing bug
test('create view with camelCase', async () => {
	const test = camelCase.table('test', {
		test_id: serial().primaryKey(),
		test_name: text().notNull(),
	});

	const testView = pgView('test_view').as((qb) => {
		return qb
			.select({
				test_id: test.test_id,
				test_name: test.test_name,
			})
			.from(test);
	});
	const schema = { test, testView };

	const { sqlStatements: st1, next: n1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });
	const expectedSt1 = [
		'CREATE TABLE "test" (\n'
		+ '\t"testId" serial PRIMARY KEY,\n'
		+ '\t"testName" text NOT NULL\n'
		+ ');\n',
		'CREATE VIEW "test_view" AS (select "testId", "testName" from "test");',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);

	const { sqlStatements: st2 } = await diff(n1, schema, []);
	const { sqlStatements: pst2 } = await push({ db, to: schema });
	expect(st2).toStrictEqual([]);
	expect(pst2).toStrictEqual([]);
});

test('drop column referenced by a view', async () => {
	const users = pgTable('users', { id: integer(), name: text() });
	const uv = pgView('users_view').as((q) => q.select().from(users));
	const from = { users, uv };

	const users2 = pgTable('users', { id: integer() });
	const uv2 = pgView('users_view').as((q) => q.select().from(users2));
	const to = { users2, uv2 };

	const res = await diff(from, to, []);
	await push({ db, to: from });
	// Push cannot create this view again. The stored query reads a column that the new table does not have, so push
	// cannot compare the queries and keeps the view.
	for (const st of res.sqlStatements) {
		await db.query(st);
	}

	expect(res.sqlStatements).toStrictEqual([
		'DROP VIEW "users_view";',
		'ALTER TABLE "users" DROP COLUMN "name";',
		'CREATE VIEW "users_view" AS (select "id" from "users");',
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5116
test('rename column referenced in view', async () => {
	const users = pgTable('users', { id: integer(), name: text() });
	const uv = pgView('users_view').as((q) => q.select().from(users));

	const from = {
		users,
		uv,
	};

	const users2 = pgTable('users', { id2: integer(), name2: text() });
	const uv2 = pgView('users_view').as((q) => q.select().from(users2));
	const to = { users2, uv2 };

	const res = await diff(from, to, ['public.users.name->public.users.name2', 'public.users.id->public.users.id2']);
	await push({ db, to: from });
	for (const s of res.sqlStatements) {
		await db.query(s);
	}
	expect(res.sqlStatements).toStrictEqual([
		'DROP VIEW "users_view";',
		'ALTER TABLE "users" RENAME COLUMN "name" TO "name2";',
		'ALTER TABLE "users" RENAME COLUMN "id" TO "id2";',
		'CREATE VIEW "users_view" AS (select "id2", "name2" from "users");',
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4520
test('create 2 dependent materialized views', async () => {
	const table1 = pgTable('table1', {
		col1: integer(),
		col2: integer(),
		col3: integer(),
	});
	const accountBalancesPMMV = pgMaterializedView('accountBalancesPM').as(
		(qb) => {
			return qb
				.select({
					col1: table1.col1,
					col2: table1.col2,
					col3: table1.col3,
				})
				.from(table1);
		},
	);

	const accountBalancesMV = pgMaterializedView('accountBalances').as(
		(qb) =>
			qb
				.select({
					accountId: accountBalancesPMMV.col1,
				})
				.from(accountBalancesPMMV),
	);

	const schema = { table1, accountBalancesMV, accountBalancesPMMV };
	const { sqlStatements: st1, next: n1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });
	const expectedSt1 = [
		'CREATE TABLE "table1" (\n\t"col1" integer,\n\t"col2" integer,\n\t"col3" integer\n);\n',
		'CREATE MATERIALIZED VIEW "accountBalancesPM" AS (select "col1", "col2", "col3" from "table1");',
		'CREATE MATERIALIZED VIEW "accountBalances" AS (select "col1" from "accountBalancesPM");',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);

	const { sqlStatements: st2 } = await diff(n1, schema, []);
	const { sqlStatements: pst2 } = await push({ db, to: schema });
	expect(st2).toStrictEqual([]);
	expect(pst2).toStrictEqual([]);
});

test('a view that names another view in plain sql text is created after it', async () => {
	const table1 = pgTable('table1', { col1: integer() });
	const first = pgView('a_dependent', { col1: integer() }).as(sql`select col1 from "b_base"`);
	const second = pgView('b_base').as((qb) => qb.select().from(table1));

	const schema = { table1, first, second };
	const { sqlStatements: st } = await diff({}, schema, []);
	const { sqlStatements: pst } = await push({ db, to: schema });
	const expectedSt = [
		'CREATE TABLE "table1" (\n\t"col1" integer\n);\n',
		'CREATE VIEW "b_base" AS (select "col1" from "table1");',
		'CREATE VIEW "a_dependent" AS (select col1 from "b_base");',
	];
	expect(st).toStrictEqual(expectedSt);
	expect(pst).toStrictEqual(expectedSt);
});

test('push recreates a view with * after its table gets a column, and then finds no change', async () => {
	const users1 = pgTable('users', { id: integer(), name: text() });
	const users2 = pgTable('users', { id: integer(), age: integer(), name: text() });
	const view = pgView('all_users', { id: integer() }).as(sql`select * from users`);

	await push({ db, to: { users: users1, view } });
	const { sqlStatements: pst1 } = await push({ db, to: { users: users2, view } });
	const { sqlStatements: pst2 } = await push({ db, to: { users: users2, view } });

	expect(pst1).toStrictEqual([
		'DROP VIEW "all_users";',
		'ALTER TABLE "users" ADD COLUMN "age" integer;',
		'CREATE VIEW "all_users" AS (select * from users);',
	]);
	expect(pst2).toStrictEqual([]);
});

test('push finds no change in a view that Postgres stores in another form', async () => {
	const users = pgTable('users', { id: integer(), name: text(), created: timestamp({ withTimezone: true }) });
	const orders = pgTable('orders', { id: integer(), userId: integer('user_id'), total: integer() });
	const schema = {
		users,
		orders,
		joined: pgView('joined', { name: text(), total: integer() }).as(
			sql`select name, total from users join orders on user_id = users.id where total in (1, 2) and created > '2026-01-01'`,
		),
		grouped: pgView('grouped', { userId: integer('user_id'), count: integer() }).as(
			sql`select user_id, count(*) from orders group by 1 order by 2 desc`,
		),
		united: pgView('united', { id: integer() }).as(sql`select id from users union all select user_id from orders`),
	};

	await push({ db, to: schema });
	const { sqlStatements: pst } = await push({ db, to: schema });

	expect(pst).toStrictEqual([]);
});

test('create 2 dependent views', async () => {
	const table1 = pgTable('table1', {
		col1: integer(),
		col2: integer(),
		col3: integer(),
	});
	const accountBalancesPMMV = pgView('accountBalancesPM').as(
		(qb) => {
			return qb
				.select({
					col1: table1.col1,
					col2: table1.col2,
					col3: table1.col3,
				})
				.from(table1);
		},
	);

	const accountBalancesMV = pgView('accountBalances').as(
		(qb) =>
			qb
				.select({
					accountId: accountBalancesPMMV.col1,
				})
				.from(accountBalancesPMMV),
	);

	const schema = { table1, accountBalancesMV, accountBalancesPMMV };
	const { sqlStatements: st1, next: n1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });
	const expectedSt1 = [
		'CREATE TABLE "table1" (\n\t"col1" integer,\n\t"col2" integer,\n\t"col3" integer\n);\n',
		'CREATE VIEW "accountBalancesPM" AS (select "col1", "col2", "col3" from "table1");',
		'CREATE VIEW "accountBalances" AS (select "col1" from "accountBalancesPM");',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);

	const { sqlStatements: st2 } = await diff(n1, schema, []);
	const { sqlStatements: pst2 } = await push({ db, to: schema });
	expect(st2).toStrictEqual([]);
	expect(pst2).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4181
test('issue No4181', async () => {
	const test1 = snakeCase.table('test1', {
		testId: serial().primaryKey(),
		testName: text().notNull(),
	});

	const testView1 = pgView('test_view1').as((qb) => {
		return qb
			.select({
				testId: test1.testId,
				testName: test1.testName,
			})
			.from(test1);
	});

	const schema = { test1, testView1 };

	const { sqlStatements: st1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });
	const expectedSt1 = [
		`CREATE TABLE "test1" (
\t"test_id" serial PRIMARY KEY,
\t"test_name" text NOT NULL
);\n`,
		'CREATE VIEW "test_view1" AS (select "test_id", "test_name" from "test1");',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6176
test('Issue No6176', async () => {
	const users = pgTable('users', {
		id: integer(),
	});

	const mat1 = pgView('mat_user').as((db) => db.select().from(users));

	const schema1 = { users, mat1 };

	const mat2 = pgMaterializedView('mat_user').as((db) => db.select().from(users));
	const view = pgView('user_view').as((qb) => qb.select().from(mat2));

	const schema2 = { users, mat2, view };

	const { sqlStatements: st1 } = await diff(schema1, schema2, []);
	await push({ db, to: schema1 });
	const { sqlStatements: pst1 } = await push({ db, to: schema2 });
	const expectedSt1 = [
		`DROP VIEW "mat_user";`,
		'CREATE MATERIALIZED VIEW "mat_user" AS (select "id" from "users");',
		'CREATE VIEW "user_view" AS (select "id" from "mat_user");',
	];

	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6194
test.skipIf(postponed)('Issue No6194', async () => {
	const accessLogsTableFrom = pgTable('access_logs', {
		id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
		accessedAt: timestamp('accessed_at', { mode: 'string' }).notNull().defaultNow(),
	});

	const schemaFrom = {
		accessLogsTable: accessLogsTableFrom,
		evenAccessLogsView: pgView('even_access_logs').as((qb) =>
			qb.select().from(accessLogsTableFrom).where(sql`${accessLogsTableFrom.id} % 2 = 0`)
		),
	};

	const accessLogsTableTo = pgTable('access_logs', {
		id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
		accessedAt: timestamp('accessed_at', { mode: 'string', withTimezone: true }).notNull().defaultNow(),
	});
	const schemaTo = {
		accessLogsTableTo,
		evenAccessLogsView: pgView('even_access_logs').as((qb) =>
			qb.select().from(accessLogsTableTo).where(sql`${accessLogsTableTo.id} % 2 = 0`)
		),
	};

	const { sqlStatements: st1 } = await diff(schemaFrom, schemaTo, []);
	await push({ db, to: schemaFrom });
	const { sqlStatements: pst1 } = await push({ db, to: schemaTo });
	const expectedSt1 = [''];

	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);
});

// topological sort test
test('topological sort test. deep view chain (recreate) is created in dependency order', async () => {
	const t = pgTable('t', { id: integer() });

	// old schema: four INDEPENDENT regular views (so the recreate drops are safe)
	const schema1 = {
		t,
		zBase: pgView('z_base').as((qb) => qb.select({ id: t.id }).from(t)),
		y1: pgView('y1').as((qb) => qb.select({ id: t.id }).from(t)),
		x2: pgView('x2').as((qb) => qb.select({ id: t.id }).from(t)),
		w3: pgView('w3').as((qb) => qb.select({ id: t.id }).from(t)),
	};

	// new schema: all flip to materialized (forces recreate) AND form the chain w3 -> x2 -> y1 -> z_base
	const zBase = pgMaterializedView('z_base').as((qb) => qb.select({ id: t.id }).from(t));
	const y1 = pgMaterializedView('y1').as((qb) => qb.select({ id: zBase.id }).from(zBase));
	const x2 = pgMaterializedView('x2').as((qb) => qb.select({ id: y1.id }).from(y1));
	const w3 = pgMaterializedView('w3').as((qb) => qb.select({ id: x2.id }).from(x2));
	const schema2 = { t, y1, zBase, x2, w3 };

	await push({ db, to: schema1, log: 'statements' });
	// would throw if a dependent were created before its dependency
	const { sqlStatements: pst } = await push({ db, to: schema2, log: 'statements' });

	const st0 = [
		'DROP VIEW "w3";',
		'DROP VIEW "x2";',
		'DROP VIEW "y1";',
		'DROP VIEW "z_base";',
		'CREATE MATERIALIZED VIEW "z_base" AS (select "id" from "t");',
		'CREATE MATERIALIZED VIEW "y1" AS (select "id" from "z_base");',
		'CREATE MATERIALIZED VIEW "x2" AS (select "id" from "y1");',
		'CREATE MATERIALIZED VIEW "w3" AS (select "id" from "x2");',
	];

	expect(pst).toStrictEqual(st0);
});

// joined and aliased views are found as dependencies, dependents come first by name and by key
test('topological sort test. joined and aliased views are created after views they read', async () => {
	const t = pgTable('t', { id: integer() });
	const zBase = pgView('z_base').as((qb) => qb.select({ id: t.id }).from(t));
	const aliased = alias(zBase, 'x');
	const aJoined = pgView('a_joined').as((qb) => qb.select({ id: t.id }).from(t).leftJoin(zBase, eq(zBase.id, t.id)));
	const bAliased = pgView('b_aliased').as((qb) => qb.select({ id: aliased.id }).from(aliased));
	const cAliasedJoined = pgView('c_aliased_joined').as((qb) =>
		qb.select({ id: t.id }).from(t).leftJoin(aliased, eq(aliased.id, t.id))
	);
	const to = { aJoined, bAliased, cAliasedJoined, zBase, t };

	// would throw if a dependent were created before its dependency
	const { sqlStatements: pst } = await push({ db, to });

	expect(pst).toStrictEqual([
		'CREATE TABLE "t" (\n\t"id" integer\n);\n',
		'CREATE VIEW "z_base" AS (select "id" from "t");',
		'CREATE VIEW "a_joined" AS (select "t"."id" from "t" left join "z_base" on "z_base"."id" = "t"."id");',
		'CREATE VIEW "b_aliased" AS (select "id" from "z_base" "x");',
		'CREATE VIEW "c_aliased_joined" AS (select "t"."id" from "t" left join "z_base" "x" on "x"."id" = "t"."id");',
	]);
});

// topological sort test. existing view gets a new definition that reads a brand-new view
test('topological sort test. existing view starts reading a new view', async () => {
	const t = pgTable('t', { id: integer() });

	const v2a = pgView('v2').as((qb) => qb.select().from(t));
	const schema1 = { t, v2a };

	const vNew = pgView('v_new').as((qb) => qb.select().from(t));
	const v2b = pgView('v2').as((qb) => qb.select().from(vNew));
	const schema2 = { t, v2b, vNew };

	const { sqlStatements: st1 } = await diff(schema1, schema2, []);
	await push({ db, to: schema1 });
	const { sqlStatements: pst1 } = await push({ db, to: schema2 });

	const expectedSt1 = [
		'DROP VIEW "v2";',
		'CREATE VIEW "v_new" AS (select "id" from "t");',
		'CREATE VIEW "v2" AS (select "id" from "v_new");',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);
});

test(
	'topological sort test. recreate view that another view depends on',
	async () => {
		const t = pgTable('t', { id: integer() });

		const v1a = pgView('v1').as((qb) => qb.select().from(t));
		const v2a = pgView('v2').as((qb) => qb.select().from(v1a));
		const schema1 = { t, v1a, v2a };

		const v1b = pgView('v1').as((qb) => qb.select().from(t).where(gt(t.id, 0)));
		const v2b = pgView('v2').as((qb) => qb.select().from(v1b));
		const schema2 = { t, v1b, v2b };

		const { sqlStatements: st1 } = await diff(schema1, schema2, []);
		await push({ db, to: schema1 });
		const { sqlStatements: pst1 } = await push({ db, to: schema2 });

		const expectedSt1 = [
			'DROP VIEW "v2";',
			'DROP VIEW "v1";',
			'CREATE VIEW "v1" AS (select "id" from "t" where "t"."id" > 0);',
			'CREATE VIEW "v2" AS (select "id" from "v1");',
		];
		expect(st1).toStrictEqual(expectedSt1);
		expect(pst1).toStrictEqual(expectedSt1);
	},
);

test('topological sort test. drop 2 dependent views', async () => {
	const t = pgTable('t', { id: integer() });

	const v1 = pgView('v1').as((qb) => qb.select().from(t));
	const v2 = pgView('v2').as((qb) => qb.select().from(v1));
	const schema1 = { t, v1, v2 };
	const schema2 = { t };

	const { sqlStatements: st1 } = await diff(schema1, schema2, []);
	await push({ db, to: schema1 });
	const { sqlStatements: pst1 } = await push({ db, to: schema2 });

	const expectedSt1 = [
		'DROP VIEW "v2";',
		'DROP VIEW "v1";',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);
});

// Generate compares two queries that a person wrote, so a changed cast can change the result of the view.
test.each([
	['select a / b as x from t', 'select a::numeric / b as x from t'],
	['select 1 as x', "select '1' as x"],
])('generate finds a changed cast or literal in a view: %s -> %s', async (before, after) => {
	const schema = (query: string) => ({
		t: pgTable('t', { a: integer(), b: integer() }),
		view: pgView('v', { x: integer() }).as(sql.raw(query)),
	});

	const { sqlStatements: st } = await diff(schema(before), schema(after), []);

	expect(st).toStrictEqual(['DROP VIEW "v";', `CREATE VIEW "v" AS (${after});`]);
});

test('generate finds no change in a view query with other white space, quotes and parentheses', async () => {
	const schema = (query: string) => ({
		t: pgTable('t', { a: integer() }),
		view: pgView('v', { a: integer() }).as(sql.raw(query)),
	});

	const { sqlStatements: st } = await diff(
		schema('select a from t where a > 0'),
		schema('SELECT "a"\nFROM "t" WHERE (a > 0) -- positive'),
		[],
	);

	expect(st).toStrictEqual([]);
});

test('a view that is created again because it reads a recreated view gets no ALTER VIEW', async () => {
	const t = pgTable('t', { id: integer() });
	const from = {
		t,
		v1: pgView('v1', { id: integer() }).as(sql`select id from t`),
		v2: pgView('v2', { id: integer() }).as(sql`select id from v1`),
	};
	const to = {
		t,
		v1: pgView('v1', { id: integer() }).as(sql`select id from t where id > 0`),
		v2: pgView('v2', { id: integer() }).with({ securityBarrier: true }).as(sql`select id from v1`),
	};

	const { sqlStatements: st } = await diff(from, to, []);
	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0 = [
		'DROP VIEW "v2";',
		'DROP VIEW "v1";',
		'CREATE VIEW "v1" AS (select id from t where id > 0);',
		'CREATE VIEW "v2" WITH (security_barrier = true) AS (select id from v1);',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

// Postgres checks the views that the old definitions read when it drops a view. `before` and `after` have the query of
// each view by its name.
test.each([
	{
		name: 'a view stops reading a recreated view',
		before: { v1: 'select id from t', a_w: 'select id from v1' },
		after: { v1: 'select id from t where id > 0', a_w: 'select id from t' },
		expected: [
			'DROP VIEW "a_w";',
			'DROP VIEW "v1";',
			'CREATE VIEW "v1" AS (select id from t where id > 0);',
			'CREATE VIEW "a_w" AS (select id from t);',
		],
	},
	{
		name: 'two views swap which one reads the other',
		before: { a: 'select id from b', b: 'select id from t' },
		after: { a: 'select id from t', b: 'select id from a' },
		expected: [
			'DROP VIEW "a";',
			'DROP VIEW "b";',
			'CREATE VIEW "a" AS (select id from t);',
			'CREATE VIEW "b" AS (select id from a);',
		],
	},
	{
		name: 'a recreated view stops reading a deleted view that reads another deleted view',
		before: { v0: 'select id from t', v1: 'select id from v0', v2: 'select id from v1', v3: 'select id from t' },
		after: { v2: 'select id from t' },
		expected: [
			'DROP VIEW "v3";',
			'DROP VIEW "v2";',
			'DROP VIEW "v1";',
			'DROP VIEW "v0";',
			'CREATE VIEW "v2" AS (select id from t);',
		],
	},
	{
		name: 'a renamed view changes its query, and its reader stops reading it',
		before: { v1: 'select id from t', a_w: 'select id from v1' },
		after: { v9: 'select id from t where id > 0', a_w: 'select id from t' },
		renames: ['public.v1->public.v9'],
		expected: [
			'ALTER VIEW "v1" RENAME TO "v9";',
			'DROP VIEW "a_w";',
			'DROP VIEW "v9";',
			'CREATE VIEW "v9" AS (select id from t where id > 0);',
			'CREATE VIEW "a_w" AS (select id from t);',
		],
	},
])('views are dropped in the order of their old definitions: $name', async ({ before, after, renames, expected }) => {
	const t = pgTable('t', { id: integer() });
	const schemaOf = (queries: Record<string, string | undefined>) => ({
		t,
		...Object.fromEntries(
			Object.entries(queries).filter(([, query]) => query !== undefined)
				.map(([name, query]) => [name, pgView(name, { id: integer() }).as(sql.raw(query!))]),
		),
	});

	const { sqlStatements: st } = await diff(schemaOf(before), schemaOf(after), renames ?? []);
	await push({ db, to: schemaOf(before) });
	const { sqlStatements: pst } = await push({ db, to: schemaOf(after), renames });

	// The new views of some cases do not read each other, so they can be created in any order.
	const isDrop = (statement: string) => statement.startsWith('DROP VIEW');
	for (const statements of [st, pst]) {
		expect(statements.filter(isDrop)).toStrictEqual(expected.filter(isDrop));
		expect([...statements].sort()).toStrictEqual([...expected].sort());
	}
});

test('a view query that does not parse gives a warning, and push keeps the view', async () => {
	const schema = (query: string) => ({
		users: pgTable('users', { id: integer() }),
		view: pgView('v', { id: integer() }).as(sql.raw(query)),
	});

	await push({ db, to: schema('select id from users') });
	const { sqlStatements, warnings } = await push({ db, to: schema('select id from users where') });

	expect(sqlStatements).toStrictEqual([]);
	expect(warnings).toStrictEqual([{
		entityType: 'views',
		schema: 'public',
		table: null,
		name: 'v',
		field: 'definition',
		text: 'select id from users where',
		message: 'syntax error at end of input',
		offset: 26,
	}]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/3309
test('Issue No3309. tablesFilter with views', async () => {
	await db.query(`CREATE TABLE test (id integer)`);
	await db.query(`CREATE TABLE extensions_table (id integer)`);
	await db.query(`CREATE VIEW extensions_view AS (select * from extensions_table)`);

	const users = pgTable('users', {
		id: integer(),
	});

	const schema1 = { users };

	const { sqlStatements: pst1 } = await push({ db, to: schema1, tables: ['!extensions_table', '!extensions_view'] });
	const expectedSt1 = [
		'CREATE TABLE "users" (\n\t"id" integer\n);\n',
		'DROP TABLE "test";',
	];

	expect(pst1).toStrictEqual(expectedSt1);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6509
test('move a view with a new name when the new name is in use in the old schema', async () => {
	const folder = pgSchema('folder');
	const from = {
		folder,
		view: pgView('v', { one: integer() }).as(sql`select 1 as one`),
		table: pgTable('v2', { id: integer() }),
	};
	const to = {
		folder,
		view: folder.view('v2', { one: integer() }).as(sql`select 1 as one`),
		table: pgTable('v2', { id: integer() }),
	};

	const renames = ['public.v->folder.v2'];
	const { sqlStatements: st } = await diff(from, to, renames);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to, renames });

	const st0 = [
		'ALTER VIEW "v" SET SCHEMA "folder";',
		'ALTER VIEW "folder"."v" RENAME TO "v2";',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});
