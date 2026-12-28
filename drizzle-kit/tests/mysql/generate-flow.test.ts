import { basename } from 'path';
import { checkDeltaMigrations } from 'src/cli/commands/check';
import { CheckCliError, errorToEnvelope } from 'src/cli/errors';
import type { Delta } from 'src/dialects/dialect';
import { deltaFormats } from 'src/migrations/registry';
import { stripVTControlCharacters } from 'util';
import { describe, expect, test } from 'vitest';
import { type GenerateOptions, quietly } from '../other/migration-flow';
import { rename } from '../postgres/migration-flow';
import { createMigrationFlow, type MigrationFlow } from './migration-flow';

// Runs `generate` for mysql on schema files. A rename of a table, a column or a view is stored as one rename delta.
// The index and the foreign key that reference the renamed entity get no delta. A check whose text names a renamed
// table gets an alter delta of its text. The reconstructed state equals the schema, so the next `generate` finds no
// changes. `generate` refuses a foreign key that the
// database would refuse. `check` reports the conflicts of two branches, and `generate --fix-conflicts` fixes them.

const format = deltaFormats.mysql;

type Names = { table: string; contact: string; view?: string };

// Every constraint has an explicit name, because a generated name keeps its old value in the reconstructed state
// after a rename. The check names the table in its text, as every check from a schema file does.
const renameSchema = ({ table, contact, view }: Names) =>
	`export const users = mysqlTable('${table}', { id: int().primaryKey(), ${contact}: varchar({ length: 255 }) }, (t) => [
	index('users_contact_idx').on(t.${contact}),
	check('users_id_check', sql\`\${t.id} > 0\`),
]);
export const posts = mysqlTable('posts', { id: int().primaryKey(), author: int() }, (t) => [
	foreignKey({ name: 'posts_author_fk', columns: [t.author], foreignColumns: [users.id] }),
]);
${view ? `export const view = mysqlView('${view}').as((qb) => qb.select().from(users));` : ''}
`;

type Scenario = { before: Names; after: Names; hint: ReturnType<typeof rename>; sql: string; deltas: Delta[] };

const scenarios: Record<string, Scenario> = {
	table: {
		before: { table: 'users', contact: 'email' },
		after: { table: 'accounts', contact: 'email' },
		hint: rename('table', 'public.users', 'public.accounts'),
		sql: 'RENAME TABLE `users` TO `accounts`;',
		// The rename does not change the text of the check, which names the table, so the check gets an alter delta.
		deltas: [
			{ op: 'rename', key: 'tables\0["users"]', set: { name: 'accounts' } },
			{ op: 'alter', key: 'checks\0["accounts","users_id_check"]', set: { value: '`accounts`.`id` > 0' } },
		],
	},
	column: {
		before: { table: 'users', contact: 'email' },
		after: { table: 'users', contact: 'contact' },
		hint: rename('column', 'public.users.email', 'public.users.contact'),
		// MySQL refuses to rename a column that a check uses, so the checks of the table are dropped and added again.
		sql: 'ALTER TABLE `users` DROP CONSTRAINT `users_id_check`;--> statement-breakpoint\n'
			+ 'ALTER TABLE `users` RENAME COLUMN `email` TO `contact`;--> statement-breakpoint\n'
			+ 'ALTER TABLE `users` ADD CONSTRAINT `users_id_check` CHECK (`users`.`id` > 0);',
		deltas: [{ op: 'rename', key: 'columns\0["users","email"]', set: { name: 'contact' } }],
	},
	view: {
		before: { table: 'users', contact: 'email', view: 'users_view' },
		after: { table: 'users', contact: 'email', view: 'people' },
		hint: rename('view', 'public.users_view', 'public.people'),
		sql: 'RENAME TABLE `users_view` TO `people`;',
		deltas: [{ op: 'rename', key: 'views\0["users_view"]', set: { name: 'people' } }],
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

test('generate refuses a foreign key to columns that are not unique, and writes nothing', async () => {
	const flow = createMigrationFlow();
	const users =
		`export const users = mysqlTable('users', { id: int().primaryKey(), email: varchar({ length: 255 }) });`;
	await flow.generate('main', users);
	const before = flow.files('main');

	const posts =
		`export const posts = mysqlTable('posts', { id: int().primaryKey(), author: varchar({ length: 255 }) }, (t) => [
	foreignKey({ name: 'posts_author_fk', columns: [t.author], foreignColumns: [users.email] }),
]);`;
	const error = await flow.tryGenerate('main', `${users}\n${posts}`).catch((e: unknown) => e);

	expect(errorToEnvelope(error)).toMatchObject({
		status: 'error',
		error: { code: 'command_output_error', command: 'generate', stage: 'suggestions', dialect: 'mysql' },
	});
	expect((error as Error).message).toContain('The referenced columns are not guaranteed to be unique together.');
	expect(flow.files('main')).toStrictEqual(before);
});

// Gives the lines of a conflict report with folder names in place of the temporary folder paths.
const reportOf = (message: string) =>
	stripVTControlCharacters(message).replaceAll(/\S*[\\/](?=\d{14}_)/g, '').split('\n');

const usersTable = (column: string, index?: string) =>
	`export const users = mysqlTable('users', { id: int().primaryKey(), ${column}: varchar({ length: 255 }) }${
		index ? `, (t) => [index('${index}').on(t.${column})]` : ''
	});`;
const postsTable = (columns = '') => `export const posts = mysqlTable('posts', { id: int().primaryKey()${columns} });`;
const likesTable = (column: string) => `export const likes = mysqlTable('likes', { ${column}: int() });`;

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

	test('a table and a view that take one name are reported without a schema', async () => {
		const likesView = `export const likes = mysqlView('likes').as((qb) => qb.select().from(users));`;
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
			[[usersTable('email'), postsTable(', body: int()')].join('\n')],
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
