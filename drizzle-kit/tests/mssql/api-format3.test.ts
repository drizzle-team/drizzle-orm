import { int, mssqlTable, text } from 'drizzle-orm/mssql-core';
import { readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { type MssqlSchemaState, validateSnapshot } from 'src/dialects/mssql/snapshot';
import { generateDrizzleJson, generateMigration, reconstruct, up } from 'src/payload/mssql';
import { originUUID as ORIGIN } from 'src/utils';
import { expect, test } from 'vitest';
import { forkFlow, step } from './merge-pairs';
import { createMigrationFlow, schemaFile } from './migration-flow';
import { finalSchema } from './up-fixtures/schema';

// Verifies the functions of the `drizzle-kit/payload/mssql` entry point. `generateDrizzleJson` returns a schema
// state, and `generateMigration` gives the SQL between two states of format 1, 2 or 3 and rejects a diff
// snapshot. It also returns the snapshot of the migration. `up` converts a folder of full states to base and diff
// snapshots. `reconstruct` rebuilds the state of a snapshot from the snapshot files of a migrations folder, and its
// errors have the same messages as the CLI commands. The tests write these folders with the real `generate`
// command in temporary directories. Each schema is a table object for the API and the same source text for the
// CLI flow.

type MigrationFlow = ReturnType<typeof createMigrationFlow>;

const users = mssqlTable('users', { id: int() });
const likes = mssqlTable('likes', { id: int() });
const posts = mssqlTable('posts', { id: int() });
const v1 = { users };
const v2 = { users: mssqlTable('users', { id: int(), email: text() }) };
const v3 = { users: mssqlTable('users', { id: int(), email: text(), age: int() }) };

const usersSource = `export const users = mssqlTable('users', { id: int() });`;
const likesSource = `export const likes = mssqlTable('likes', { id: int() });`;
const postsSource = `export const posts = mssqlTable('posts', { id: int() });`;
const v2Source = `export const users = mssqlTable('users', { id: int(), email: text() });`;
const v3Source = `export const users = mssqlTable('users', { id: int(), email: text(), age: int() });`;

const rowsOf = async (schema: Record<string, unknown>) => normalizeDDL((await generateDrizzleJson(schema)).ddl);

const format2 = (state: MssqlSchemaState) => ({
	version: '2',
	dialect: 'mssql',
	id: state.id,
	prevIds: state.prevIds,
	ddl: state.ddl,
	renames: [],
});

// The snapshot files of a fixture folder that drizzle-kit of format 1 or 2 wrote, under their folder names.
const fixtureFiles = (name: string): Record<string, any> => {
	const dir = join(__dirname, 'up-fixtures', name);
	return Object.fromEntries(
		readdirSync(dir).sort().map((folder) => [
			folder,
			JSON.parse(readFileSync(join(dir, folder, 'snapshot.json'), 'utf8')),
		]),
	);
};

const folderFiles = (flow: MigrationFlow, branch: string) =>
	Object.fromEntries(flow.folders(branch).map((folder) => [folder, flow.snapshot(branch, folder)]));

const reconstructFix = (folder: string) =>
	`Restore the migration folder from git, or delete ${folder} and every later migration, then run generate again.`;

const createUsers = ['CREATE TABLE [users] (\n\t[id] int\n);\n'];
const addEmail = ['ALTER TABLE [users] ADD [email] text;'];
const dropEmail = ['ALTER TABLE [users] DROP COLUMN [email];'];
const addAge = 'ALTER TABLE [users] ADD [age] int;';

test('generateDrizzleJson returns a schema state, which is not a snapshot', async () => {
	const state = await generateDrizzleJson(v1);

	expect(Object.keys(state).sort()).toStrictEqual(['ddl', 'dialect', 'id', 'prevIds', 'version']);
	expect(state).toMatchObject({ version: '3', dialect: 'mssql', prevIds: [ORIGIN] });
	expect(state.ddl).toContainEqual(expect.objectContaining({ entityType: 'tables', name: 'users' }));
	expect(await generateDrizzleJson(v1, '')).toMatchObject({ prevIds: [ORIGIN] });
	expect(validateSnapshot(state).status).not.toBe('valid');
});

test('generateDrizzleJson with a prevId returns a schema state with that parent', async () => {
	const parent = await generateDrizzleJson(v1);

	const single = await generateDrizzleJson(v2, parent.id);

	expect(single.prevIds).toStrictEqual([parent.id]);
	expect((await generateMigration(parent, single)).sqlStatements).toStrictEqual(addEmail);
});

// Payload CMS saves each state as a JSON file, reads the newest file back as the previous state, and asks for the
// SQL in both directions.
test('generateMigration gives the up and the down SQL for a state that was saved as JSON', async () => {
	const before = JSON.parse(JSON.stringify(await generateDrizzleJson(v1)));
	const after = await generateDrizzleJson(v2);

	expect((await generateMigration(before, after)).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(after, before)).sqlStatements).toStrictEqual(dropEmail);
});

