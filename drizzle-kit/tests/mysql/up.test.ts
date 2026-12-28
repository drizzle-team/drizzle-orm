import { randomUUID } from 'crypto';
import { join } from 'path';
import { errorToEnvelope } from 'src/cli/errors';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import type { MysqlEntity } from 'src/dialects/mysql/ddl';
import { deltaFormats } from 'src/migrations/registry';
import { originUUID } from 'src/utils';
import { expect, test } from 'vitest';
import { createUpFlow, schemaFile } from './migration-flow';

// Verifies that `up` converts the mysql folders that drizzle-kit 1.0.0 betas wrote: format 6 in migration folders,
// and format 6 with `prevId` in a journal folder (1.0.0-beta.1). Every converted snapshot must reconstruct to the full state of its old file, an old rename must become one
// rename delta, and `check` and `generate` must work on the converted folder. When `up` refuses a folder, it
// changes no file.

const format = deltaFormats.mysql;

const usersSchema = (table: string, contact: string) =>
	`export const users = mysqlTable('${table}', { id: int().primaryKey(), ${contact}: varchar({ length: 255 }) }, (t) => [
	index('users_contact_idx').on(t.${contact}),
]);`;

const rowsOf = async (source: string) => (await format.loadSchema([schemaFile(source)])).ddl!.entities.list();

// A format 6 file as drizzle-kit 1.0.0-beta.2 and later wrote it.
const format6 = (id: string, prevIds: string[], ddl: MysqlEntity[], renames: string[] = []) => ({
	version: '6',
	dialect: 'mysql',
	id,
	prevIds,
	ddl,
	renames,
});

test('up converts a format 6 folder and turns its rename strings into rename deltas', async () => {
	const flow = createUpFlow();
	const ids = [randomUUID(), randomUUID(), randomUUID()];
	const states = [
		await rowsOf(usersSchema('users', 'email')),
		await rowsOf(usersSchema('users', 'contact')),
		await rowsOf(usersSchema('accounts', 'contact')),
	];
	const folders = ['20260101120001_init', '20260101120002_contact', '20260101120003_accounts'];
	flow.write({
		// pull wrote the first file of a folder with no parent, and generate wrote it with the parent `originUUID`.
		[`${folders[0]}/snapshot.json`]: format6(ids[0], [], states[0]),
		[`${folders[0]}/migration.sql`]: '',
		[`${folders[1]}/snapshot.json`]: format6(ids[1], [ids[0]], states[1], ['users.email->users.contact']),
		[`${folders[1]}/migration.sql`]: '',
		[`${folders[2]}/snapshot.json`]: format6(ids[2], [ids[1]], states[2], ['users->accounts']),
		[`${folders[2]}/migration.sql`]: '',
	});

	await expect(flow.check('main')).rejects.toThrow('please run "drizzle-kit up"');
	expect(await flow.up('main')).toHaveLength(3);

	const snapshots = folders.map((folder) => flow.snapshot('main', folder));
	expect(snapshots.map((it) => [it.id, it.type, it.version, it.prevIds])).toStrictEqual([
		[ids[0], 'base', '7', [originUUID]],
		[ids[1], 'diff', '7', [ids[0]]],
		[ids[2], 'diff', '7', [ids[1]]],
	]);
	for (const it of snapshots) expect(format.validate(it).status).toBe('valid');
	expect(flow.deltas('main', folders[1])).toStrictEqual([
		{ op: 'rename', key: 'columns\0["users","email"]', set: { name: 'contact' } },
	]);
	expect(flow.deltas('main', folders[2])).toStrictEqual([
		{ op: 'rename', key: 'tables\0["users"]', set: { name: 'accounts' } },
	]);
	for (const [idx, folder] of folders.entries()) {
		expect(flow.state('main', folder)).toStrictEqual(normalizeDDL(states[idx]));
	}

	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', usersSchema('accounts', 'contact'))).toMatchObject({ status: 'no_changes' });
	const before = flow.files('main');
	expect(await flow.up('main')).toStrictEqual([]);
	expect(flow.files('main')).toStrictEqual(before);
	const { folder } = await flow.generate(
		'main',
		`${usersSchema('accounts', 'contact')}\nexport const posts = mysqlTable('posts', { id: int() });`,
	);
	expect(flow.sql('main', folder)).toBe('CREATE TABLE `posts` (\n\t`id` int\n);\n');
});

