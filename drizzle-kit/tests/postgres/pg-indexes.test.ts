import { and, eq, isNotNull, isNull, like, SQL, sql } from 'drizzle-orm';
import {
	boolean,
	index,
	type IndexBuilder,
	integer,
	pgEnum,
	pgRole,
	pgSchema,
	pgTable,
	serial,
	text,
	timestamp,
	uniqueIndex,
	uuid,
	vector,
} from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { diff, prepareTestDatabase, push, TestDatabase } from './mocks';

// @vitest-environment-options {"max-concurrency":1}
let _: TestDatabase;
let db: TestDatabase['db'];

beforeAll(async () => {
	_ = await prepareTestDatabase(false);
	db = _.db;
});

afterAll(async () => {
	await _.close();
});

beforeEach(async () => {
	await _.clear();
});

test('adding basic indexes', async () => {
	const schema1 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}),
	};

	const schema2 = {
		users: pgTable(
			'users',
			{
				id: serial('id').primaryKey(),
				name: text('name'),
			},
			(t) => [
				index()
					.on(t.name.desc(), t.id.asc().nullsLast())
					.with({ fillfactor: 70 })
					.where(sql`name != 'alef'`),
				index('indx1')
					.using('hash', t.name)
					.with({ fillfactor: 70 }),
			],
		),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [
		`CREATE INDEX "users_name_id_index" ON "users" ("name" DESC NULLS LAST,"id") WITH (fillfactor=70) WHERE name != 'alef';`,
		`CREATE INDEX "indx1" ON "users" USING hash ("name") WITH (fillfactor=70);`,
	];

	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('dropping basic index', async () => {
	const schema1 = {
		users: pgTable(
			'users',
			{
				id: serial('id').primaryKey(),
				name: text('name'),
				id2: integer('id2'),
				name2: text('name2'),
			},
			(
				t,
			) => [
				index().on(t.name.desc(), t.id.asc().nullsLast()).with({ fillfactor: 70 }),
				uniqueIndex().on(t.name2.desc(), t.id2.asc().nullsLast()).with({ fillfactor: 70 }),
			],
		),
	};

	const schema2 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
			id2: integer('id2'),
			name2: text('name2'),
		}),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [`DROP INDEX "users_name_id_index";`, `DROP INDEX "users_name2_id2_index";`];

	expect(st[0]).toBeOneOf([st0[0], st0[1]]);
	expect(st[1]).toBeOneOf([st0[0], st0[1]]);
	expect(pst[0]).toBeOneOf([st0[0], st0[1]]);
	expect(pst[1]).toBeOneOf([st0[0], st0[1]]);
});

test('dropping basic index in other schema', async () => {
	const schema = pgSchema('otherSchema');
	const schema1 = {
		schema,
		users: schema.table(
			'users',
			{
				id: serial('id').primaryKey(),
				name: text('name'),
				id2: integer('id2'),
				name2: text('name2'),
			},
			(
				t,
			) => [
				index().on(t.name.desc(), t.id.asc().nullsLast()).with({ fillfactor: 70 }),
				uniqueIndex().on(t.name2.desc(), t.id2.asc().nullsLast()).with({ fillfactor: 70 }),
			],
		),
	};

	const schema2 = {
		schema,
		users: schema.table('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
			id2: integer('id2'),
			name2: text('name2'),
		}),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [`DROP INDEX "otherSchema"."users_name_id_index";`, `DROP INDEX "otherSchema"."users_name2_id2_index";`];

	expect(st[0]).toBeOneOf([st0[0], st0[1]]);
	expect(st[1]).toBeOneOf([st0[0], st0[1]]);
	expect(pst[0]).toBeOneOf([st0[0], st0[1]]);
	expect(pst[1]).toBeOneOf([st0[0], st0[1]]);
});