test('generateMigration ignores the id, the parents and the type of its arguments', async () => {
	const before = await generateDrizzleJson(v1);
	const after = await generateDrizzleJson(v2, 'not-the-id-of-before');
	const base = { ...before, type: 'base', id: after.id, prevIds: [after.id] };

	expect((await generateMigration(base, after)).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(after, base)).sqlStatements).toStrictEqual(dropEmail);
});

// Payload CMS stored the states that drizzle-kit 1.0.0-rc.6 and older returned, which are of format 2.
test('generateMigration takes format 2 states in either argument position', async () => {
	const before = await generateDrizzleJson(v1);
	const after = await generateDrizzleJson(v2);

	expect((await generateMigration(format2(before), format2(after))).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(format2(before), after)).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(after, format2(before))).sqlStatements).toStrictEqual(dropEmail);
});

// drizzle-kit wrote format 1 until 2025-12-15. The first snapshot of the fixture folder creates the tables and the
// view, and the last one holds the schema of `up-fixtures/schema.ts`.
test('generateMigration converts a format 1 state in either argument position', async () => {
	const files = Object.values(fixtureFiles('format1'));
	const empty = await generateDrizzleJson({});
	const final = await generateDrizzleJson(await import(resolve(schemaFile(finalSchema))));

	expect(files.map((it) => it.version)).toStrictEqual(['1', '1', '1', '1', '1']);
	expect((await generateMigration(files.at(-1), final)).sqlStatements).toStrictEqual([]);
	expect((await generateMigration(empty, files[0])).sqlStatements).toContain('CREATE SCHEMA [archive];\n');
	expect((await generateMigration(files[0], empty)).sqlStatements).toContain('DROP SCHEMA [archive];\n');
});

test('generateMigration rejects a diff snapshot', async () => {
	const parent = await generateDrizzleJson(v1);
	const diff = {
		type: 'diff',
		version: '3',
		dialect: 'mssql',
		id: 'd1',
		prevIds: [parent.id],
		deltas: [],
		footprints: [],
	};

	await expect(generateMigration(parent, diff)).rejects.toThrow(
		'Snapshot d1 is a diff snapshot, so it holds only the changes of one migration. '
			+ 'Call reconstruct first to get the state of d1, and pass that state.',
	);
});

test('generateMigration without a cur state says what to pass, and an empty state drops every entity', async () => {
	const state = await generateDrizzleJson(v1);

	await expect(generateMigration(state, null as any)).rejects.toThrow(
		'generateMigration has no `cur` state. Pass the result of generateDrizzleJson. '
			+ 'To drop every entity, pass the result of generateDrizzleJson({}).',
	);
	expect((await generateMigration(state, await generateDrizzleJson({}))).sqlStatements)
		.toStrictEqual(['DROP TABLE [users];']);
});

test('generateMigration asks for a rename hint in the dbo schema, and stores the rename that the hint gives', async () => {
	const prev = await generateDrizzleJson(v1);
	const cur = await generateDrizzleJson({ accounts: mssqlTable('accounts', { id: int() }) });

	await expect(generateMigration({ ...prev, leafIds: [prev.id] }, cur)).rejects.toMatchObject({
		code: 'missing_hints',
		missingHints: [{ type: 'rename_or_create', kind: 'table', entity: ['dbo', 'accounts'] }],
	});
	const { sqlStatements, snapshot, hints } = await generateMigration({ ...prev, leafIds: [prev.id] }, cur, {
		hints: [{ type: 'rename', kind: 'table', from: ['dbo', 'users'], to: ['dbo', 'accounts'] }],
	});

	expect(sqlStatements).toStrictEqual([`EXEC sp_rename 'users', [accounts];`]);
	expect(hints).toStrictEqual([{ type: 'rename', kind: 'table', from: ['dbo', 'users'], to: ['dbo', 'accounts'] }]);
	expect(snapshot).toMatchObject({ type: 'diff', prevIds: [prev.id] });
	expect(snapshot.type === 'diff' && snapshot.deltas).toContainEqual(expect.objectContaining({ op: 'rename' }));
});

