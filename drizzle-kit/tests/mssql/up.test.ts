import { readFileSync } from 'fs';
import { join } from 'path';
import { errorToEnvelope } from 'src/cli/errors';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { deltaFormats } from 'src/migrations/registry';
import { originUUID } from 'src/utils';
import { expect, test } from 'vitest';
import { createMigrationFlow } from './migration-flow';
import { finalSchema } from './up-fixtures/schema';

// Verifies that `up` converts a format 2 mssql folder to format 3. The fixture folder `up-fixtures/format2` was
// written by the generate command of drizzle-kit before format 3: it creates two tables and a view, renames a
// table together with one of its columns, renames a column, a view, an index, a check and a unique constraint,
// moves a table and a view to another schema, and changes defaults, checks and indexes. The fixture folders
// `up-fixtures/fork` and `up-fixtures/fork-conflict` were written by the same command on two git branches and
// after their merge.

const format = deltaFormats.mssql;
const fixture = join(__dirname, 'up-fixtures', 'format2');

const fixtureFolders = [
	'20260101120001_init',
	'20260101120002_accounts',
	'20260101120003_renames',
	'20260101120004_archive',
	'20260101120005_defaults',
];

const storedSnapshot = (folder: string) => JSON.parse(readFileSync(join(fixture, folder, 'snapshot.json'), 'utf8'));

const deltasOf = (flow: ReturnType<typeof createMigrationFlow>, folder: string) => {
	const snapshot = flow.snapshot('main', folder);
	return snapshot.type === 'diff' ? snapshot.deltas : [];
};

const seededFlow = () => {
	const flow = createMigrationFlow();
	flow.seed('main', fixture);
	return flow;
};

test('up converts a format 2 folder, and every converted snapshot reconstructs to its old state', async () => {
	const flow = seededFlow();

	await expect(flow.check('main')).rejects.toThrow('please run "drizzle-kit up"');
	expect(await flow.up('main')).toHaveLength(5);

	const stored = fixtureFolders.map(storedSnapshot);
	const snapshots = fixtureFolders.map((folder) => flow.snapshot('main', folder));
	expect(snapshots.map((it) => [it.id, it.version, it.prevIds])).toStrictEqual([
		[stored[0].id, '3', [originUUID]],
		...stored.slice(1).map((it) => [it.id, '3', it.prevIds]),
	]);
	for (const it of snapshots) expect(format.validate(it).status).toBe('valid');
	for (const [idx, folder] of fixtureFolders.entries()) {
		expect(flow.state('main', folder), folder).toStrictEqual(normalizeDDL(stored[idx].ddl));
	}

	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', finalSchema)).toMatchObject({ status: 'no_changes' });
	const before = flow.files('main');
	expect(await flow.up('main')).toStrictEqual([]);
	expect(flow.files('main')).toStrictEqual(before);
});

// The old generate command kept the generated names of a renamed table in the database and in the snapshot, for
// example `users_pkey` of the table `accounts`. The footprints of the converted snapshots must name the same
// statements as the SQL that the old command wrote, so a constraint that the SQL kept is not dropped and created.
test('the converted footprints match the statements of the old SQL', async () => {
	const flow = seededFlow();
	await flow.up('main');

	const statementTypes = (folder: string) => flow.footprints('main', folder).map((it) => it.statementType);
	expect(fixtureFolders.slice(1).map(statementTypes)).toStrictEqual([
		['rename_table', 'drop_check', 'rename_column', 'add_check'],
		['rename_view', 'rename_column', 'rename_index', 'rename_check', 'rename_unique'],
		['move_view', 'move_table'],
		['drop_default', 'add_column', 'create_default', 'create_index', 'add_check'],
	]);
	expect(deltasOf(flow, '20260101120002_accounts')).toStrictEqual([
		{ op: 'rename', key: 'tables\0["dbo","users"]', set: { name: 'accounts' } },
		{ op: 'rename', key: 'columns\0["dbo","accounts","name"]', set: { name: 'full_name' } },
		{ op: 'alter', key: 'checks\0["dbo","accounts","users_age_check"]', set: { value: '[accounts].[age] > 0' } },
	]);
	expect(deltasOf(flow, '20260101120004_archive')).toStrictEqual([
		{ op: 'rename', key: 'tables\0["dbo","posts"]', set: { schema: 'archive' } },
		{ op: 'rename', key: 'views\0["dbo","current_users"]', set: { schema: 'archive' } },
	]);
	const constraints = flow.state('main', '20260101120004_archive').map((it) => JSON.parse(it))
		.filter((it) => it.table === 'accounts' && it.entityType !== 'columns');
	expect(constraints.map((it) => it.name).sort()).toStrictEqual([
		'accounts_age_check',
		'accounts_age_idx',
		'users_code_key',
		'users_name_default',
		'users_pkey',
	]);
});