test('altering indexes', async () => {
	const schema1 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}, (t) => [
			index('removeColumn').on(t.name, t.id),
			index('addColumn').on(t.name.desc()).with({ fillfactor: 70 }),
			index('removeExpression').on(t.name.desc(), sql`name`),
			index('addExpression').on(t.id.desc()),
			index('changeExpression').on(t.id.desc(), sql`name`),
			index('changeName').on(t.name.desc(), t.id.asc().nullsLast()).with({ fillfactor: 70 }),
			index('changeWith').on(t.name).with({ fillfactor: 70 }),
			index('changeUsing').on(t.name),
		]),
	};

	const schema2 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}, (t) => [
			index('removeColumn').on(t.name),
			index('addColumn').on(t.name.desc(), t.id.nullsLast()).with({ fillfactor: 70 }),
			index('removeExpression').on(t.name.desc()),
			index('addExpression').on(t.id.desc()),
			index('changeExpression').on(t.id.desc(), sql`name desc`),
			index('newName').on(t.name.desc(), sql`name`).with({ fillfactor: 70 }),
			index('changeWith').on(t.name).with({ fillfactor: 90 }),
			index('changeUsing').using('hash', t.name),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	expect(st).toStrictEqual([
		'DROP INDEX "changeName";',
		'DROP INDEX "removeColumn";',
		'CREATE INDEX "removeColumn" ON "users" ("name");',
		'DROP INDEX "addColumn";',
		'CREATE INDEX "addColumn" ON "users" ("name" DESC NULLS LAST,"id") WITH (fillfactor=70);',
		'DROP INDEX "removeExpression";',
		'CREATE INDEX "removeExpression" ON "users" ("name" DESC NULLS LAST);',
		'DROP INDEX "changeExpression";',
		'CREATE INDEX "changeExpression" ON "users" ("id" DESC NULLS LAST,name desc);',
		'DROP INDEX "changeWith";',
		'CREATE INDEX "changeWith" ON "users" ("name") WITH (fillfactor=90);',
		'DROP INDEX "changeUsing";',
		'CREATE INDEX "changeUsing" ON "users" USING hash ("name");',
		'CREATE INDEX "newName" ON "users" ("name" DESC NULLS LAST,name) WITH (fillfactor=70);',
	]);
	expect(pst).toStrictEqual([
		'DROP INDEX "changeName";',
		'DROP INDEX "addColumn";',
		'CREATE INDEX "addColumn" ON "users" ("name" DESC NULLS LAST,"id") WITH (fillfactor=70);',
		'DROP INDEX "changeExpression";',
		'CREATE INDEX "changeExpression" ON "users" ("id" DESC NULLS LAST,name desc);',
		'DROP INDEX "changeUsing";',
		'CREATE INDEX "changeUsing" ON "users" USING hash ("name");',
		'DROP INDEX "changeWith";',
		'CREATE INDEX "changeWith" ON "users" ("name") WITH (fillfactor=90);',
		'DROP INDEX "removeColumn";',
		'CREATE INDEX "removeColumn" ON "users" ("name");',
		'DROP INDEX "removeExpression";',
		'CREATE INDEX "removeExpression" ON "users" ("name" DESC NULLS LAST);',
		'CREATE INDEX "newName" ON "users" ("name" DESC NULLS LAST,name) WITH (fillfactor=70);',
	]);
});

test('indexes test case #1', async () => {
	const schema1 = {
		users: pgTable(
			'users',
			{
				id: uuid('id').defaultRandom().primaryKey(),
				name: text('name').notNull(),
				description: text('description'),
				imageUrl: text('image_url'),
				inStock: boolean('in_stock').default(true),
			},
			(t) => [
				index().on(t.id.desc().nullsFirst()),
				index('indx1').on(t.id, t.imageUrl),
				index('indx4').on(t.id),
			],
		),
	};

	const schema2 = {
		users: pgTable(
			'users',
			{
				id: uuid('id').defaultRandom().primaryKey(),
				name: text('name').notNull(),
				description: text('description'),
				imageUrl: text('image_url'),
				inStock: boolean('in_stock').default(true),
			},
			(t) => [
				index().on(t.id.desc().nullsFirst()),
				index('indx1').on(t.id, t.imageUrl),
				index('indx4').on(t.id),
			],
		),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0: string[] = [];

	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('Push keeps an index whose expression text has a collation, an operator class and an order', async () => {
	const schema = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}, (t) => [
			index('collated').on(sql`lower(name) collate "C" desc`),
			index('with_class').on(sql`lower(name) text_pattern_ops`),
			index('ordered').on(sql`${t.name} desc nulls last`, sql`(id + 1) asc`),
		]),
	};

	await push({ db, to: schema });
	const { sqlStatements: pst } = await push({ db, to: schema });

	expect(pst).toStrictEqual([]);
});

