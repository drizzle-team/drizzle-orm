import { basename } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { CheckCliError, errorToEnvelope } from 'src/cli/errors';
import type { Delta } from 'src/dialects/dialect';
import { deltaFormats } from 'src/migrations/registry';
import { stripVTControlCharacters } from 'util';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { type GenerateOptions, quietly } from '../other/migration-flow';
import { rename } from '../postgres/migration-flow';
import { createMigrationFlow, type MigrationFlow } from './migration-flow';

// Runs `generate` for sqlite on schema files. A rename of a table or a column is stored as one rename delta, and
// a change that recreates a table stores only the deltas of the changed entities. The reconstructed state equals
// the schema, so the next `generate` finds no changes. `check` reports the conflicts of two branches, and
// `generate --fix-conflicts` fixes them.

const format = deltaFormats.sqlite;

type Names = { table: string; contact: string };

// Every constraint has an explicit name, because a generated name keeps its old value in the reconstructed state
// after a rename.
const renameSchema = ({ table, contact }: Names) =>
	`export const users = sqliteTable('${table}', { id: integer(), ${contact}: text() }, (t) => [
	primaryKey({ name: 'users_pk', columns: [t.id] }),
	index('users_contact_idx').on(t.${contact}),
	check('users_id_check', sql\`\${t.id} > 0\`),
]);
export const posts = sqliteTable('posts', { id: integer().primaryKey(), author: integer() }, (t) => [
	foreignKey({ name: 'posts_author_fk', columns: [t.author], foreignColumns: [users.id] }),
]);
`;

type Scenario = { before: Names; after: Names; hint: ReturnType<typeof rename>; sql: string; deltas: Delta[] };

const scenarios: Record<string, Scenario> = {
	table: {
		before: { table: 'users', contact: 'email' },
		after: { table: 'accounts', contact: 'email' },
		hint: rename('table', 'public.users', 'public.accounts'),
		sql: 'ALTER TABLE `users` RENAME TO `accounts`;',
		deltas: [{ op: 'rename', key: 'tables\0["users"]', set: { name: 'accounts' } }],
	},
	column: {
		before: { table: 'users', contact: 'email' },
		after: { table: 'users', contact: 'contact' },
		hint: rename('column', 'public.users.email', 'public.users.contact'),
		sql: 'ALTER TABLE `users` RENAME COLUMN `email` TO `contact`;',
		deltas: [{ op: 'rename', key: 'columns\0["users","email"]', set: { name: 'contact' } }],
	},
};

describe('a rename is stored as one delta, and the reconstructed state equals the schema', () => {
	for (const [name, { before, after, hint, sql, deltas }] of Object.entries(scenarios)) {
		test(name, async () => {
			const flow = createMigrationFlow();
			await flow.generate('main', renameSchema(before));

			const { folder } = await flow.generate('main', renameSchema(after), { hints: [hint] });

			expect(flow.sql('main', folder)).toBe(sql);
			expect(flow.snapshot('main', folder).deltas).toStrictEqual(deltas);
			expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(renameSchema(after)));
			expect(await flow.tryGenerate('main', renameSchema(after))).toMatchObject({ status: 'no_changes' });
		});
	}
});

test('a table rename with a generated foreign key name gives no changes on the next generate', async () => {
	const schema = (table: string) =>
		`export const users = sqliteTable('${table}', { id: integer().primaryKey() });
export const posts = sqliteTable('posts', { id: integer().primaryKey(), author: integer().references(() => users.id) });`;
	const flow = createMigrationFlow();
	await flow.generate('main', schema('users'));

	await flow.generate('main', schema('accounts'), { hints: [rename('table', 'public.users', 'public.accounts')] });

	expect(await flow.tryGenerate('main', schema('accounts'))).toMatchObject({ status: 'no_changes' });
});

const table = (columns: string, extras = '') =>
	`export const parent = sqliteTable('parent', { id: integer().primaryKey() });
export const users = sqliteTable('users', { id: integer().primaryKey(), name: text(), ${columns} }, (t) => [
	index('users_name_idx').on(t.name),${extras}
]);`;

