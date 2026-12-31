import { sql } from 'drizzle-orm';
import { check, index, integer, pgEnum, pgTable, text, varchar } from 'drizzle-orm/pg-core';
import { readFileSync } from 'fs';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { type PostgresSchemaState, validateSnapshot } from 'src/dialects/postgres/snapshot';
import { latestVersion } from 'src/dialects/postgres/versions';
import { generateDrizzleJson, generateMigration, reconstruct, up } from 'src/ext/api-postgres';
import { expect, test, vi } from 'vitest';
import { ORIGIN } from '../other/check-fixtures';
import {
	columnRow,
	createMigrationFlow,
	forkFlow,
	type MigrationFlow,
	reconstructFix,
	schemaState,
	step,
} from './migration-flow';
import type { PostgresSchema } from './mocks';

// Verifies the postgres functions of the `drizzle-kit/api-postgres` entry point. `generateDrizzleJson` returns
// a schema state, and `generateMigration` gives the SQL between two states of format 5, 7, 8 or 9 and rejects a
// diff snapshot. It also returns the snapshot of the migration. `up` converts a folder of full states to base and
// diff snapshots. `reconstruct` rebuilds the state of a snapshot from the snapshot files of a migrations folder,
// and its errors have the same messages as the CLI commands. The tests write these folders with the real
// `generate` command in temporary directories.

const users = pgTable('users', { id: integer() });
const likes = pgTable('likes', { id: integer() });
const posts = pgTable('posts', { id: integer() });
const v1 = { users };
const v2 = { users: pgTable('users', { id: integer(), email: varchar() }) };
const v3 = { users: pgTable('users', { id: integer(), email: varchar(), age: integer() }) };

const format8 = (state: PostgresSchemaState) => ({
	version: '8',
	dialect: 'postgres',
	id: state.id,
	prevIds: state.prevIds,
	ddl: state.ddl,
	renames: [],
});

const oldSnapshot = (path: string) => JSON.parse(readFileSync(`tests/postgres/old-snapshots/${path}`, 'utf8'));

// drizzle-kit 1.0.0-rc.5 with drizzle-orm 1.0.0-rc.5 returned the state in `format-9-state.json` from
// generateDrizzleJson: format 9, with `concurrently` in every row of an index. Its schema created users_id_idx with
// `.concurrently()` and users_email_idx without it. `rc5Schema` is that schema without `.concurrently()`, which
// drizzle-orm does not have anymore.
const rc5Schema = {
	users: pgTable('users', { id: integer(), email: varchar() }, (t) => [
		index('users_id_idx').on(t.id),
		index('users_email_idx').on(t.email),
	]),
};

const folderFiles = (flow: MigrationFlow, branch: string) =>
	Object.fromEntries(flow.folders(branch).map((folder) => [folder, flow.snapshot(branch, folder)]));

const addEmail = ['ALTER TABLE "users" ADD COLUMN "email" varchar;'];
const dropEmail = ['ALTER TABLE "users" DROP COLUMN "email";'];