test('Push compares index expressions and predicates, and ignores the operator class', async () => {
	const schema1 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}, (t) => [
			index('changeExpression').on(t.id.desc(), sql`name`),
			index('indx1').on(t.name.desc()),
			index('indx2').on(t.name.desc()).where(sql`true`),
			index('indx3').on(t.name.op('text_ops')).where(sql`true`),
			index('indx4').on(sql`lower(name)`).where(sql`true`),
		]),
	};

	const schema2 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}, (t) => [
			index('changeExpression').on(t.id.desc(), sql`name desc`),
			index('indx1').on(t.name.desc()),
			index('indx2').on(t.name.desc()).where(sql`false`),
			index('indx3').on(t.name.op('test')).where(sql`true`),
			index('indx4').on(sql`upper(name)`).where(sql`true`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	expect(st).toStrictEqual([
		'DROP INDEX "changeExpression";',
		'CREATE INDEX "changeExpression" ON "users" ("id" DESC NULLS LAST,name desc);',
		'DROP INDEX "indx2";',
		'CREATE INDEX "indx2" ON "users" ("name" DESC NULLS LAST) WHERE false;',
		'DROP INDEX "indx3";',
		'CREATE INDEX "indx3" ON "users" ("name" test);',
		'DROP INDEX "indx4";',
		'CREATE INDEX "indx4" ON "users" (upper(name));',
	]);
	expect(pst).toStrictEqual([
		'DROP INDEX "changeExpression";',
		'CREATE INDEX "changeExpression" ON "users" ("id" DESC NULLS LAST,name desc);',
		'DROP INDEX "indx2";',
		'CREATE INDEX "indx2" ON "users" ("name" DESC NULLS LAST) WHERE false;',
		'DROP INDEX "indx4";',
		'CREATE INDEX "indx4" ON "users" (upper(name));',
	]);
});