test('up rejects a state of format 2 or 3 that has no rows or no parents', async () => {
	const message = 'State p1 has no `ddl` or no `prevIds` array. Pass the result of generateDrizzleJson, '
		+ 'or a full state of an older format.';

	await expect(
		up({ '20250101000000_init': { version: '2', dialect: 'mssql', id: 'p1', prevIds: [ORIGIN], renames: [] } }),
	).rejects.toThrow(message);
	await expect(up({ '20250101000000_init': { version: '3', dialect: 'mssql', id: 'p1', ddl: [] } })).rejects.toThrow(
		message,
	);
});

test('reconstruct rebuilds any snapshot of a linear folder, and the leaf when no id is given', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', usersSource);
	const { folder: middleFolder } = await flow.generate('main', v2Source);
	await flow.generate('main', v3Source);
	const middle = flow.snapshot('main', middleFolder);
	const files = folderFiles(flow, 'main');

	const leaf = await reconstruct(files);
	const second = await reconstruct(files, middle.id);

	expect(normalizeDDL(leaf.ddl)).toStrictEqual(await rowsOf(v3));
	expect(leaf.leafIds).toStrictEqual([leaf.id]);
	expect(normalizeDDL(second.ddl)).toStrictEqual(await rowsOf(v2));
	expect(second).toStrictEqual({
		version: '3',
		dialect: 'mssql',
		id: middle.id,
		prevIds: middle.prevIds,
		ddl: second.ddl,
	});
	expect((await generateMigration(second, leaf)).sqlStatements).toStrictEqual([addAge]);
});

// Branch a creates `likes` and then drops it, and the last `reconstruct` call gets the files in reverse order.
// If `reconstruct` applied the deltas of the merge out of folder-name order, the state would keep `likes`.
test('reconstruct rebuilds a folder with a merge, and combines several open leaves', async () => {
	const { flow, folders } = await forkFlow({
		base: usersSource,
		branches: [[step(`${usersSource}\n${likesSource}`), step(usersSource)], [step(`${usersSource}\n${postsSource}`)]],
	});
	const open = folderFiles(flow, 'main');

	const combined = await reconstruct(Object.fromEntries(Object.entries(open).reverse()));
	const leafB = await reconstruct(open, flow.snapshot('main', folders[1][0]).id);
	expect(normalizeDDL(combined.ddl)).toStrictEqual(await rowsOf({ users, posts }));
	expect(combined.id).toBe(leafB.id);
	expect(combined.leafIds).toStrictEqual([leafB.id, flow.snapshot('main', folders[0][1]).id]);
	expect(normalizeDDL(leafB.ddl)).toStrictEqual(await rowsOf({ users, posts }));
	expect(leafB).not.toHaveProperty('leafIds');

	const { folder } = await flow.generate('main', `${v2Source}\n${postsSource}`);
	expect(flow.snapshot('main', folder).prevIds).toHaveLength(2);

	const state = await reconstruct(Object.fromEntries(Object.entries(folderFiles(flow, 'main')).reverse()));
	expect(normalizeDDL(state.ddl)).toStrictEqual(await rowsOf({ users: v2.users, posts }));
});

// Two branches each add a table. The snapshot of the API replaces the one that the CLI wrote for the merge, so
// `check` and `generate` read a merge that the API created. The JSON round trip follows a tool that saves the state.
test('generateMigration merges the leaves of a combined state as the CLI does', async () => {
	const { flow } = await forkFlow({
		base: usersSource,
		branches: [[step(`${usersSource}\n${likesSource}`)], [step(`${usersSource}\n${postsSource}`)]],
	});
	const prev = JSON.parse(JSON.stringify(await reconstruct(folderFiles(flow, 'main'))));
	const merged = { users: v2.users, likes, posts };
	const cli = await flow.generate('main', `${v2Source}\n${likesSource}\n${postsSource}`);

	const unchanged = await generateMigration(prev, await generateDrizzleJson({ users, likes, posts }));
	const api = await generateMigration(prev, await generateDrizzleJson(merged));
	const down = await generateMigration(await generateDrizzleJson(merged), prev);

	expect(unchanged.sqlStatements).toStrictEqual([]);
	expect(api.sqlStatements).toStrictEqual(addEmail);
	expect(down.sqlStatements).toStrictEqual(dropEmail);
	expect(api.snapshot).toStrictEqual({ ...flow.snapshot('main', cli.folder), id: api.snapshot.id });

	flow.overwriteSnapshot('main', cli.folder, JSON.stringify(api.snapshot));
	expect(flow.leaves('main')).toStrictEqual([cli.folder]);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	const { folder } = await flow.generate('main', `${v3Source}\n${likesSource}\n${postsSource}`);
	expect(flow.sql('main', folder)).toBe(addAge);
});

