import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { integer as legacyInteger, sqliteTable as legacyTable } from 'orm044/sqlite-core';
import { generateMigration as generateCommand } from 'src/cli/commands/generate-delta';
import { type Hint, HintsHandler } from 'src/cli/hints';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { fromExports, SchemaSource } from 'src/dialects/sqlite/drizzle';
import { sqliteFormat } from 'src/dialects/sqlite/format';
import { type SqliteDeltaSnapshot, type SqliteSchemaState, validateSnapshot } from 'src/dialects/sqlite/snapshot';
import { serializeSQLite } from 'src/legacy/sqlite-v6/serializer';
import { generateDrizzleJson, generateMigration, reconstruct, up } from 'src/payload/sqlite';
import { originUUID as ORIGIN } from 'src/utils';
import { expect, test } from 'vitest';
import { createMigrationBranches, generatedFolder } from '../other/migration-flow';

// Verifies the functions of the `drizzle-kit/payload/sqlite` entry point. `generateDrizzleJson` returns a schema
// state, and `generateMigration` gives the SQL between two states of format 5, 6, 7 or 8 and rejects a diff
// snapshot. It also returns the snapshot of the migration. `up` converts a folder of full states to base and diff
// snapshots. `reconstruct` rebuilds the state of a snapshot from the snapshot files of a migrations folder, and its
// errors have the same messages as the CLI commands. The tests write these folders with the real `generate`
// command in temporary directories, and the CLI and the API read the same table objects.

const users = sqliteTable('users', { id: integer() });
const likes = sqliteTable('likes', { id: integer() });
const posts = sqliteTable('posts', { id: integer() });
const v1 = { users };
const v2 = { users: sqliteTable('users', { id: integer(), email: text() }) };
const v3 = { users: sqliteTable('users', { id: integer(), email: text(), age: integer() }) };

type Schema = Record<string, unknown>;

const rowsOf = async (schema: Schema) => normalizeDDL((await generateDrizzleJson(schema)).ddl);

// Runs the sqlite CLI commands on the migration folders of several git branches.
const createMigrationFlow = () => {
	const flow = createMigrationBranches<SqliteDeltaSnapshot>('sqlite');

	const tryGenerate = (branch: string, schema: Schema, hints?: Hint[]) =>
		flow.atTime(undefined, () =>
			generateCommand({
				dialect: 'sqlite',
				filenames: [],
				schemaSource: SchemaSource.fromSchema(fromExports(schema)),
				out: flow.dirOf(branch),
				breakpoints: true,
				name: branch,
				custom: false,
				bundle: false,
				explain: false,
				hints: new HintsHandler(hints),
			}, sqliteFormat));

	const generate = async (branch: string, schema: Schema) => generatedFolder(branch, await tryGenerate(branch, schema));

	const deltas = (branch: string, folder: string) => {
		const it = flow.snapshot(branch, folder);
		if (it.type !== 'diff') throw new Error(`${folder} is a ${it.type} snapshot. Pass the folder of a diff snapshot.`);
		return it.deltas;
	};

	return { ...flow, tryGenerate, generate, deltas };
};

type MigrationFlow = ReturnType<typeof createMigrationFlow>;

// Generates `base` on main and the schemas of each branch on a branch of its own, then merges the branches into
// main. The last branch generates last, so its leaf has the newest folder name.
const forkFlow = async (base: Schema, branches: Schema[][]) => {
	const flow = createMigrationFlow();
	await flow.generate('main', base);
	const names = branches.map((_, idx) => String.fromCharCode(97 + idx));
	const folders: string[][] = branches.map(() => []);
	for (const [idx, name] of names.entries()) {
		flow.branch(name, 'main');
		for (const schema of branches[idx]) folders[idx].push((await flow.generate(name, schema)).folder);
	}
	flow.merge('main', ...names);
	return { flow, folders };
};

const folderFiles = (flow: MigrationFlow, branch: string) =>
	Object.fromEntries(flow.folders(branch).map((folder) => [folder, flow.snapshot(branch, folder)]));