test('generateDrizzleJson returns a schema state, which is not a snapshot', async () => {
	const state = await generateDrizzleJson(v1);

	expect(Object.keys(state).sort()).toStrictEqual(['ddl', 'dialect', 'id', 'prevIds', 'version']);
	expect(state).toMatchObject({ version: latestVersion, dialect: 'postgres', prevIds: [ORIGIN] });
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

// The JSON round trip of `before` follows Payload CMS. Payload saves each state as a JSON file, reads the
// newest file back as the previous state, and asks for the SQL in both directions.
test('generateMigration gives the up and the down SQL for a state that was saved as JSON', async () => {
	const before = JSON.parse(JSON.stringify(await generateDrizzleJson(v1)));
	const after = await generateDrizzleJson(v2);

	expect((await generateMigration(before, after)).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(after, before)).sqlStatements).toStrictEqual(dropEmail);
});

test('generateMigration returns a text that does not parse in `parseWarnings` and prints nothing', async () => {
	const withCheck = (condition: string) => ({
		users: pgTable('users', { id: integer() }, () => [check('id_check', sql.raw(condition))]),
	});
	const before = await generateDrizzleJson(withCheck('id > 1'));
	const log = vi.spyOn(console, 'log');

	const { sqlStatements, parseWarnings } = await generateMigration(
		before,
		await generateDrizzleJson(withCheck('(id > 2')),
	);

	expect(sqlStatements).toStrictEqual([
		'ALTER TABLE "users" DROP CONSTRAINT "id_check", ADD CONSTRAINT "id_check" CHECK ((id > 2);',
	]);
	expect(parseWarnings).toStrictEqual([{
		entityType: 'checks',
		schema: 'public',
		table: 'users',
		name: 'id_check',
		field: 'value',
		text: '(id > 2',
		message: 'syntax error at end of input',
		offset: 7,
	}]);
	expect((await generateMigration(before, before)).parseWarnings).toStrictEqual([]);
	expect(log).not.toHaveBeenCalled();
	log.mockRestore();
});

test('generateMigration ignores the id, the parents and the type of its arguments', async () => {
	const before = await generateDrizzleJson(v1);
	const after = await generateDrizzleJson(v2, 'not-the-id-of-before');
	const base = { ...before, type: 'base', id: after.id, prevIds: [after.id] };

	expect((await generateMigration(base, after)).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(after, base)).sqlStatements).toStrictEqual(dropEmail);
});

test('generateMigration takes format 8 states in either argument position', async () => {
	const before = await generateDrizzleJson(v1);
	const after = await generateDrizzleJson(v2);

	expect((await generateMigration(format8(before), format8(after))).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(format8(before), after)).sqlStatements).toStrictEqual(addEmail);
	expect((await generateMigration(after, format8(before))).sqlStatements).toStrictEqual(dropEmail);
});

// A saved rc.5 state and a state of the same schema give no SQL, although only the rc.5 state has `concurrently`.
test('generateMigration gives no SQL between a format 9 state of drizzle-kit 1.0.0-rc.5 and a state of the same schema', async () => {
	const rc5 = oldSnapshot('format-9-state.json');
	const state = await generateDrizzleJson(rc5Schema);
	expect(rc5.version).toBe('9');

	expect((await generateMigration(rc5, state)).sqlStatements).toStrictEqual([]);
	expect((await generateMigration(state, rc5)).sqlStatements).toStrictEqual([]);
});

test('generateMigration converts format 5 and format 7 states in either argument position', async () => {
	const empty = { version: '8', dialect: 'postgres', id: 'p1', prevIds: [ORIGIN], ddl: [], renames: [] };

	const v5 = oldSnapshot('format-5/meta/0000_snapshot.json');
	expect(v5.version).toBe('5');
	expect((await generateMigration(empty, v5)).sqlStatements).toContainEqual(
		expect.stringContaining('CREATE TABLE "users"'),
	);
	expect((await generateMigration(v5, empty)).sqlStatements).toStrictEqual(['DROP TABLE "users";']);

	const v7 = [oldSnapshot('format-7/meta/0000_snapshot.json'), oldSnapshot('format-7/meta/0001_snapshot.json')];
	expect(v7.map((it) => it.version)).toStrictEqual(['7', '7']);
	expect((await generateMigration(v7[0], v7[1])).sqlStatements).toContainEqual(
		expect.stringContaining('CREATE TABLE "posts"'),
	);
	expect((await generateMigration(v7[1], v7[0])).sqlStatements).toContainEqual('DROP TABLE "posts";');
});