// Each change makes generate recreate the table. The snapshot stores the deltas of the changed entities, and the
// reconstructed state equals the schema.
describe('a change that recreates the table gives a state that equals the schema', () => {
	const cases: Record<string, [string, string]> = {
		'a type change': [table('age: integer()'), table('age: text()')],
		'NOT NULL on a column': [table('age: integer()'), table('age: integer().notNull()')],
		'a new check': [
			table('age: integer()'),
			table('age: integer()', `check('users_age_check', sql\`\${t.age} > 0\`),`),
		],
		'a new foreign key': [
			table('parentId: integer()'),
			table('parentId: integer()', `foreignKey({ columns: [t.parentId], foreignColumns: [parent.id] }),`),
		],
		'a new unique constraint': [
			table('age: integer()'),
			table('age: integer()', `unique('users_age_unique').on(t.age),`),
		],
		'a column that becomes a stored generated column': [
			table('upper: text()'),
			table("upper: text().generatedAlwaysAs(sql`upper(name)`, { mode: 'stored' })"),
		],
		'a new column with a non-constant default': [
			table('age: integer()'),
			table('age: integer(), created: text().default(sql`(CURRENT_TIMESTAMP)`)'),
		],
	};

	for (const [name, [before, after]] of Object.entries(cases)) {
		test(name, async () => {
			const flow = createMigrationFlow();
			await flow.generate('main', before);

			const { folder } = await flow.generate('main', after);

			expect(flow.sql('main', folder)).toContain('CREATE TABLE `__new_users`');
			expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(after));
			expect(await flow.tryGenerate('main', after)).toMatchObject({ status: 'no_changes' });
		});
	}
});

test('a view definition change drops and creates the view, and the state equals the schema', async () => {
	const schema = (columns: string) =>
		`export const users = sqliteTable('users', { id: integer().primaryKey(), name: text() });
export const names = sqliteView('names').as((qb) => qb.select({ ${columns} }).from(users));`;
	const flow = createMigrationFlow();
	await flow.generate('main', schema('id: users.id'));

	const { folder } = await flow.generate('main', schema('id: users.id, name: users.name'));

	expect(flow.sql('main', folder)).toBe(
		'DROP VIEW `names`;--> statement-breakpoint\n'
			+ 'CREATE VIEW `names` AS select "id", "name" from "users";',
	);
	expect(flow.deltas('main', folder)).toMatchObject([{ op: 'alter', key: 'views\0["names"]' }]);
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(schema('id: users.id, name: users.name')));
	expect(await flow.tryGenerate('main', schema('id: users.id, name: users.name'))).toMatchObject({
		status: 'no_changes',
	});
});

describe('warnings of the diff', () => {
	const before = table('age: integer()');
	const after = table("age: integer(), upper: text().generatedAlwaysAs(sql`upper(name)`, { mode: 'stored' })");

	afterEach(() => {
		vi.restoreAllMocks();
	});

	// The text output prints warnings through `process.stdout.write`.
	const printed = (write: { mock: { calls: unknown[][] } }) =>
		stripVTControlCharacters(write.mock.calls.map(([chunk]) => String(chunk)).join(''));

	test('a new stored generated column prints a warning in text output', async () => {
		const flow = createMigrationFlow();
		await flow.generate('main', before);
		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		vi.spyOn(console, 'log').mockImplementation(() => {});

		await flow.generate('main', after, { output: 'text' });

		expect(printed(write)).toContain('It is not possible to ALTER TABLE ADD COLUMN a STORED column.');
	});

	test('a new column with a non-constant default prints a warning in text output', async () => {
		const flow = createMigrationFlow();
		await flow.generate('main', before);
		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		vi.spyOn(console, 'log').mockImplementation(() => {});

		await flow.generate('main', table('age: integer(), created: text().default(sql`(CURRENT_TIMESTAMP)`)'), {
			output: 'text',
		});

		expect(printed(write)).toContain('table "users" will be recreated to add column "created"');
	});

	test('JSON output prints no warning, and the result holds none', async () => {
		const flow = createMigrationFlow();
		await flow.generate('main', before);
		const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});

		const result = await flow.generate('main', after);

		expect(printed(write)).toBe('');
		expect(log).not.toHaveBeenCalled();
		expect(JSON.stringify(result)).not.toContain('STORED');
	});
});

