import { runCheck } from 'src/cli/schema';
import { afterAll, expect, test } from 'vitest';
import { rename } from '../postgres/migration-flow';
import { forkFlow, step } from './merge-pairs';
import { createMigrationFlow, schemaFile, table } from './migration-flow';

// The tests of this file run without TEST_CONFIG_PATH_PREFIX. CI sets the prefix to ./tests/cli/, and drizzle-kit
// adds the prefix in front of the schema path, so the schema file of the flow is not found.
const originalPrefix = process.env.TEST_CONFIG_PATH_PREFIX;
delete process.env.TEST_CONFIG_PATH_PREFIX;
afterAll(() => {
	if (originalPrefix !== undefined) process.env.TEST_CONFIG_PATH_PREFIX = originalPrefix;
});

// Verifies what `generate` writes when it merges several leaves of an mssql folder, and what `check` reports for the
// result. The merge snapshot lists every leaf as a parent, newest first. Its deltas hold only the change of the
// merge itself, also when a branch has several migrations, moves a table to another schema, or the merge renames a
// column of another branch. A branch that arrives after a merge is checked against the snapshots behind the first
// parent. If it commutes, the next `generate` merges it again. If a merge folder is deleted, the next `generate`
// merges its leaves again. `check` warns that a merge is needed when the schema differs from the combined state of
// several leaves.

const schema = (...tables: string[]) => tables.join('\n');

const users = table('users');
const likes = table('likes');
const groups = table('groups');
const posts = table('posts');
const usersWithEmail = table('users', 'id: int(), email: int()');

const columnDelta = (tableName: string, name: string, schemaName = 'dbo') => ({
	op: 'create',
	row: { entityType: 'columns', schema: schemaName, table: tableName, name },
});

const deltasOf = (flow: ReturnType<typeof createMigrationFlow>, folder: string) => {
	const snapshot = flow.snapshot('main', folder);
	if (snapshot.type !== 'diff') throw new Error(`${folder} is a ${snapshot.type} snapshot.`);
	return snapshot.deltas;
};

test('a merge of three leaves lists every leaf, newest first, and holds only the new change', async () => {
	const { flow } = await forkFlow({
		base: users,
		branches: [[step(schema(users, likes))], [step(schema(users, groups))], [step(schema(users, posts))]],
	});
	const merged = schema(usersWithEmail, likes, groups, posts);

	const { folder } = await flow.generate('main', merged);

	expect(folder).toBe('20260101120005_main');
	expect(flow.snapshot('main', folder)).toMatchObject({
		type: 'diff',
		prevIds: ['20260101120004_c', '20260101120003_b', '20260101120002_a'].map((it) => flow.snapshot('main', it).id),
		deltas: [columnDelta('users', 'email')],
	});
	expect(flow.sql('main', folder)).toBe('ALTER TABLE [users] ADD [email] int;');
	expect(flow.leaves('main')).toStrictEqual([folder]);
	expect(flow.state('main', '20260101120002_a')).toStrictEqual(await flow.schemaState(schema(users, likes)));
	expect(flow.state('main', '20260101120003_b')).toStrictEqual(await flow.schemaState(schema(users, groups)));
	expect(flow.state('main', '20260101120004_c')).toStrictEqual(await flow.schemaState(schema(users, posts)));
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(merged));
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', merged)).toMatchObject({ status: 'no_changes' });
});

