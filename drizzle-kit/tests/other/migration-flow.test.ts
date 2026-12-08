// Runs the same generate, check, up and conflict-fix flows for every dialect with the delta format. It checks
// the snapshots, merges, history errors and up conversions.

import { assertConflictOptions } from 'src/cli/commands/check';
import { originUUID } from 'src/utils';
import { afterAll, describe, expect, test } from 'vitest';
import { rename } from '../postgres/migration-flow';
import { dialects, type Flow, type TestSchema } from './migration-flow';

// The tests of this file run without TEST_CONFIG_PATH_PREFIX. CI sets the prefix to ./tests/cli/, and drizzle-kit
// adds the prefix in front of the schema path, so a flow that writes its schema to a file would not find it.
const originalPrefix = process.env.TEST_CONFIG_PATH_PREFIX;
delete process.env.TEST_CONFIG_PATH_PREFIX;
afterAll(() => {
	if (originalPrefix !== undefined) process.env.TEST_CONFIG_PATH_PREFIX = originalPrefix;
});

// Runs the same migration flow for every dialect in `dialects`. A dialect adds only its schema builder, its CLI
// handlers and its reader of the migrations; the assertions below are the same for each dialect.
const base: TestSchema = { columns: ['id', 'name'] };

const renameName = rename('column', 'public.users.name', 'public.users.full_name');