test('generate for turso gives the turso dialect and writes sqlite snapshots', async () => {
	const flow = createMigrationFlow('turso');
	const schema = `export const users = sqliteTable('users', { id: integer().primaryKey() });`;

	const next = `${schema}\nexport const likes = sqliteTable('likes', { id: integer() });`;

	const first = await flow.generate('main', schema);
	const second = await flow.generate('main', next);

	expect(first).toMatchObject({ status: 'ok', dialect: 'turso' });
	expect(second).toMatchObject({ status: 'ok', dialect: 'turso' });
	expect(flow.snapshot('main', first.folder)).toMatchObject({ version: '8', dialect: 'sqlite', type: 'base' });
	expect(flow.snapshot('main', second.folder)).toMatchObject({ version: '8', dialect: 'sqlite', type: 'diff' });
	expect(await flow.tryGenerate('main', next)).toStrictEqual({ status: 'no_changes', dialect: 'turso' });
});

test('--custom writes an empty migration whose state equals the previous state', async () => {
	const flow = createMigrationFlow();
	const schema = `export const users = sqliteTable('users', { id: integer().primaryKey() });`;
	const { folder: first } = await flow.generate('main', schema);

	const { folder } = await flow.generate(
		'main',
		`${schema}\nexport const likes = sqliteTable('likes', { id: integer() });`,
		{
			custom: true,
		},
	);

	expect(flow.sql('main', folder)).toBe('-- Custom SQL migration file, put your code below! --');
	expect(flow.snapshot('main', folder)).toMatchObject({ type: 'diff', deltas: [], footprints: [] });
	expect(flow.state('main', folder)).toStrictEqual(flow.state('main', first));
});

test('--explain writes nothing', async () => {
	const flow = createMigrationFlow();
	const schema = `export const users = sqliteTable('users', { id: integer().primaryKey() });`;
	await flow.generate('main', schema);
	const before = flow.files('main');

	const result = await flow.tryGenerate(
		'main',
		`${schema}\nexport const likes = sqliteTable('likes', { id: integer() });`,
		{
			explain: true,
		},
	);

	expect(result).toMatchObject({ status: 'ok', dialect: 'sqlite', statements: [{ type: 'create_table' }] });
	expect(flow.files('main')).toStrictEqual(before);
});

// Gives the lines of a conflict report with folder names in place of the temporary folder paths.
const reportOf = (message: string) =>
	stripVTControlCharacters(message).replaceAll(/\S*[\\/](?=\d{14}_)/g, '').split('\n');

const usersTable = (column: string, index?: string) =>
	`export const users = sqliteTable('users', { id: integer().primaryKey(), ${column}: text() }${
		index ? `, (t) => [index('${index}').on(t.${column})]` : ''
	});`;
const postsTable = (columns = '') =>
	`export const posts = sqliteTable('posts', { id: integer().primaryKey()${columns} });`;
const likesTable = (column: string) => `export const likes = sqliteTable('likes', { ${column}: integer() });`;

const base = [usersTable('email'), postsTable()].join('\n');
const renamed = [usersTable('contact'), postsTable()].join('\n');
const indexed = [usersTable('email', 'users_email_idx'), postsTable()].join('\n');
const renameEmail = rename('column', 'public.users.email', 'public.users.contact');

// Generates `base` on main, then the schemas of `a` and `b` on two branches from it, and merges both into main.
const forkOf = async (a: string[], b: string[], hints: { a?: GenerateOptions['hints'] } = {}) => {
	const flow = createMigrationFlow();
	await flow.generate('main', base);
	flow.branch('a', 'main');
	flow.branch('b', 'main');
	for (const source of a) await flow.generate('a', source, { hints: hints.a });
	for (const source of b) await flow.generate('b', source, {});
	flow.merge('main', 'a', 'b');
	return flow;
};

const check = (flow: MigrationFlow) => quietly(async () => checkDeltaMigrations(flow.dirOf('main'), format));

const checkError = async (flow: MigrationFlow) => {
	const error = await check(flow).catch((e: unknown) => e);
	if (!(error instanceof CheckCliError)) throw new Error('check found no conflict.');
	return error;
};

