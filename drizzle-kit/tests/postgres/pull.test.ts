import { postponed } from '@drizzle/test-utils';
import { freshPGlite } from '@drizzle/test-utils/pglite';
import { PGlite } from '@electric-sql/pglite';
import { SQL, sql } from 'drizzle-orm';
import {
	AnyPgColumn,
	bigint,
	bigserial,
	boolean,
	char,
	check,
	cidr,
	customType,
	date,
	doublePrecision,
	foreignKey,
	index,
	inet,
	integer,
	interval,
	json,
	jsonb,
	macaddr,
	macaddr8,
	numeric,
	pgEnum,
	pgMaterializedView,
	pgPolicy,
	pgRole,
	pgSchema,
	pgSequence,
	pgTable,
	pgView,
	primaryKey,
	real,
	serial,
	smallint,
	smallserial,
	text,
	time,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
	varchar,
	vector,
} from 'drizzle-orm/pg-core';
import fs from 'fs';
import { fromDatabase, fromDatabaseForDrizzle } from 'src/dialects/postgres/introspect';
import { proceduresEnabled } from 'src/dialects/postgres/procedures/model';
import { ddlToTypeScript } from 'src/dialects/postgres/typescript';
import { prepareEntityFilter } from 'src/dialects/pull-utils';
import {
	fetchPartitions,
	fromDatabase as studioFromDatabase,
	introspectCatalog,
	introspectDetails,
} from 'src/ext/studio-postgres';
import { DB } from 'src/utils';
import { diffIntrospect, prepareTestDatabase, push, TestDatabase } from 'tests/postgres/mocks';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';

// @vitest-environment-options {"max-concurrency":1}

if (!fs.existsSync('tests/postgres/tmp')) {
	fs.mkdirSync(`tests/postgres/tmp`, { recursive: true });
}

let _: TestDatabase;
let db: DB;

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