// A blank migration holds SQL that the user writes by hand, and its schema does not change.
test('the snapshot of a migration without schema changes merges the leaves', async () => {
	const { flow } = await forkFlow({
		base: usersSource,
		branches: [[step(`${usersSource}\n${likesSource}`)], [step(`${usersSource}\n${postsSource}`)]],
	});
	const open = folderFiles(flow, 'main');
	const prev = await reconstruct(open);

	const { snapshot } = await generateMigration(prev, await generateDrizzleJson({ users, likes, posts }));
	const state = await reconstruct({ ...open, '20990101120009_blank': JSON.parse(JSON.stringify(snapshot)) });

	expect(snapshot).toMatchObject({ type: 'diff', prevIds: prev.leafIds, deltas: [], footprints: [] });
	expect(state).toMatchObject({ id: snapshot.id, leafIds: [snapshot.id] });
	expect(normalizeDDL(state.ddl)).toStrictEqual(await rowsOf({ users, likes, posts }));
});

test('reconstruct names the migrations of conflicting branches, and still rebuilds each leaf by its id', async () => {
	const { flow, folders } = await forkFlow({
		base: usersSource,
		branches: [
			[step(v2Source)],
			[step(`export const users = mssqlTable('users', { id: int(), email: int() });`)],
		],
	});
	const files = folderFiles(flow, 'main');
	const leaf = flow.snapshot('main', folders[0][0]);

	const error = await reconstruct(files).catch((e) => e);

	expect(error).toMatchObject({
		code: 'check_error',
		meta: {
			kind: 'conflicts',
			conflicts: 1,
			details: [{ branches: [{ leafPath: folders[0][0] }, { leafPath: folders[1][0] }] }],
		},
	});
	expect(error.message).toContain(folders[1][0]);
	expect(error.message).toContain('To fix the conflicts, choose one branch and delete its conflicting migrations');
	expect(error.message).not.toContain('--fix-conflicts');
	expect(error.humanMessage).toBe(error.message);
	expect(normalizeDDL((await reconstruct(files, leaf.id)).ddl)).toStrictEqual(await rowsOf(v2));
});

test('reconstruct reports a missing parent with the same message as the CLI', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', usersSource);
	const { folder } = await flow.generate('main', v2Source);
	await flow.generate('main', v3Source);
	flow.deleteFolder('main', folder);

	const cli: Error = await flow.check('main').catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(cli.message).toMatch(/^Cannot reconstruct snapshot \S+: snapshot \S+ is missing/);
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a second base snapshot with the same message as the CLI', async () => {
	const flow = createMigrationFlow();
	flow.branch('a');
	flow.branch('b');
	const a = await flow.generate('a', usersSource);
	const b = await flow.generate('b', postsSource);
	flow.merge('main', 'a', 'b');

	const cli: Error = await flow.check('main').catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(cli.message).toContain(`has two base snapshots, in ${a.folder} and ${b.folder}.`);
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a leaf that does not reconstruct with the same message as generate', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', usersSource);
	const { folder } = await flow.generate('main', v2Source);
	const snapshot = flow.snapshot('main', folder);
	const email = (await generateDrizzleJson(v2)).ddl.find((it) => it.entityType === 'columns' && it.name === 'email')!;
	flow.overwriteSnapshot(
		'main',
		folder,
		JSON.stringify({
			...snapshot,
			deltas: [...(snapshot.type === 'diff' ? snapshot.deltas : []), { op: 'create', row: { ...email, type: 'int' } }],
		}),
	);

	const cli: Error = await flow.tryGenerate('main', v2Source).catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(api.message).toBe(
		`Cannot reconstruct the state of migration ${folder}: The create delta adds columns `
			+ '["dbo","users","email"], and another entity of columns with other values already has this key. '
			+ `Two migrations gave one name to two different entities. ${reconstructFix(folder)}`,
	);
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a malformed snapshot, an unknown id and an empty folder', async () => {
	const base = { type: 'base', version: '3', dialect: 'mssql', id: 'b1', prevIds: [ORIGIN], ddl: [], footprints: [] };

	await expect(reconstruct({ '20260101120000_init': { ...base, ddl: 'broken' } })).rejects.toMatchObject({
		message: '20260101120000_init data is malformed. Restore the file from git, or fix the JSON in it by hand.',
	});
	await expect(reconstruct({ '20260101120000_init': base }, 'missing')).rejects.toMatchObject({
		message: 'Cannot reconstruct snapshot missing: it is not in the migrations folder. '
			+ 'Check the snapshot id, or restore the migration folder from git.',
	});
	await expect(reconstruct({})).rejects.toMatchObject({
		message: 'The migrations folder has no snapshots. Pass the snapshot files of at least one migration.',
	});
});