test('generateMigration takes an empty previous state in format 7 and in format 8', async () => {
	const after = await generateDrizzleJson(v1);
	const createUsers = ['CREATE TABLE "users" (\n\t"id" integer\n);\n'];
	// Payload CMS passes this state when it has no saved file. The values are copied from Payload as they are.
	const payloadDefault = {
		id: '00000000-0000-0000-0000-000000000000',
		_meta: { columns: {}, schemas: {}, tables: {} },
		dialect: 'postgresql',
		enums: {},
		prevId: '00000000-0000-0000-0000-00000000000',
		schemas: {},
		tables: {},
		version: '7',
	};
	const empty8 = { version: '8', dialect: 'postgres', id: 'p1', prevIds: [ORIGIN], ddl: [], renames: [] };

	expect((await generateMigration(payloadDefault, after)).sqlStatements).toStrictEqual(createUsers);
	expect((await generateMigration(payloadDefault, after)).snapshot.type).toBe('base');
	expect((await generateMigration(after, payloadDefault)).sqlStatements).toStrictEqual(['DROP TABLE "users";']);
	expect((await generateMigration(empty8, after)).sqlStatements).toStrictEqual(createUsers);
	expect((await generateMigration(after, empty8)).sqlStatements).toStrictEqual(['DROP TABLE "users";']);
});

test('generateMigration rejects a diff snapshot', async () => {
	const parent = await generateDrizzleJson(v1);
	const diff = {
		type: 'diff',
		version: latestVersion,
		dialect: 'postgres',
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
		.toStrictEqual(['DROP TABLE "users";']);
});

test('up converts a format 9 state of drizzle-kit 1.0.0-rc.5 and drops concurrently from the rows of indexes', async () => {
	const rc5 = oldSnapshot('format-9-state.json');
	const state = await generateDrizzleJson(rc5Schema);
	expect(JSON.stringify(rc5.ddl)).toContain('"concurrently":true');

	const { snapshots, hints } = await up({ '20250101000000_init': rc5 });
	const snapshot = snapshots['20250101000000_init'];

	expect(hints).toStrictEqual([]);
	if (snapshot.type !== 'base') throw new Error('The first snapshot of a folder must be a base snapshot.');
	expect(snapshot).toMatchObject({ version: latestVersion, dialect: 'postgres', id: rc5.id, prevIds: [ORIGIN] });
	expect(normalizeDDL(snapshot.ddl)).toStrictEqual(normalizeDDL(state.ddl));
});

// drizzle-kit 1.0.0-rc.4 wrote this state as the last snapshot of the `format-8-linear` fixture, with
// `"concurrently": false` in the row of users_email_idx. `schema` is the schema of that snapshot.
test('up converts a format 8 state of drizzle-kit 1.0.0-rc.4 and drops concurrently from the rows of indexes', async () => {
	const rc4 = oldSnapshot('format-8-linear/20260928145210_roles/snapshot.json');
	const role = pgEnum('role', ['admin', 'user']);
	const users = pgTable('users', {
		id: integer().primaryKey(),
		email: varchar().notNull(),
		name: text(),
		role: role().default('user'),
	}, (t) => [index('users_email_idx').on(t.email)]);
	const schema = {
		role,
		users,
		posts: pgTable('posts', { id: integer().primaryKey(), authorId: integer().references(() => users.id) }),
	};
	const state = await generateDrizzleJson(schema);
	expect(rc4.version).toBe('8');
	expect(JSON.stringify(rc4.ddl)).toContain('"concurrently":false');

	const { snapshots, hints } = await up({ '20250101000000_init': rc4 });
	const snapshot = snapshots['20250101000000_init'];

	expect(hints).toStrictEqual([]);
	if (snapshot.type !== 'base') throw new Error('The first snapshot of a folder must be a base snapshot.');
	expect(snapshot).toMatchObject({ version: latestVersion, dialect: 'postgres', id: rc4.id, prevIds: [ORIGIN] });
	expect(normalizeDDL(snapshot.ddl)).toStrictEqual(normalizeDDL(state.ddl));
});

test('up rejects a state of format 8 or 9 that has no rows or no parents', async () => {
	const message = 'State p1 has no `ddl` or no `prevIds` array. Pass the result of generateDrizzleJson, '
		+ 'or a full state of an older format.';

	const v8 = { version: '8', dialect: 'postgres', id: 'p1', prevIds: [ORIGIN], renames: [] };
	await expect(up({ '20250101000000_init': v8 })).rejects.toThrow(message);
	await expect(up({ '20250101000000_init': { version: '9', dialect: 'postgres', id: 'p1', ddl: [] } })).rejects.toThrow(
		message,
	);
});

test('reconstruct rebuilds any snapshot of a linear folder, and the leaf when no id is given', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);
	await flow.generate('main', v2);
	await flow.generate('main', v3);
	const middle = flow.snapshot('main', '20260101120002_main');
	const files = folderFiles(flow, 'main');

	const leaf = await reconstruct(files);
	const second = await reconstruct(files, middle.id);

	expect(normalizeDDL(leaf.ddl)).toStrictEqual(schemaState(v3));
	expect(leaf.leafIds).toStrictEqual([leaf.id]);
	expect(normalizeDDL(second.ddl)).toStrictEqual(schemaState(v2));
	expect(second).toStrictEqual({
		version: latestVersion,
		dialect: 'postgres',
		id: middle.id,
		prevIds: middle.prevIds,
		ddl: second.ddl,
	});
	expect((await generateMigration(second, leaf)).sqlStatements).toStrictEqual([
		'ALTER TABLE "users" ADD COLUMN "age" integer;',
	]);
});

