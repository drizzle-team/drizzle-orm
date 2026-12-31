import { readFileSync } from 'fs';
import { fromEntities } from 'src/dialects/postgres/ddl';
import { upToV8 } from 'src/dialects/postgres/versions';
import { serializePg } from 'src/legacy/postgres-v7/serializer';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { diff, diffSnapshotV7, drizzleToDDL, prepareTestDatabase, push, TestDatabase } from './mocks';
import * as s01 from './snapshots/schema01';
import * as s01new from './snapshots/schema01new';
import * as s02 from './snapshots/schema02';
import * as s02new from './snapshots/schema02new';
import * as s03 from './snapshots/schema03';
import * as s03new from './snapshots/schema03new';
import * as s06 from './snapshots/schema06';
import * as s06new from './snapshots/schema06new';
import * as s07 from './snapshots/schema07';
import * as s07new from './snapshots/schema07new';
import * as s08 from './snapshots/schema08';
import * as s08new from './snapshots/schema08new';
import * as s09 from './snapshots/schema09';
import * as s09new from './snapshots/schema09new';
import * as s10 from './snapshots/schema10';
import * as s10new from './snapshots/schema10new';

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

test('s01', async (t) => {
	const res = await diffSnapshotV7(db, s01new, s01);
	expect(res.all).toStrictEqual([]);
});

test('s02', async (t) => {
	const res = await diffSnapshotV7(db, s02new, s02);
	expect(res.all).toStrictEqual([]);
});

test('s03', async (t) => {
	const res = await diffSnapshotV7(db, s03new, s03);
	// The v7 generator omits DESC for an index column that has an operator class,
	// so the database holds these columns in ascending order and push corrects them.
	expect(res.all).toStrictEqual([
		'DROP INDEX "analytics"."analytics_metrics_key_ts_idx";',
		'CREATE INDEX "analytics_metrics_key_ts_idx" ON "analytics"."metrics" ("metric_key" text_ops,"ts" timestamptz_ops DESC);',
		'DROP INDEX "core"."core_audit_org_idx";',
		'CREATE INDEX "core_audit_org_idx" ON "core"."audit_logs" ("organization_id","created_at" timestamptz_ops DESC);',
		'DROP INDEX "core"."core_chat_conv_sent_at_idx";',
		'CREATE INDEX "core_chat_conv_sent_at_idx" ON "core"."chat_messages" ("conversation_id","sent_at" timestamptz_ops DESC);',
	]);
});

// Snapshot was generated on drizzle-kit@0.23.2 version. This already generated v7 snapshot, but still it lacked of "roles", "policies", "checks", "views" in v7
//
// this is pretty simple schema
/**
 * export const users = pgTable('users', {
 * 	id: serial("id").primaryKey(),
 * 	name: text("name").notNull(),
 * 	email: text("email").notNull().unique(),
 * 	password: text("password").notNull(),
 * 	avatar: text("avatar"),
 * 	createdAt: timestamp("createdAt").notNull().defaultNow(),
 * })
 */
// https://github.com/drizzle-team/drizzle-orm/issues/5099
test('s05. drizzle-kit@0.23.2', async (t) => {
	const snapshotV7 = JSON.parse(readFileSync('tests/postgres/snapshots/snapshot05-0.23.2.json', 'utf-8'));

	expect(() => upToV8(snapshotV7)).not.toThrowError();

	const { snapshot, hints } = upToV8(snapshotV7);
	const ddl = fromEntities(snapshot.ddl);

	expect(ddl.roles.list()).toStrictEqual([]);
	expect(ddl.policies.list()).toStrictEqual([]);
	expect(ddl.checks.list()).toStrictEqual([]);
	expect(ddl.views.list()).toStrictEqual([]);
});

// The s06 tests build the old snapshot with `serializePg` and do not run the SQL of the old kit, because that
// SQL fails for an enum array and for an object enum of a custom schema. The upgrade stores no type schema for
// these columns, so `diff` must ignore a type schema that only one state names.
test('s06. the first diff after the upgrade writes no SQL for enum arrays and object enums', async () => {
	const { snapshot } = upToV8(await serializePg(s06, 'camelCase'));

	const { sqlStatements: st } = await diff(fromEntities(snapshot.ddl), s06new, []);

	expect(st).toStrictEqual([]);
});