test('reconstruct asks to run up for a format 1 or format 2 folder', async () => {
	for (const name of ['format1', 'format2']) {
		await expect(reconstruct(fixtureFiles(name))).rejects.toThrow(
			'20260101120001_init is not of the latest version, please run "drizzle-kit up"',
		);
	}
});

test('reconstruct asks to convert a folder of full states', async () => {
	const files = { '20250101000000_init': await generateDrizzleJson(v1) };

	await expect(reconstruct(files)).rejects.toThrow(
		'Snapshot 20250101000000_init is a full state without a `type`, such as a result of generateDrizzleJson. '
			+ 'Convert the folder with up, or store the snapshot that generateMigration returns.',
	);
});

// The snapshots replace the ones that the CLI wrote, so `check` and the next `generate` read a folder that
// Payload CMS writes with the programmatic API.
test('generateMigration returns a base and a diff snapshot that the CLI accepts', async () => {
	const flow = createMigrationFlow();
	const first = await flow.generate('main', usersSource);
	const second = await flow.generate('main', v2Source);

	const base = await generateMigration(undefined, await generateDrizzleJson(v1));
	const prev = await reconstruct({ [first.folder]: base.snapshot });
	const diff = await generateMigration(prev, await generateDrizzleJson(v2));
	flow.overwriteSnapshot('main', first.folder, JSON.stringify(base.snapshot));
	flow.overwriteSnapshot('main', second.folder, JSON.stringify(diff.snapshot));

	expect(base.sqlStatements).toStrictEqual(createUsers);
	expect(base.snapshot).toMatchObject({ type: 'base', version: '3', prevIds: [ORIGIN] });
	expect(diff.sqlStatements).toStrictEqual(addEmail);
	expect(diff.snapshot).toMatchObject({ type: 'diff', version: '3', prevIds: [base.snapshot.id] });
	expect(diff.snapshot.footprints).not.toHaveLength(0);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	const third = await flow.generate('main', v3Source);
	expect(flow.sql('main', third.folder)).toBe(addAge);
});

// The bases of generateMigration and of `up` store no footprints, which are a large part of a big base.
test('check finds the conflicts of two branches that start from a base without footprints', async () => {
	const state = await generateDrizzleJson(v1);
	const generated = (await generateMigration(undefined, state)).snapshot;
	const converted = (await up({ '20250101000000_init': state })).snapshots['20250101000000_init'];

	for (const base of [generated, converted]) {
		const checkBranches = async (a: string, b: string) => {
			const flow = createMigrationFlow();
			const { folder } = await flow.generate('main', usersSource);
			flow.overwriteSnapshot('main', folder, JSON.stringify(base));
			flow.branch('a', 'main');
			flow.branch('b', 'main');
			await flow.generate('a', a);
			await flow.generate('b', b);
			flow.merge('main', 'a', 'b');
			return flow.check('main');
		};
		const intEmail = `export const users = mssqlTable('users', { id: int(), email: int() });`;
		const age = `export const users = mssqlTable('users', { id: int(), age: int() });`;

		expect(base).toMatchObject({ type: 'base', footprints: [] });
		expect(await checkBranches(v2Source, intEmail)).toMatchObject({ status: 'conflicts' });
		expect(await checkBranches(v2Source, age)).toStrictEqual({ status: 'passed' });
	}
});

test('up keeps the footprints of a base snapshot that the CLI wrote', async () => {
	const flow = createMigrationFlow();
	const { folder } = await flow.generate('main', usersSource);
	const base = flow.snapshot('main', folder);

	expect(base.footprints).not.toHaveLength(0);
	expect((await up({ [folder]: base })).snapshots[folder]).toStrictEqual(base);
});