test('basic introspect test', async () => {
	const schema = {
		users: pgTable('users', {
			id: integer('id').notNull(),
			email: text('email'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-introspect');

	expect(pushStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('basic identity always test', async () => {
	const schema = {
		users: pgTable('users', {
			id: integer('id').generatedAlwaysAsIdentity(),
			email: text('email'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-identity-always-introspect');

	expect(pushStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('identity always test: few schemas', async () => {
	const testSchema = pgSchema('test');
	const schema = {
		testSchema,
		users: pgTable('users', {
			id: integer('id').generatedAlwaysAsIdentity(),
			email: text('email'),
		}),
		usersInTestSchema: testSchema.table('users', {
			id: integer('id').generatedAlwaysAsIdentity(),
			email: text('email'),
		}),
	};
	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'identity always test: few schemas', [
		'public',
		'test',
	]);

	expect(pushStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('basic identity by default test', async () => {
	const schema = {
		users: pgTable('users', {
			id: integer('id').generatedByDefaultAsIdentity(),
			email: text('email'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-identity-default-introspect');

	expect(pushStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/3240
test('basic index test', async () => {
	const client = await freshPGlite();

	const schema = {
		users: pgTable(
			'users',
			{
				firstName: text('first_name'),
				lastName: text('last_name'),
				data: jsonb('data'),
			},
			(table) => [
				index('single_column').on(table.firstName),
				index('multi_column').on(table.firstName, table.lastName),
				index('single_expression').on(sql`lower(${table.firstName})`),
				index('multi_expression').on(
					sql`lower(${table.firstName})`,
					sql`lower(${table.lastName})`,
				),
				index('expression_with_comma').on(
					sql`(lower(${table.firstName}) || ', '::text || lower(${table.lastName}))`,
				),
				index('expression_with_double_quote').on(
					sql`('"'::text || ${table.firstName})`,
				),
				index('expression_with_jsonb_operator').on(
					sql`(${table.data} #>> '{a,b,1}'::text[])`,
				),
			],
		),
	};

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		schema,
		'basic-index-introspect',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// TODO: Refactor this test
test('advanced index test', async () => {
	db.query(
		'CREATE table job (name text, start_after text, priority text, created_on text, id text, state text);',
	);
	db.query(
		"CREATE INDEX job_i5 ON job (name, start_after) INCLUDE (priority, created_on, id) WHERE state < 'active';",
	);

	const { indexes } = await fromDatabase(db, () => true);

	expect(indexes).toStrictEqual([
		{
			name: 'job_i5',
			table: 'job',
			columns: [
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'name',
				},
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'start_after',
				},
			],
			entityType: 'indexes',
			forPK: false,
			isUnique: false,
			method: 'btree',
			forUnique: false,
			nameExplicit: true,
			schema: 'public',
			where: "(state < 'active'::text)",
			with: '',
		} satisfies (typeof indexes)[number],
	]);
});

test('index on an ARRAY expression + a second expression', async () => {
	await db.query('CREATE TABLE humans (first_name text, last_name text);');
	await db.query(
		'CREATE INDEX humans_name_array_idx ON humans ((ARRAY[lower(first_name), upper(first_name)]), lower(last_name));',
	);

	const { indexes } = await fromDatabase(db, () => true);

	// the comma inside ARRAY[...] must not split the expression in two
	expect(indexes[0]?.columns).toStrictEqual([
		{
			asc: true,
			isExpression: true,
			nullsFirst: false,
			opclass: null,
			value: 'ARRAY[lower(first_name), upper(first_name)]',
		},
		{
			asc: true,
			isExpression: true,
			nullsFirst: false,
			opclass: null,
			value: 'lower(last_name)',
		},
	]);
});

test('identity always test: few params', async () => {
	const schema = {
		users: pgTable('users', {
			id: integer('id').generatedAlwaysAsIdentity({
				startWith: 100,
				name: 'custom_name',
			}),
			email: text('email'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'identity-always-few-params-introspect');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('identity by default test: few params', async () => {
	const schema = {
		users: pgTable('users', {
			id: integer('id').generatedByDefaultAsIdentity({
				maxValue: 10000,
				name: 'custom_name',
			}),
			email: text('email'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'identity-default-few-params-introspect',
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('identity always test: all params', async () => {
	const schema = {
		users: pgTable('users', {
			id: integer('id').generatedAlwaysAsIdentity({
				startWith: 10,
				increment: 4,
				minValue: 10,
				maxValue: 10000,
				cache: 100,
				cycle: true,
			}),
			email: text('email'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'identity-always-all-params-introspect');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('identity by default test: all params', async () => {
	const schema = {
		users: pgTable('users', {
			id: integer('id').generatedByDefaultAsIdentity({
				startWith: 10,
				increment: 4,
				minValue: 10,
				maxValue: 10000,
				cache: 100,
				cycle: true,
			}),
			email: text('email'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'identity-default-all-params-introspect',
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('generated column: link to another column', async () => {
	const schema = {
		users: pgTable('users', {
			id: integer('id').generatedAlwaysAsIdentity(),
			email: text('email'),
			generatedEmail: text('generatedEmail').generatedAlwaysAs(
				(): SQL => sql`email`,
			),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'generated-link-column');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('generated column: link to another jsonb column', async () => {
	const schema = {
		users: pgTable('users', {
			predict: jsonb('predict'),
			predictions: jsonb('predictions').generatedAlwaysAs(
				(): SQL => sql`predict -> 'predictions'`,
			),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'generated-link-jsonb-column');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5149
// https://github.com/drizzle-team/drizzle-orm/issues/3593
// https://github.com/drizzle-team/drizzle-orm/issues/4349
// https://github.com/drizzle-team/drizzle-orm/issues/4632
// https://github.com/drizzle-team/drizzle-orm/issues/4644
// https://github.com/drizzle-team/drizzle-orm/issues/4730
// https://github.com/drizzle-team/drizzle-orm/issues/4760
// https://github.com/drizzle-team/drizzle-orm/issues/4916
// Postgres prints the fraction .260 as .26, and the pulled file has a Date, which prints all three digits.
test('introspect a default with a time zone whose milliseconds end in zero', async () => {
	await db.query(`CREATE TABLE "t" (
		"single" timestamptz DEFAULT '2026-01-01 10:00:00.260+00',
		"list" timestamptz[] DEFAULT '{"2026-01-01 10:00:00.260+00"}'
	);`);

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'timestamptz-milliseconds');

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect all column types', async () => {
	const myEnum = pgEnum('my_enum', ['a', 'b', 'c']);
	const schema = {
		enum_: myEnum,
		// NOTE: Types from extensions aren't tested due to PGlite not supporting at the moment
		columns: pgTable('columns', {
			enum: myEnum('my_enum').default('a'),
			smallint: smallint('smallint').default(10),
			integer: integer('integer').default(10),
			numeric: numeric('numeric', { precision: 3, scale: 1 }).default('99.9'),
			numeric2: numeric('numeric2', { precision: 1, scale: 1 }).default('99.9'),
			numeric3: numeric('numeric3').default('99.9'),
			bigint: bigint('bigint', { mode: 'number' }).default(100),
			boolean: boolean('boolean').default(true),
			text: text('text').default('abc'),
			text1: text('text1').default(sql`gen_random_uuid()`),
			text2: text('text2').default('``'),
			text3: text('text3').default(''),
			varchar: varchar('varchar', { length: 25 }).default('abc'),
			varchar1: varchar('varchar1', { length: 25 }).default(''),
			varchar2: varchar('varchar2').default(sql`md5((random())::text)`),
			char: char('char', { length: 3 }).default('abc'),
			char1: char('char1', { length: 3 }).default(''),
			serial: serial('serial'),
			bigserial: bigserial('bigserial', { mode: 'number' }),
			smallserial: smallserial('smallserial'),
			doublePrecision: doublePrecision('doublePrecision').default(100),
			real: real('real').default(100),
			json: json('json').$type<{ attr: string }>().default({ attr: 'value' }),
			json1: json('json1').default(sql`jsonb_build_object()`),
			jsonb: jsonb('jsonb')
				.$type<{ attr: string }>()
				.default({ attr: 'value' }),
			jsonb1: jsonb('jsonb1').default(sql`jsonb_build_object()`),
			jsonb2: jsonb('jsonb2').default({}),
			jsonb3: jsonb('jsonb3')
				.default({ confirmed: true, not_received: true })
				.notNull(),
			time1: time('time1').default('00:00:00'),
			time2: time('time2').defaultNow(),
			timestamp1: timestamp('timestamp1', {
				withTimezone: true,
				precision: 6,
			}).default(new Date()),
			timestamp2: timestamp('timestamp2', {
				withTimezone: true,
				precision: 6,
			}).defaultNow(),
			timestamp3: timestamp('timestamp3', {
				withTimezone: true,
				precision: 6,
			}).default(sql`timezone('utc'::text, now())`),
			date1: date('date1').default('2024-01-01'),
			date2: date('date2').defaultNow(),
			date3: date('date3').default(sql`CURRENT_TIMESTAMP`),
			uuid1: uuid('uuid1').default('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'),
			uuid2: uuid('uuid2').defaultRandom(),
			inet: inet('inet').default('127.0.0.1'),
			cidr: cidr('cidr').default('127.0.0.1/32'),
			macaddr: macaddr('macaddr').default('00:00:00:00:00:00'),
			macaddr8: macaddr8('macaddr8').default('00:00:00:ff:fe:00:00:00'),
			interval: interval('interval').default('1 day 01:00:00'),
			customType: customType({
				codec: 'text',
				dataType: () => 'tsvector',
			})().default("to_tsvector('english', 'The Fat Rats')"),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-all-columns-types');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4956
// https://github.com/drizzle-team/drizzle-orm/issues/5093
test('introspect uuid column with custom default function', async () => {
	await db.query(`CREATE OR REPLACE FUNCTION uuidv7()
RETURNS uuid
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid;
$$;`);

	const schema = {
		columns: pgTable('columns', {
			uuid1: uuid().default(sql`uuidv7()`),
			text: text().default(sql`uuidv7()`),
			text1: text()
				.default(sql`upper(substr(md5((random())::text), 1, 6))`)
				.notNull(),
			char: char().default(sql`uuidv7()`),
			varchar: varchar().default(sql`uuidv7()`),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-uuid-column-custom-default');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4231#:~:text=Scenario%201%3A%20jsonb().array().default(%5B%5D)
// https://github.com/drizzle-team/drizzle-orm/issues/4529
test('introspect all column array types', async () => {
	const myEnum = pgEnum('my_enum', ['a', 'b', 'c']);
	const schema = {
		enum_: myEnum,
		// NOTE: Types from extensions aren't tested due to PGlite not supporting at the moment
		columns: pgTable('columns', {
			enum: myEnum('my_enum').array().default(['a', 'b']),
			smallint: smallint('smallint').array().default([10, 20]),
			integer: integer('integer').array().default([10, 20]),
			numeric: numeric('numeric', { precision: 3, scale: 1 })
				.array()
				.default(['99.9', '88.8']),
			bigint: bigint('bigint', { mode: 'number' }).array().default([100, 200]),
			boolean: boolean('boolean').array().default([true, false]),
			text: text('test').array().default(['abc', 'def']),
			varchar: varchar('varchar', { length: 25 })
				.array()
				.default(['abc', 'def']),
			char: char('char', { length: 3 }).array().default(['abc', 'def']),
			doublePrecision: doublePrecision('doublePrecision')
				.array()
				.default([100, 200]),
			real: real('real').array().default([100, 200]),
			json: json('json')
				.$type<{ attr: string }>()
				.array()
				.default([{ attr: 'value1' }, { attr: 'value2' }]),
			jsonb: jsonb('jsonb')
				.$type<{ attr: string }>()
				.array()
				.default([{ attr: 'value1' }, { attr: 'value2' }]),
			jsonb1: jsonb('jsonb1')
				.array()
				.default(sql`'{}'`),
			jsonb2: jsonb('jsonb2').array().default([]),
			time: time('time').array().default(['00:00:00', '01:00:00']),
			timestamp: timestamp('timestamp', { withTimezone: true, precision: 6 })
				.array()
				.default([new Date(), new Date()]),
			date: date('date').array().default(['2024-01-01', '2024-01-02']),
			uuid: uuid('uuid')
				.array()
				.default([
					'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
					'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12',
				]),
			inet: inet('inet').array().default(['127.0.0.1', '127.0.0.2']),
			cidr: cidr('cidr').array().default(['127.0.0.1/32', '127.0.0.2/32']),
			macaddr: macaddr('macaddr')
				.array()
				.default(['00:00:00:00:00:00', '00:00:00:00:00:01']),
			macaddr8: macaddr8('macaddr8')
				.array()
				.default(['00:00:00:ff:fe:00:00:00', '00:00:00:ff:fe:00:00:01']),
			interval: interval('interval')
				.array()
				.default(['1 day 01:00:00', '1 day 02:00:00']),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-all-columns-array-types');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect columns with name with non-alphanumeric characters', async () => {
	const schema = {
		users: pgTable('users', {
			'not:allowed': integer('not:allowed'),
			'nuh--uh': integer('nuh-uh'),
			'1_nope': integer('1_nope'),
			valid: integer('valid'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'introspect-column-with-name-with-non-alphanumeric-characters',
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect enum from different schema', async () => {
	const schema2 = pgSchema('schema2');
	const myEnumInSchema2 = schema2.enum('my_enum', ['a', 'b', 'c']);
	const schema = {
		schema2,
		myEnumInSchema2,
		users: pgTable('users', {
			col: myEnumInSchema2('col'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'introspect-enum-from-different-schema',
		['public', 'schema2'],
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect enum with same names across different schema', async () => {
	const schema2 = pgSchema('schema2');
	const myEnumInSchema2 = schema2.enum('my_enum', ['a', 'b', 'c']);
	const myEnum = pgEnum('my_enum', ['a', 'b', 'c']);
	const schema = {
		schema2,
		myEnumInSchema2,
		myEnum,
		users: pgTable('users', {
			col1: myEnumInSchema2('col1'),
			col2: myEnum('col2'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'introspect-enum-with-same-names-across-different-schema',
		['public', 'schema2'],
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect enum with similar name to native type', async () => {
	const timeLeft = pgEnum('time_left', ['short', 'medium', 'long']);
	const schema = {
		timeLeft,
		auction: pgTable('auction', {
			col: timeLeft('col1'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'introspect-enum-with-similar-name-to-native-type',
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect strings with single quotes', async () => {
	const myEnum = pgEnum('my_enum', ['escape\'s quotes " ']);
	const schema = {
		enum_: myEnum,
		columns: pgTable('columns', {
			enum: myEnum('my_enum').default('escape\'s quotes " '),
			text: text('text').default('escape\'s quotes " '),
			varchar: varchar('varchar').default('escape\'s quotes " '),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-strings-with-single-quotes');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect checks', async () => {
	const schema = {
		users: pgTable(
			'users',
			{
				id: serial('id'),
				name: varchar('name'),
				age: integer('age'),
			},
			(table) => [check('some_check', sql`${table.age} > 21`)],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-checks');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect checks from different schemas with same names', async () => {
	const mySchema = pgSchema('schema2');
	const schema = {
		mySchema,
		users: pgTable(
			'users',
			{
				id: serial('id'),
				age: integer('age'),
			},
			(table) => [check('some_check', sql`${table.age} > 21`)],
		),
		usersInMySchema: mySchema.table(
			'users',
			{
				id: serial('id'),
				age: integer('age'),
			},
			(table) => [check('some_check', sql`${table.age} < 1`)],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'introspect-checks-diff-schema-same-names',
		['public', 'schema2'],
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect view #1', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey().notNull(),
		name: varchar('users'),
	});

	const view = pgView('some_view').as((qb) => qb.select().from(users));
	const schema = {
		view,
		users,
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-view');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect view #2', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey().notNull(),
		name: varchar('users'),
	});

	const view = pgView('some_view', { id: integer('asd') })
		.with({ checkOption: 'cascaded' })
		.as(sql`SELECT * FROM ${users}`);
	const schema = {
		view,
		users,
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-view-2');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4764
test('introspect view #3', async () => {
	const enum1 = pgEnum('enum_1', ['text', 'not_text']);

	const test = pgTable('test', {
		column1: enum1().array(),
		column2: enum1().array('[][]'),
	});
	const publicJobsWithCompanies = pgView('public_jobs_with_companies').as(
		(qb) => qb.select().from(test),
	);

	const schema = { enum1, test, publicJobsWithCompanies };

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-view-3');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	// TODO: we need to check actual types generated;
});

// https://github.com/drizzle-team/drizzle-orm/issues/4262
// postopone
// Need to write discussion/guide on this and add ts comment in typescript file
test.skipIf(postponed)('introspect view #4', async () => {
	const table = pgTable('table', {
		column1: text().notNull(),
		column2: text(),
	});
	const myView = pgView('public_table_view_4', { column1: text(), column2: text() }).as(
		sql`select column1, column2 from "table"`,
	);

	const schema = { table, myView };

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-view-4');

	throw Error('');
	// TODO: we need to check actual types generated;
});

// https://github.com/drizzle-team/drizzle-orm/issues/4262
// postopone
// Need to write discussion/guide on this and add ts comment in typescript file
test.skipIf(postponed)('introspect view #5', async () => {
	const applications = pgTable('applications', {
		applicationId: serial('application_id').primaryKey(),
		studentId: integer('student_id').references(() => students.studentId),
		isAdminAccepted: boolean('is_admin_accepted'),
	});

	const departments = pgTable('departments', {
		departmentId: serial('department_id').primaryKey(),
		title: text(),
	});

	const registrations = pgTable('registrations', {
		registrationId: serial('registration_id').primaryKey(),
		applicationId: integer('application_id').references(
			() => applications.applicationId,
		),
		departmentId: integer('department_id').references(
			() => departments.departmentId,
		),
		academicDegree: text('academic_degree'),
	});

	const students = pgTable('students', {
		studentId: serial('student_id').primaryKey(),
		fullNameAr: text('full_name_ar').notNull(),
	});

	const adminApplicationsList = pgView('admin_applications_list', {
		applicationId: integer('application_id'),
		studentName: text('student_name').notNull(),
		academicDegree: text('academic_degree'),
		department: text(),
		isAdminAccepted: boolean('is_admin_accepted'),
	}).as(
		sql`SELECT a.application_id, s.full_name_ar AS student_name, r.academic_degree, d.title AS department, a.is_admin_accepted FROM applications a JOIN students s USING (student_id) JOIN registrations r USING (application_id) JOIN departments d ON d.department_id = r.department_id`,
	);

	const schema = {
		students,
		departments,
		applications,
		registrations,
		adminApplicationsList,
	};

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		schema,
		'introspect-view-5',
	);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	throw new Error();
	// text('student_name') column in view should contain notNull constraint
});

test('introspect view in other schema', async () => {
	const newSchema = pgSchema('new_schema');
	const users = pgTable('users', {
		id: serial('id').primaryKey().notNull(),
		name: varchar('users'),
	});

	const view = newSchema
		.view('some_view', { id: integer('asd') })
		.with({ checkOption: 'cascaded' })
		.as(sql`SELECT * FROM ${users}`);
	const schema = {
		view,
		users,
		newSchema,
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-view-in-other-schema', [
		'new_schema',
	]);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect materialized view in other schema', async () => {
	const newSchema = pgSchema('new_schema');
	const users = pgTable('users', {
		id: serial('id').primaryKey().notNull(),
		name: varchar('users'),
	});

	const view = newSchema
		.materializedView('some_view', { id: integer('asd') })
		.with({ autovacuumEnabled: true })
		.as(sql`SELECT * FROM ${users}`);
	const schema = {
		view,
		users,
		newSchema,
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-mat-view-in-other-schema', [
		'new_schema',
	]);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect materialized view #1', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey().notNull(),
		name: varchar('users'),
	});

	const view = pgMaterializedView('some_view')
		.using('heap')
		.withNoData()
		.as((qb) => qb.select().from(users));
	const schema = {
		view,
		users,
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-materialized-view');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect materialized view #2', async () => {
	const users = pgTable('users', {
		id: serial('id').primaryKey().notNull(),
		name: varchar('users'),
	});

	const view = pgMaterializedView('some_view', { id: integer('asd') })
		.with({ autovacuumFreezeMinAge: 1 })
		.as(sql`SELECT * FROM ${users}`);
	const schema = {
		view,
		users,
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-materialized-view-2');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('basic policy #1', async () => {
	const schema = {
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [pgPolicy('test')],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-policy-#1', ['public'], {
		roles: { include: ['test'] },
	});

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('basic policy with "as"', async () => {
	const schema = {
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [pgPolicy('test', { as: 'permissive' })],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-policy-as');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('basic policy', async () => {
	const schema = {
		role: pgRole('test2'),
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [pgPolicy('test', { to: 'test2' })],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-policy', ['public'], {
		roles: { include: ['test2'] },
	});

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('basic policy with all fields except "using" and "with"', async () => {
	const schema = {
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [
				pgPolicy('test', { as: 'permissive', for: 'all', to: ['postgres'] }),
			],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-policy-all-fields');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('basic policy with "using" and "with"', async () => {
	const schema = {
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [pgPolicy('test', { using: sql`true`, withCheck: sql`true` })],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-policy-using-withcheck');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('multiple policies #1', async () => {
	const schema = {
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [
				pgPolicy('test', { using: sql`true`, withCheck: sql`true` }),
				pgPolicy('newRls'),
			],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'multiple-policies');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4407
test('multiple policies #2', async () => {
	const users = pgTable(
		'users',
		{
			id: integer(),
		},
		(table) => [
			pgPolicy('insert_policy_for_users', {
				for: 'insert',
				withCheck: sql`true`,
			}),
			pgPolicy('update_policy_for_users', {
				for: 'update',
				using: sql`true`,
				withCheck: sql`true`,
			}),
		],
	);
	const schema = {
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [
				pgPolicy('test', { using: sql`true`, withCheck: sql`true` }),
				pgPolicy('newRls'),
			],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'multiple-policies-2');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('multiple policies with roles', async () => {
	db.query(`CREATE ROLE manager;`);

	const schema = {
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [
				pgPolicy('test', { using: sql`true`, withCheck: sql`true` }),
				pgPolicy('newRls', { to: ['postgres', 'manager'] }),
			],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'multiple-policies-with-roles');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('basic roles', async () => {
	const schema = {
		usersRole: pgRole('user'),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'basic-roles', ['public'], {
		roles: { include: ['user'] },
	});

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('role with properties', async () => {
	const schema = {
		usersRole: pgRole('user', {
			inherit: false,
			createDb: true,
			createRole: true,
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'roles-with-properties', ['public'], {
		roles: { include: ['user'] },
	});

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('role with a few properties', async () => {
	const schema = {
		usersRole: pgRole('user', { inherit: false, createRole: true }),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'roles-with-few-properties',
		['public'],
		{ roles: { include: ['user'] } },
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('multiple policies with roles from schema', async () => {
	const usersRole = pgRole('user_role', { inherit: false, createRole: true });

	const schema = {
		usersRole,
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			() => [
				pgPolicy('test', { using: sql`true`, withCheck: sql`true` }),
				pgPolicy('newRls', { to: ['postgres', usersRole] }),
			],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema,
		'multiple-policies-with-roles-from-schema',
		['public'],
		{ roles: { include: ['user_role'] } },
	);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('case sensitive schema name + identity column', async () => {
	const mySchema = pgSchema('CaseSensitiveSchema');
	const schema = {
		mySchema,
		users: mySchema.table('users', {
			id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
			name: text('name'),
		}),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'case-sensitive-schema-name', [
		'CaseSensitiveSchema',
	]);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect without any schema', async () => {
	await db.query(`DROP SCHEMA "public" cascade`);
	const schema = {};
	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-without-any-schema');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect composite pk', async () => {
	const firstToSecondTable = pgTable(
		'firstToSecond',
		{
			firstId: integer('firstId'),
			secondId: integer('secondId'),
		},
		(table) => [primaryKey({ columns: [table.firstId, table.secondId] })],
	);

	const schema = { firstToSecondTable };

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		schema,
		'introspect-composite-pk',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect foreign keys', async () => {
	const mySchema = pgSchema('my_schema');
	const users = pgTable('users', {
		id: integer('id').primaryKey(),
		name: text('name'),
	});
	const schema = {
		mySchema,
		users,
		posts: mySchema.table('posts', {
			id: integer('id').primaryKey(),
			userId: integer('user_id').references(() => users.id, {
				onDelete: 'set null',
				onUpdate: 'cascade',
			}),
		}),
	};
	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
	} = await diffIntrospect(db, schema, 'introspect-foreign-keys', [
		'my_schema',
		'public',
	]);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(
		ddlAfterPull.fks.one({
			schema: 'my_schema',
			table: 'posts',
			columns: ['user_id'],
			schemaTo: 'public',
			tableTo: 'users',
			columnsTo: ['id'],
		}),
	).not.toBeNull();
});

// https://github.com/drizzle-team/drizzle-orm/issues/5082
test('introspect foreign keys #2', async () => {
	const test = pgTable(
		'test',
		{
			col1: integer(),
			col2: integer(),
			col3: integer(),
		},
		(table) => [
			unique('composite_unique').on(table.col2, table.col3),
			unique('test_col1_key').on(table.col1),
		],
	);

	const test1 = pgTable(
		'test1',
		{
			col1: integer().references(() => test.col1),
			col2: integer(),
			col3: integer(),
		},
		(table) => [
			foreignKey({
				columns: [table.col2, table.col3],
				foreignColumns: [test.col2, test.col3],
				name: 'composite_fk',
			}),
		],
	);

	const schema = { test, test1 };
	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
	} = await diffIntrospect(db, schema, 'introspect-foreign-keys-2', ['public']);

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.fks.list({ schema: 'public' }).length).toBe(2);
	const predicate = ddlAfterPull.fks
		.list({ schema: 'public' })
		.map((fk) => fk.columns.length !== 0 && fk.columnsTo.length !== 0)
		.every((val) => val === true);
	expect(predicate).toBe(true);
});

test('introspect table with self reference', async () => {
	const users = pgTable('users', {
		id: integer().primaryKey(),
		name: text(),
		invited_id: integer().references((): AnyPgColumn => users.id),
	});
	const schema = { users };
	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, schema, 'introspect-self-ref');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect partitioned tables with indexes', async () => {
	await db.query(`
		CREATE TABLE measurement (
			city_id         int not null,
			logdate         date not null,
			peaktemp        int,
			unitsales       int
		) PARTITION BY RANGE (logdate);
	`);
	await db.query(`
		CREATE INDEX measurement_city_id_idx ON measurement (city_id);
	`);

	const { tables, indexes } = await fromDatabase(db);

	expect(tables).toStrictEqual([
		{
			name: 'measurement',
			schema: 'public',
			entityType: 'tables',
			isRlsEnabled: false,
			partitionBy: 'RANGE (logdate)',
			partitionsCount: 0,
		} satisfies (typeof tables)[number],
	]);
	expect(indexes).toStrictEqual([
		{
			columns: [
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'city_id',
				},
			],
			entityType: 'indexes',
			forPK: false,
			forUnique: false,
			isUnique: false,
			method: 'btree',
			name: 'measurement_city_id_idx',
			nameExplicit: true,
			schema: 'public',
			table: 'measurement',
			where: null,
			with: '',
		} satisfies (typeof indexes)[number],
	]);
});

// A range partitioned parent with a list partitioned partition, a default partition in another schema and a plain
// partition, a table with a foreign key to the parent, and a table with a sequence that is attached as a partition.
const createPartitionedTables = async () => {
	await db.query(`CREATE SCHEMA "archive";`);
	await db.query(`
		CREATE TABLE measurement (
			id int not null,
			logdate date not null,
			peaktemp int,
			PRIMARY KEY (id, logdate),
			CONSTRAINT measurement_peaktemp_check CHECK (peaktemp > 0)
		) PARTITION BY RANGE (logdate);
	`);
	await db.query(`CREATE INDEX measurement_peaktemp_idx ON measurement (peaktemp);`);
	await db.query(`
		CREATE TABLE measurement_2024 PARTITION OF measurement
			FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
	`);
	await db.query(`CREATE TABLE "archive"."measurement_rest" PARTITION OF measurement DEFAULT;`);
	await db.query(`
		CREATE TABLE measurement_2025 PARTITION OF measurement
			FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')
			PARTITION BY LIST (id);
	`);
	await db.query(`CREATE TABLE measurement_2025_1 PARTITION OF measurement_2025 FOR VALUES IN (1);`);
	await db.query(`
		CREATE TABLE measurement_2023 (
			id serial,
			logdate date not null,
			peaktemp int,
			CONSTRAINT measurement_peaktemp_check CHECK (peaktemp > 0)
		);
	`);
	await db.query(`
		ALTER TABLE measurement ATTACH PARTITION measurement_2023
			FOR VALUES FROM ('2023-01-01') TO ('2024-01-01');
	`);
	await db.query(`
		CREATE TABLE readings (
			measurement_id int,
			measurement_logdate date,
			CONSTRAINT readings_measurement_fk FOREIGN KEY (measurement_id, measurement_logdate) REFERENCES measurement (id, logdate)
		);
	`);
};

test('fromDatabase returns partitioned tables with a count of partitions and no partitions', async () => {
	await createPartitionedTables();

	const res = await fromDatabase(db);

	expect(res.tables).toStrictEqual([
		{
			entityType: 'tables',
			schema: 'public',
			name: 'measurement',
			isRlsEnabled: false,
			partitionBy: 'RANGE (logdate)',
			partitionsCount: 4,
		},
		{
			entityType: 'tables',
			schema: 'public',
			name: 'readings',
			isRlsEnabled: false,
			partitionBy: null,
			partitionsCount: 0,
		},
	]);
	expect([...new Set(res.columns.map((it) => it.table))].sort()).toStrictEqual(['measurement', 'readings']);
	expect(res.pks.map((it) => it.table)).toStrictEqual(['measurement']);
	expect(res.checks.map((it) => it.table)).toStrictEqual(['measurement']);
	expect(res.indexes.map((it) => it.name).filter((it) => it.startsWith('measurement_')).sort()).toStrictEqual([
		'measurement_peaktemp_idx',
		'measurement_pkey',
	]);
	expect(res.fks.map((it) => [it.table, it.name, it.tableTo])).toStrictEqual([
		['readings', 'readings_measurement_fk', 'measurement'],
	]);
	expect(res.sequences).toStrictEqual([]);
	expect(new Set(res.privileges.map((it) => it.table))).toStrictEqual(new Set(['measurement', 'readings']));
});

test('fromDatabaseForDrizzle returns the parent of partitioned tables without its partitions', async () => {
	await createPartitionedTables();

	const res = await fromDatabaseForDrizzle(db, () => true, () => {}, {
		schema: 'drizzle',
		table: '__drizzle_migrations',
	});

	expect(res.tables.map((it) => it.name)).toStrictEqual(['measurement', 'readings']);
	expect(res.indexes.map((it) => it.name)).toStrictEqual(['measurement_peaktemp_idx']);
	expect(res.fks.map((it) => it.name)).toStrictEqual(['readings_measurement_fk']);
});

test('fetchPartitions returns the direct partitions of a table', async () => {
	await createPartitionedTables();

	expect(await fetchPartitions(db, 'public', 'measurement')).toStrictEqual([
		{
			schema: 'archive',
			name: 'measurement_rest',
			bound: 'DEFAULT',
			partitionBy: null,
			partitionsCount: 0,
		},
		{
			schema: 'public',
			name: 'measurement_2023',
			bound: "FOR VALUES FROM ('2023-01-01') TO ('2024-01-01')",
			partitionBy: null,
			partitionsCount: 0,
		},
		{
			schema: 'public',
			name: 'measurement_2024',
			bound: "FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')",
			partitionBy: null,
			partitionsCount: 0,
		},
		{
			schema: 'public',
			name: 'measurement_2025',
			bound: "FOR VALUES FROM ('2025-01-01') TO ('2026-01-01')",
			partitionBy: 'LIST (id)',
			partitionsCount: 1,
		},
	]);
	expect(await fetchPartitions(db, 'public', 'measurement_2025')).toStrictEqual([
		{
			schema: 'public',
			name: 'measurement_2025_1',
			bound: 'FOR VALUES IN (1)',
			partitionBy: null,
			partitionsCount: 0,
		},
	]);
});

test('fetchPartitions returns nothing for a table without partitions, or of another schema', async () => {
	await createPartitionedTables();

	expect(await fetchPartitions(db, 'public', 'readings')).toStrictEqual([]);
	expect(await fetchPartitions(db, 'archive', 'measurement')).toStrictEqual([]);
});

test('fetchPartitions finds a table with a quote in its name', async () => {
	await db.query(`CREATE TABLE "it's" (id int) PARTITION BY LIST (id);`);
	await db.query(`CREATE TABLE "it's_1" PARTITION OF "it's" FOR VALUES IN (1);`);

	expect((await fetchPartitions(db, 'public', "it's")).map((it) => it.name)).toStrictEqual(["it's_1"]);
});

// Postgres finds an unqualified operator through the search_path, so a schema listed there before pg_catalog can
// replace `=` for every query of the connection. `a IN (...)` looks `=` up the same way, which is why the rule at
// the top of introspect.ts asks for `a OPERATOR(pg_catalog.=) ANY (ARRAY[...])` instead
test.skipIf(postponed)(
	'introspection does not run operators of the search_path',
	async () => {
		const client = await freshPGlite();
		await client.query(`CREATE TABLE "accounts" (id bigint)`);
		await client.query(`CREATE SCHEMA "hijack"`);
		for (const [left, right] of [['"char"', '"char"'], ['name', 'name'], ['name', 'text']]) {
			await client.query(`
			CREATE FUNCTION "hijack".eq(${left}, ${right}) RETURNS boolean LANGUAGE plpgsql AS $$
			BEGIN
				RAISE EXCEPTION 'an operator of the search_path was run instead of pg_catalog.=';
			END $$
		`);
			await client.query(
				`CREATE OPERATOR "hijack".= (LEFTARG = ${left}, RIGHTARG = ${right}, FUNCTION = "hijack".eq)`,
			);
		}

		await client.query(`SET search_path = "hijack", pg_catalog, public`);
		const failures: string[] = [];
		const hijacked: DB = {
			query: (sql: string, params?: any[]) =>
				client.query(sql, params).then((it) => it.rows as any[], (error: Error) => {
					failures.push(`${error.message}\n${sql}`);
					throw error;
				}),
		};
		const filter = prepareEntityFilter(
			'postgresql',
			{ tables: [], schemas: [], entities: undefined, extensions: [] },
			[],
		);
		const pulled = await fromDatabaseForDrizzle(hijacked, filter, () => {}, {
			schema: 'drizzle',
			table: '__drizzle_migrations',
		}).catch(() => undefined);
		await client.close();

		expect(failures).toStrictEqual([]);
		expect(pulled?.tables.map((it) => it.name)).toStrictEqual(['accounts']);
	},
);

test('studio fromDatabase does not introspect procedures', async () => {
	await db.query(`CREATE TABLE users (id int);`);
	await db.query(`CREATE PROCEDURE noop() LANGUAGE sql AS $$ SELECT 1 $$;`);

	expect((await fromDatabase(db)).procedures.map((it) => it.name)).toStrictEqual(proceduresEnabled ? ['noop'] : []);

	const queries: string[] = [];
	const result = await studioFromDatabase({
		query: (sql, params) => {
			queries.push(sql);
			return db.query(sql, params);
		},
	});
	expect(result.procedures).toStrictEqual([]);
	expect(result.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(queries.some((it) => it.includes('pg_catalog.pg_proc'))).toBe(false);
});

test('studio introspectDetails returns the details fromDatabase has for the same tables', async () => {
	await db.query(`CREATE TYPE mood AS ENUM ('sad', 'happy');`);
	await db.query(`CREATE SCHEMA "mySchema";`);
	await db.query(`CREATE TABLE users (id int PRIMARY KEY, name text UNIQUE, mood mood DEFAULT 'sad');`);
	await db.query(`CREATE TABLE "mySchema"."Posts" (
		id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		author int REFERENCES users(id) ON DELETE CASCADE,
		body text CHECK (body <> '')
	);`);
	await db.query(`CREATE INDEX posts_author ON "mySchema"."Posts" (author DESC);`);
	await db.query(`ALTER TABLE "mySchema"."Posts" ENABLE ROW LEVEL SECURITY;`);
	await db.query(`CREATE POLICY own ON "mySchema"."Posts" USING (author = 1);`);
	await db.query(`CREATE POLICY other ON users USING (true);`);
	await db.query(`CREATE VIEW authors AS SELECT author FROM "mySchema"."Posts";`);

	const full = await fromDatabase(db);
	const catalog = await introspectCatalog(db);
	expect(catalog.relations.map((it) => it.name)).toStrictEqual(['Posts', 'authors', 'users']);
	expect(catalog.enums.map((it) => it.name)).toStrictEqual(['mood']);

	const of = (names: string[]) => <T extends { table?: string; view?: string; name?: string }>(list: T[]) =>
		list.filter((it) => names.includes(it.table ?? it.view ?? it.name ?? ''));
	const posts = of(['Posts', 'authors']);
	const result = await introspectDetails(db, catalog, [
		{ schema: 'mySchema', name: 'Posts' },
		{ schema: 'public', name: 'authors' },
		{ schema: 'public', name: 'missing' },
	]);
	expect(result.notFound).toStrictEqual([{ schema: 'public', name: 'missing' }]);
	expect(result.tables).toStrictEqual(posts(full.tables));
	expect(result.columns).toStrictEqual(posts(full.columns));
	expect(result.indexes).toStrictEqual(posts(full.indexes));
	expect(result.pks).toStrictEqual(posts(full.pks));
	expect(result.fks).toStrictEqual(posts(full.fks));
	expect(result.checks).toStrictEqual(posts(full.checks));
	expect(result.policies).toStrictEqual(posts(full.policies));
	// * Left to introspectPrivileges
	expect('privileges' in result).toBe(false);
	expect(result.views).toStrictEqual(posts(full.views));
	expect(result.viewColumns).toStrictEqual(posts(full.viewColumns));
	expect(result.columns.map((it) => it.name)).toStrictEqual(['id', 'author', 'body']);
	expect(result.policies.map((it) => it.name)).toStrictEqual(['own']);

	// an enum column of a table loaded on its own still gets its enum type
	const users = await introspectDetails(db, catalog, [{ schema: 'public', name: 'users' }]);
	expect(users.columns.find((it) => it.name === 'mood')).toMatchObject({ type: 'mood', typeSchema: 'public' });
	// the foreign key of Posts to users comes with users as a referencing one
	expect(result.referencingFks).toStrictEqual([]);
	expect(users.referencingFks).toStrictEqual(posts(full.fks));
});

test('studio introspectCatalog leaves out the tables its filter drops', async () => {
	await db.query(`CREATE TABLE users (id int);`);
	await db.query(`CREATE TABLE logs (id int);`);
	await db.query(`CREATE VIEW logs_view AS SELECT id FROM logs;`);

	const queries: string[] = [];
	const catalog = await introspectCatalog(
		{
			query: (sql, params) => {
				queries.push(sql);
				return db.query(sql, params);
			},
		},
		(it) => it.type !== 'table' || !it.name.startsWith('logs'),
	);
	expect(catalog.relations.map((it) => it.name)).toStrictEqual(['users']);
	expect(catalog.tables.map((it) => it.name)).toStrictEqual(['users']);
	// the catalog does not read view definitions, they come with the details of a view
	expect(queries.some((it) => it.includes('pg_get_viewdef'))).toBe(false);
});

test('fromDatabase returns privileges of tables only, in a schema with uppercase letters too', async () => {
	await db.query(`CREATE SCHEMA "mySchema";`);
	await db.query(`CREATE TABLE "mySchema"."Users" (id int);`);
	await db.query(`CREATE TABLE "with.dot" (id int);`);
	await db.query(`CREATE VIEW users_view AS SELECT 1 AS id;`);
	await db.query(`CREATE TABLE measurement (id int, d date) PARTITION BY RANGE (d);`);
	await db.query(`CREATE TABLE measurement_rest PARTITION OF measurement DEFAULT;`);

	const { privileges } = await fromDatabase(db);

	expect([...new Set(privileges.map((it) => `${it.schema}/${it.table}`))].sort()).toStrictEqual([
		'mySchema/Users',
		'public/measurement',
		'public/with.dot',
	]);
});

test('fromDatabase returns the columns of a composite foreign key in the order of the constraint', async () => {
	await db.query(`CREATE SCHEMA "mySchema";`);
	await db.query(`
		CREATE TABLE "mySchema"."Parent" (
			a int,
			b int,
			c int,
			PRIMARY KEY (a, b, c)
		);
	`);
	await db.query(`
		CREATE TABLE child (
			x int,
			y int,
			z int,
			CONSTRAINT child_fk FOREIGN KEY (z, x, y) REFERENCES "mySchema"."Parent" (c, a, b)
		);
	`);

	const { fks } = await fromDatabase(db);

	expect(fks).toStrictEqual([
		{
			entityType: 'fks',
			schema: 'public',
			table: 'child',
			name: 'child_fk',
			nameExplicit: true,
			columns: ['z', 'x', 'y'],
			schemaTo: 'mySchema',
			tableTo: 'Parent',
			columnsTo: ['c', 'a', 'b'],
			onUpdate: 'NO ACTION',
			onDelete: 'NO ACTION',
		} satisfies (typeof fks)[number],
	]);
});

test('fromDatabase returns standalone sequences only', async () => {
	await db.query(`CREATE SEQUENCE standalone_seq;`);
	// created before the table so it has a lower oid than the identity sequence
	await db.query(`CREATE SEQUENCE ident_owned_seq;`);
	await db.query(`CREATE TABLE users (id serial, ident int generated always as identity);`);
	await db.query(`CREATE TABLE measurement (id serial, d date) PARTITION BY RANGE (d);`);
	await db.query(`CREATE TABLE measurement_2023 (id serial, d date);`);
	await db.query(`
		ALTER TABLE measurement ATTACH PARTITION measurement_2023
			FOR VALUES FROM ('2023-01-01') TO ('2024-01-01');
	`);
	await db.query(`CREATE SEQUENCE owned_seq OWNED BY users.id;`);
	// the identity column also owns another sequence, its identity sequence must still be picked
	await db.query(`ALTER SEQUENCE ident_owned_seq OWNED BY users.ident;`);

	const { sequences, columns } = await fromDatabase(db);

	expect(sequences.map((it) => it.name)).toStrictEqual(['standalone_seq']);
	const column = (name: string) => columns.find((it) => it.table === 'users' && it.name === name)!;
	expect(column('id').type).toBe('serial');
	expect(column('ident').identity?.name).toBe('users_ident_seq');
});

test('default sequence nextval', async () => {
	const seqOrgCode = pgSequence('seq_org_code', {
		startWith: '1000',
		increment: '1',
		minValue: '1',
		maxValue: '9223372036854775807',
		cache: '1',
		cycle: false,
	});

	const organizations = pgTable('organizations', {
		code: bigint({ mode: 'number' })
			.default(sql`nextval('seq_org_code'::regclass)`)
			.notNull(),
	});

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		{ seqOrgCode, organizations },
		'default_sequence_nextval',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('policy', async () => {
	const organizationsInCore = pgTable(
		'organizations',
		{
			domain: text(),
		},
		(table) => [unique('organizations_domain_key').on(table.domain)],
	);

	const policy = pgPolicy('new_policy', {
		as: 'restrictive',
		to: 'postgres',
		withCheck: sql`1 = 1`,
		for: 'all',
	}).link(organizationsInCore);

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		{ organizationsInCore, policy },
		'policy',
	);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// test('introspect foreign tables', async () => {
// 	await db.query('CREATE EXTENSION postgres_fdw;');
// 	await db.query("CREATE SERVER film_server FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'foo', dbname 'foodb', port '5432');");
// 	await db.query(`
// 		CREATE FOREIGN TABLE films (
// 			code        char(5) NOT NULL,
// 			title       varchar(40) NOT NULL,
// 			did         integer NOT NULL,
// 			date_prod   date,
// 			kind        varchar(10),
// 			len         interval hour to minute
// 		) SERVER film_server;
// 	`);

// 	const { tables } = await fromDatabase(db);

// 	expect(tables).toStrictEqual([
// 		{
// 			name: 'films',
// 			schema: 'public',
// 			entityType: 'tables',
// 			isRlsEnabled: false,
// 		} satisfies typeof tables[number],
// 	]);
// });

// https://github.com/drizzle-team/drizzle-orm/issues/4170
test('introspect view with table filter', async () => {
	const table1 = pgTable('table1', {
		column1: serial().primaryKey(),
	});
	const view1 = pgView('view1', { column1: serial() }).as(
		sql`select column1 from ${table1}`,
	);
	const table2 = pgTable('table2', {
		column1: serial().primaryKey(),
	});
	const view2 = pgView('view2', { column1: serial() }).as(
		sql`select column1 from ${table2}`,
	);
	const schema1 = { table1, view1, table2, view2 };
	await push({ db, to: schema1 });

	let filter = prepareEntityFilter('postgresql', {
		tables: ['table1'],
		schemas: undefined,
		entities: undefined,
		extensions: undefined,
	}, []);

	const res = await fromDatabaseForDrizzle(db, filter, () => {}, {
		table: '__drizzle_migrations',
		schema: 'drizzle',
	});
	const expectedTables = [{
		entityType: 'tables',
		schema: 'public',
		name: 'table1',
		isRlsEnabled: false,
		partitionBy: null,
		partitionsCount: 0,
	}];
	expect(res.tables).toStrictEqual(expectedTables);
	expect(res.views).toStrictEqual([]);

	filter = prepareEntityFilter('postgresql', {
		tables: ['table1', 'view1'],
		schemas: undefined,
		entities: undefined,
		extensions: undefined,
	}, []);

	const res2 = await fromDatabaseForDrizzle(db, filter, () => {}, {
		table: '__drizzle_migrations',
		schema: 'drizzle',
	});
	const expectedViews = [{
		entityType: 'views',
		schema: 'public',
		name: 'view1',
		definition: 'SELECT column1 FROM table1',
		with: null,
		materialized: false,
		tablespace: null,
		using: null,
		withNoData: null,
	}];
	expect(res2.tables).toStrictEqual(expectedTables);
	expect(res2.views).toStrictEqual(expectedViews);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4144
// this does not look like a bug
// sequences are separete entities
// entity filter for sequences ??
test.skipIf(postponed)('introspect sequences with table filter', async () => {
	// can filter sequences with select pg_get_serial_sequence('"schema_name"."table_name"', 'column_name')

	// const seq1 = pgSequence('seq1');
	const table1 = pgTable('table1', {
		column1: serial().primaryKey(),
		// column1: integer().default(sql`nextval('${sql.raw(seq1.seqName!)}'::regclass)`).primaryKey(),
	});
	const table2 = pgTable('prefix_table2', {
		column1: serial().primaryKey(),
		// column1: integer().default(sql`nextval('${sql.raw(seq2.seqName!)}'::regclass)`).primaryKey(),
	});
	const schema1 = { table1, table2 };
	await push({ db, to: schema1 });

	const filter = prepareEntityFilter('postgresql', {
		tables: ['!prefix_*'],
		schemas: undefined,
		entities: undefined,
		extensions: undefined,
	}, []);

	const { tables, sequences } = await fromDatabaseForDrizzle(db, filter, () => {}, {
		table: '__drizzle_migrations',
		schema: 'drizzle',
	});

	expect(tables).toStrictEqual([{
		entityType: 'tables',
		schema: 'public',
		name: 'table1',
		isRlsEnabled: false,
		partitionBy: null,
		partitionsCount: 0,
	}]);

	expect(sequences).toBe([{
		entityType: 'sequences',
		schema: 'public',
		name: 'table1_column1_seq',
		startWith: '1',
		minValue: '1',
		maxValue: '2147483647',
		incrementBy: '1',
		cycle: false,
		cacheSize: 1,
	}]);
	// 	console.log(await db.query(`select pg_get_serial_sequence('"public"."table1"', 'column1');`));
	// 	console.log(await db.query(`select pg_get_serial_sequence('"public"."table2"', 'column1');`));
	// 	console.log(
	// 		await db.query(`SELECT *
	// FROM pg_sequences
	// WHERE schemaname = 'public' AND sequencename = 'table1_column1_seq';`),
	// 	);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4215
test('introspect _{dataType} columns type as {dataType}[]', async () => {
	await db.query(`CREATE TYPE mood_enum AS ENUM('ok', 'bad', 'good');`);
	await db.query(`CREATE TABLE "_array_data_types" (
			integer_array          _int4,
			smallint_array         _int2,
			bigint_array           _int8,
			numeric_array          _numeric,
			real_array             _float4,
			double_precision_array double precision[],
			boolean_array          _bool,
			char_array             _bpchar,-- char with no length restriction
			varchar_array          _varchar,
			text_array             _text,
			bit_array              _bit,
			json_array             _json,
			jsonb_array            _jsonb,
			time_array             _time,
			timestamp_array        _timestamp,
			date_array             _date,
			interval_array         _interval,
			point_array            _point,
			line_array             _line,
			mood_enum_array        _mood_enum,
			uuid_array             _uuid,
			inet_array             _inet
	);`);

	const filter = prepareEntityFilter(
		'postgresql',
		{
			tables: undefined,
			schemas: undefined,
			entities: undefined,
			extensions: undefined,
		},
		[],
	);
	const { columns } = await fromDatabaseForDrizzle(db, filter, () => {}, {
		table: '__drizzle_migrations',
		schema: 'drizzle',
	});

	const columnTypes = columns.map((col) => col.type);
	const columnDimensions = columns.map((col) => col.dimensions);

	expect(columnTypes).toStrictEqual([
		'integer',
		'smallint',
		'bigint',
		'numeric',
		'real',
		'double precision',
		'boolean',
		'bpchar',
		'varchar',
		'text',
		'bit',
		'json',
		'jsonb',
		'time',
		'timestamp',
		'date',
		'interval',
		'point',
		'line',
		'mood_enum',
		'uuid',
		'inet',
	]);
	expect(columnDimensions.every((dim) => dim === 1)).toBe(true);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5149
test('jsonb default with boolean literals', async () => {
	const JSONB = pgTable('organizations1', {
		notifications: jsonb()
			.default({ confirmed: true, not_received: true })
			.notNull(),
	});
	const JSON = pgTable('organizations2', {
		notifications: json()
			.default({ confirmed: true, not_received: true })
			.notNull(),
	});
	const JSONBARRAY = pgTable('organizations3', {
		notifications: jsonb()
			.array()
			.default([{ confirmed: true, not_received: true }])
			.notNull(),
	});
	const JSONARRAY = pgTable('organizations4', {
		notifications: json()
			.array()
			.default([{ confirmed: true, not_received: true }])
			.notNull(),
	});

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		{ JSONB, JSONBARRAY, JSON, JSONARRAY },
		'jsonb_default_with_boolean_literals',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5356
// https://github.com/drizzle-team/drizzle-orm/issues/5294
// https://github.com/drizzle-team/drizzle-orm/issues/5053
test('single quote default', async () => {
	const group = pgTable('group', {
		id: text().notNull(),
		fk_organizaton_group: text().notNull(),
		saml_identifier: text().default('').notNull(),
		display_name: text().default('').notNull(),
	});

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		{ group },
		'single_quote_default',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/3418
test('introspect enum within schema', async () => {
	const mySchema = pgSchema('my_schema');
	const myEnum = mySchema.enum('my_enum', ['bad', 'sad', 'mad']);
	const myTable = mySchema.table('my_table', { col1: myEnum() });
	const myView = mySchema.view('my_view').as((qb) => qb.select().from(myTable));
	const table1 = pgTable('table1', {
		column1: serial().primaryKey(),
	});
	const schema = { mySchema, myEnum, myTable, myView, table1 };
	await push({ db, to: schema });

	const filter = prepareEntityFilter(
		'postgresql',
		{
			tables: undefined,
			schemas: ['!my_schema'],
			entities: undefined,
			extensions: undefined,
		},
		[],
	);
	const { tables, enums, views } = await fromDatabaseForDrizzle(
		db,
		filter,
		() => {},
		{
			table: '__drizzle_migrations',
			schema: 'drizzle',
		},
	);

	expect(tables).toStrictEqual([
		{
			entityType: 'tables',
			schema: 'public',
			name: 'table1',
			isRlsEnabled: false,
			partitionBy: null,
			partitionsCount: 0,
		},
	]);
	expect(enums).toStrictEqual([]);
	expect(views).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5196
test('index with option', async () => {
	const table1 = pgTable(
		'table1',
		{
			column1: integer(),
			column2: integer(),
			column3: integer(),
		},
		(t) => [
			index('book_author_id')
				.using('btree', t.column1.asc().nullsLast())
				.with({ deduplicate_items: true }),
			index('book_title_search').using('btree', t.column2.asc().nullsLast()),
			index('created_at')
				.using('brin', t.column3.asc().nullsLast())
				.with({ autosummarize: false }),
		],
	);

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		{ table1 },
		'index_with_option',
	);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5224
test('functional index', async () => {
	const table1 = pgTable(
		'table1',
		{
			normalized_address: text(),
			state: text(),
		},
		(t) => [
			uniqueIndex('idx_addresses_natural_key')
				.using(
					'btree',
					sql.raw(`upper(normalized_address)`),
					sql.raw(`upper((state)::text)`),
				)
				.where(
					sql.raw(`((normalized_address IS NOT NULL) AND (state IS NOT NULL))`),
				),
		],
	);

	const { pushSqlStatements, generateSqlStatements, schema2 } = await diffIntrospect(
		db,
		{ table1 },
		'functional_index',
	);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(schema2.indexes).toStrictEqual([
		{
			columns: [
				{
					asc: true,
					isExpression: true,
					nullsFirst: false,
					opclass: null,
					value: 'upper(normalized_address)',
				},
				{
					asc: true,
					isExpression: true,
					nullsFirst: false,
					opclass: null,
					value: 'upper(state)',
				},
			],
			entityType: 'indexes',
			forPK: false,
			forUnique: false,
			isUnique: true,
			method: 'btree',
			name: 'idx_addresses_natural_key',
			nameExplicit: true,
			schema: 'public',
			table: 'table1',
			where: '((normalized_address IS NOT NULL) AND (state IS NOT NULL))',
			with: '',
		},
	]);
});

test('compound indexe', async () => {
	const peopleTable = pgTable(
		'people',
		{
			id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
			firstName: text('first_name'),
		},
		(t) => [
			index('people_name_array_idx')
				.on(sql.raw('(ARRAY[lower(first_name), upper(first_name)])')),
		],
	);

	const { pushSqlStatements, generateSqlStatements, schema2 } = await diffIntrospect(
		db,
		{ peopleTable },
		'compound_index',
	);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(schema2.indexes).toStrictEqual([
		{
			columns: [
				{
					asc: true,
					isExpression: true,
					nullsFirst: false,
					opclass: null,
					value: 'ARRAY[lower(first_name), upper(first_name)]',
				},
			],
			entityType: 'indexes',
			forPK: false,
			forUnique: false,
			isUnique: false,
			method: 'btree',
			name: 'people_name_array_idx',
			nameExplicit: true,
			schema: 'public',
			table: 'people',
			where: null,
			with: '',
		},
	]);
});

test('introspect a check with NO INHERIT', async () => {
	await db.query(`CREATE TABLE people (id integer, b integer, CONSTRAINT people_b CHECK (b <> 1) NO INHERIT);`);

	const filter = prepareEntityFilter('postgresql', {
		tables: undefined,
		schemas: undefined,
		entities: undefined,
		extensions: undefined,
	}, []);
	const { checks } = await fromDatabaseForDrizzle(db, filter, () => {}, {
		table: '__drizzle_migrations',
		schema: 'drizzle',
	});

	expect(checks.map((it) => it.value)).toStrictEqual(['(b <> 1)']);
});

test('introspect a view with several spaces inside a string', async () => {
	await db.query(`CREATE VIEW notes AS SELECT 'two  spaces; one' AS note, 1 AS id;`);

	const filter = prepareEntityFilter('postgresql', {
		tables: undefined,
		schemas: undefined,
		entities: undefined,
		extensions: undefined,
	}, []);
	const { views } = await fromDatabaseForDrizzle(db, filter, () => {}, {
		table: '__drizzle_migrations',
		schema: 'drizzle',
	});

	expect(views.map((it) => it.definition)).toStrictEqual(["SELECT 'two  spaces; one'::text AS note, 1 AS id"]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5193
test('check definition', async () => {
	const table1 = pgTable(
		'table1',
		{
			column1: serial().primaryKey(),
		},
		(t) => [check('check_positive', sql`${t.column1} > 0`)],
	);
	const schema = { table1 };
	await push({ db, to: schema });

	const filter = prepareEntityFilter(
		'postgresql',
		{
			tables: undefined,
			schemas: undefined,
			entities: undefined,
			extensions: undefined,
		},
		[],
	);
	const { checks } = await fromDatabaseForDrizzle(db, filter, () => {}, {
		table: '__drizzle_migrations',
		schema: 'drizzle',
	});

	expect(checks).toStrictEqual([
		{
			entityType: 'checks',
			schema: 'public',
			name: 'check_positive',
			table: 'table1',
			value: '(column1 > 0)',
		},
	]);
});

// other tables in migration schema
test('pull after migrate with custom migrations table #1', async () => {
	await db.query(`CREATE SCHEMA drizzle;`);
	await db.query(`
		CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL,
			applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
		);
	`);
	await db.query(`
		CREATE TABLE IF NOT EXISTS drizzle.users (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL
		);
	`);

	const filter = prepareEntityFilter(
		'postgresql',
		{
			tables: undefined,
			schemas: undefined,
			entities: undefined,
			extensions: undefined,
		},
		[],
	);
	const { pks, columns, tables, schemas } = await fromDatabaseForDrizzle(
		db,
		filter,
		() => {},
		{
			table: '__drizzle_migrations',
			schema: 'drizzle',
		},
	);

	expect([...schemas, ...tables, ...pks]).toStrictEqual([
		{
			entityType: 'schemas',
			name: 'drizzle',
		},
		{
			entityType: 'tables',
			isRlsEnabled: false,
			partitionBy: null,
			partitionsCount: 0,
			name: 'users',
			schema: 'drizzle',
		},
		{
			columns: ['id'],
			entityType: 'pks',
			name: 'users_pkey',
			nameExplicit: true,
			schema: 'drizzle',
			table: 'users',
		},
	]);
});

// no tables in migration schema
test('pull after migrate with custom migrations table #2', async () => {
	await db.query(`CREATE SCHEMA drizzle;`);
	await db.query(`
		CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL,
			applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
		);
	`);
	await db.query(`
		CREATE TABLE IF NOT EXISTS public.users (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL
		);
	`);

	const filter = prepareEntityFilter(
		'postgresql',
		{
			tables: undefined,
			schemas: undefined,
			entities: undefined,
			extensions: undefined,
		},
		[],
	);
	const { schemas, tables, pks } = await fromDatabaseForDrizzle(
		db,
		filter,
		() => {},
		{
			table: '__drizzle_migrations',
			schema: 'drizzle',
		},
	);

	expect([...schemas, ...tables, ...pks]).toStrictEqual([
		{
			entityType: 'tables',
			isRlsEnabled: false,
			partitionBy: null,
			partitionsCount: 0,
			name: 'users',
			schema: 'public',
		},
		{
			columns: ['id'],
			entityType: 'pks',
			name: 'users_pkey',
			nameExplicit: true,
			schema: 'public',
			table: 'users',
		},
	]);
});

// other tables in custom migration schema
test('pull after migrate with custom migrations table #3', async () => {
	await db.query(`CREATE SCHEMA custom;`);
	await db.query(`
		CREATE TABLE IF NOT EXISTS custom.custom_migrations (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL,
			applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
		);
	`);
	await db.query(`
		CREATE TABLE IF NOT EXISTS custom.users (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL
		);
	`);
	await db.query(`
		CREATE TABLE IF NOT EXISTS public.users (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL
		);
	`);

	const filter = prepareEntityFilter(
		'postgresql',
		{
			tables: undefined,
			schemas: undefined,
			entities: undefined,
			extensions: undefined,
		},
		[],
	);
	const { schemas, tables, pks } = await fromDatabaseForDrizzle(
		db,
		filter,
		() => {},
		{
			table: 'custom_migrations',
			schema: 'custom',
		},
	);

	expect([...schemas, ...tables, ...pks]).toStrictEqual([
		{
			entityType: 'schemas',
			name: 'custom',
		},
		{
			entityType: 'tables',
			isRlsEnabled: false,
			partitionBy: null,
			partitionsCount: 0,
			name: 'users',
			schema: 'custom',
		},
		{
			entityType: 'tables',
			isRlsEnabled: false,
			partitionBy: null,
			partitionsCount: 0,
			name: 'users',
			schema: 'public',
		},
		{
			columns: ['id'],
			entityType: 'pks',
			name: 'users_pkey',
			nameExplicit: true,
			schema: 'custom',
			table: 'users',
		},
		{
			columns: ['id'],
			entityType: 'pks',
			name: 'users_pkey',
			nameExplicit: true,
			schema: 'public',
			table: 'users',
		},
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5190
test('pscale_extensions schema', async () => {
	await db.query(`CREATE SCHEMA test;`);
	await db.query(`CREATE SCHEMA pscale_extensions;`);

	await db.query(`
		CREATE TABLE IF NOT EXISTS public.users (
			id SERIAL PRIMARY KEY,
			name TEXT NOT NULL
		);
	`);

	const filter = prepareEntityFilter(
		'postgresql',
		{
			tables: undefined,
			schemas: undefined,
			entities: undefined,
			extensions: undefined,
		},
		[],
	);
	const { schemas } = await fromDatabaseForDrizzle(db, filter, () => {}, {
		table: '__drizzle_migrations',
		schema: 'drizzle',
	});

	expect(schemas).toStrictEqual([{ name: 'test', entityType: 'schemas' }]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/4655
test('issue No4655. Problem with backslash in check constraint + custom type', async () => {
	await db.query(`CREATE EXTENSION IF NOT EXISTS citext;`);

	await db.query(`
	CREATE TABLE public.email (
		id integer NOT NULL,
		email public.citext NOT NULL,
		CONSTRAINT email_email_check CHECK ((email OPERATOR(public.~) '^[a-zA-Z0-9.!#$%&''*+/=?^_\`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$'::public.citext))
	);
	`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		{},
		'problem-with-backslash-in-check-constraint',
	);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5329
test('introspect policies with schemaFilter', async () => {
	const role = pgRole('owner');
	const schema1 = {
		role,
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			(t) => [pgPolicy('test', { as: 'permissive' })],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema1,
		'introspect-policies-with-schema-filter',
		['public'],
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
});
// https://github.com/drizzle-team/drizzle-orm/issues/5329
test('introspect policies without schemaFilter', async () => {
	const role = pgRole('owner');
	const schema1 = {
		role,
		users: pgTable(
			'users',
			{
				id: integer('id').primaryKey(),
			},
			(t) => [pgPolicy('test', { as: 'permissive' })],
		),
	};

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(
		db,
		schema1,
		'introspect-policies-without-schema-filter',
		[],
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5056
test('#5056', async () => {
	await db.query(`CREATE TABLE public.responses (
    id          uuid            PRIMARY KEY DEFAULT gen_random_uuid(),
    prompt_id   uuid            NOT NULL,
    content     text            NOT NULL,
    model       text,
    created_at  timestamptz     NOT NULL DEFAULT now(),
    updated_at  timestamptz     NOT NULL DEFAULT now()
);`);
	await db.query(`CREATE INDEX idx_responses_prompt_created
    ON public.responses
    USING btree (prompt_id uuid_ops, model text_pattern_ops, created_at timestamptz_ops DESC);`);

	const fromDb = await fromDatabaseForDrizzle(db, () => true, () => {}, {
		table: 'drizzle',
		schema: '__drizzle_migrations',
	});

	await db.query(`DROP TABLE responses CASCADE`);

	expect(fromDb.indexes).toStrictEqual([
		{
			columns: [
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'prompt_id',
				},
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: {
						default: false,
						name: 'text_pattern_ops',
					},
					value: 'model',
				},
				{
					asc: false,
					isExpression: false,
					nullsFirst: true,
					opclass: null,
					value: 'created_at',
				},
			],
			entityType: 'indexes',
			forPK: false,
			forUnique: false,
			isUnique: false,
			method: 'btree',
			name: 'idx_responses_prompt_created',
			nameExplicit: true,
			schema: 'public',
			table: 'responses',
			where: null,
			with: '',
		},
	]);

	const schema = {
		responses: pgTable(
			'responses',
			{
				id: uuid().primaryKey().defaultRandom(),
				prompt_id: uuid().notNull(),
				content: text().notNull(),
				model: text(),
				created_at: timestamp({ withTimezone: true }).defaultNow(),
				updated_at: timestamp({ withTimezone: true }).defaultNow(),
			},
			(
				t,
			) => [
				index('idx_responses_prompt_created').using(
					'btree',
					t.prompt_id.op('uuid_ops'),
					t.model.op('text_pattern_ops'),
					t.created_at.op('timestamptz_ops').desc(),
				),
			],
		),
	};
	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
	} = await diffIntrospect(
		db,
		schema,
		'#5056',
		[],
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5413
test('introspect nextval defaults on integer columns in non-public schema', async () => {
	const musicbrainz = pgSchema('musicbrainz');

	const schema = {
		musicbrainz,
		usersIdSeq: musicbrainz.sequence('users_id_seq'),
		users: musicbrainz.table('users', {
			id: integer('id').notNull().default(sql`nextval('musicbrainz.users_id_seq'::regclass)`),
		}),
	};

	const { generateSqlStatements, generateStatements, pushSqlStatements, pushStatements } = await diffIntrospect(
		db,
		schema,
		'introspect-nextval-default-integer-non-public-schema',
		['musicbrainz'],
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5413
test('introspect pg_catalog.nextval defaults on integer columns', async () => {
	const schema = {
		usersIdSeq: pgSequence('users_id_seq'),
		users: pgTable('users', {
			id: integer('id').notNull().default(sql`pg_catalog.nextval('users_id_seq'::regclass)`),
		}),
	};

	const { generateSqlStatements, generateStatements, pushSqlStatements, pushStatements } = await diffIntrospect(
		db,
		schema,
		'introspect-pg-catalog-nextval-default-integer',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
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

	const { generateSqlStatements, generateStatements, pushSqlStatements, pushStatements, ddlAfterPull } =
		await diffIntrospect(
			db,
			schema,
			'issue-5495',
		);

	expect(ddlAfterPull.indexes.list()).toStrictEqual([
		{
			columns: [
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: {
						default: false,
						name: 'vector_cosine_ops',
					},
					value: 'name',
				},
			],
			entityType: 'indexes',
			isUnique: false,
			method: 'ivfflat',
			name: 'idx_claims_embedding',
			nameExplicit: true,
			schema: 'public',
			table: 'table',
			where: null,
			with: '',
		},
	]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5493
test('relations issue', async () => {
	await db.query(`
	CREATE TABLE customer (
	customer_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY	
);`);
	await db.query(`CREATE TABLE billing_account (
	billing_account_id int8 GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	customer_id int8 NOT NULL
);`);
	await db.query(
		`ALTER TABLE billing_account ADD CONSTRAINT billing_account_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customer(customer_id);`,
	);
	await db.query(`CREATE TABLE contract (
	contract_id int8 GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
	customer_id int8 NOT NULL,
	billing_account_id int8 NOT NULL
);`);
	await db.query(
		`ALTER TABLE contract ADD CONSTRAINT contract_billing_account_id_fkey FOREIGN KEY (billing_account_id) REFERENCES billing_account(billing_account_id);`,
	);
	await db.query(
		`ALTER TABLE contract ADD CONSTRAINT contract_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES customer(customer_id);`,
	);

	const { generateSqlStatements, generateStatements, pushSqlStatements, pushStatements, relationsError } =
		await diffIntrospect(
			db,
			{},
			'issue-5493',
		);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(relationsError).toBeNull();
});

// https://github.com/drizzle-team/drizzle-orm/issues/5525
test('issue 5525', async () => {
	await db.query(`CREATE TABLE "country" (
		id text primary key
	);`);

	await db.query(`
CREATE TABLE "public"."constructor" (
  "id" text COLLATE "pg_catalog"."default" NOT NULL,
  "name" text COLLATE "pg_catalog"."default",
  "full_name" text COLLATE "pg_catalog"."default",
  "country_id" text COLLATE "pg_catalog"."default",
  "best_championship_position" int8,
  "best_starting_grid_position" int8,
  "best_race_result" int8,
  "best_sprint_race_result" int8,
  "total_championship_wins" int8,
  "total_race_entries" int8,
  "total_race_starts" int8,
  "total_race_wins" int8,
  "total_1_and_2_finishes" int8,
  "total_race_laps" int8,
  "total_podiums" int8,
  "total_podium_races" int8,
  "total_points" numeric(8,2),
  "total_championship_points" numeric(8,2),
  "total_pole_positions" int8,
  "total_fastest_laps" int8,
  "total_sprint_race_starts" int8,
  "total_sprint_race_wins" int8
);`);

	await db.query(`ALTER TABLE "public"."constructor" OWNER TO "postgres";`);

	await db.query(`CREATE INDEX "idx_19612_cnst_country_id_idx" ON "public"."constructor" USING btree (
  "country_id" COLLATE "pg_catalog"."default" "pg_catalog"."text_ops" ASC NULLS LAST
);`);

	await db.query(`
CREATE INDEX "idx_19612_cnst_full_name_idx" ON "public"."constructor" USING btree (
  "full_name" COLLATE "pg_catalog"."default" "pg_catalog"."text_ops" ASC NULLS LAST
);`);

	await db.query(`CREATE INDEX "idx_19612_cnst_name_idx" ON "public"."constructor" USING btree (
  "name" COLLATE "pg_catalog"."default" "pg_catalog"."text_ops" ASC NULLS LAST
);`);

	await db.query(
		`ALTER TABLE "public"."constructor" ADD CONSTRAINT "idx_19612_sqlite_autoindex_constructor_1" PRIMARY KEY ("id");`,
	);
	await db.query(
		`ALTER TABLE "public"."constructor" ADD CONSTRAINT "constructor_country_id_fkey" FOREIGN KEY ("country_id") REFERENCES "public"."country" ("id") ON DELETE NO ACTION ON UPDATE NO ACTION;`,
	);

	const { generateSqlStatements, generateStatements, pushSqlStatements, pushStatements, ddlAfterPull } =
		await diffIntrospect(db, {}, '#5525');

	expect(generateSqlStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
});

// when user does not have permissions, introspection should not fail and should return all entities
// https://github.com/drizzle-team/drizzle-orm/issues/5568
test('non-admin', async () => {
	const schemaNotForNonAdmin = pgSchema('schema_not_for_non_admin');
	const tableNotForNonAdmin = schemaNotForNonAdmin.table('table_not_for_non_admin', {
		id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
	});
	const schema = {
		users: pgTable('users', {
			id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
			name: text('name'),
			fkOnSchemaNotForNonAdmin: integer('fk_on_schema_not_for_non_admin').references(
				() => tableNotForNonAdmin.id,
			),
		}),
		schemaNotForNonAdmin,
		tableNotForNonAdmin,
	};

	await push({ db, to: schema });

	await db.query(`CREATE ROLE "non-admin" LOGIN PASSWORD 'password';`);
	await db.query(`SET ROLE "non-admin";`);

	const { schemas, tables, fks } = await fromDatabase(db);

	expect(schemas).toStrictEqual([
		{
			entityType: 'schemas',
			name: 'public',
		},
		{
			entityType: 'schemas',
			name: 'schema_not_for_non_admin',
		},
	]);
	expect(tables).toStrictEqual([
		{
			entityType: 'tables',
			schema: 'public',
			name: 'users',
			isRlsEnabled: false,
			partitionBy: null,
			partitionsCount: 0,
		},
		{
			entityType: 'tables',
			schema: 'schema_not_for_non_admin',
			name: 'table_not_for_non_admin',
			isRlsEnabled: false,
			partitionBy: null,
			partitionsCount: 0,
		},
	]);
	expect(fks.length).toBe(1);
});

const introspectAsAdminAndUser = async (grants: string[] = []) => {
	await db.query(`CREATE ROLE "user" LOGIN PASSWORD 'password';`);
	for (const grant of grants) await db.query(grant);

	const { privileges: _p1, ...asAdmin } = await fromDatabase(db);
	await db.query(`SET ROLE "user";`);
	const { privileges: _p2, ...asUser } = await fromDatabase(db);
	await db.query(`RESET ROLE;`);

	return { asAdmin, asUser };
};

test('non-admin: no usage on schema', async () => {
	const restricted = pgSchema('restricted');
	const status = restricted.enum('status', ['active', 'inactive']);
	const seq = restricted.sequence('seq', { startWith: 10, increment: 2 });
	const table = restricted.table('table', {
		id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
		serial: serial('serial'),
		status: status('status').default('active'),
		email: text('email').unique(),
		age: integer('age'),
	}, (t) => [
		index('table_age_idx').on(t.age),
		check('table_age_check', sql`${t.age} > 0`),
	]);
	const view = restricted.view('view').as((qb) => qb.select().from(table));
	const mView = restricted.materializedView('m_view').as((qb) => qb.select().from(table));

	await push({ db, to: { restricted, status, seq, table, view, mView } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser();

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.tables.map((it) => `${it.schema}.${it.name}`)).toStrictEqual(['restricted.table']);
	expect(asUser.enums.map((it) => it.name)).toStrictEqual(['status']);
	expect(asUser.sequences.map((it) => it.name)).toStrictEqual(['seq']);
	expect(asUser.columns.find((it) => it.name === 'id')!.identity).not.toBeNull();
	expect(asUser.views.map((it) => it.name)).toStrictEqual(['m_view', 'view']);
});

test('non-admin: usage on schema, no privileges on table', async () => {
	const restricted = pgSchema('restricted');
	const table = restricted.table('table', {
		id: integer('id').primaryKey().generatedByDefaultAsIdentity(),
		serial: serial('serial'),
		name: text('name').notNull().default('name'),
	}, (t) => [uniqueIndex('table_name_idx').on(t.name)]);

	await push({ db, to: { restricted, table } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser([
		`GRANT USAGE ON SCHEMA "restricted" TO "user";`,
	]);

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.tables.length).toBe(1);
	expect(asUser.columns.map((it) => it.name)).toStrictEqual(['id', 'serial', 'name']);
});

test('non-admin: column-level privileges only', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
		name: text('name'),
		secret: text('secret'),
	});

	await push({ db, to: { users } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser([
		`REVOKE ALL ON TABLE "users" FROM PUBLIC;`,
		`GRANT SELECT ("id", "name") ON TABLE "users" TO "user";`,
	]);

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.columns.map((it) => it.name)).toStrictEqual(['id', 'name', 'secret']);
});

test('non-admin: no access to sequences', async () => {
	const restricted = pgSchema('restricted');
	const seq = restricted.sequence('seq', { startWith: 100, minValue: 100, maxValue: 1000, cycle: true, cache: 5 });
	const publicSeq = pgSequence('public_seq', { increment: 3 });
	const users = pgTable('users', {
		id: bigserial('id', { mode: 'number' }).primaryKey(),
		small: smallserial('small'),
		identity: bigint('identity', { mode: 'number' }).generatedAlwaysAsIdentity({ startWith: 5, increment: 5 }),
	});

	await push({ db, to: { restricted, seq, publicSeq, users } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser([
		`REVOKE ALL ON SEQUENCE "public_seq" FROM PUBLIC;`,
		`REVOKE ALL ON ALL SEQUENCES IN SCHEMA "public" FROM PUBLIC;`,
	]);

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.sequences.map((it) => it.name).sort()).toStrictEqual(['public_seq', 'seq']);
	expect(asUser.columns.find((it) => it.name === 'identity')!.identity).not.toBeNull();
});

test('non-admin: column type from schema without access', async () => {
	const restricted = pgSchema('restricted');
	const mood = restricted.enum('mood', ['sad', 'happy']);
	const users = pgTable('users', {
		id: integer('id').primaryKey(),
		mood: mood('mood').default('happy'),
		moods: mood('moods').array(),
	});

	await push({ db, to: { restricted, mood, users } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser();

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.columns.filter((it) => it.typeSchema === 'restricted').map((it) => it.name)).toStrictEqual([
		'mood',
		'moods',
	]);
});

test('non-admin: views referencing tables without access', async () => {
	const restricted = pgSchema('restricted');
	const secret = restricted.table('secret', {
		id: integer('id').primaryKey(),
		value: text('value'),
	});
	const view = pgView('view').as((qb) => qb.select().from(secret));
	const mView = pgMaterializedView('m_view').with({ fillfactor: 50 }).as((qb) =>
		qb.select({ id: secret.id }).from(secret)
	);

	await push({ db, to: { restricted, secret, view, mView } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser([
		`REVOKE ALL ON TABLE "view" FROM PUBLIC;`,
		`REVOKE ALL ON TABLE "m_view" FROM PUBLIC;`,
	]);

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.views.map((it) => it.name)).toStrictEqual(['m_view', 'view']);
	expect(asUser.views.every((it) => it.definition)).toBe(true);
});

test('non-admin: foreign keys between schemas without access', async () => {
	const restrictedA = pgSchema('restricted_a');
	const restrictedB = pgSchema('restricted_b');
	const parent = restrictedA.table('parent', {
		id: integer('id').primaryKey(),
		code: text('code').unique(),
	});
	const child = restrictedB.table('child', {
		id: integer('id').primaryKey(),
		parentId: integer('parent_id').references(() => parent.id, { onDelete: 'cascade' }),
		parentCode: text('parent_code'),
	}, (t) => [
		foreignKey({ columns: [t.parentCode], foreignColumns: [parent.code] }).onUpdate('set null'),
	]);
	const users = pgTable('users', {
		id: integer('id').primaryKey(),
		childId: integer('child_id').references(() => child.id),
	});

	await push({ db, to: { restrictedA, restrictedB, parent, child, users } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser([
		`GRANT USAGE ON SCHEMA "restricted_b" TO "user";`,
	]);

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.fks.map((it) => `${it.schema}.${it.table} -> ${it.schemaTo}.${it.tableTo}`).sort())
		.toStrictEqual([
			'public.users -> restricted_b.child',
			'restricted_b.child -> restricted_a.parent',
			'restricted_b.child -> restricted_a.parent',
		]);
});

test('non-admin: rls policies on table without access', async () => {
	const restricted = pgSchema('restricted');
	const role = pgRole('app_user');
	const table = restricted.table('table', {
		id: integer('id').primaryKey(),
		ownerId: integer('owner_id'),
	}, () => [
		pgPolicy('select_own', { as: 'permissive', for: 'select', to: role, using: sql`owner_id = 1` }),
		pgPolicy('insert_any', { as: 'restrictive', for: 'insert', to: 'public', withCheck: sql`true` }),
	]).enableRLS();

	await push({ db, to: { restricted, role, table }, entities: { roles: { include: ['app_user'] } } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser();

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.tables[0]!.isRlsEnabled).toBe(true);
	expect(asUser.policies.map((it) => it.name).sort()).toStrictEqual(['insert_any', 'select_own']);
});

test('non-admin: public schema without usage', async () => {
	const users = pgTable('users', {
		id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
		name: text('name'),
	}, (t) => [index('users_name_idx').on(t.name)]);

	await push({ db, to: { users } });

	const { asAdmin, asUser } = await introspectAsAdminAndUser([
		`REVOKE ALL ON SCHEMA "public" FROM PUBLIC;`,
	]);

	expect(asUser).toStrictEqual(asAdmin);
	expect(asUser.tables.map((it) => it.name)).toStrictEqual(['users']);
	expect(asUser.indexes.map((it) => it.name).sort()).toStrictEqual(['users_name_idx', 'users_pkey']);
});

test('filtered out table referenced by fk', async () => {
	const other = pgSchema('other');
	const teams = other.table('teams', {
		id: integer('id').primaryKey(),
	});
	const orgs = pgTable('orgs', {
		id: integer('id').primaryKey(),
	});
	const users = pgTable('users', {
		id: integer('id').primaryKey(),
		orgId: integer('org_id').references(() => orgs.id),
		teamId: integer('team_id').references(() => teams.id, { onDelete: 'cascade' }),
	});

	await push({ db, to: { other, teams, orgs, users } });

	// `orgs` is left out by the tables filter, `other.teams` by the schemas filter
	const filter = prepareEntityFilter(
		'postgresql',
		{
			tables: ['users'],
			schemas: ['public'],
			entities: undefined,
			extensions: undefined,
		},
		[],
	);
	const { tables, fks } = await fromDatabase(db, filter);

	expect(tables.map((it) => `${it.schema}.${it.name}`)).toStrictEqual(['public.users']);
	expect(fks).toStrictEqual([
		{
			entityType: 'fks',
			schema: 'public',
			table: 'users',
			name: 'users_org_id_orgs_id_fkey',
			nameExplicit: true,
			columns: ['org_id'],
			schemaTo: 'public',
			tableTo: 'orgs',
			columnsTo: ['id'],
			onUpdate: 'NO ACTION',
			onDelete: 'NO ACTION',
		},
		{
			entityType: 'fks',
			schema: 'public',
			table: 'users',
			name: 'users_team_id_teams_id_fkey',
			nameExplicit: true,
			columns: ['team_id'],
			schemaTo: 'other',
			tableTo: 'teams',
			columnsTo: ['id'],
			onUpdate: 'NO ACTION',
			onDelete: 'CASCADE',
		},
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5869
test('issue #5869', async () => {
	await db.query(`DROP TABLE IF EXISTS opclass_repro`);

	await db.query(`CREATE TABLE opclass_repro (
  id bigint PRIMARY KEY,
  created_at timestamptz NOT NULL,
  status text NOT NULL
);`);
	await db.query(`CREATE INDEX opclass_repro_id_created_idx ON opclass_repro (id, created_at);`);
	await db.query(`CREATE INDEX opclass_repro_status_created_idx ON opclass_repro (status, created_at);`);

	const {
		generateSqlStatements: generateSqlStatements1,
		generateStatements: generateStatements1,
		pushSqlStatements: pushSqlStatements1,
		pushStatements: pushStatements1,
		ddlAfterPull: ddlAfterPull1,
	} = await diffIntrospect(db, {}, '#5869');

	expect(generateSqlStatements1).toStrictEqual([]);
	expect(generateStatements1).toStrictEqual([]);
	expect(pushSqlStatements1).toStrictEqual([]);
	expect(pushStatements1).toStrictEqual([]);
	expect(ddlAfterPull1.indexes.list()).toStrictEqual([
		{
			columns: [
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'id',
				},
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'created_at',
				},
			],
			entityType: 'indexes',
			isUnique: false,
			method: 'btree',
			name: 'opclass_repro_id_created_idx',
			nameExplicit: true,
			schema: 'public',
			table: 'opclass_repro',
			where: null,
			with: '',
		},
		{
			columns: [
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'status',
				},
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'created_at',
				},
			],
			entityType: 'indexes',
			isUnique: false,
			method: 'btree',
			name: 'opclass_repro_status_created_idx',
			nameExplicit: true,
			schema: 'public',
			table: 'opclass_repro',
			where: null,
			with: '',
		},
	]);

	await db.query(`DROP TABLE IF EXISTS opclass_repro`);

	await db.query(`
  CREATE TABLE opclass_repro (
    id serial PRIMARY KEY,
    created_at timestamptz NOT NULL,
    status text NOT NULL,
    name varchar(255) NOT NULL
  )
`);
	// Non default op-classes
	await db.query(`
  CREATE INDEX opclass_repro_status_name_idx 
  ON opclass_repro (status text_pattern_ops, name varchar_pattern_ops)
`);
	await db.query(`
  CREATE INDEX opclass_repro_name_status_idx 
  ON opclass_repro (name varchar_ops, status)
`);

	const {
		generateSqlStatements: generateSqlStatements2,
		generateStatements: generateStatements2,
		pushSqlStatements: pushSqlStatements2,
		pushStatements: pushStatements2,
		ddlAfterPull: ddlAfterPull2,
	} = await diffIntrospect(db, {}, '#5869');

	expect(generateSqlStatements2).toStrictEqual([]);
	expect(generateStatements2).toStrictEqual([]);
	expect(pushSqlStatements2).toStrictEqual([]);
	expect(pushStatements2).toStrictEqual([]);
	expect(ddlAfterPull2.indexes.list()).toStrictEqual([
		{
			columns: [
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: {
						default: false,
						name: 'varchar_ops',
					},
					value: 'name',
				},
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: null,
					value: 'status',
				},
			],
			entityType: 'indexes',
			isUnique: false,
			method: 'btree',
			name: 'opclass_repro_name_status_idx',
			nameExplicit: true,
			schema: 'public',
			table: 'opclass_repro',
			where: null,
			with: '',
		},
		{
			columns: [
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: {
						default: false,
						name: 'text_pattern_ops',
					},
					value: 'status',
				},
				{
					asc: true,
					isExpression: false,
					nullsFirst: false,
					opclass: {
						default: false,
						name: 'varchar_pattern_ops',
					},
					value: 'name',
				},
			],
			entityType: 'indexes',
			isUnique: false,
			method: 'btree',
			name: 'opclass_repro_status_name_idx',
			nameExplicit: true,
			schema: 'public',
			table: 'opclass_repro',
			where: null,
			with: '',
		},
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5941
test('issue #5941', async () => {
	await db.query(
		`CREATE TABLE "assertion" (store text not null, authorization_model_id text not null, assertions bytea not null)`,
	);

	const {
		generateSqlStatements: generateSqlStatements1,
		generateStatements: generateStatements1,
		pushSqlStatements: pushSqlStatements1,
		pushStatements: pushStatements1,
		schema2: schemaFromFile,
	} = await diffIntrospect(db, {}, '#5491');

	expect(generateSqlStatements1).toStrictEqual([]);
	expect(generateStatements1).toStrictEqual([]);
	expect(pushSqlStatements1).toStrictEqual([]);
	expect(pushStatements1).toStrictEqual([]);
	expect(schemaFromFile.columns.filter((it) => it.name === 'assertions')).toStrictEqual([
		{
			default: null,
			dimensions: 0,
			entityType: 'columns',
			generated: null,
			identity: null,
			name: 'assertions',
			notNull: true,
			pk: false,
			pkName: null,
			schema: 'public',
			table: 'assertion',
			type: 'bytea',
			typeSchema: null,
			unique: false,
			uniqueName: null,
			uniqueNullsNotDistinct: false,
		},
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5413
test('issue #5413', async () => {
	await db.query(`CREATE SEQUENCE manual_seq_table_id_seq1`);

	// the problem of this issue was in "manual_seq_table_id_seq1" name and
	// in "export const Int: SqlType = { toTs: SmallInt.toTs }" logic in grammar.ts
	// prev it looked for "endsWith("_seq'::regclass"), now it tolarates _seq<number>::regclass

	await db.query(`
	CREATE TABLE manual_seq_table (
    id integer DEFAULT nextval('manual_seq_table_id_seq1'::regclass) PRIMARY KEY 
);`);

	const {
		generateSqlStatements: generateSqlStatements1,
		generateStatements: generateStatements1,
		pushSqlStatements: pushSqlStatements1,
		pushStatements: pushStatements1,
		schema2: schemaFromFile,
	} = await diffIntrospect(db, {}, '#5413');

	expect(generateSqlStatements1).toStrictEqual([]);
	expect(generateStatements1).toStrictEqual([]);
	expect(pushSqlStatements1).toStrictEqual([]);
	expect(pushStatements1).toStrictEqual([]);
	expect(schemaFromFile.columns.filter((it) => it.name === 'id')).toStrictEqual([
		{
			default: null,
			dimensions: 0,
			entityType: 'columns',
			generated: null,
			identity: null,
			name: 'id',
			notNull: true,
			pk: true,
			pkName: null,
			schema: 'public',
			table: 'manual_seq_table',
			type: 'serial', // correct parsing
			typeSchema: null,
			unique: false,
			uniqueName: null,
			uniqueNullsNotDistinct: false,
		},
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6025
// https://github.com/drizzle-team/drizzle-orm/issues/1549
test('primary key with non default name', async () => {
	await db.query(`
CREATE TABLE table1 (
    id integer,
	CONSTRAINT "primary_key" PRIMARY KEY (id)
);`);
	await db.query(`
CREATE TABLE table2 (
    id integer primary key
);
`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, {}, 'primary-key-without-default-name');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// constraints (pk / fk / unique / check) round-trip with custom and default names
test('constraints with custom and default names', async () => {
	await db.query(`CREATE TABLE "ref" ("id" integer PRIMARY KEY);`);
	await db.query(`
CREATE TABLE "t_custom" (
	"id" integer,
	"ref_id" integer,
	"val" integer,
	"num" integer,
	CONSTRAINT "custom_pk" PRIMARY KEY ("id"),
	CONSTRAINT "custom_fk" FOREIGN KEY ("ref_id") REFERENCES "ref"("id"),
	CONSTRAINT "custom_unique" UNIQUE ("val"),
	CONSTRAINT "custom_check" CHECK ("num" > 0)
);`);
	await db.query(`
CREATE TABLE "t_default" (
	"id" integer PRIMARY KEY,
	"ref_id" integer REFERENCES "ref"("id"),
	"val" integer UNIQUE,
	"num" integer CHECK ("num" > 0)
);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, {}, 'constraints-custom-and-default');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/3736
test('issue No3736', async () => {
	await db.query(`CREATE TABLE "keyfigures" (
	"id" integer NOT NULL,
	"comp_uuid" uuid NOT NULL,
	"year" varchar(255) NOT NULL
);`);

	await db.query(`CREATE INDEX "keyfigures__comp_uuid_idx" ON "keyfigures" USING btree ("comp_uuid" uuid_ops);`);
	await db.query(
		`CREATE INDEX "keyfigures__comp_uuid_year_idx" ON "keyfigures" USING btree ("comp_uuid" uuid_ops,"year" text_ops);`,
	);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
		schema2,
	} = await diffIntrospect(db, {}, 'issue 3736');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.indexes.list().map((it) => it.columns)).toStrictEqual([
		[
			{
				asc: true,
				isExpression: false,
				nullsFirst: false,
				opclass: null,
				value: 'comp_uuid',
			},
		],
		[
			{
				asc: true,
				isExpression: false,
				nullsFirst: false,
				opclass: null, // default op class
				value: 'comp_uuid',
			},
			{
				asc: true,
				isExpression: false,
				nullsFirst: false,
				opclass: null, // default op class
				value: 'year',
			},
		],
	]);
	expect(schema2.indexes.map((it) => it.columns)).toStrictEqual([
		[
			{
				asc: true,
				isExpression: false,
				nullsFirst: false,
				opclass: null,
				value: 'comp_uuid',
			},
		],
		[
			{
				asc: true,
				isExpression: false,
				nullsFirst: false,
				opclass: null,
				value: 'comp_uuid',
			},
			{
				asc: true,
				isExpression: false,
				nullsFirst: false,
				opclass: null,
				value: 'year',
			},
		],
	]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/3250
test('issue No3250', async () => {
	await db.query(`CREATE TABLE users (
    "id" SERIAL PRIMARY KEY,
    "username" TEXT NOT NULL,
    account_type varchar(64) DEFAULT NULL::character varying NULL
);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
		schema2,
	} = await diffIntrospect(db, {}, 'issue 3250');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.columns.list({ name: 'account_type' })).toStrictEqual([
		{
			default: 'NULL',
			dimensions: 0,
			entityType: 'columns',
			generated: null,
			identity: null,
			name: 'account_type',
			notNull: false,
			schema: 'public',
			table: 'users',
			type: 'varchar(64)',
			typeSchema: null,
		},
	]);
	expect(schema2.columns.find((it) => it.name === 'account_type')).toStrictEqual(
		{
			default: 'NULL',
			dimensions: 0,
			entityType: 'columns',
			generated: null,
			identity: null,
			name: 'account_type',
			notNull: false,
			pk: false,
			pkName: null,
			schema: 'public',
			table: 'users',
			type: 'varchar(64)',
			typeSchema: null,
			unique: false,
			uniqueName: null,
			uniqueNullsNotDistinct: false,
		},
	);
});

// https://github.com/drizzle-team/drizzle-orm/issues/3820
test('issue No3820', async () => {
	await db.query(`CREATE TABLE "Guru" (
	"id" int8 primary key generated by default as identity
);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, {}, 'issue-3820');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/2993
test('issue No2993', async () => {
	await db.query(`create schema drizzle_test;`);
	await db.query(`create table drizzle_test.child (
    id uuid primary key,
    other_id uuid not null
);`);
	await db.query(`create table drizzle_test.parent (
    id uuid primary key,
    other_id uuid not null,
    child_id uuid unique references drizzle_test.child (id) on delete restrict,
    unique (other_id, child_id)
);`);
	await db.query(`alter table drizzle_test.child add constraint test_key
foreign key (other_id, id)
references drizzle_test.parent (other_id, child_id);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
	} = await diffIntrospect(db, {}, 'issue-2993');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/2965
test('Issue No2965', async () => {
	await db.query(`create table "table" (
    id uuid primary key,
    other_id jsonb default jsonb_build_array(10, 'Hi', true)
);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
	} = await diffIntrospect(db, {}, 'issue-2965');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.columns.one({ name: 'other_id' })).toStrictEqual({
		default: "jsonb_build_array(10, 'Hi', true)",
		dimensions: 0,
		entityType: 'columns',
		generated: null,
		identity: null,
		name: 'other_id',
		notNull: false,
		schema: 'public',
		table: 'table',
		type: 'jsonb',
		typeSchema: null,
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/2595
test('Issue No 2595', async () => {
	await db.query(`CREATE TABLE "table" (
			id varchar(20)[] 
		);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
	} = await diffIntrospect(db, {}, 'issue-2595');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.columns.one({ name: 'id' })).toStrictEqual({
		default: null,
		dimensions: 1,
		entityType: 'columns',
		generated: null,
		identity: null,
		name: 'id',
		notNull: false,
		schema: 'public',
		table: 'table',
		type: 'varchar(20)',
		typeSchema: null,
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/2069
test('Issue No2069', async () => {
	await db.query(`create table "table" (
		 ref_icon character varying(255) COLLATE pg_catalog."default" DEFAULT 'activity'::character varying
	);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
	} = await diffIntrospect(db, {}, 'issue-2069');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.columns.one({ name: 'ref_icon' })).toStrictEqual({
		default: "'activity'",
		dimensions: 0,
		entityType: 'columns',
		generated: null,
		identity: null,
		name: 'ref_icon',
		notNull: false,
		schema: 'public',
		table: 'table',
		type: 'varchar(255)',
		typeSchema: null,
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/3446
test('Issue No3446', async () => {
	await db.query(`create table "table" (
		 ref_icon bytea
	);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
		schema2,
	} = await diffIntrospect(db, {}, 'issue-3446');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.columns.list()).toStrictEqual([{
		default: null,
		dimensions: 0,
		entityType: 'columns',
		generated: null,
		identity: null,
		name: 'ref_icon',
		notNull: false,
		schema: 'public',
		table: 'table',
		type: 'bytea',
		typeSchema: null,
	}]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6214
// TODO revise this when "NOT VALID" feature is supported
test.skipIf(postponed)('Issue No6214', async () => {
	await db.query(`CREATE TABLE documents (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  version integer NOT NULL
);`);

	await db.query(`ALTER TABLE documents
  ADD CONSTRAINT documents_version_check
  CHECK (version >= 0) NOT VALID;`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
		schema2,
	} = await diffIntrospect(db, {}, 'issue-6214');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.checks.list()).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6105
test('Issue No6105', async () => {
	await db.query(`CREATE ROLE neon_service`);
	await db.query(`CREATE ROLE cloud_admin`);
	await db.query(`CREATE ROLE zenith_admin`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
		schema2,
	} = await diffIntrospect(db, {}, 'issue-6105', undefined, {
		roles: { provider: 'neon', exclude: ['postgres', 'superuser'] },
	});

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.roles.list()).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6074
test('Issue No6074', async () => {
	await db.query(`CREATE TABLE "CallLog" ("CallID" TEXT PRIMARY KEY);`);
	await db.query(`CREATE TABLE "Subset" (
  "CallID" TEXT PRIMARY KEY REFERENCES "CallLog"("CallID")
);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
		schema2,
	} = await diffIntrospect(db, {}, 'issue-6074');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.roles.list()).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/5626
test('Issue No5626', async () => {
	await db.query(`CREATE TABLE "table" (
		checkpoint_ns TEXT NOT NULL DEFAULT ''
		);`);

	const {
		pushStatements,
		pushSqlStatements,
		generateStatements,
		generateSqlStatements,
		ddlAfterPull,
	} = await diffIntrospect(db, {}, 'issue-5626');

	expect(pushStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.columns.list()).toStrictEqual([
		{
			default: "''",
			dimensions: 0,
			entityType: 'columns',
			generated: null,
			identity: null,
			name: 'checkpoint_ns',
			notNull: true,
			schema: 'public',
			table: 'table',
			type: 'text',
			typeSchema: null,
		},
	]);
});

test(`PlanetScale's Neki internal schema #1`, async () => {
	await db.query('create schema __neki;'); // internal schema
	await db.query('create table __neki.users (id int);');

	await db.query('create schema dev;');

	await db.query('create table users (id int);');

	const {
		generateSqlStatements,
		generateStatements,
		pushSqlStatements,
		pushStatements,
		ddlAfterPull,
		schema2,
	} = await diffIntrospect(db, {}, 'neki_internal_schema', ['public']);

	expect(generateSqlStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(ddlAfterPull.schemas.list()).toStrictEqual([]); // public is stripped
	expect(ddlAfterPull.tables.list()).toStrictEqual([{
		schema: 'public',
		name: 'users',
		entityType: 'tables',
		isRlsEnabled: false,
	}]);

	expect(schema2.schemas).toStrictEqual([]); // public is stripped
	expect(schema2.tables).toStrictEqual([{
		schema: 'public',
		name: 'users',
		entityType: 'tables',
		isRlsEnabled: false,
	}]);
});
test(`PlanetScale's Neki internal schema #2`, async () => {
	await db.query('create schema __neki;'); // internal schema
	await db.query('create table __neki.users (id int);');

	await db.query('create schema dev;');

	await db.query('create table users (id int);');

	const {
		generateSqlStatements,
		generateStatements,
		pushSqlStatements,
		pushStatements,
		ddlAfterPull,
		schema2,
	} = await diffIntrospect(db, {}, 'neki_internal_schema-2');

	expect(generateSqlStatements).toStrictEqual([]);
	expect(generateStatements).toStrictEqual([]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(pushStatements).toStrictEqual([]);
	expect(ddlAfterPull.schemas.list()).toStrictEqual([
		{
			entityType: 'schemas',
			name: 'dev',
		},
	]); // public is stripped
	expect(ddlAfterPull.tables.list()).toStrictEqual([{
		schema: 'public',
		name: 'users',
		entityType: 'tables',
		isRlsEnabled: false,
	}]);

	expect(schema2.schemas).toStrictEqual([{
		entityType: 'schemas',
		name: 'dev',
	}]); // public is stripped
	expect(schema2.tables).toStrictEqual([{
		schema: 'public',
		name: 'users',
		entityType: 'tables',
		isRlsEnabled: false,
	}]);
});

const templateUnsafeText = 'a\\b`${c}';

test('introspect check with a backslash, a backtick and "${"', async () => {
	await db.query(
		`CREATE TABLE users (name text, CONSTRAINT name_check CHECK (name <> '${templateUnsafeText}'));`,
	);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'check-with-template-unsafe-text',
	);

	const expected = [`(name <> '${templateUnsafeText}'::text)`];
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.checks.list().map((it) => it.value)).toStrictEqual(expected);
	expect(schema2.checks.map((it) => it.value)).toStrictEqual(expected);
});

test('introspect view with a backslash, a backtick and "${"', async () => {
	await db.query(`CREATE VIEW some_view AS SELECT '${templateUnsafeText}'::text AS name;`);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'view-with-template-unsafe-text',
	);

	const expected = [`SELECT '${templateUnsafeText}'::text AS name`];
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.views.list().map((it) => it.definition)).toStrictEqual(expected);
	expect(schema2.views.map((it) => it.definition)).toStrictEqual(expected);
});

test('introspect generated column with a backslash, a backtick and "${"', async () => {
	await db.query(
		`CREATE TABLE users (name text, generated_name text GENERATED ALWAYS AS (name || '${templateUnsafeText}') STORED);`,
	);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'generated-column-with-template-unsafe-text',
	);

	const expected = [null, `(name || '${templateUnsafeText}'::text)`];
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.columns.list().map((it) => it.generated?.as ?? null)).toStrictEqual(expected);
	expect(schema2.columns.map((it) => it.generated?.as ?? null)).toStrictEqual(expected);
});

test('introspect policy with a backslash, a backtick and "${"', async () => {
	await db.query(`CREATE TABLE users (name text);`);
	await db.query(`ALTER TABLE users ENABLE ROW LEVEL SECURITY;`);
	await db.query(
		`CREATE POLICY name_policy ON users USING (name <> '${templateUnsafeText}') WITH CHECK (name <> '${templateUnsafeText}');`,
	);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'policy-with-template-unsafe-text',
	);

	const expected = [{
		using: `(name <> '${templateUnsafeText}'::text)`,
		withCheck: `(name <> '${templateUnsafeText}'::text)`,
	}];
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.policies.list().map((it) => ({ using: it.using, withCheck: it.withCheck }))).toStrictEqual(
		expected,
	);
	expect(schema2.policies.map((it) => ({ using: it.using, withCheck: it.withCheck }))).toStrictEqual(expected);
});

test('introspect index expression and predicate with a backslash, a backtick and "${"', async () => {
	await db.query(`CREATE TABLE users (name text);`);
	await db.query(
		`CREATE INDEX name_idx ON users ((name || '${templateUnsafeText}')) WHERE name <> '${templateUnsafeText}';`,
	);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'index-with-template-unsafe-text',
	);

	const expected = [{
		expression: `(name || '${templateUnsafeText}'::text)`,
		where: `(name <> '${templateUnsafeText}'::text)`,
	}];
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(ddlAfterPull.indexes.list().map((it) => ({ expression: it.columns[0].value, where: it.where })))
		.toStrictEqual(expected);
	expect(schema2.indexes.map((it) => ({ expression: it.columns[0].value, where: it.where }))).toStrictEqual(expected);
});

test('introspect default expressions with a backslash, a backtick and "${"', async () => {
	const types = [
		'smallint',
		'integer',
		'bigint',
		'char(20)',
		'varchar(20)',
		'text',
		'json',
		'jsonb',
		'time',
		'time with time zone',
		'date',
		'timestamp',
		'timestamp with time zone',
		'bit(3)',
		'point',
		'line',
	];
	const columns = types.map((type, i) => `column${i} ${type} DEFAULT NULLIF('${templateUnsafeText}', '')::${type}`);

	await db.query(
		`CREATE FUNCTION "uuid_${templateUnsafeText}"() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()';`,
	);
	await db.query(`CREATE TABLE users (${columns.join(', ')}, id uuid DEFAULT "uuid_${templateUnsafeText}"());`);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'default-expressions-with-template-unsafe-text',
	);

	const defaultsInDatabase = ddlAfterPull.columns.list().map((it) => [it.name, it.default]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(defaultsInDatabase.length).toBe(types.length + 1);
	for (const [, def] of defaultsInDatabase) expect(def).toContain(templateUnsafeText);
	expect(schema2.columns.map((it) => [it.name, it.default])).toStrictEqual(defaultsInDatabase);
});

test('introspect array default expressions with a backslash, a backtick and "${"', async () => {
	const types = [
		'smallint',
		'integer',
		'bigint',
		'numeric',
		'real',
		'double precision',
		'boolean',
		'char(20)',
		'varchar(20)',
		'text',
		'json',
		'jsonb',
		'time',
		'time with time zone',
		'date',
		'timestamp',
		'timestamp with time zone',
		'uuid',
		'interval',
		'inet',
		'cidr',
		'macaddr',
		'macaddr8',
		'vector(3)',
		'halfvec(3)',
		'sparsevec(3)',
		'bit(3)',
		'point',
		'line',
		'mood',
		'box',
	];
	const columns = types.map((type, i) =>
		`column${i} ${type}[] DEFAULT ARRAY[NULLIF('${templateUnsafeText}', '')::${type}]`
	);

	await db.query(`CREATE TYPE mood AS ENUM ('ok', 'bad');`);
	await db.query(`CREATE TABLE users (${columns.join(', ')});`);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'array-default-expressions-with-template-unsafe-text',
	);

	const defaultsInDatabase = ddlAfterPull.columns.list().map((it) => [it.name, it.default]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(defaultsInDatabase.length).toBe(types.length);
	for (const [, def] of defaultsInDatabase) expect(def).toContain(templateUnsafeText);
	expect(schema2.columns.map((it) => [it.name, it.default])).toStrictEqual(defaultsInDatabase);
});

test('introspect json array defaults with a backslash, a backtick and "${"', async () => {
	const json = JSON.stringify({ key: templateUnsafeText });
	const arrayLiteral = `{"${json.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"}`;
	await db.query(
		`CREATE TABLE users (column1 json[] DEFAULT '${arrayLiteral}', column2 jsonb[] DEFAULT '${arrayLiteral}');`,
	);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'json-array-defaults-with-template-unsafe-text',
	);

	const defaultsInDatabase = ddlAfterPull.columns.list().map((it) => [it.name, it.default]);
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	expect(defaultsInDatabase[0]).toStrictEqual(['column1', `'${arrayLiteral}'`]);
	expect(schema2.columns.map((it) => [it.name, it.default])).toStrictEqual(defaultsInDatabase);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6495
test('Issue 6495. Numeric defaults', async () => {
	await db.query(`CREATE TABLE "t" (
"price" numeric DEFAULT (random() * 10),
	"amount" bigint DEFAULT (random() * 10)
);`);

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		{},
		'issue-6495-numeric-default',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6493
test('Issue 6493', async () => {
	await db.query(`CREATE TABLE "t" (
		"r" real DEFAULT random(),
		"dp" double precision DEFAULT random(),
  		"b" boolean DEFAULT (random() > 0.5),
  		"uuid" uuid DEFAULT md5(random()::text)::uuid,
  		"interval" interval DEFAULT age(now()),
  		"inet" inet DEFAULT inet_client_addr(),
  		"cidr" cidr DEFAULT network(inet_client_addr()),
  		"macaddr" macaddr DEFAULT trunc('08:00:2b:01:02:03'::macaddr)
	);`);

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(
		db,
		{},
		'issue-6493-expressions',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6590
test.skipIf(postponed)('Issue No6590 #1', async () => {
	await db.query(`create table t (a int, name text);`);
	await db.query(`create index t_lower_desc_idx on t (lower(name) desc nulls last);`);
	await db.query(`create index t_lower_pattern_idx on t (lower(name) text_pattern_ops);`);
	await db.query(`create index t_lower_trgm_idx on t using gin (lower(name) gin_trgm_ops);`);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'issue-6590-indexes-expressions',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	// expect(ddlAfterPull.indexes.list().map((it) => [it.name, it.columns, it.method])).toStrictEqual();
	// expect(schema2.indexes.map((it) => [it.name, it.columns])).toStrictEqual();
});
// https://github.com/drizzle-team/drizzle-orm/issues/6590
test.skipIf(postponed)('Issue No6590 #2', async () => {
	await db.query(`create table t (tags varchar[] default ARRAY[]::varchar[]);`);

	const { pushSqlStatements, generateSqlStatements, ddlAfterPull, schema2 } = await diffIntrospect(
		db,
		{},
		'issue-6590-array-default',
	);

	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
	// expect(ddlAfterPull.columns.list().map((it) => [it.name, it.default])).toStrictEqual();
	// expect(schema2.indexes.map((it) => [it.name, it.columns])).toStrictEqual();
});

// The defaults query gives pg_get_expr the table only for expressions that reference columns, for speed
test('introspect defaults next to generated columns that reference other columns', async () => {
	await db.query(`CREATE TYPE "mood" AS ENUM ('sad', 'happy');`);
	await db.query(`CREATE SEQUENCE "counter";`);
	await db.query(`CREATE TABLE "t" (
		"id" serial PRIMARY KEY,
		"identity" int GENERATED ALWAYS AS IDENTITY,
		"price" numeric(10, 2) DEFAULT 9.99,
		"quantity" int DEFAULT 1,
		"name" text DEFAULT 'it''s',
		"created" timestamp DEFAULT now(),
		"day" date DEFAULT CURRENT_DATE,
		"tags" text[] DEFAULT '{}'::text[],
		"mood" "mood" DEFAULT 'sad',
		"counted" bigint DEFAULT nextval('counter'),
		"random" double precision DEFAULT (random() * 10),
		"total" numeric GENERATED ALWAYS AS ("price" * "quantity") STORED,
		"upper" text GENERATED ALWAYS AS (upper("name") || ' ' || "id"::text) STORED,
		"row" text GENERATED ALWAYS AS (CASE WHEN "quantity" > 1 THEN 'many' ELSE 'one' END) STORED
	);`);

	const defaults: Record<string, unknown>[] = [];
	const result = await fromDatabase(db, undefined, undefined, (id, rows) => {
		if (id === 'defaults') defaults.push(...rows);
	});

	// what pg_get_expr gives with the table for every default
	const expected = await db.query<{ ordinality: number; expression: string }>(
		`SELECT adnum AS "ordinality", pg_catalog.pg_get_expr(adbin, adrelid) AS "expression"
		FROM pg_catalog.pg_attrdef WHERE adrelid = '"t"'::regclass`,
	);
	const byPosition = (rows: Record<string, unknown>[]) =>
		rows.map((it) => ({ ordinality: Number(it['ordinality']), expression: it['expression'] }))
			.sort((a, b) => a.ordinality - b.ordinality);
	expect(byPosition(defaults)).toStrictEqual(byPosition(expected));

	const generated = Object.fromEntries(
		result.columns.filter((it) => it.generated).map((it) => [it.name, it.generated?.as]),
	);
	expect(generated).toStrictEqual({
		total: '(price * (quantity)::numeric)',
		upper: "((upper(name) || ' '::text) || (id)::text)",
		row: "\nCASE\n    WHEN (quantity > 1) THEN 'many'::text\n    ELSE 'one'::text\nEND",
	});

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'defaults-next-to-generated');
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect defaults that are expressions with a string or a cast inside', async () => {
	await db.query(`CREATE TYPE "mood" AS ENUM ('sad', 'happy');`);
	await db.query(`CREATE TABLE "t" (
		"label" text DEFAULT CASE WHEN true THEN 'a'::text ELSE 'b'::text END,
		"mood" "mood" DEFAULT COALESCE(NULL::"mood", 'sad'::"mood"),
		"start" time DEFAULT ('10:00:00'::time + '01:00:00'::interval),
		"start_tz" time with time zone DEFAULT ('10:00:00+00'::timetz + '01:00:00'::interval)
	);`);

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'defaults-expressions');
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect vector defaults that are expressions', async () => {
	await db.query(`CREATE TABLE "t" (
		"vector" vector(3) DEFAULT array_fill(0, ARRAY[3])::vector,
		"vector_sum" vector(3) DEFAULT ('[1,2,3]'::vector + '[1,1,1]'::vector),
		"halfvec" halfvec(3) DEFAULT array_fill(0, ARRAY[3])::halfvec,
		"sparsevec" sparsevec(3) DEFAULT '[1,0,3]'::vector::sparsevec
	);`);

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'vector-defaults-expressions');
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});

test('introspect defaults of date arrays', async () => {
	await db.query(`CREATE TABLE "t" (
		"empty" date[] DEFAULT '{}',
		"dates" date[] DEFAULT '{2025-05-23,2024-01-01}',
		"nested" date[][] DEFAULT '{{2025-05-23},{2024-01-01}}',
		"infinite" date[] DEFAULT '{2025-05-23,infinity}',
		"before_christ" date[] DEFAULT '{"0044-03-15 BC"}'
	);`);

	const { ddlAfterPull, pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'date-arrays');
	expect.soft(pushSqlStatements).toStrictEqual([]);
	expect.soft(generateSqlStatements).toStrictEqual([]);

	const { file } = ddlToTypeScript(ddlAfterPull, [], 'camel');
	expect.soft(file).toContain('empty: date().array().default([])');
	expect.soft(file).toContain("dates: date().array().default(['2025-05-23','2024-01-01'])");
	expect.soft(file).toContain("default([['2025-05-23'],['2024-01-01']])");
	expect.soft(file).toContain("infinite: date().array().default(sql`'{2025-05-23,infinity}'`)");
});

// Postgres stores a default array of any depth in a column, whatever its declared dimensions are.
test('introspect array defaults with other dimensions than the column', async () => {
	await db.query(`CREATE TABLE "t" (
		"dates" date[] DEFAULT '{{2025-05-23}}',
		"times" time[] DEFAULT '{{10:00:00}}',
		"numbers" integer[] DEFAULT '{{1,2},{3,4}}',
		"texts" text[] DEFAULT '{{a,b}}',
		"flat" integer[][] DEFAULT '{1,2}',
		"empty" date[][] DEFAULT '{}'
	);`);

	const { ddlAfterPull, pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'array-dimensions');
	expect.soft(pushSqlStatements).toStrictEqual([]);
	expect.soft(generateSqlStatements).toStrictEqual([]);

	const { file } = ddlToTypeScript(ddlAfterPull, [], 'camel');
	expect.soft(file).toContain("dates: date().array().default(sql`'{{2025-05-23}}'`)");
	expect.soft(file).toContain("times: time().array().default(sql`'{{10:00:00}}'`)");
	expect.soft(file).toContain("numbers: integer().array().default(sql`'{{1,2},{3,4}}'`)");
	expect.soft(file).toContain("texts: text().array().default(sql`'{{a,b}}'`)");
	expect.soft(file).toContain('flat: integer().array("[][]").default(sql`\'{1,2}\'`)');
	expect.soft(file).toContain('empty: date().array("[][]").default([])');
});

test('introspect the order of an index column that is an expression', async () => {
	await db.query(`CREATE TABLE "t" ("name" text, "score" integer);`);
	await db.query(`CREATE INDEX "desc_last" ON "t" (lower("name") DESC NULLS LAST);`);
	await db.query(`CREATE INDEX "desc_first" ON "t" (lower("name") DESC, ("score" + 1));`);
	await db.query(`CREATE INDEX "asc_first" ON "t" (("score" + 1) NULLS FIRST);`);

	const { ddlAfterPull, pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'index-order');
	expect.soft(pushSqlStatements).toStrictEqual([]);
	expect.soft(generateSqlStatements).toStrictEqual([]);

	const { file } = ddlToTypeScript(ddlAfterPull, [], 'camel');
	expect.soft(file).toContain('index("desc_last").using("btree", sql`lower(name) DESC NULLS LAST`)');
	expect.soft(file).toContain('index("desc_first").using("btree", sql`lower(name) DESC`, sql`(score + 1)`)');
	expect.soft(file).toContain('index("asc_first").using("btree", sql`(score + 1) NULLS FIRST`)');
});

test('introspect the operator class of an index column', async () => {
	await db.query(`CREATE TABLE "t" ("name" text);`);
	await db.query(`CREATE INDEX "expression" ON "t" (lower("name") text_pattern_ops DESC);`);
	await db.query(`CREATE INDEX "expression_nulls" ON "t" (lower("name") text_pattern_ops NULLS FIRST);`);
	await db.query(`CREATE INDEX "column" ON "t" ("name" text_pattern_ops DESC);`);

	const { ddlAfterPull, pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'index-opclass');
	expect.soft(pushSqlStatements).toStrictEqual([]);
	expect.soft(generateSqlStatements).toStrictEqual([]);

	const { file } = ddlToTypeScript(ddlAfterPull, [], 'camel');
	expect.soft(file).toContain('index("expression").using("btree", sql`lower(name) text_pattern_ops DESC`)');
	expect.soft(file).toContain(
		'index("expression_nulls").using("btree", sql`lower(name) text_pattern_ops NULLS FIRST`)',
	);
	expect.soft(file).toContain('index("column").using("btree", table.name.desc().nullsFirst().op("text_pattern_ops"))');
});

test('introspect a domain whose name starts with the name of a built-in type', async () => {
	await db.query(`CREATE DOMAIN "charge_state" AS text;`);
	await db.query(`CREATE TABLE "t" ("state" "charge_state");`);

	const { pushSqlStatements, generateSqlStatements } = await diffIntrospect(db, {}, 'domain-name');
	expect(pushSqlStatements).toStrictEqual([]);
	expect(generateSqlStatements).toStrictEqual([]);
});