// Branch a creates `likes` and then drops it, and the last `reconstruct` call gets the files in reverse order.
// If `reconstruct` applied the deltas of the merge out of folder-name order, the state would keep `likes`.
test('reconstruct rebuilds a folder with a merge, and combines several open leaves', async () => {
	const { flow } = await forkFlow({
		base: v1,
		branches: [[step({ users, likes }), step(v1)], [step({ users, posts })]],
	});
	const open = folderFiles(flow, 'main');

	const combined = await reconstruct(Object.fromEntries(Object.entries(open).reverse()));
	const leafB = await reconstruct(open, flow.snapshot('main', '20260101120004_b').id);
	expect(normalizeDDL(combined.ddl)).toStrictEqual(schemaState({ users, posts }));
	expect(combined.id).toBe(leafB.id);
	expect(combined.leafIds).toStrictEqual([leafB.id, flow.snapshot('main', '20260101120003_a').id]);
	expect(normalizeDDL(leafB.ddl)).toStrictEqual(schemaState({ users, posts }));
	expect(leafB).not.toHaveProperty('leafIds');

	const merged = { users: v2.users, posts };
	const { folder } = await flow.generate('main', merged);
	expect(flow.snapshot('main', folder).prevIds).toHaveLength(2);

	const state = await reconstruct(Object.fromEntries(Object.entries(folderFiles(flow, 'main')).reverse()));
	expect(normalizeDDL(state.ddl)).toStrictEqual(schemaState(merged));
});

// Two branches each add a table. The snapshot of the API replaces the one that the CLI wrote for the merge, so
// `check`, `generate` and `migrate` read a merge that the API created. The JSON round trip follows a tool that
// saves the state.
test('generateMigration merges the leaves of a combined state as the CLI does', async () => {
	const { flow } = await forkFlow({ base: v1, branches: [[step({ users, likes })], [step({ users, posts })]] });
	const open = folderFiles(flow, 'main');
	const prev = JSON.parse(JSON.stringify(await reconstruct(open)));
	const merged = { users: v2.users, likes, posts };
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
	expect(await flow.migrate('main', merged)).toStrictEqual([]);
	const last = { ...merged, users: v3.users };
	const { folder } = await flow.generate('main', last);
	expect(flow.sql('main', folder)).toBe('ALTER TABLE "users" ADD COLUMN "age" integer;');
});

// A blank migration holds SQL that the user writes by hand, and its schema does not change.
test('the snapshot of a migration without schema changes merges the leaves', async () => {
	const { flow } = await forkFlow({ base: v1, branches: [[step({ users, likes })], [step({ users, posts })]] });
	const open = folderFiles(flow, 'main');
	const prev = await reconstruct(open);

	const { snapshot } = await generateMigration(prev, await generateDrizzleJson({ users, likes, posts }));
	const state = await reconstruct({ ...open, '20260101120009_blank': JSON.parse(JSON.stringify(snapshot)) });

	expect(snapshot).toMatchObject({ type: 'diff', prevIds: prev.leafIds, deltas: [], footprints: [] });
	expect(state).toMatchObject({ id: snapshot.id, leafIds: [snapshot.id] });
	expect(normalizeDDL(state.ddl)).toStrictEqual(schemaState({ users, likes, posts }));
});