test.each([
	{ schema: 'folder', name: 'color', table: 'cats', column: 'color', kept: 'red' },
	{ schema: 'folder', name: 'size', table: 'cats', column: 'size', kept: 'small' },
	{ schema: 'public', name: 'coat', table: 'dogs', column: 'coat', kept: 'short' },
	{ schema: 'public', name: 'weight', table: 'dogs', column: 'weight', kept: 'light' },
])(
	's06. the first diff after the upgrade removes a value of the enum $name of the schema $schema with SQL that runs',
	async ({ schema, name, table, column, kept }) => {
		const { snapshot } = upToV8(await serializePg(s06, 'camelCase'));
		const withoutValue = () => {
			const { ddl } = drizzleToDDL(s06new);
			ddl.enums.update({ set: { values: [kept] }, where: { schema, name } });
			return ddl;
		};

		const { sqlStatements: st } = await diff(fromEntities(snapshot.ddl), withoutValue(), []);
		await push({ db, to: s06new });
		for (const statement of st) await db.query(statement);

		const type = schema === 'public' ? `"${name}"` : `"${schema}"."${name}"`;
		expect(st).toStrictEqual([
			`ALTER TABLE "${table}" ALTER COLUMN "${column}" SET DATA TYPE text;`,
			`ALTER TABLE "${table}" ALTER COLUMN "${column}s" SET DATA TYPE text[];`,
			`DROP TYPE ${type};`,
			`CREATE TYPE ${type} AS ENUM('${kept}');`,
			`ALTER TABLE "${table}" ALTER COLUMN "${column}" SET DATA TYPE ${type} USING "${column}"::${type};`,
			`ALTER TABLE "${table}" ALTER COLUMN "${column}s" SET DATA TYPE ${type}[] USING "${column}s"::${type}[];`,
		]);
		expect((await push({ db, to: withoutValue() })).sqlStatements).toStrictEqual([]);
	},
);

// `jobs.timeout` has the built-in type `interval`, and `jobs.period` has the enum folder.interval. The old
// format stores the two columns in the same way, apart from the schema of the type.
test('s06. the first diff after the upgrade keeps a column of a built-in type that has the name of an enum', async () => {
	const { snapshot } = upToV8(await serializePg(s06, 'camelCase'));
	const withoutValue = () => {
		const { ddl } = drizzleToDDL(s06new);
		ddl.enums.update({ set: { values: ['month'] }, where: { schema: 'folder', name: 'interval' } });
		return ddl;
	};

	const { sqlStatements: st } = await diff(fromEntities(snapshot.ddl), withoutValue(), []);
	await push({ db, to: s06new });
	await db.query(`INSERT INTO "jobs" ("timeout") VALUES ('1 hour');`);
	for (const statement of st) await db.query(statement);

	expect(st).toStrictEqual([
		'ALTER TABLE "jobs" ALTER COLUMN "period" SET DATA TYPE text;',
		'DROP TYPE "folder"."interval";',
		`CREATE TYPE "folder"."interval" AS ENUM('month');`,
		'ALTER TABLE "jobs" ALTER COLUMN "period" SET DATA TYPE "folder"."interval" USING "period"::"folder"."interval";',
	]);
	expect((await push({ db, to: withoutValue() })).sqlStatements).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6020
// v7 stored `timestamp (3)`, checks and index `where` with table-qualified columns ("docs"."rank") and index `with`
// joined by ','. Generate renders `timestamp(3)`, bare columns and ', ', so the first generate after `drizzle-kit up`
// rewrote the column and recreated those indexes and checks.
test('s07. timestamp precision, index with options, partial indexes and checks referencing columns', async () => {
	const res = await diffSnapshotV7(db, s07new, s07);
	expect(res.all).toStrictEqual([]);
});

// Only a quoted column of the table itself after `"table".` is a column reference. A function of a schema with the
// name of the table, `"table".*` and text in string literals must stay as they are.
test('s08. the first diff after the upgrade keeps checks and index `where` with other text after the table name', async () => {
	const { snapshot } = upToV8(await serializePg(s08, 'camelCase'));

	const { sqlStatements: st } = await diff(fromEntities(snapshot.ddl), s08new, []);

	expect(st).toStrictEqual([]);
});

// v7 stored array defaults with every string in double quotes and booleans as `true`, as in `'{"a","b"}'`. Generate
// renders `'{a,b}'` and `'{t,f}'`, so the first generate after `drizzle-kit up` set every such default again.
test('s09. array defaults of text, boolean, uuid, enum and other types', async () => {
	const res = await diffSnapshotV7(db, s09new, s09);
	expect(res.all).toStrictEqual([]);
});

// https://github.com/drizzle-team/drizzle-orm/issues/6589
// Generate removes the space after the first comma of every type, as in `geography(Point,4326)`, so the first diff
// after the upgrade must not alter a column of a custom type with a space after a comma.
test('s10. the first diff after the upgrade keeps custom types with a space after a comma', async () => {
	const { snapshot } = upToV8(await serializePg(s10, 'camelCase'));

	const { sqlStatements: st } = await diff(fromEntities(snapshot.ddl), s10new, []);

	expect(st).toStrictEqual([]);
});
