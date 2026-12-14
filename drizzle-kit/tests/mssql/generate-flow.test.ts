import { handleExport } from 'src/cli/commands/generate-delta';
import { errorToEnvelope } from 'src/cli/errors';
import { deltaFormats } from 'src/migrations/registry';
import { expect, test } from 'vitest';
import { quietly } from '../other/migration-flow';
import { rename } from '../postgres/migration-flow';
import { createMigrationFlow, schemaFile } from './migration-flow';

// Runs `generate` and `export` for mssql on schema files. The first migration stores the full state, a later one
// stores its deltas, and a rename is one rename delta. Generate refuses the renames that SQL Server rejects.

const users = (columns: string, extras = '') =>
	`export const users = mssqlTable('users', { id: int().primaryKey(), ${columns} }, (t) => [${extras}]);`;

test('the first migration stores the full state and the footprints of its statements', async () => {
	const flow = createMigrationFlow();
	const schema = users('email: text()', `index('users_email_idx').on(t.email)`);

	const { folder } = await flow.generate('main', schema);

	const snapshot = flow.snapshot('main', folder);
	expect(snapshot).toMatchObject({ type: 'base', version: '3', dialect: 'mssql' });
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(schema));
	expect(snapshot.footprints.map((it) => it.statementTarget)).toStrictEqual([
		['table', 'dbo', 'users'],
		['index', 'dbo', 'users', 'users_email_idx'],
	]);
});

test('a column rename is stored as one rename delta, and the next generate finds no changes', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', users('email: text()'));
	const after = users('contact: text()');

	const { folder } = await flow.generate('main', after, {
		hints: [rename('column', 'dbo.users.email', 'dbo.users.contact')],
	});

	const snapshot = flow.snapshot('main', folder);
	expect(flow.sql('main', folder)).toBe(`EXEC sp_rename 'users.email', [contact], 'COLUMN';`);
	expect(snapshot).toMatchObject({ type: 'diff', version: '3', dialect: 'mssql' });
	expect(snapshot).not.toHaveProperty('renames');
	expect(snapshot).not.toHaveProperty('ddl');
	expect(snapshot.type === 'diff' && snapshot.deltas).toStrictEqual([
		{ op: 'rename', key: 'columns\0["dbo","users","email"]', set: { name: 'contact' } },
	]);
	expect(snapshot.footprints.map((it) => it.statementType)).toStrictEqual(['rename_column']);
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(after));
	expect(await flow.tryGenerate('main', after)).toMatchObject({ status: 'no_changes' });
});

// The primary key, the foreign key and the default have generated names, which hold the table and column names.
const generatedNames = (table: string, column: string) =>
	`export const users = mssqlTable('${table}', { id: int().primaryKey(), ${column}: int().default(1) });
export const posts = mssqlTable('posts', { id: int().primaryKey(), author: int().references(() => users.id) });`;

const generatedNameRenames = {
	'a table rename': ['accounts', 'age', rename('table', 'dbo.users', 'dbo.accounts')],
	'a column rename': ['users', 'years', rename('column', 'dbo.users.age', 'dbo.users.years')],
} as const;

for (const [name, [table, column, hint]] of Object.entries(generatedNameRenames)) {
	test(`${name} with generated constraint names gives no changes on the next generate`, async () => {
		const flow = createMigrationFlow();
		await flow.generate('main', generatedNames('users', 'age'));
		const after = generatedNames(table, column);

		await flow.generate('main', after, { hints: [hint] });

		expect(await flow.tryGenerate('main', after)).toMatchObject({ status: 'no_changes' });
	});
}

test('a column rename recreates a check that names the column', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', users('age: int()', "check('age_check', sql`${t.age} > 0`)"));

	const { folder } = await flow.generate('main', users('years: int()', "check('age_check', sql`${t.years} > 0`)"), {
		hints: [rename('column', 'dbo.users.age', 'dbo.users.years')],
	});

	expect(flow.sql('main', folder).split('--> statement-breakpoint\n')).toStrictEqual([
		'ALTER TABLE [users] DROP CONSTRAINT [age_check];',
		`EXEC sp_rename 'users.age', [years], 'COLUMN';`,
		'ALTER TABLE [users] ADD CONSTRAINT [age_check] CHECK ([users].[years] > 0);',
	]);
});

test('a column rename on a table with a check on another column', async () => {
	const flow = createMigrationFlow();
	const check = "check('users_id_check', sql`${t.id} > 0`)";
	await flow.generate('main', users('age: int()', check));

	const { folder } = await flow.generate('main', users('years: int()', check), {
		hints: [rename('column', 'dbo.users.age', 'dbo.users.years')],
	});

	expect(flow.snapshot('main', folder).footprints.map((it) => it.statementType)).toStrictEqual(['rename_column']);
});

// Generate refuses these renames with the error that push gives for them, and it writes no migration.
const refusals = {
	'a schema rename': {
		before: `export const old = mssqlSchema('old_analytics');
export const events = old.table('events', { id: int() });`,
		after: `export const analytics = mssqlSchema('analytics');
export const events = analytics.table('events', { id: int() });`,
		hints: [rename('schema', 'old_analytics', 'analytics')],
		error: { kind: 'rename_schema_unsupported', from: 'old_analytics', to: 'analytics', dialect: 'mssql' },
	},
	'a column rename that a kept check still names': {
		before: users('age: int()', "check('age_check', sql`[age] > 0`)"),
		after: users('years: int()', "check('age_check', sql`[age] > 0`)"),
		hints: [rename('column', 'dbo.users.age', 'dbo.users.years')],
		error: { kind: 'rename_blocked_by_check_constraint', schema: 'dbo', table: 'users', from: 'age', to: 'years' },
	},
	'a column rename together with a rename of the check that names it': {
		before: users('age: int()', "check('age_check', sql`${t.age} > 0`)"),
		after: users('years: int()', "check('years_check', sql`${t.years} > 0`)"),
		hints: [
			rename('column', 'dbo.users.age', 'dbo.users.years'),
			rename('check', 'dbo.users.age_check', 'dbo.users.years_check'),
		],
		error: { kind: 'rename_blocked_by_check_constraint', schema: 'dbo', table: 'users', from: 'age', to: 'years' },
	},
};

for (const [name, { before, after, hints, error }] of Object.entries(refusals)) {
	test(`generate refuses ${name} with the error code of push`, async () => {
		const flow = createMigrationFlow();
		await flow.generate('main', before);
		const files = flow.files('main');

		const thrown = await flow.tryGenerate('main', after, { hints }).catch((e: unknown) => e);

		expect(errorToEnvelope(thrown)).toStrictEqual({
			status: 'error',
			error: { code: 'unsupported_schema_change', ...error },
		});
		expect(flow.files('main')).toStrictEqual(files);
	});
}

test('export gives the SQL of the whole schema', async () => {
	const result = await quietly(() =>
		handleExport({ filenames: [schemaFile(users('email: text()'))] } as never, deltaFormats.mssql)
	);

	expect(result).toStrictEqual({
		statements: [
			'CREATE TABLE [users] (\n\t[id] int,\n\t[email] text,\n\tCONSTRAINT [users_pkey] PRIMARY KEY([id])\n);\n',
		],
		warnings: [],
	});
});