test('a merge of a table move, a column rename and a new view in two schemas holds only the new change', async () => {
	const analytics = `export const analytics = mssqlSchema('analytics');`;
	const movedUsers = (columns = 'id: int()') => `export const users = analytics.table('users', { ${columns} });`;
	const tags = (column: string) => table('tags', `id: int(), ${column}: int()`);
	const tagNames = `export const tagNames = analytics.view('tag_names', { label: int() })`
		+ '.as(sql`select [label] from [dbo].[tags]`);';
	const { flow } = await forkFlow({
		base: schema(analytics, users, tags('title'), posts),
		branches: [
			[step(schema(analytics, movedUsers(), tags('title'), posts), rename('table', 'dbo.users', 'analytics.users'))],
			[step(schema(analytics, users, tags('label'), posts), rename('column', 'dbo.tags.title', 'dbo.tags.label'))],
			[step(schema(
				analytics,
				users,
				tags('title'),
				posts,
				`export const v = mssqlView('post_ids', { id: int() })`
					+ '.as(sql`select [id] from [dbo].[posts]`);',
			))],
		],
	});
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	const merged = schema(
		analytics,
		movedUsers('id: int(), email: int()'),
		tags('label'),
		posts,
		`export const v = mssqlView('post_ids', { id: int() }).as(sql\`select [id] from [dbo].[posts]\`);`,
		tagNames,
	);

	const { folder } = await flow.generate('main', merged);

	expect(flow.snapshot('main', folder).prevIds).toStrictEqual(
		['20260101120004_c', '20260101120003_b', '20260101120002_a'].map((it) => flow.snapshot('main', it).id),
	);
	expect(deltasOf(flow, folder)).toMatchObject([
		columnDelta('users', 'email', 'analytics'),
		{ op: 'create', row: { entityType: 'views', schema: 'analytics', name: 'tag_names' } },
	]);
	expect(deltasOf(flow, '20260101120002_a')).toStrictEqual([
		{ op: 'rename', key: 'tables\0["dbo","users"]', set: { schema: 'analytics' } },
	]);
	expect(flow.sql('main', folder)).toBe(
		'ALTER TABLE [analytics].[users] ADD [email] int;--> statement-breakpoint\n'
			+ 'CREATE VIEW [analytics].[tag_names] AS select [label] from [dbo].[tags];',
	);
	expect(flow.leaves('main')).toStrictEqual([folder]);
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(merged));
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', merged)).toMatchObject({ status: 'no_changes' });
});

test('a merge composes a branch of several migrations with a newer branch', async () => {
	const t1 = (a: boolean, b: boolean) =>
		table('t1', `id: int().primaryKey(), a: int()${a ? '.notNull()' : ''}, b: int()${b ? '.notNull()' : ''}`);
	const t2 = (reference: boolean, note = false) =>
		table('t2', `id: int(), t1Id: int()${reference ? '.references(() => t1.id)' : ''}${note ? ', note: int()' : ''}`);
	const { flow } = await forkFlow({
		base: t1(false, false),
		branches: [
			[
				step(schema(t1(false, false), t2(false))),
				step(schema(t1(false, false), t2(true))),
				step(schema(t1(false, true), t2(true))),
			],
			[step(t1(true, false))],
		],
	});
	const merged = schema(t1(true, true), t2(true, true));

	const { folder } = await flow.generate('main', merged);

	expect(flow.snapshot('main', folder).prevIds[0]).toBe(flow.snapshot('main', '20260101120005_b').id);
	expect(flow.snapshot('main', folder)).toMatchObject({ deltas: [columnDelta('t2', 'note')] });
	expect(flow.sql('main', folder)).toBe('ALTER TABLE [t2] ADD [note] int;');
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(merged));
	expect(await flow.tryGenerate('main', merged)).toMatchObject({ status: 'no_changes' });
});

test('a merge that renames a column from another branch stores a rename, and check reads it as a rename', async () => {
	const { flow } = await forkFlow({
		base: users,
		branches: [
			[step(schema(users, table('likes', 'id: int(), c: int()')))],
			[step(schema(users, groups))],
		],
	});
	flow.branch('late', 'a');

	const { folder } = await flow.generate(
		'main',
		schema(users, groups, table('likes', 'id: int(), d: int()')),
		{ hints: [rename('column', 'dbo.likes.c', 'dbo.likes.d')] },
	);

	// The first parent is the leaf of branch b. The table `likes` comes from branch a, so the column likes.c
	// exists only in the combined state, and the merge still stores a rename for it.
	expect(flow.snapshot('main', folder).prevIds[0]).toBe(flow.snapshot('main', '20260101120003_b').id);
	expect(deltasOf(flow, folder)).toStrictEqual([
		{ op: 'rename', key: 'columns\0["dbo","likes","c"]', set: { name: 'd' } },
	]);
	expect(flow.sql('main', folder)).toBe(`EXEC sp_rename 'likes.c', [d], 'COLUMN';`);

	await flow.generate('late', schema(users, table('likes', 'id: int(), c: int().notNull()')));
	flow.merge('main', 'late');

	expect(await flow.check('main')).toMatchObject({
		status: 'conflicts',
		folders: ['20260101120004_main', '20260101120005_late'],
	});
});