test('up refuses a folder with a deleted middle migration, with the reason and the fix, and changes no file', async () => {
	const flow = seededFlow();
	const missing = storedSnapshot('20260101120003_renames').id;
	flow.deleteFolder('main', '20260101120003_renames');
	const before = flow.files('main');

	const error = await flow.up('main').catch((e: unknown) => e);

	expect((error as Error).message).toBe(
		'Cannot convert the migrations folder to snapshot format 3: a migration was deleted in the middle of the '
			+ `history. Migration 20260101120004_archive follows the snapshot ${missing}, and no migration in the folder `
			+ 'has this snapshot. No file was changed. Restore the missing migration from git. If that is not possible, '
			+ 'delete 20260101120004_archive and every later migration, run drizzle-kit up, and generate them again.',
	);
	expect(errorToEnvelope(error)).toStrictEqual({
		status: 'error',
		error: {
			code: 'command_output_error',
			command: 'up',
			kind: 'history',
			snapshot: expect.stringContaining(join('20260101120004_archive', 'snapshot.json')),
			parentId: missing,
		},
	});
	expect(flow.files('main')).toStrictEqual(before);
});

// A folder that `up` converted once and that later got an old file again, for example from a git merge of a
// branch that did not run `up`.
test('up converts the old file of a folder that also holds converted files', async () => {
	const flow = seededFlow();
	await flow.up('main');
	const converted = flow.files('main');
	const folder = '20260101120005_defaults';
	flow.overwriteSnapshot('main', folder, readFileSync(join(fixture, folder, 'snapshot.json'), 'utf8'));

	expect(await flow.up('main')).toHaveLength(1);

	expect(flow.files('main')).toStrictEqual(converted);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
});

// The old generate command wrote a snapshot after a git merge with every leaf as a parent. The fixture
// `up-fixtures/fork` has two branches: one adds `users.email`, the other adds the table `posts`. The old SQL of the
// merge adds `users.email` again, because the old command diffed against the last file only.
test('up converts an old merge snapshot to a merge of the two branches', async () => {
	const flow = createMigrationFlow();
	const forkFixture = join(__dirname, 'up-fixtures', 'fork');
	flow.seed('main', forkFixture);
	const folders = flow.folders('main');
	const stored = folders.map((folder) => JSON.parse(readFileSync(join(forkFixture, folder, 'snapshot.json'), 'utf8')));

	await flow.up('main');

	expect(flow.snapshot('main', '20260101120004_merge').prevIds).toStrictEqual([stored[2].id, stored[1].id]);
	expect(flow.footprints('main', '20260101120004_merge')).toStrictEqual([]);
	for (const [idx, folder] of folders.entries()) {
		expect(flow.state('main', folder), folder).toStrictEqual(normalizeDDL(stored[idx].ddl));
	}
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(
		await flow.tryGenerate(
			'main',
			`export const users = mssqlTable('users', { id: int().primaryKey(), name: text(), email: text() });
export const posts = mssqlTable('posts', { id: int().primaryKey(), authorId: int().references(() => users.id) });`,
		),
	).toMatchObject({ status: 'no_changes' });
});

// In `up-fixtures/fork-conflict` both branches create the table `likes`, one with an int column `value` and one
// with a text column `value`, so the merge has no combined state. `up` finds this after it has converted the
// snapshots before the merge, and it must write none of them.
test('up refuses an old merge whose branches created one column with different types, and changes no file', async () => {
	const flow = createMigrationFlow();
	flow.seed('main', join(__dirname, 'up-fixtures', 'fork-conflict'));
	const before = flow.files('main');

	const error = await flow.up('main').catch((e: unknown) => e);

	expect((error as Error).message).toMatch(
		/^Cannot convert the migrations folder to snapshot format 3: the merge in migration 20260101120004_merge cannot be reconstructed\. .+ No file was changed\. Snapshot format 3 does not support a merge of such branches\. Delete the merge migration 20260101120004_merge, /,
	);
	expect(errorToEnvelope(error)).toStrictEqual({
		status: 'error',
		error: {
			code: 'command_output_error',
			command: 'up',
			kind: 'history',
			snapshot: expect.stringContaining(join('20260101120004_merge', 'snapshot.json')),
		},
	});
	expect(flow.files('main')).toStrictEqual(before);
});
