import { runCheck } from 'src/cli/schema';
import { afterAll, describe, expect, test } from 'vitest';
import type { CheckResult } from '../other/migration-flow';
import { rename } from '../postgres/migration-flow';
import { forkFlow, step } from './merge-pairs';
import { createMigrationFlow, schemaFile, table } from './migration-flow';

// Verifies what check reports for two branches of an mssql folder, the warnings of check when the schema differs
// from the migrations, and the repair of a conflict with generate --fix-conflicts. No test needs a database.

// CI sets TEST_CONFIG_PATH_PREFIX, and check adds it in front of the schema path, so the schema file is not found.
const originalPrefix = process.env.TEST_CONFIG_PATH_PREFIX;
delete process.env.TEST_CONFIG_PATH_PREFIX;
afterAll(() => {
	if (originalPrefix !== undefined) process.env.TEST_CONFIG_PATH_PREFIX = originalPrefix;
});

const schema = (...parts: string[]) => parts.join('\n');

const users = table('users');
const groups = table('groups');
const likes = table('likes');
const app = `export const app = mssqlSchema('app');`;

// Generates `base` on main, `a` on branch a and `b` on branch b, then merges both branches into main.
const fork = async (base: string, a: string, b: string) =>
	(await forkFlow({ base, branches: [[step(a)], [step(b)]] })).flow;

// The statements that the report marks as conflicting, each with the migration folder that holds it.
const reportedStatements = (result: CheckResult) => {
	if (result.status !== 'conflicts') throw new Error('check found no conflict.');
	return [...result.message.matchAll(/⚠ (.*)$/gm)].map((it) => it[1]);
};

describe('check reports a conflict for names that are unique in a schema', () => {
	test('two tables with the same name', async () => {
		const flow = await fork(users, schema(users, likes), schema(users, likes));

		expect(reportedStatements(await flow.check('main'))).toStrictEqual([
			'create_table: likes in dbo schema (20260101120002_a)',
			'create_table: likes in dbo schema (20260101120003_b)',
		]);
	});

	test('a table and a view with the same name', async () => {
		const view = `export const likes = mssqlView('likes', { id: int() }).as(sql\`select [id] from [users]\`);`;
		const flow = await fork(users, schema(users, likes), schema(users, view));

		expect(reportedStatements(await flow.check('main'))).toStrictEqual([
			'create_table: likes in dbo schema (20260101120002_a)',
			'create_view: likes in dbo schema (20260101120003_b)',
		]);
	});

	test('a check constraint and a unique constraint with the same name on two tables', async () => {
		const flow = await fork(
			schema(users, groups),
			schema(table('users', 'id: int()', `check('owner_ck', sql\`\${t.id} > 0\`)`), groups),
			schema(users, table('groups', 'id: int()', `unique('owner_ck').on(t.id)`)),
		);

		expect(reportedStatements(await flow.check('main'))).toStrictEqual([
			'add_check on users table (20260101120002_a)',
			'add_unique on groups table (20260101120003_b)',
		]);
	});
});

test('check accepts two indexes with the same name on different tables, and not on one table', async () => {
	const indexed = (name: string) => table(name, 'id: int()', `index('id_ix').on(t.id)`);

	const apart = await fork(schema(users, groups), schema(indexed('users'), groups), schema(users, indexed('groups')));
	expect(await apart.check('main')).toStrictEqual({ status: 'passed' });

	const together = await fork(
		schema(users, groups),
		schema(indexed('users'), groups),
		schema(indexed('users'), groups),
	);
	expect(reportedStatements(await together.check('main'))).toStrictEqual([
		'create_index: id_ix on users table (20260101120002_a)',
		'create_index: id_ix on users table (20260101120003_b)',
	]);
});

test('check accepts the same table name in two schemas', async () => {
	const appLikes = `export const appLikes = app.table('likes', { id: int() });`;
	const flow = await fork(schema(app, users), schema(app, users, likes), schema(app, users, appLikes));

	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
});

test('check accepts branches that change different tables, and not the same column', async () => {
	const withEmail = (name: string) => table(name, 'id: int(), email: int()');

	const apart = await fork(
		schema(users, groups),
		schema(withEmail('users'), groups),
		schema(users, withEmail('groups')),
	);
	expect(await apart.check('main')).toStrictEqual({ status: 'passed' });

	const together = await fork(
		schema(users, groups),
		schema(withEmail('users'), groups),
		schema(withEmail('users'), groups),
	);
	expect(reportedStatements(await together.check('main'))).toStrictEqual([
		'add_column: email on users table (20260101120002_a)',
		'add_column: email on users table (20260101120003_b)',
	]);
});

