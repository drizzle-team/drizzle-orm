import { afterAll, expect, test } from 'vitest';
import { rename } from '../postgres/migration-flow';
import { createMigrationFlow, forkFlow, step } from './migration-flow';

// Verifies what `generate` writes when it merges several leaves of a sqlite folder, and what `check` reports for the
// result. The merge snapshot lists every leaf as a parent, newest first. Its deltas hold only the change of the
// merge itself, also when a branch has several migrations or the merge renames a column of another branch. A branch
// that arrives after a merge is checked against the snapshots behind the first parent. If it commutes, the next
// `generate` merges it again. If a merge folder is deleted, the next `generate` merges its leaves again. `check`
// warns that a merge is needed when the schema differs from the combined state of several leaves.

// The tests of this file run without TEST_CONFIG_PATH_PREFIX. CI sets the prefix to ./tests/cli/, and drizzle-kit
// adds the prefix in front of the schema path, so the schema file of the flow is not found.
const originalPrefix = process.env.TEST_CONFIG_PATH_PREFIX;
delete process.env.TEST_CONFIG_PATH_PREFIX;
afterAll(() => {
	if (originalPrefix !== undefined) process.env.TEST_CONFIG_PATH_PREFIX = originalPrefix;
});

const table = (name: string, columns = 'id: integer()') =>
	`export const ${name} = sqliteTable('${name}', { ${columns} });`;
const schema = (...tables: string[]) => tables.join('\n');

const users = table('users');
const likes = table('likes');
const groups = table('groups');
const posts = table('posts');
const usersWithEmail = table('users', 'id: integer(), email: text()');

const columnDelta = (tableName: string, name: string) => ({
	op: 'create',
	row: { entityType: 'columns', table: tableName, name },
});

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
	expect(flow.sql('main', folder)).toBe('ALTER TABLE `users` ADD `email` text;');
	expect(flow.leaves('main')).toStrictEqual([folder]);
	expect(flow.state('main', '20260101120002_a')).toStrictEqual(await flow.schemaState(schema(users, likes)));
	expect(flow.state('main', '20260101120003_b')).toStrictEqual(await flow.schemaState(schema(users, groups)));
	expect(flow.state('main', '20260101120004_c')).toStrictEqual(await flow.schemaState(schema(users, posts)));
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(merged));
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', merged)).toMatchObject({ status: 'no_changes' });
});

// Each branch recreates a table of its own. Two recreates of one table conflict in SQLite, because each copies
// the columns of its own branch.
test('a merge composes a branch of several migrations with a newer branch', async () => {
	const t1 = (a: boolean) => table('t1', `id: integer().primaryKey(), a: text()${a ? '.notNull()' : ''}`);
	const t2 = (reference: boolean, body = false, note = false) =>
		table(
			't2',
			`id: integer(), t1Id: integer()${reference ? '.references(() => t1.id)' : ''}`
				+ (body ? ', body: text()' : '') + (note ? ', note: text()' : ''),
		);
	const { flow } = await forkFlow({
		base: t1(false),
		branches: [
			[
				step(schema(t1(false), t2(false))),
				step(schema(t1(false), t2(true))),
				step(schema(t1(false), t2(true, true))),
			],
			[step(t1(true))],
		],
	});
	const merged = schema(t1(true), t2(true, true, true));

	const { folder } = await flow.generate('main', merged);

	expect(flow.snapshot('main', folder).prevIds[0]).toBe(flow.snapshot('main', '20260101120005_b').id);
	expect(flow.snapshot('main', folder)).toMatchObject({ deltas: [columnDelta('t2', 'note')] });
	expect(flow.sql('main', folder)).toBe('ALTER TABLE `t2` ADD `note` text;');
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(merged));
	expect(await flow.tryGenerate('main', merged)).toMatchObject({ status: 'no_changes' });
});

test('a merge that renames a column from another branch stores a rename, and check reads it as a rename', async () => {
	const { flow } = await forkFlow({
		base: users,
		branches: [
			[step(schema(users, table('likes', 'id: integer(), c: text()')))],
			[step(schema(users, groups))],
		],
	});
	flow.branch('late', 'a');

	const { folder } = await flow.generate(
		'main',
		schema(users, groups, table('likes', 'id: integer(), d: text()')),
		{ hints: [rename('column', 'public.likes.c', 'public.likes.d')] },
	);

	// The first parent is the leaf of branch b. The table `likes` comes from branch a, so the column likes.c
	// exists only in the combined state, and the merge still stores a rename for it.
	expect(flow.snapshot('main', folder).prevIds[0]).toBe(flow.snapshot('main', '20260101120003_b').id);
	expect(flow.deltas('main', folder)).toStrictEqual([
		{ op: 'rename', key: 'columns\0["likes","c"]', set: { name: 'd' } },
	]);
	expect(flow.sql('main', folder)).toBe('ALTER TABLE `likes` RENAME COLUMN `c` TO `d`;');

	await flow.generate('late', schema(users, table('likes', 'id: integer(), c: text().notNull()')));
	flow.merge('main', 'late');

	expect(await flow.check('main')).toMatchObject({
		status: 'conflicts',
		folders: ['20260101120004_main', '20260101120005_late'],
	});
});

test('a branch that arrives after a merge is compared with the snapshots behind the first parent', async () => {
	const flow = createMigrationFlow();
	const usersWithIntEmail = table('users', 'id: integer(), email: integer()');
	await flow.generate('main', users);
	flow.branch('a', 'main');
	flow.branch('b', 'main');
	flow.branch('late', 'main');
	await flow.generate('a', schema(users, likes));
	await flow.generate('b', usersWithIntEmail);
	flow.merge('main', 'a', 'b');
	await flow.generate('main', schema(usersWithIntEmail, likes, posts));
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
	expect(flow.sql('main', folder)).toBe('CREATE TABLE `posts` (\n\t`id` integer\n);\n');
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(redo));
});

test('check warns that a merge is needed when the schema differs from the combined state of the leaves', async () => {
	const { flow } = await forkFlow({
		base: users,
		branches: [[step(schema(users, likes))], [step(schema(users, groups))]],
	});

	expect(await flow.schemaWarnings('main', schema(users, likes, groups))).toStrictEqual([]);
	const warnings = await flow.schemaWarnings('main', schema(usersWithEmail, likes, groups));
	expect(warnings).toStrictEqual([{
		kind: 'merge_needed',
		message: 'The migrations folder has 2 branches that are not merged: 20260101120002_a, 20260101120003_b. The '
			+ 'schema differs from their combined state, so a merge migration is needed. Run drizzle-kit generate '
			+ '--explain to see the difference, and drizzle-kit generate to write the merge migration.',
	}]);

	await flow.generate('main', schema(usersWithEmail, likes, groups));
	expect(await flow.schemaWarnings('main', schema(usersWithEmail, likes, groups))).toStrictEqual([]);
});