// Postgres asks whether a new index on a table that exists runs CONCURRENTLY. Cockroach asks nothing and ignores
// the hint.
const indexAsUsual = (name: string) =>
	({ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', name], value: false }) as const;

const diffSnapshot = (flow: Flow, branch: string, folder: string) => {
	const snapshot = flow.snapshot(branch, folder);
	if (snapshot.type !== 'diff') throw new Error(`${folder} holds a ${snapshot.type} snapshot.`);
	return snapshot;
};

const statesOf = (flow: Flow, branch: string) =>
	new Map(flow.folders(branch).map((folder) => [folder, flow.state(branch, folder)]));

describe.each(dialects)('migration flow for $name', (dialect) => {
	test('generate writes a base snapshot and then a diff snapshot', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		const second = await flow.generate('main', { columns: ['id', 'name', 'email'] });

		const [firstFolder] = flow.folders('main');
		expect(flow.snapshot('main', firstFolder).type).toBe('base');
		const diff = diffSnapshot(flow, 'main', second.folder);
		expect(diff.footprints).toMatchObject([
			{ statementType: 'add_column', statementTarget: ['column', 'public', 'users', 'email'] },
		]);
		expect(diff).not.toHaveProperty('ddl');
		expect(flow.state('main', second.folder)).toStrictEqual(
			flow.schemaState({ columns: ['id', 'name', 'email'] }),
		);
	});

	test('a fork writes one merge snapshot with the newest leaf as the first parent', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		flow.branch('a', 'main');
		flow.branch('b', 'main');
		await flow.generate('a', { columns: ['id', 'name', 'a'] });
		await flow.generate('b', { columns: ['id', 'name', 'b'] });
		expect(flow.leaves('main')).toHaveLength(1);
		flow.merge('main', 'a', 'b');
		const leaves = flow.leaves('main');
		expect(leaves).toHaveLength(2);

		const merged = await flow.generate('main', { columns: ['id', 'name', 'a', 'b', 'c'] });
		const snapshot = diffSnapshot(flow, 'main', merged.folder);
		expect(snapshot.prevIds).toStrictEqual([...leaves].reverse().map((it) => flow.snapshot('main', it).id));
		expect(flow.leaves('main')).toStrictEqual([merged.folder]);
		expect(flow.state('main', merged.folder)).toStrictEqual(
			flow.schemaState({ columns: ['id', 'name', 'a', 'b', 'c'] }),
		);
	});

	test('a rename against an index on the renamed column is reported and fixed', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		flow.branch('a', 'main');
		flow.branch('b', 'main');
		await flow.generate('a', { columns: ['id', 'full_name'] }, { hints: [renameName] });
		await flow.generate('b', { columns: ['id', 'name'], indexOn: 'name' }, { hints: [indexAsUsual('name_ix')] });
		flow.merge('main', 'a', 'b');

		const before = await flow.check('main');
		if (before.status !== 'conflicts') throw new Error('check found no conflict.');
		expect(before.folders).toStrictEqual(flow.folders('main').slice(1));

		const fixed = await flow.generate(
			'main',
			{ columns: ['id', 'full_name'], indexOn: 'full_name' },
			{ fixConflicts: true, hints: [renameName, indexAsUsual('full_name_ix')] },
		);
		expect([...fixed.deleted].sort()).toStrictEqual([...before.fix.migrations].sort());
		expect((await flow.check('main')).status).toBe('passed');
		expect(flow.state('main', fixed.folder)).toStrictEqual(
			flow.schemaState({ columns: ['id', 'full_name'], indexOn: 'full_name' }),
		);
	});

	test('a custom migration stores no footprints', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		const custom = await flow.generate('main', base, { custom: true });

		const snapshot = diffSnapshot(flow, 'main', custom.folder);
		expect(snapshot.footprints).toStrictEqual([]);
		expect(snapshot.deltas).toStrictEqual([]);
	});

	test('check warns when the schema differs from the migrations', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);

		expect(await flow.schemaWarnings('main', base)).toStrictEqual([]);
		const warnings = await flow.schemaWarnings('main', { columns: ['id', 'name', 'email'] });
		expect(warnings.map((it) => it.kind)).toStrictEqual(['schema_changed']);
	});

	test('--ignore-conflicts fails and names --fix-conflicts', () => {
		expect(() => assertConflictOptions('generate', dialect.cli, { ignoreConflicts: true })).toThrow(
			/generate --fix-conflicts/,
		);
		expect(() => assertConflictOptions('generate', dialect.cli, { fixConflicts: true })).not.toThrow();
	});

	test('up converts an old folder and keeps every state', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		await flow.generate('main', { columns: ['id', 'name', 'email'] });
		const before = statesOf(flow, 'main');

		flow.downgradeToOldFormat('main');
		await flow.up('main');

		expect(statesOf(flow, 'main')).toStrictEqual(before);
		const versions = flow.folders('main').map((folder) => flow.snapshot('main', folder).version);
		expect(versions).toStrictEqual([dialect.version, dialect.version]);
	});

	test('up converts an old fork and keeps every state', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		flow.branch('a', 'main');
		flow.branch('b', 'main');
		await flow.generate('a', { columns: ['id', 'name', 'a'] });
		await flow.generate('b', { columns: ['id', 'name', 'b'] });
		flow.merge('main', 'a', 'b');
		await flow.generate('main', { columns: ['id', 'name', 'a', 'b', 'c'] });
		const before = statesOf(flow, 'main');

		flow.downgradeToOldFormat('main');
		await flow.up('main');

		expect(statesOf(flow, 'main')).toStrictEqual(before);
	});

	test('a missing migration stops up and changes no file', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		await flow.generate('main', { columns: ['id', 'name', 'email'] });
		await flow.generate('main', { columns: ['id', 'name', 'email', 'a'] });
		flow.downgradeToOldFormat('main');

		flow.deleteFolder('main', flow.folders('main')[1]);
		const filesBefore = flow.files('main');

		await expect(flow.up('main')).rejects.toThrow(/a migration was deleted in the middle of the history/);
		expect(flow.files('main')).toStrictEqual(filesBefore);
	});

	test('a missing migration stops the check and changes no file', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		await flow.generate('main', { columns: ['id', 'name', 'email'] });
		await flow.generate('main', { columns: ['id', 'name', 'email', 'a'] });

		flow.deleteFolder('main', flow.folders('main')[1]);
		const filesBefore = flow.files('main');

		await expect(flow.check('main')).rejects.toThrow(/is missing from the migrations folder/);
		expect(flow.files('main')).toStrictEqual(filesBefore);
	});

	test('an unparseable snapshot stops the check and changes no file', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		const second = await flow.generate('main', { columns: ['id', 'name', 'email'] });

		flow.overwriteSnapshot('main', second.folder, '{');
		const filesBefore = flow.files('main');

		await expect(flow.check('main')).rejects.toThrow(/malformed|Restore the file/);
		expect(flow.files('main')).toStrictEqual(filesBefore);
	});

	test('two base snapshots stop the check', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		const second = await flow.generate('main', { columns: ['id', 'name', 'email'] });

		const snapshot = flow.snapshot('main', second.folder);
		flow.overwriteSnapshot(
			'main',
			second.folder,
			JSON.stringify({ ...snapshot, type: 'base', prevIds: [originUUID], deltas: undefined, ddl: [] }),
		);

		await expect(flow.check('main')).rejects.toThrow(/two base snapshots/);
	});

	test('a migration that sorts before its parent stops the check', async () => {
		const flow = dialect.createFlow();
		await flow.generate('main', base);
		const second = await flow.generate('main', { columns: ['id', 'name', 'email'] });

		flow.renameFolder('main', second.folder, `0000_${second.folder}`);
		await expect(flow.check('main')).rejects.toThrow(/sorts before its parent/);
	});
});

test('--fix-conflicts fails for a dialect without the delta format and names --ignore-conflicts', () => {
	expect(() => assertConflictOptions('generate', 'mysql', { fixConflicts: true })).toThrow(/--ignore-conflicts/);
});