// drizzle-kit 1.0.0-beta.1 wrote format 6 files with one parent in `prevId`, in the journal layout of 0.x.
test('up converts a format 6 journal folder whose files store the parent in prevId', async () => {
	const flow = createUpFlow();
	const ids = [randomUUID(), randomUUID()];
	const states = [await rowsOf(usersSchema('users', 'email')), await rowsOf(usersSchema('users', 'contact'))];
	const { prevIds: _, ...first } = format6(ids[0], [], states[0]);
	const { prevIds: __, ...second } = format6(ids[1], [], states[1]);
	flow.write({
		'meta/_journal.json': {
			version: '7',
			dialect: 'mysql',
			entries: [
				{ idx: 0, version: '6', when: Date.UTC(2025, 10, 3, 12, 0, 0), tag: '0000_init', breakpoints: true },
				{ idx: 1, version: '6', when: Date.UTC(2025, 10, 3, 12, 0, 5), tag: '0001_contact', breakpoints: true },
			],
		},
		'meta/0000_snapshot.json': { ...first, prevId: originUUID },
		'meta/0001_snapshot.json': { ...second, prevId: ids[0] },
		'0000_init.sql': 'CREATE TABLE `users` (`id` int PRIMARY KEY, `email` varchar(255));',
		'0001_contact.sql': 'ALTER TABLE `users` RENAME COLUMN `email` TO `contact`;',
	});

	await flow.up('main');

	const folders = flow.folders('main');
	expect(folders).toHaveLength(2);
	expect(folders.map((folder) => [flow.snapshot('main', folder).id, flow.snapshot('main', folder).prevIds]))
		.toStrictEqual([[ids[0], [originUUID]], [ids[1], [ids[0]]]]);
	expect(flow.sql('main', folders[1])).toBe('ALTER TABLE `users` RENAME COLUMN `email` TO `contact`;');
	for (const [idx, folder] of folders.entries()) {
		expect(flow.state('main', folder)).toStrictEqual(normalizeDDL(states[idx]));
	}
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', usersSchema('users', 'contact'))).toMatchObject({ status: 'no_changes' });
});

// Two branches of an old fork created the column `likes.value` with different types, so the merge has no combined
// state.
test('up refuses an old merge whose branches created one column with different types, and changes no file', async () => {
	const flow = createUpFlow();
	const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
	const users = await rowsOf(usersSchema('users', 'email'));
	const likes = (type: string) =>
		`${usersSchema('users', 'email')}\nexport const likes = mysqlTable('likes', { value: ${type} });`;
	const folders = ['20260101120001_init', '20260101120002_a', '20260101120003_b', '20260101120004_merge'];
	flow.write({
		[`${folders[0]}/snapshot.json`]: format6(ids[0], [originUUID], users),
		[`${folders[1]}/snapshot.json`]: format6(ids[1], [ids[0]], await rowsOf(likes('int()'))),
		[`${folders[2]}/snapshot.json`]: format6(ids[2], [ids[0]], await rowsOf(likes('varchar({ length: 255 })'))),
		[`${folders[3]}/snapshot.json`]: format6(ids[3], [ids[1], ids[2]], await rowsOf(likes('int()'))),
		...Object.fromEntries(folders.map((folder) => [`${folder}/migration.sql`, ''])),
	});
	const before = flow.files('main');

	const error = await flow.up('main').catch((e: unknown) => e);

	expect((error as Error).message).toMatch(
		/^Cannot convert the migrations folder to snapshot format 7: the merge in migration 20260101120004_merge cannot be reconstructed\. .+ No file was changed\. Snapshot format 7 does not support a merge of such branches\. Delete the merge migration 20260101120004_merge, /,
	);
	expect(errorToEnvelope(error)).toStrictEqual({
		status: 'error',
		error: {
			code: 'command_output_error',
			command: 'up',
			kind: 'history',
			snapshot: expect.stringContaining(join(folders[3], 'snapshot.json')),
		},
	});
	expect(flow.files('main')).toStrictEqual(before);
});