test('reconstruct names the migrations of conflicting branches, and still rebuilds each leaf by its id', async () => {
	const { flow } = await forkFlow({
		base: v1,
		branches: [[step(v2)], [step({ users: pgTable('users', { id: integer(), email: text() }) })]],
	});
	const files = folderFiles(flow, 'main');
	const leaf = flow.snapshot('main', '20260101120002_a');

	const error = await reconstruct(files).catch((e) => e);

	expect(error).toMatchObject({
		code: 'check_error',
		meta: {
			kind: 'conflicts',
			conflicts: 1,
			details: [{
				parentPath: '20260101120001_main',
				branches: [{ leafPath: '20260101120002_a' }, { leafPath: '20260101120003_b' }],
			}],
		},
	});
	expect(error.message).toContain('20260101120003_b');
	expect(error.message).toContain('To fix the conflicts, choose one branch and delete its conflicting migrations');
	expect(error.message).not.toContain('--fix-conflicts');
	expect(error.humanMessage).toBe(error.message);
	expect(normalizeDDL((await reconstruct(files, leaf.id)).ddl)).toStrictEqual(schemaState(v2));
});

test('reconstruct reports a missing parent with the same message as the CLI', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);
	await flow.generate('main', v2);
	await flow.generate('main', v3);
	flow.deleteFolder('main', '20260101120002_main');

	const cli: Error = await flow.check('main').catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(cli.message).toMatch(/^Cannot reconstruct snapshot 20260101120003_main: snapshot \S+ is missing/);
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a second base snapshot with the same message as the CLI', async () => {
	const flow = createMigrationFlow();
	flow.branch('a');
	flow.branch('b');
	await flow.generate('a', v1);
	await flow.generate('b', { posts });
	flow.merge('main', 'a', 'b');

	const cli: Error = await flow.check('main').catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(cli.message).toContain('has two base snapshots, in 20260101120001_a and 20260101120002_b.');
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a leaf that does not reconstruct with the same message as generate', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);
	const { folder } = await flow.generate('main', v2);
	flow.appendDeltas('main', folder, {
		op: 'create',
		row: { ...columnRow('users', 'email', 'varchar'), type: 'text' },
	});

	const cli: Error = await flow.generate('main', v2).catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(api.message).toBe(
		`Cannot reconstruct the state of migration ${folder}: The create delta adds columns `
			+ '["public","users","email"], and another entity of columns with other values already has this key. '
			+ `Two migrations gave one name to two different entities. ${reconstructFix(folder)}`,
	);
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a base snapshot that lists an entity twice with the same message as generate', async () => {
	const flow = createMigrationFlow();
	const { folder } = await flow.generate('main', v1);
	const base = flow.snapshot('main', folder);
	if (base.type !== 'base') throw new Error('The first snapshot of a folder must be a base snapshot.');
	flow.overwriteSnapshot('main', folder, JSON.stringify({ ...base, ddl: [...base.ddl, base.ddl[0]] }));

	const cli: Error = await flow.generate('main', v1).catch((e) => e);
	const api: Error = await reconstruct(folderFiles(flow, 'main')).catch((e) => e);

	expect(api.message).toBe(
		`Cannot reconstruct the state of migration ${folder}: The snapshot lists two rows of tables with the key `
			+ `["public","users"]. A snapshot must list every entity one time. ${reconstructFix(folder)}`,
	);
	expect(api.message).toBe(cli.message);
});