describe('check and --fix-conflicts', () => {
	test('a rename of a column conflicts with an index on it, in the text and in the JSON output', async () => {
		const flow = await forkOf([renamed], [indexed], { a: [renameEmail] });

		const error = await checkError(flow);

		expect(reportOf(error.humanMessage)).toStrictEqual([
			'',
			' Conflicting migrations detected  Found 1 conflict across 2 migrations',
			'',
			'  20260101120001_main',
			'  ├── 20260101120002_a',
			'  │   └─ ⚠ rename_column: email on users table (20260101120002_a)',
			'  └── 20260101120003_b',
			'      └─ ⚠ create_index: users_email_idx on users table (20260101120003_b)',
			'',
			'To fix the conflicts, drizzle-kit can delete the conflicting migration branches, which is 2 migrations in '
			+ 'total, and generate one new migration from your schema. It deletes these folders:',
			'  20260101120002_a',
			'  20260101120003_b',
			'Every database that already ran a deleted migration must be reset.',
			'To apply this fix, run:',
			'  drizzle-kit generate --fix-conflicts',
		]);
		expect(errorToEnvelope(error)).toMatchObject({
			status: 'error',
			error: {
				code: 'check_error',
				kind: 'conflicts',
				conflicts: 1,
				details: [{
					parentId: flow.snapshot('main', '20260101120001_main').id,
					branches: [
						{
							leafId: flow.snapshot('main', '20260101120002_a').id,
							leafPath: expect.stringMatching(/20260101120002_a$/),
							action: 'rename_column',
							target: { kind: 'column', table: 'users', name: 'email' },
							statementDescription: 'rename_column: email on users table (20260101120002_a)',
						},
						{
							leafId: flow.snapshot('main', '20260101120003_b').id,
							leafPath: expect.stringMatching(/20260101120003_b$/),
							action: 'create_index',
							target: { kind: 'index', table: 'users', name: 'users_email_idx' },
							statementDescription: 'create_index: users_email_idx on users table (20260101120003_b)',
						},
					],
				}],
			},
		});
	});

	test('a table and a view that take one name are reported', async () => {
		const likesView = `export const likes = sqliteView('likes').as((qb) => qb.select().from(users));`;
		const flow = await forkOf([[base, likesTable('id')].join('\n')], [[base, likesView].join('\n')]);

		const report = reportOf((await checkError(flow)).humanMessage);

		expect(report).toContain('  │   └─ ⚠ create_table: likes table (20260101120002_a)');
		expect(report).toContain('      └─ ⚠ create_view: likes view (20260101120003_b)');
	});

	test('each statement of the report appears under the migration that holds it', async () => {
		const flow = await forkOf([renamed, [renamed, likesTable('id')].join('\n')], [indexed], { a: [renameEmail] });

		const report = reportOf((await checkError(flow)).humanMessage);

		expect(report.slice(3, 9)).toStrictEqual([
			'  20260101120001_main',
			'  ├── 20260101120002_a',
			'  │   20260101120003_a',
			'  │   └─ ⚠ rename_column: email on users table (20260101120002_a)',
			'  └── 20260101120004_b',
			'      └─ ⚠ create_index: users_email_idx on users table (20260101120004_b)',
		]);
	});

	test('branches that change different tables do not conflict', async () => {
		const flow = await forkOf(
			[[usersTable('email'), postsTable(), likesTable('id')].join('\n')],
			[[usersTable('email'), postsTable(', body: integer()')].join('\n')],
		);

		await expect(check(flow)).resolves.toMatchObject({ report: { conflicts: [] } });
	});

	test('--fix-conflicts deletes the named migrations and writes one migration, and check then passes', async () => {
		const flow = await forkOf([renamed], [indexed], { a: [renameEmail] });
		const fix = (await checkError(flow)).meta?.fix as { migrations: string[] };
		const resolved = [usersTable('contact', 'users_contact_idx'), postsTable()].join('\n');

		const fixed = await flow.generate('main', resolved, { fixConflicts: true, hints: [renameEmail] });

		expect(fixed.deleted).toStrictEqual(['20260101120002_a', '20260101120003_b']);
		expect(fix.migrations.map((it) => basename(it))).toStrictEqual(fixed.deleted);
		expect(flow.folders('main')).toStrictEqual(['20260101120001_main', fixed.folder]);
		expect(flow.snapshot('main', fixed.folder).prevIds).toStrictEqual([
			flow.snapshot('main', '20260101120001_main').id,
		]);
		expect(flow.state('main', fixed.folder)).toStrictEqual(await flow.schemaState(resolved));
		await expect(check(flow)).resolves.toMatchObject({ report: { conflicts: [] } });
	});
});