const format7 = (state: SqliteSchemaState) => ({
	version: '7',
	dialect: 'sqlite',
	id: state.id,
	prevIds: state.prevIds,
	ddl: state.ddl,
	renames: [],
});

// drizzle-kit 0.x wrote format 6 for a schema with `users (id integer)`.
const format6 = async (id: string) => ({
	...await serializeSQLite({ users: legacyTable('users', { id: legacyInteger() }) }, undefined),
	id,
	prevId: ORIGIN,
});

// Format 5 is format 6 without views.
const format5 = async (id: string) => {
	const { views: _, internal: __, ...rest } = await format6(id);
	return { ...rest, version: '5' };
};

const reconstructFix = (folder: string) =>
	`Restore the migration folder from git, or delete ${folder} and every later migration, then run generate again.`;

const createUsers = ['CREATE TABLE `users` (\n\t`id` integer\n);\n'];
const addEmail = ['ALTER TABLE `users` ADD `email` text;'];
const dropEmail = ['ALTER TABLE `users` DROP COLUMN `email`;'];
const addAge = 'ALTER TABLE `users` ADD `age` integer;';

test('generateDrizzleJson returns a schema state, which is not a snapshot', async () => {
	const state = await generateDrizzleJson(v1);

	expect(Object.keys(state).sort()).toStrictEqual(['ddl', 'dialect', 'id', 'prevIds', 'version']);
	expect(state).toMatchObject({ version: '8', dialect: 'sqlite', prevIds: [ORIGIN] });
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

// Payload CMS stored the states that drizzle-kit 1.0.0-rc.6 and older returned, which are of format 7.
// drizzle-kit 1.0.0-beta.1 returned them with one parent in `prevId`.
test('generateMigration takes format 7 states in either argument position', async () => {
	const before = await generateDrizzleJson(v1);
	const after = await generateDrizzleJson(v2);
	const { prevIds: _, ...beta } = { ...format7(before), prevId: ORIGIN };

	expect((await generateMigration(format7(before), format7(after))).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(format7(before), after)).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(after, format7(before))).sqlStatements).toStrictEqual(dropEmail);
	expect((await generateMigration(beta, after)).sqlStatements).toStrictEqual(addEmail);
});

test('generateMigration converts format 5 and format 6 states in either argument position', async () => {
	const state = await generateDrizzleJson(v1);
	const empty = await generateDrizzleJson({});

	for (const old of [await format5('f5'), await format6('f6')]) {
		expect((await generateMigration(old, state)).sqlStatements).toStrictEqual([]);
		expect((await generateMigration(empty, old)).sqlStatements).toStrictEqual(createUsers);
		expect((await generateMigration(old, empty)).sqlStatements).toStrictEqual(['DROP TABLE `users`;']);
	}
});