test('The statement of a new index has the sql text of the schema', async () => {
	const usersWith = (indexes: IndexBuilder[]) => ({
		users: pgTable('users', { a: integer(), b: integer(), name: text() }, () => indexes),
	});
	const schema1 = usersWith([]);
	const schema2 = usersWith([
		index('ordered').on(sql`name desc`),
		index('nested').on(sql`((a + b))`),
		index('folded').on(sql`Name`, sql`lower(name)   asc`),
		index('collated').on(sql`name collate "C" desc`),
	]);

	const { sqlStatements: st } = await diff(schema1, schema2, []);
	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [
		'CREATE INDEX "ordered" ON "users" (name desc);',
		'CREATE INDEX "nested" ON "users" (((a + b)));',
		'CREATE INDEX "folded" ON "users" (Name,lower(name)   asc);',
		'CREATE INDEX "collated" ON "users" (name collate "C" desc);',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('Another spelling of the sql text of an index column gives no statement', async () => {
	const usersWith = (...columns: [SQL, SQL, SQL]) => ({
		users: pgTable('users', { a: integer(), b: integer(), name: text() }, () => [index('idx').on(...columns)]),
	});
	const schema1 = usersWith(sql`name desc`, sql`((a + b))`, sql`lower(name) desc`);
	const schema2 = usersWith(sql`"name" DESC`, sql`(a+b)`, sql`LOWER(name) DESC NULLS FIRST`);

	const { sqlStatements: st } = await diff(schema1, schema2, []);
	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	expect(st).toStrictEqual([]);
	expect(pst).toStrictEqual([]);
});

test('indexes #0', async (t) => {
	const schema1 = {
		users: pgTable(
			'users',
			{
				id: serial('id').primaryKey(),
				name: text('name'),
			},
			(
				t,
			) => [
				index('removeColumn').on(t.name, t.id),
				index('addColumn').on(t.name.desc()).with({ fillfactor: 70 }),
				index('removeExpression').on(t.name.desc(), sql`name`),
				index('addExpression').on(t.id.desc()),
				index('changeExpression').on(t.id.desc(), sql`name`),
				index('changeName').on(t.name.desc(), t.id.asc().nullsLast()).with({ fillfactor: 70 }),
				index('changeWith').on(t.name).with({ fillfactor: 70 }),
				index('changeUsing').on(t.name),
			],
		),
	};

	const schema2 = {
		users: pgTable(
			'users',
			{
				id: serial('id').primaryKey(),
				name: text('name'),
			},
			(t) => [
				index('removeColumn').on(t.name),
				index('addColumn').on(t.name.desc(), t.id.nullsLast()).with({ fillfactor: 70 }),
				index('removeExpression').on(t.name.desc()),
				index('addExpression').on(t.id.desc()),
				index('changeExpression').on(t.id.desc(), sql`name desc`),
				index('newName').on(t.name.desc(), sql`name`).with({ fillfactor: 70 }),
				index('changeWith').on(t.name).with({ fillfactor: 90 }),
				index('changeUsing').using('hash', t.name),
			],
		),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({
		db,
		to: schema2,
	});

	expect(st).toStrictEqual([
		'DROP INDEX "changeName";',
		'DROP INDEX "removeColumn";',
		'CREATE INDEX "removeColumn" ON "users" ("name");',
		'DROP INDEX "addColumn";',
		'CREATE INDEX "addColumn" ON "users" ("name" DESC NULLS LAST,"id") WITH (fillfactor=70);',
		'DROP INDEX "removeExpression";',
		'CREATE INDEX "removeExpression" ON "users" ("name" DESC NULLS LAST);',
		'DROP INDEX "changeExpression";',
		'CREATE INDEX "changeExpression" ON "users" ("id" DESC NULLS LAST,name desc);',
		'DROP INDEX "changeWith";',
		'CREATE INDEX "changeWith" ON "users" ("name") WITH (fillfactor=90);',
		'DROP INDEX "changeUsing";',
		'CREATE INDEX "changeUsing" ON "users" USING hash ("name");',
		'CREATE INDEX "newName" ON "users" ("name" DESC NULLS LAST,name) WITH (fillfactor=70);',
	]);

	expect(pst).toStrictEqual([
		'DROP INDEX "changeName";',
		'DROP INDEX "addColumn";',
		'CREATE INDEX "addColumn" ON "users" ("name" DESC NULLS LAST,"id") WITH (fillfactor=70);',
		'DROP INDEX "changeExpression";',
		'CREATE INDEX "changeExpression" ON "users" ("id" DESC NULLS LAST,name desc);',
		'DROP INDEX "changeUsing";',
		'CREATE INDEX "changeUsing" ON "users" USING hash ("name");',
		'DROP INDEX "changeWith";',
		'CREATE INDEX "changeWith" ON "users" ("name") WITH (fillfactor=90);',
		'DROP INDEX "removeColumn";',
		'CREATE INDEX "removeColumn" ON "users" ("name");',
		'DROP INDEX "removeExpression";',
		'CREATE INDEX "removeExpression" ON "users" ("name" DESC NULLS LAST);',
		'CREATE INDEX "newName" ON "users" ("name" DESC NULLS LAST,name) WITH (fillfactor=70);',
	]);
});

test('vector index', async (t) => {
	const schema1 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: vector('name', { dimensions: 3 }),
		}),
	};

	const schema2 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			embedding: vector('name', { dimensions: 3 }),
		}, (t) => [
			index('vector_embedding_idx')
				.using('hnsw', t.embedding.op('vector_ip_ops'))
				.with({ m: 16, ef_construction: 64 }),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [
		`CREATE INDEX "vector_embedding_idx" ON "users" USING hnsw ("name" vector_ip_ops) WITH (m=16, ef_construction=64);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('index #2', async (t) => {
	const schema1 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}, (t) => [
			index('indx').on(t.name.desc()),
			index('indx1').on(t.name.desc()),
			index('indx2').on(t.name.op('text_ops')),
			index('indx3').on(sql`lower(name)`),
		]),
	};

	const schema2 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}, (t) => [
			index('indx').on(t.name.desc()),
			index('indx1').on(t.name.desc()).where(sql`false`),
			index('indx2').on(t.name.op('test')),
			index('indx3').on(sql`lower(${t.name})`),
			index('indx4').on(sql`lower(name)`),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	expect(st).toStrictEqual([
		'DROP INDEX "indx1";',
		'CREATE INDEX "indx1" ON "users" ("name" DESC NULLS LAST) WHERE false;',
		'DROP INDEX "indx2";',
		'CREATE INDEX "indx2" ON "users" ("name" test);',
		'CREATE INDEX "indx4" ON "users" (lower(name));',
	]);
	expect(pst).toStrictEqual([
		'DROP INDEX "indx1";',
		'CREATE INDEX "indx1" ON "users" ("name" DESC NULLS LAST) WHERE false;',
		// TODO: we ignore columns changes during 'push', we should probably tell user about it in CLI?
		// 'DROP INDEX "indx2";',
		// 'DROP INDEX "indx3";',
		'CREATE INDEX "indx4" ON "users" (lower(name));',
		// 'CREATE INDEX "indx2" ON "users" ("name" test);',
		// 'CREATE INDEX "indx3" ON "users" (lower("name"));',
	]);
});

test('index #3', async (t) => {
	const schema1 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}),
	};

	const schema2 = {
		users: pgTable('users', {
			id: serial('id').primaryKey(),
			name: text('name'),
		}, (t) => [
			index().on(t.name.desc(), t.id.asc().nullsLast()).with({ fillfactor: 70 }).where(sql`name != 'alex'`),
			index('indx1').using('hash', sql`${t.name}`).with({ fillfactor: 70 }),
		]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [
		`CREATE INDEX "users_name_id_index" ON "users" ("name" DESC NULLS LAST,"id") WITH (fillfactor=70) WHERE name != 'alex';`,
		`CREATE INDEX "indx1" ON "users" USING hash ("name") WITH (fillfactor=70);`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4929
test('index #4', async (t) => {
	const table1 = pgTable(
		'table',
		{
			uid: uuid('uid').notNull(),
			column1: timestamp('column1'),
			column2: timestamp('column2'),
			bool: boolean('bool')
				.generatedAlwaysAs(
					(): SQL => and(isNull(table1.column1), isNull(table1.column2))!,
				)
				.notNull(),
		},
		(table) => [index('table_uid_bool_idx').on(table.uid, table.bool)],
	);
	const schema1 = { table: table1 };

	const table2 = pgTable(
		'table',
		{
			uid: uuid('uid').notNull(),
			column1: timestamp('column1'),
			column3: timestamp('column3'),
			bool: boolean('bool')
				.generatedAlwaysAs(
					(): SQL => and(isNull(table2.column1), isNull(table2.column3))!,
				)
				.notNull(),
		},
		(table) => [index('table_uid_bool_idx').on(table.uid, table.bool)],
	);
	const schema2 = { table: table2 };

	const renames = ['public.table.column2->public.table.column3'];
	const { sqlStatements: st } = await diff(schema1, schema2, renames);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2, renames });

	expect(st).toStrictEqual([
		`ALTER TABLE \"table\" RENAME COLUMN \"column2\" TO \"column3\";`,
	]);
	// push is not triggered on generated change
	expect(pst).toStrictEqual([
		`ALTER TABLE \"table\" RENAME COLUMN \"column2\" TO \"column3\";`,
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/2506
// https://github.com/drizzle-team/drizzle-orm/issues/4790
test('index #5', async (t) => {
	const enum_ = pgEnum('enum', ['text', 'not_text']);
	const schema1 = {
		enum_,
		table1: pgTable('table1', {
			column1: integer(),
			column2: integer(),
			column3: integer(),
			column4: boolean(),
			column5: enum_(),
			column6: text(),
		}, (table) => [
			uniqueIndex().on(table.column1).where(eq(table.column4, true)),
			uniqueIndex().on(table.column2).where(eq(table.column5, 'text')),
			uniqueIndex().on(table.column3).where(like(table.column6, 'text')),
		]),
	};

	const { sqlStatements: st } = await diff({}, schema1, []);
	const { sqlStatements: pst } = await push({ db, to: schema1 });

	const st0 = [
		`CREATE TYPE "enum" AS ENUM('text', 'not_text');`,
		'CREATE TABLE "table1" (\n'
		+ '\t"column1" integer,\n'
		+ '\t"column2" integer,\n'
		+ '\t"column3" integer,\n'
		+ '\t"column4" boolean,\n'
		+ '\t"column5" "enum",\n'
		+ '\t"column6" text\n'
		+ ');\n',
		'CREATE UNIQUE INDEX "table1_column1_index" ON "table1" ("column1") WHERE "column4" = true;', // or with $1 param instead of true, but then params must be included in the query
		`CREATE UNIQUE INDEX "table1_column2_index" ON "table1" ("column2") WHERE "column5" = 'text';`,
		`CREATE UNIQUE INDEX "table1_column3_index" ON "table1" ("column3") WHERE "column6" like 'text';`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

// https://github.com/drizzle-team/drizzle-orm/issues/2427
test('index #6', async (t) => {
	const enum_ = pgEnum('enum', ['text', 'not_text', 'something_else']);
	const schema1 = {
		enum_,
		table1: pgTable('table1', {
			column1: integer(),
			column2: boolean(),
			column3: enum_(),
		}, (table) => [
			uniqueIndex().on(table.column2).where(eq(table.column2, true)),
			uniqueIndex().on(table.column3).where(eq(table.column3, 'text')),
		]),
	};

	const { sqlStatements: st } = await diff({}, schema1, []);
	const { sqlStatements: pst } = await push({ db, to: schema1 });

	const st0 = [
		`CREATE TYPE "enum" AS ENUM('text', 'not_text', 'something_else');`,
		'CREATE TABLE "table1" (\n'
		+ '\t"column1" integer,\n'
		+ '\t"column2" boolean,\n'
		+ '\t"column3" "enum"\n'
		+ ');\n',
		'CREATE UNIQUE INDEX "table1_column2_index" ON "table1" ("column2") WHERE "column2" = true;', // or with $1 param instead of true, but then params must be included in the query
		`CREATE UNIQUE INDEX "table1_column3_index" ON "table1" ("column3") WHERE "column3" = 'text';`, // in indices names maybe should be some hash
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5055
test('index #8', async () => {
	const table1 = pgTable('table1', {
		eventAt: timestamp('eventAt').notNull().defaultNow(),
	}, () => [
		index('usage_item_eventAt_month_idx').on(sql.raw('date_trunc(\'month\', "eventAt")')),
	]);
	const schema1 = { table1 };

	const { sqlStatements: st1, next: n1 } = await diff({}, schema1, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema1 });

	const expectedSt1 = [
		'CREATE TABLE "table1" (\n\t"eventAt" timestamp DEFAULT now() NOT NULL\n);\n',
		`CREATE INDEX \"usage_item_eventAt_month_idx\" ON \"table1\" (date_trunc('month', \"eventAt\"));`,
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);

	const { sqlStatements: st2 } = await diff(n1, schema1, []);
	const { sqlStatements: pst2 } = await push({ db, to: schema1 });
	expect(st2).toStrictEqual([]);
	expect(pst2).toStrictEqual([]);
});

test('index #9', async () => {
	const schema1 = {
		table1: pgTable('table1', {
			email: text().notNull(),
		}, (table) => [
			uniqueIndex('email_unique_idx').on(sql`lower(${table.email})`),
		]),
	};

	const { sqlStatements: st1, next: n1 } = await diff({}, schema1, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema1 });

	const expectedSt1 = [
		'CREATE TABLE "table1" (\n\t"email" text NOT NULL\n);\n',
		`CREATE UNIQUE INDEX "email_unique_idx" ON "table1" (lower("email"));`,
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);

	const schema2 = {
		table1: pgTable('table1', {
			email: text().notNull(),
		}, (table) => [
			uniqueIndex('email_unique_idx').on(table.email),
		]),
	};

	const { sqlStatements: st2, next: n2 } = await diff(n1, schema2, []);
	const { sqlStatements: pst2 } = await push({ db, to: schema2 });
	const expectedSt2 = [
		`DROP INDEX "email_unique_idx";`,
		`CREATE UNIQUE INDEX "email_unique_idx" ON "table1" ("email");`,
	];
	expect(st2).toStrictEqual(expectedSt2);
	expect(pst2).toStrictEqual(expectedSt2);

	const { sqlStatements: st3 } = await diff(n2, schema2, []);
	const { sqlStatements: pst3 } = await push({ db, to: schema2 });
	expect(st3).toStrictEqual([]);
	expect(pst3).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5467
test('index in other schema', async () => {
	const commonSchema = pgSchema('common');

	const schema1 = {
		commonSchema,
		directoriesTable: commonSchema.table(
			'filesystems_directories',
			{
				filesystemId: text(),
			},
			(table) => [index().on(table.filesystemId)],
		),
	};

	const { sqlStatements: st1, next: n1 } = await diff({}, schema1, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema1 });

	const expectedSt1 = [
		'CREATE SCHEMA "common";\n',
		'CREATE TABLE "common"."filesystems_directories" (\n\t"filesystemId" text\n);\n',
		`CREATE INDEX "filesystems_directories_filesystemId_index" ON "common"."filesystems_directories" ("filesystemId");`,
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);

	const schema2 = {
		commonSchema,
		directoriesTable: commonSchema.table(
			'filesystems_directories',
			{
				filesystemId: text(),
			},
		),
	};

	const { sqlStatements: st2, next: n2 } = await diff(n1, schema2, []);
	const { sqlStatements: pst2 } = await push({ db, to: schema2 });
	const expectedSt2 = [
		`DROP INDEX "common"."filesystems_directories_filesystemId_index";`,
	];
	expect(st2).toStrictEqual(expectedSt2);
	expect(pst2).toStrictEqual(expectedSt2);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5495
test('access method issue', async () => {
	await db.query(`CREATE EXTENSION IF NOT EXISTS vector;`);

	const schema = {
		table: pgTable(
			'table',
			{
				id: integer(),
				name: vector({ dimensions: 1536 }),
			},
			(table) => [index('idx_claims_embedding').using('ivfflat', table.name.asc().nullsLast().op('vector_cosine_ops'))],
		),
	};

	const { sqlStatements: st1, next: n1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });

	const expectedSt1 = [
		'CREATE TABLE "table" (\n\t"id" integer,\n\t"name" vector(1536)\n);\n',
		'CREATE INDEX "idx_claims_embedding" ON "table" USING ivfflat ("name" vector_cosine_ops);',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5792
test('issue #5792', async () => {
	await db.query(`CREATE EXTENSION IF NOT EXISTS vector;`);

	const schema = {
		table: pgTable('readings', {
			id: text('id').primaryKey(),
			embedding: vector('embedding', { dimensions: 1536 }),
		}, (table) => [
			index('idx_readings_embedding')
				.using('hnsw', table.embedding.op('vector_cosine_ops')),
		]),
	};

	const { sqlStatements: st1, next: n1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });

	const expectedSt1 = [
		'CREATE TABLE "readings" (\n\t"id" text PRIMARY KEY,\n\t"embedding" vector(1536)\n);\n',
		'CREATE INDEX "idx_readings_embedding" ON "readings" USING hnsw ("embedding" vector_cosine_ops);',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6079
test('Issue No6079', async () => {
	await db.query(`CREATE EXTENSION IF NOT EXISTS vector;`);

	const schema = {
		table: pgTable('readings', {
			id: text('id').primaryKey(),
			embedding: vector('embedding', { dimensions: 1536 }),
		}, (t) => [
			index('chunk_embedding_hnsw_idx')
				.using('hnsw', t.embedding.op('vector_cosine_ops'))
				.with({ m: 24, ef_construction: 128 }),
		]),
	};

	const { sqlStatements: st1, next: n1 } = await diff({}, schema, []);
	const { sqlStatements: pst1 } = await push({ db, to: schema });

	const expectedSt1 = [
		'CREATE TABLE "readings" (\n\t"id" text PRIMARY KEY,\n\t"embedding" vector(1536)\n);\n',
		'CREATE INDEX "chunk_embedding_hnsw_idx" ON "readings" USING hnsw ("embedding" vector_cosine_ops) WITH (m=24, ef_construction=128);',
	];
	expect(st1).toStrictEqual(expectedSt1);
	expect(pst1).toStrictEqual(expectedSt1);
});

test('an index that keeps its name is created again when another table replaces its table', async () => {
	const schema1 = {
		users: pgTable('users', { id: integer(), email: text() }, (t) => [index('email_idx').on(t.email)]),
	};
	const schema2 = {
		accounts: pgTable('accounts', { id: integer(), contact: text() }, (t) => [index('email_idx').on(t.contact)]),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);
	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0 = [
		'CREATE TABLE "accounts" (\n\t"id" integer,\n\t"contact" text\n);\n',
		'DROP TABLE "users";',
		'CREATE INDEX "email_idx" ON "accounts" ("contact");',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('an index that keeps its name and moves to another table is dropped and created', async () => {
	const tables = (indexed: 'a' | 'b') => ({
		a: pgTable('a', { x: integer() }, (t) => (indexed === 'a' ? [index('x_idx').on(t.x)] : [])),
		b: pgTable('b', { x: integer() }, (t) => (indexed === 'b' ? [index('x_idx').on(t.x)] : [])),
	});

	const { sqlStatements: st } = await diff(tables('a'), tables('b'), []);
	await push({ db, to: tables('a') });
	const { sqlStatements: pst } = await push({ db, to: tables('b') });

	const st0 = ['DROP INDEX "x_idx";', 'CREATE INDEX "x_idx" ON "b" ("x");'];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test('drop table: its indexes go with it, without an index statement', async () => {
	const before = {
		users: pgTable('users', { id: integer(), email: text(), name: text() }, (t) => [
			index('users_email_idx').on(t.email),
			index('users_email_name_idx').on(t.email, t.name),
		]),
	};

	const { sqlStatements: st, noTransaction } = await diff(before, {}, []);

	await push({ db, to: before });
	const { sqlStatements: pst } = await push({ db, to: {} });

	const st0 = ['DROP TABLE "users";'];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
	expect(noTransaction).toBe(false);
});

test('drop column: the indexes that use it go with it, without an index statement', async () => {
	const before = {
		users: pgTable('users', { id: integer(), email: text(), name: text() }, (t) => [
			index('users_email_idx').on(t.email),
			index('users_email_name_idx').on(t.email, t.name),
			index('users_name_idx').on(t.name),
		]),
	};
	const after = {
		users: pgTable('users', { id: integer(), name: text() }, (t) => [index('users_name_idx').on(t.name)]),
	};

	const { sqlStatements: st, noTransaction } = await diff(before, after, []);

	await push({ db, to: before });
	const { sqlStatements: pst } = await push({ db, to: after });

	const st0 = ['ALTER TABLE "users" DROP COLUMN "email";'];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
	expect(noTransaction).toBe(false);
});