test('a branch that arrives after a merge is compared with the snapshots behind the first parent', async () => {
	const flow = createMigrationFlow();
	const usersWithTextEmail = table('users', 'id: int(), email: text()');
	await flow.generate('main', users);
	flow.branch('a', 'main');
	flow.branch('b', 'main');
	flow.branch('late', 'main');
	await flow.generate('a', schema(users, likes));
	await flow.generate('b', usersWithTextEmail);
	flow.merge('main', 'a', 'b');
	await flow.generate('main', schema(usersWithTextEmail, likes, posts));
	await flow.generate('late', usersWithEmail);
	flow.merge('main', 'late');

	const result = await flow.check('main');

	expect(flow.snapshot('main', '20260101120004_main').prevIds[0]).toBe(flow.snapshot('main', '20260101120003_b').id);
	// Branch b and branch late both add the column users.email, so the second ADD fails on the database.
	expect(result).toMatchObject({ status: 'conflicts', folders: ['20260101120004_main', '20260101120005_late'] });
});

test('a branch that arrives after a merge and commutes merges again', async () => {
	const flow = createMigrationFlow();
	const tags = table('tags');
	await flow.generate('main', users);
	flow.branch('a', 'main');
	flow.branch('b', 'main');
	flow.branch('late', 'main');
	await flow.generate('a', schema(users, likes));
	await flow.generate('b', schema(users, groups));
	flow.merge('main', 'a', 'b');
	await flow.generate('main', schema(users, likes, groups, posts));
	await flow.generate('late', schema(users, tags));
	flow.merge('main', 'late');
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	const merged = schema(usersWithEmail, likes, groups, posts, tags);

	const { folder } = await flow.generate('main', merged);

	expect(folder).toBe('20260101120006_main');
	expect(flow.snapshot('main', folder)).toMatchObject({
		prevIds: ['20260101120005_late', '20260101120004_main'].map((it) => flow.snapshot('main', it).id),
		deltas: [columnDelta('users', 'email')],
	});
	expect(flow.state('main', '20260101120004_main')).toStrictEqual(
		await flow.schemaState(schema(users, likes, groups, posts)),
	);
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(merged));
	expect(flow.leaves('main')).toStrictEqual([folder]);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
});

test('deleting a merge reopens its branches, and the next generate merges them again', async () => {
	const { flow } = await forkFlow({
		base: users,
		branches: [[step(schema(users, likes))], [step(schema(users, groups))]],
	});
	await flow.generate('main', schema(usersWithEmail, likes, groups));
	flow.deleteFolder('main', '20260101120004_main');

	expect(flow.leaves('main')).toStrictEqual(['20260101120002_a', '20260101120003_b']);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });

	const redo = schema(users, likes, groups, posts);
	const { folder } = await flow.generate('main', redo);

	expect(folder).toBe('20260101120005_main');
	expect(flow.snapshot('main', folder).prevIds).toStrictEqual(
		['20260101120003_b', '20260101120002_a'].map((it) => flow.snapshot('main', it).id),
	);
	expect(flow.sql('main', folder)).toBe('CREATE TABLE [posts] (\n\t[id] int\n);\n');
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(redo));
});

test('check warns that a merge is needed when the schema differs from the combined state of the leaves', async () => {
	const { flow } = await forkFlow({
		base: users,
		branches: [[step(schema(users, likes))], [step(schema(users, groups))]],
	});
	const schemaWarnings = async (source: string) => {
		const result = await flow.atTime(undefined, () =>
			runCheck({
				out: flow.dirOf('main'),
				dialect: 'mssql',
				schema: schemaFile(source),
				output: 'json',
			}));
		return result.warnings ?? [];
	};

	expect(await schemaWarnings(schema(users, likes, groups))).toStrictEqual([]);
	expect(await schemaWarnings(schema(usersWithEmail, likes, groups))).toStrictEqual([{
		kind: 'merge_needed',
		message: 'The migrations folder has 2 branches that are not merged: 20260101120002_a, 20260101120003_b. The '
			+ 'schema differs from their combined state, so a merge migration is needed. Run drizzle-kit generate '
			+ '--explain to see the difference, and drizzle-kit generate to write the merge migration.',
	}]);

	await flow.generate('main', schema(usersWithEmail, likes, groups));
	expect(await schemaWarnings(schema(usersWithEmail, likes, groups))).toStrictEqual([]);
});