test('generateMigration rejects a diff snapshot', async () => {
	const parent = await generateDrizzleJson(v1);
	const diff = {
		type: 'diff',
		version: '8',
		dialect: 'sqlite',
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
		.toStrictEqual(['DROP TABLE `users`;']);
});

test('generateMigration asks for a rename hint, and stores the rename that the hint gives', async () => {
	const prev = await generateDrizzleJson(v1);
	const cur = await generateDrizzleJson({ accounts: sqliteTable('accounts', { id: integer() }) });
	const hints: Hint[] = [{ type: 'rename', kind: 'table', from: ['public', 'users'], to: ['public', 'accounts'] }];

	await expect(generateMigration(prev, cur)).rejects.toMatchObject({
		code: 'missing_hints',
		missingHints: [{ type: 'rename_or_create', kind: 'table', entity: ['public', 'accounts'] }],
	});
	const result = await generateMigration(prev, cur, { hints });

	expect(result.sqlStatements).toStrictEqual(['ALTER TABLE `users` RENAME TO `accounts`;']);
	expect(result.hints).toStrictEqual(hints);
	expect(result.snapshot).toMatchObject({
		type: 'diff',
		prevIds: [prev.id],
		deltas: [{ op: 'rename', key: 'tables\0["users"]', set: { name: 'accounts' } }],
	});
});

test('up rejects a state of format 7 that has no rows or no parents, and a malformed state of format 6', async () => {
	const message = (id: string) =>
		`State ${id} has no \`ddl\` or no \`prevIds\` array. Pass the result of generateDrizzleJson, `
		+ 'or a full state of an older format.';
	const { tables: _, ...withoutTables } = await format6('p6');

	await expect(
		up({ '20250101000000_init': { version: '7', dialect: 'sqlite', id: 'p1', prevIds: [ORIGIN], renames: [] } }),
	).rejects.toThrow(message('p1'));
	await expect(up({ '20250101000000_init': { version: '7', dialect: 'sqlite', id: 'p1', ddl: [], renames: [] } }))
		.rejects.toThrow(message('p1'));
	await expect(up({ '20250101000000_init': withoutTables })).rejects.toThrow(message('p6'));
});

test('reconstruct rebuilds any snapshot of a linear folder, and the leaf when no id is given', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);
	const { folder: middleFolder } = await flow.generate('main', v2);
	await flow.generate('main', v3);
	const middle = flow.snapshot('main', middleFolder);
	const files = folderFiles(flow, 'main');

	const leaf = await reconstruct(files);
	const second = await reconstruct(files, middle.id);

	expect(normalizeDDL(leaf.ddl)).toStrictEqual(await rowsOf(v3));
	expect(leaf.leafIds).toStrictEqual([leaf.id]);
	expect(normalizeDDL(second.ddl)).toStrictEqual(await rowsOf(v2));
	expect(second).toStrictEqual({
		version: '8',
		dialect: 'sqlite',
		id: middle.id,
		prevIds: middle.prevIds,
		ddl: second.ddl,
	});
	expect((await generateMigration(second, leaf)).sqlStatements).toStrictEqual([addAge]);
});

// Branch a creates `likes` and then drops it, and the last `reconstruct` call gets the files in reverse order.
// If `reconstruct` applied the deltas of the merge out of folder-name order, the state would keep `likes`.
test('reconstruct rebuilds a folder with a merge, and combines several open leaves', async () => {
	const { flow, folders } = await forkFlow(v1, [[{ users, likes }, { users }], [{ users, posts }]]);
	const open = folderFiles(flow, 'main');

	const combined = await reconstruct(Object.fromEntries(Object.entries(open).reverse()));
	const leafB = await reconstruct(open, flow.snapshot('main', folders[1][0]).id);
	expect(normalizeDDL(combined.ddl)).toStrictEqual(await rowsOf({ users, posts }));
	expect(combined.id).toBe(leafB.id);
	expect(combined.leafIds).toStrictEqual([leafB.id, flow.snapshot('main', folders[0][1]).id]);
	expect(normalizeDDL(leafB.ddl)).toStrictEqual(await rowsOf({ users, posts }));
	expect(leafB).not.toHaveProperty('leafIds');

	const { folder } = await flow.generate('main', { ...v2, posts });
	expect(flow.snapshot('main', folder).prevIds).toHaveLength(2);

	const state = await reconstruct(Object.fromEntries(Object.entries(folderFiles(flow, 'main')).reverse()));
	expect(normalizeDDL(state.ddl)).toStrictEqual(await rowsOf({ ...v2, posts }));
});

// Two branches each add a table. The snapshot of the API replaces the one that the CLI wrote for the merge, so
// `check` and `generate` read a merge that the API created. The JSON round trip follows a tool that saves the state.
test('generateMigration merges the leaves of a combined state as the CLI does', async () => {
	const { flow } = await forkFlow(v1, [[{ users, likes }], [{ users, posts }]]);
	const prev = JSON.parse(JSON.stringify(await reconstruct(folderFiles(flow, 'main'))));
	const merged = { ...v2, likes, posts };
	const cli = await flow.generate('main', merged);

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
	const { folder } = await flow.generate('main', { ...v3, likes, posts });
	expect(flow.sql('main', folder)).toBe(addAge);
});