// Payload CMS saved a full state for each migration: format 2 with drizzle-kit 1.0.0-rc.6 and older, and format 3
// after that. The states do not list each other as parents.
test('up converts a folder of full states of format 2 and 3, and keeps a converted folder as it is', async () => {
	const files = {
		'20250101000000_a': format2(await generateDrizzleJson(v1)),
		'20250102000000_b': format2(await generateDrizzleJson(v2)),
		'20250103000000_c': JSON.parse(JSON.stringify(await generateDrizzleJson({ ...v3, posts }))),
		'20250104000000_d': JSON.parse(JSON.stringify(await generateDrizzleJson(v3))),
	};
	const expected = [v1, v2, { ...v3, posts }, v3];

	const { snapshots: converted, hints } = await up(files);

	const snapshots = Object.values(converted);
	expect(hints).toStrictEqual([]);
	expect(snapshots.map((it) => it.type)).toStrictEqual(['base', 'diff', 'diff', 'diff']);
	expect(snapshots.slice(1).map((it) => it.prevIds)).toStrictEqual(snapshots.slice(0, -1).map((it) => [it.id]));
	for (const [i, folder] of Object.keys(files).entries()) {
		expect(validateSnapshot(converted[folder]).status).toBe('valid');
		const state = await reconstruct(converted, converted[folder].id);
		expect(normalizeDDL(state.ddl)).toStrictEqual(await rowsOf(expected[i]));
	}
	expect((await up(JSON.parse(JSON.stringify(converted)))).snapshots).toStrictEqual(converted);
});

// The fixture folders were written by the CLI of format 1 and format 2: renames of every entity type, a move to
// another schema, and a fork with its merge. `up` of the API reads each file as a full state, so the state after
// each converted snapshot equals the stored `ddl` of its file, and the next migration starts from the last state.
test('up converts the format 1 and format 2 folders that the CLI wrote', async () => {
	const final = await generateDrizzleJson(await import(resolve(schemaFile(finalSchema))));

	for (const name of ['format1', 'format2', 'fork']) {
		const files = fixtureFiles(name);

		const { snapshots, hints } = await up(files);

		expect(hints).toStrictEqual([]);
		expect(Object.values(snapshots).map((it) => it.type))
			.toStrictEqual(Object.keys(files).map((_, i) => i === 0 ? 'base' : 'diff'));
		for (const folder of Object.keys(files)) {
			expect(validateSnapshot(snapshots[folder]).status).toBe('valid');
			const state = await reconstruct(snapshots, snapshots[folder].id);
			expect((await generateMigration(state, files[folder])).sqlStatements).toStrictEqual([]);
		}
		if (name !== 'fork') {
			expect((await generateMigration(await reconstruct(snapshots), final)).sqlStatements).toStrictEqual([]);
		}
	}
});

// Payload CMS keeps the full states of its older migrations and stores the snapshots that generateMigration
// returns for new migrations. generateMigration takes the last full state as `prev`.
test('up converts the full states before a diff snapshot and keeps that diff snapshot', async () => {
	const first = await generateDrizzleJson(v1);
	const second = await generateDrizzleJson(v2);
	const { snapshot } = await generateMigration(second, await generateDrizzleJson(v3));

	const { snapshots } = await up({
		'20250101000000_a': format2(first),
		'20250102000000_b': second,
		'20250103000000_c': snapshot,
	});

	expect(snapshots['20250103000000_c']).toStrictEqual(snapshot);
	expect(normalizeDDL((await reconstruct(snapshots)).ddl)).toStrictEqual(await rowsOf(v3));
});

test('up rejects a file that is not an object, a malformed snapshot and two snapshots with one id', async () => {
	const state = await generateDrizzleJson(v1);
	const broken = { type: 'diff', version: '3', dialect: 'mssql', id: 'd1', prevIds: [ORIGIN] };

	await expect(up({ '20250101000000_a': 'text' })).rejects.toThrow(
		'Snapshot 20250101000000_a is not a JSON object. Pass the parsed JSON of its snapshot.json.',
	);
	await expect(up({ '20250101000000_a': broken })).rejects.toThrow(
		'Snapshot 20250101000000_a is malformed. Restore it from git, or pass a full state in its place.',
	);
	await expect(up({ '20250101000000_a': state, '20250102000000_b': state })).rejects.toThrow(
		`Snapshots 20250101000000_a and 20250102000000_b have the same id ${state.id}. Give each snapshot its own id.`,
	);
});