test('check reports a conflict when one branch drops a schema and the other creates a table in it', async () => {
	const appLikes = `export const appLikes = app.table('likes', { id: int() });`;
	const flow = await fork(schema(app, users), users, schema(app, users, appLikes));

	expect(reportedStatements(await flow.check('main'))).toStrictEqual([
		'drop_schema: app schema (20260101120002_a)',
		'create_table: likes in app schema (20260101120003_b)',
	]);
});

test('check reports a conflict when one branch changes a column and the other changes its default', async () => {
	const flow = await fork(
		table('users', 'id: int(), n: int().default(1)'),
		table('users', 'id: int(), n: int().default(1).notNull()'),
		table('users', 'id: int(), n: int().default(2)'),
	);

	expect(flow.footprints('main', '20260101120002_a').map((it) => it.statementType)).toStrictEqual(['alter_column']);
	expect(flow.footprints('main', '20260101120003_b').map((it) => it.statementType)).toStrictEqual(['recreate_default']);
	expect(reportedStatements(await flow.check('main'))).toStrictEqual([
		'alter_column: n on users table (20260101120002_a)',
		'recreate_default: n on users table (20260101120003_b)',
	]);
});

test('check treats the same column change on both branches as one change, and reports two different changes', async () => {
	const base = table('users', 'id: int(), n: text()');
	const notNull = table('users', 'id: int(), n: text().notNull()');

	const same = await fork(base, notNull, notNull);
	expect(await same.check('main')).toStrictEqual({ status: 'passed' });

	const different = await fork(base, notNull, table('users', 'id: int(), n: int()'));
	expect(reportedStatements(await different.check('main'))).toStrictEqual([
		'alter_column: n on users table (20260101120002_a)',
		'alter_column: n on users table (20260101120003_b)',
	]);
});

test('the report lists each statement under its migration, and --fix-conflicts deletes it with its descendants', async () => {
	const named = table('users', 'id: int(), name: int()');
	const renamed = table('users', 'id: int(), full_name: int()');
	const toFullName = rename('column', 'dbo.users.name', 'dbo.users.full_name');
	const flow = createMigrationFlow();
	await flow.generate('main', named);
	flow.branch('a', 'main');
	flow.branch('b', 'main');
	await flow.generate('a', renamed, { hints: [toFullName] });
	await flow.generate('a', schema(renamed, likes));
	await flow.generate('b', table('users', 'id: int(), name: int()', `index('users_name_ix').on(t.name)`));
	flow.merge('main', 'a', 'b');

	const before = await flow.check('main');

	// The conflict comes from the first migration of branch a, and the report names that migration, not the leaf.
	expect(reportedStatements(before)).toStrictEqual([
		'rename_column: name on users table (20260101120002_a)',
		'create_index: users_name_ix on users table (20260101120004_b)',
	]);
	if (before.status !== 'conflicts') throw new Error('check found no conflict.');
	expect(before.fix).toStrictEqual({
		migrations: ['20260101120002_a', '20260101120003_a', '20260101120004_b'],
		customMigrations: [],
	});

	const repaired = schema(
		table('users', 'id: int(), full_name: int()', `index('users_name_ix').on(t.full_name)`),
		likes,
	);
	const fixed = await flow.generate('main', repaired, { fixConflicts: true, hints: [toFullName] });

	expect([...fixed.deleted].sort()).toStrictEqual(before.fix.migrations);
	expect(flow.folders('main')).toStrictEqual(['20260101120001_main', fixed.folder]);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(flow.state('main', fixed.folder)).toStrictEqual(await flow.schemaState(repaired));
});

test('check warns that a merge is needed when the schema differs from the combined state of the leaves', async () => {
	const flow = await fork(users, schema(users, likes), schema(users, groups));
	const warnings = async (source: string) => {
		const result = await flow.atTime(undefined, () =>
			runCheck({
				out: flow.dirOf('main'),
				dialect: 'mssql',
				schema: schemaFile(source),
				ignoreConflicts: false,
				output: 'json',
			}));
		return result.warnings ?? [];
	};

	expect(await warnings(schema(users, likes, groups))).toStrictEqual([]);
	expect(await warnings(schema(table('users', 'id: int(), email: int()'), likes, groups))).toStrictEqual([{
		kind: 'merge_needed',
		message: 'The migrations folder has 2 branches that are not merged: 20260101120002_a, 20260101120003_b. The '
			+ 'schema differs from their combined state, so a merge migration is needed. Run drizzle-kit generate '
			+ '--explain to see the difference, and drizzle-kit generate to write the merge migration.',
	}]);
});