// A blank migration holds SQL that the user writes by hand, and its schema does not change.
test('the snapshot of a migration without schema changes merges the leaves', async () => {
	const { flow } = await forkFlow(v1, [[{ users, likes }], [{ users, posts }]]);
	const open = folderFiles(flow, 'main');
	const prev = await reconstruct(open);

	const { snapshot } = await generateMigration(prev, await generateDrizzleJson({ users, likes, posts }));
	const state = await reconstruct({ ...open, '20990101120009_blank': JSON.parse(JSON.stringify(snapshot)) });

	expect(snapshot).toMatchObject({ type: 'diff', prevIds: prev.leafIds, deltas: [], footprints: [] });
	expect(state).toMatchObject({ id: snapshot.id, leafIds: [snapshot.id] });
	expect(normalizeDDL(state.ddl)).toStrictEqual(await rowsOf({ users, likes, posts }));
});

test('reconstruct names the migrations of conflicting branches, and still rebuilds each leaf by its id', async () => {
	const { flow, folders } = await forkFlow(v1, [
		[v2],
		[{ users: sqliteTable('users', { id: integer(), email: integer() }) }],
	]);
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
	await flow.generate('main', v1);
	const { folder } = await flow.generate('main', v2);
	await flow.generate('main', v3);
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
	const a = await flow.generate('a', v1);
	const b = await flow.generate('b', { posts });
	flow.merge('main', 'a', 'b');

	const cli: Error = await flow.check('main').catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(cli.message).toContain(`has two base snapshots, in ${a.folder} and ${b.folder}.`);
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a leaf that does not reconstruct with the same message as generate', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);
	const { folder } = await flow.generate('main', v2);
	const snapshot = flow.snapshot('main', folder);
	const email = (await generateDrizzleJson(v2)).ddl.find((it) => it.entityType === 'columns' && it.name === 'email')!;
	flow.overwriteSnapshot(
		'main',
		folder,
		JSON.stringify({
			...snapshot,
			deltas: [...flow.deltas('main', folder), { op: 'create', row: { ...email, type: 'integer' } }],
		}),
	);

	const cli: Error = await flow.tryGenerate('main', v2).catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(api.message).toBe(
		`Cannot reconstruct the state of migration ${folder}: The create delta adds columns `
			+ '["users","email"], and another entity of columns with other values already has this key. '
			+ `Two migrations gave one name to two different entities. ${reconstructFix(folder)}`,
	);
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a malformed snapshot, an unknown id and an empty folder', async () => {
	const base = { type: 'base', version: '8', dialect: 'sqlite', id: 'b1', prevIds: [ORIGIN], ddl: [], footprints: [] };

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

test('reconstruct asks to run up for a format 7 snapshot', async () => {
	const files = { '20250101000000_init': format7(await generateDrizzleJson(v1)) };

	await expect(reconstruct(files)).rejects.toThrow(
		'20250101000000_init is not of the latest version, please run "drizzle-kit up"',
	);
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
	const first = await flow.generate('main', v1);
	const second = await flow.generate('main', v2);

	const base = await generateMigration(undefined, await generateDrizzleJson(v1));
	const prev = await reconstruct({ [first.folder]: base.snapshot });
	const diff = await generateMigration(prev, await generateDrizzleJson(v2));
	flow.overwriteSnapshot('main', first.folder, JSON.stringify(base.snapshot));
	flow.overwriteSnapshot('main', second.folder, JSON.stringify(diff.snapshot));

	expect(base.sqlStatements).toStrictEqual(createUsers);
	expect(base.snapshot).toMatchObject({ type: 'base', version: '8', prevIds: [ORIGIN] });
	expect(diff.sqlStatements).toStrictEqual(addEmail);
	expect(diff.snapshot).toMatchObject({ type: 'diff', version: '8', prevIds: [base.snapshot.id] });
	expect(diff.snapshot.footprints).not.toHaveLength(0);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	const third = await flow.generate('main', v3);
	expect(flow.sql('main', third.folder)).toBe(addAge);
});

// The bases of generateMigration and of `up` store no footprints, which are a large part of a big base.
test('check finds the conflicts of two branches that start from a base without footprints', async () => {
	const state = await generateDrizzleJson(v1);
	const generated = (await generateMigration(undefined, state)).snapshot;
	const converted = (await up({ '20250101000000_init': state })).snapshots['20250101000000_init'];

	for (const base of [generated, converted]) {
		const checkBranches = async (a: Schema, b: Schema) => {
			const flow = createMigrationFlow();
			const { folder } = await flow.generate('main', v1);
			flow.overwriteSnapshot('main', folder, JSON.stringify(base));
			flow.branch('a', 'main');
			flow.branch('b', 'main');
			await flow.generate('a', a);
			await flow.generate('b', b);
			flow.merge('main', 'a', 'b');
			return flow.check('main');
		};
		const integerEmail = { users: sqliteTable('users', { id: integer(), email: integer() }) };
		const age = { users: sqliteTable('users', { id: integer(), age: integer() }) };

		expect(base).toMatchObject({ type: 'base', footprints: [] });
		expect(await checkBranches(v2, integerEmail)).toMatchObject({ status: 'conflicts' });
		expect(await checkBranches(v2, age)).toStrictEqual({ status: 'passed' });
	}
});

test('up keeps the footprints of a base snapshot that the CLI wrote', async () => {
	const flow = createMigrationFlow();
	const { folder } = await flow.generate('main', v1);
	const base = flow.snapshot('main', folder);

	expect(base.footprints).not.toHaveLength(0);
	expect((await up({ [folder]: base })).snapshots[folder]).toStrictEqual(base);
});

// Payload CMS saved a full state for each migration: format 5 or 6 with drizzle-kit 0.x, format 7 with
// 1.0.0-rc.6 and older, and format 8 after that. The states do not list each other as parents.
test('up converts a folder of full states of any format, and keeps a converted folder as it is', async () => {
	const { prevIds: _, ...beta } = { ...format7(await generateDrizzleJson(v2)), prevId: ORIGIN };
	const files = {
		'20250101000000_a': await format5('f5'),
		'20250101000001_b': await format6('f6'),
		'20250102000000_c': beta,
		'20250103000000_d': format7(await generateDrizzleJson({ ...v3, posts })),
		'20250104000000_e': JSON.parse(JSON.stringify(await generateDrizzleJson(v3))),
	};
	const expected = [v1, v1, v2, { ...v3, posts }, v3];

	const { snapshots: converted, hints } = await up(files);

	const snapshots = Object.values(converted);
	expect(hints).toStrictEqual([]);
	expect(snapshots.map((it) => it.type)).toStrictEqual(['base', 'diff', 'diff', 'diff', 'diff']);
	expect(snapshots.slice(1).map((it) => it.prevIds)).toStrictEqual(snapshots.slice(0, -1).map((it) => [it.id]));
	for (const [i, folder] of Object.keys(files).entries()) {
		expect(validateSnapshot(converted[folder]).status).toBe('valid');
		const state = await reconstruct(converted, converted[folder].id);
		expect(normalizeDDL(state.ddl)).toStrictEqual(await rowsOf(expected[i]));
	}
	expect((await up(JSON.parse(JSON.stringify(converted)))).snapshots).toStrictEqual(converted);
});

// Payload CMS keeps the full states of its older migrations and stores the snapshots that generateMigration
// returns for new migrations. generateMigration takes the last full state as `prev`.
test('up converts the full states before a diff snapshot and keeps that diff snapshot', async () => {
	const first = await generateDrizzleJson(v1);
	const second = await generateDrizzleJson(v2);
	const { snapshot } = await generateMigration(second, await generateDrizzleJson(v3));

	const { snapshots } = await up({
		'20250101000000_a': format7(first),
		'20250102000000_b': second,
		'20250103000000_c': snapshot,
	});

	expect(snapshots['20250103000000_c']).toStrictEqual(snapshot);
	expect(normalizeDDL((await reconstruct(snapshots)).ddl)).toStrictEqual(await rowsOf(v3));
});

test('up rejects a file that is not an object, a malformed snapshot and two snapshots with one id', async () => {
	const state = await generateDrizzleJson(v1);
	const broken = { type: 'diff', version: '8', dialect: 'sqlite', id: 'd1', prevIds: [ORIGIN] };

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