test('reconstruct reports a malformed snapshot, an unknown id and an empty folder', async () => {
	const base = {
		type: 'base',
		version: latestVersion,
		dialect: 'postgres',
		id: 'b1',
		prevIds: [ORIGIN],
		ddl: [],
		footprints: [],
	};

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

test('reconstruct asks to run up for a format 8 snapshot', async () => {
	const files = {
		'20250101000000_init': { version: '8', dialect: 'postgres', id: 'p1', prevIds: [ORIGIN], ddl: [], renames: [] },
	};

	await expect(reconstruct(files)).rejects.toThrow(
		'20250101000000_init is not of the latest version, please run "drizzle-kit up"',
	);
});

test('reconstruct asks to run up for a format 9 snapshot', async () => {
	const files = {
		'20250101000000_init': {
			type: 'base',
			version: '9',
			dialect: 'postgres',
			id: 'p1',
			prevIds: [ORIGIN],
			ddl: [],
			footprints: [],
		},
	};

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

	expect(base.sqlStatements).toStrictEqual(['CREATE TABLE "users" (\n\t"id" integer\n);\n']);
	expect(base.snapshot).toMatchObject({ type: 'base', version: latestVersion, prevIds: [ORIGIN] });
	expect(diff.sqlStatements).toStrictEqual(addEmail);
	expect(diff.snapshot).toMatchObject({ type: 'diff', version: latestVersion, prevIds: [base.snapshot.id] });
	expect(diff.snapshot.footprints).not.toHaveLength(0);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	const third = await flow.generate('main', v3);
	expect(flow.sql('main', third.folder)).toBe('ALTER TABLE "users" ADD COLUMN "age" integer;');
});

// The bases of generateMigration and of `up` store no footprints, which are a large part of a big base.
test('check finds the conflicts of two branches that start from a base without footprints', async () => {
	const state = await generateDrizzleJson(v1);
	const generated = (await generateMigration(undefined, state)).snapshot;
	const converted = (await up({ '20250101000000_init': state })).snapshots['20250101000000_init'];

	for (const base of [generated, converted]) {
		const checkBranches = async (a: PostgresSchema, b: PostgresSchema) => {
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
		const textEmail = { users: pgTable('users', { id: integer(), email: text() }) };
		const age = { users: pgTable('users', { id: integer(), age: integer() }) };

		expect(base).toMatchObject({ type: 'base', footprints: [] });
		expect(await checkBranches(v2, textEmail)).toMatchObject({ status: 'conflicts' });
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

// Payload CMS saved a full state for each migration: format 7 with drizzle-kit 0.x, format 9 with 1.0.0-rc.5,
// and the latest format after that. The states do not list each other as parents.
test('up converts a folder of full states of any format, and keeps a converted folder as it is', async () => {
	const files = {
		'20250101000000_a': oldSnapshot('format-7/meta/0000_snapshot.json'),
		'20250102000000_b': oldSnapshot('format-7/meta/0001_snapshot.json'),
		'20250103000000_c': oldSnapshot('format-9-state.json'),
		'20250104000000_d': JSON.parse(JSON.stringify(await generateDrizzleJson(v3))),
	};
	const states = await Promise.all(
		Object.values(files).map(async (file) => (await generateMigration(undefined, file)).snapshot),
	);

	const { snapshots: converted } = await up(files);

	const snapshots = Object.values(converted);
	expect(snapshots.map((it) => it.type)).toStrictEqual(['base', 'diff', 'diff', 'diff']);
	expect(snapshots.slice(1).map((it) => it.prevIds)).toStrictEqual(snapshots.slice(0, -1).map((it) => [it.id]));
	for (const [i, folder] of Object.keys(files).entries()) {
		expect(validateSnapshot(converted[folder]).status).toBe('valid');
		const state = await reconstruct(converted, converted[folder].id);
		const expected = states[i];
		if (expected.type !== 'base') throw new Error('A migration without a parent must have a base snapshot.');
		expect(normalizeDDL(state.ddl)).toStrictEqual(normalizeDDL(expected.ddl));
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
		'20250101000000_a': first,
		'20250102000000_b': second,
		'20250103000000_c': snapshot,
	});

	expect(snapshots['20250103000000_c']).toStrictEqual(snapshot);
	expect(normalizeDDL((await reconstruct(snapshots)).ddl)).toStrictEqual(schemaState(v3));
});

test('up rejects a file that is not an object, a malformed snapshot and two snapshots with one id', async () => {
	const state = await generateDrizzleJson(v1);
	const broken = { type: 'diff', version: latestVersion, dialect: 'postgres', id: 'd1', prevIds: [ORIGIN] };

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
