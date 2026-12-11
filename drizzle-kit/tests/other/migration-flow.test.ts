// Runs the same generate, check, up and conflict-fix flows for every dialect with the delta format. It checks
// the snapshots, merges, history errors and up conversions.

import { join } from 'path';
import { assertConflictOptions } from 'src/cli/commands/check';
import { errorToEnvelope } from 'src/cli/errors';
import { type DeltaFormatDialect, deltaFormatDialects, deltaFormats } from 'src/migrations/registry';
import { afterAll, describe, expect, test } from 'vitest';
import { rename } from '../postgres/migration-flow';
import { createFlow, type Flow, type TestSchema } from './migration-flow';

// The tests of this file run without TEST_CONFIG_PATH_PREFIX. CI sets the prefix to ./tests/cli/, and drizzle-kit
// adds the prefix in front of the schema path, so the schema file of the flow is not found.
const originalPrefix = process.env.TEST_CONFIG_PATH_PREFIX;
delete process.env.TEST_CONFIG_PATH_PREFIX;
afterAll(() => {
	if (originalPrefix !== undefined) process.env.TEST_CONFIG_PATH_PREFIX = originalPrefix;
});

// Runs the same migration flow for every dialect with the delta format. The assertions below are the same for all of
// them, and only the format numbers come from the dialect.
const base: TestSchema = { columns: ['id', 'name'] };

// The schemas of a linear history. `generateLinear` writes them in the folders 20260101120001_main and so on.
const linear: TestSchema[] = [base, { columns: ['id', 'name', 'email'] }, { columns: ['id', 'name', 'email', 'a'] }];

const generateLinear = async (flow: Flow, count: number) => {
	for (const state of linear.slice(0, count)) await flow.generate('main', state);
};

// Postgres asks whether a new index on a table that exists runs CONCURRENTLY. Cockroach asks nothing and ignores
// the hint.
const indexAsUsual = (name: string) =>
	({ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', name], value: false }) as const;

const conflictMarkers = '<<<<<<< HEAD\n{ "id": "a" }\n=======\n{ "id": "b" }\n>>>>>>> feature\n';

// Mysql and sqlite have no schemas, so their footprints and their migrations tables have no schema part. The
// default schema of mssql is dbo.
const hasSchemas = (dialect: DeltaFormatDialect) =>
	dialect === 'postgresql' || dialect === 'cockroach' || dialect === 'mssql';
const schemaOf = (dialect: DeltaFormatDialect) => (dialect === 'mssql' ? 'dbo' : hasSchemas(dialect) ? 'public' : '');

// A hint without a schema names the schema public, so mysql and sqlite take public too.
const renameName = (dialect: DeltaFormatDialect) => {
	const schema = schemaOf(dialect) || 'public';
	return rename('column', `${schema}.users.name`, `${schema}.users.full_name`);
};

const migrationsTableText = (dialect: DeltaFormatDialect) =>
	hasSchemas(dialect)
		? 'The migrations table is drizzle.__drizzle_migrations, unless `migrations.table` and '
			+ '`migrations.schema` in the config name another table.'
		: 'The migrations table is __drizzle_migrations, unless `migrations.table` in the config names another table.';

const sortsBeforeMessage = (dialect: DeltaFormatDialect) =>
	'Migration 20260101115959_main sorts before its parent 20260101120001_main, so migrate can run it first. '
	+ 'Rename the folders so that 20260101115959_main sorts after 20260101120001_main. migrate finds the migrations '
	+ 'that a database already ran by folder name. So in each database that already ran a renamed migration, set '
	+ '`name` of its row in the migrations table to the new folder name, or migrate runs that migration again. '
	+ migrationsTableText(dialect);

const sortsBeforeEnvelope = {
	status: 'error',
	error: {
		code: 'check_error',
		kind: 'order',
		snapshot: expect.stringMatching(/20260101115959_main[/\\]snapshot\.json$/),
		parentSnapshot: expect.stringMatching(/20260101120001_main[/\\]snapshot\.json$/),
	},
};

// The expected JSON output of an `up` error. `fields` holds the fields that only this kind of error has.
const upError = (kind: string, fields: Record<string, unknown>) => ({
	status: 'error',
	error: { code: 'command_output_error', command: 'up', kind, ...fields },
});

const diffSnapshot = (flow: Flow, branch: string, folder: string) => {
	const snapshot = flow.snapshot(branch, folder);
	if (snapshot.type !== 'diff') throw new Error(`${folder} holds a ${snapshot.type} snapshot.`);
	return snapshot;
};

const statesOf = (flow: Flow, branch: string) =>
	new Map(flow.folders(branch).map((folder) => [folder, flow.state(branch, folder)]));

describe.each(deltaFormatDialects)('migration flow for %s', (dialect) => {
	const { version } = deltaFormats[dialect];

	test('generate writes a base snapshot and then a diff snapshot', async () => {
		const flow = createFlow(dialect);
		await flow.generate('main', base);
		const second = await flow.generate('main', { columns: ['id', 'name', 'email'] });

		const [firstFolder] = flow.folders('main');
		expect(flow.snapshot('main', firstFolder).type).toBe('base');
		const diff = diffSnapshot(flow, 'main', second.folder);
		expect(diff.footprints).toMatchObject([
			{ statementType: 'add_column', statementTarget: ['column', schemaOf(dialect), 'users', 'email'] },
		]);
		expect(diff).not.toHaveProperty('ddl');
		expect(flow.state('main', second.folder)).toStrictEqual(
			await flow.schemaState({ columns: ['id', 'name', 'email'] }),
		);
	});

	test('a fork writes one merge snapshot with the newest leaf as the first parent', async () => {
		const flow = createFlow(dialect);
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
			await flow.schemaState({ columns: ['id', 'name', 'a', 'b', 'c'] }),
		);
	});

	test('a rename against an index on the renamed column is reported and fixed', async () => {
		const flow = createFlow(dialect);
		await flow.generate('main', base);
		flow.branch('a', 'main');
		flow.branch('b', 'main');
		await flow.generate('a', { columns: ['id', 'full_name'] }, { hints: [renameName(dialect)] });
		await flow.generate('b', { columns: ['id', 'name'], indexOn: 'name' }, { hints: [indexAsUsual('name_ix')] });
		flow.merge('main', 'a', 'b');

		const before = await flow.check('main');
		if (before.status !== 'conflicts') throw new Error('check found no conflict.');
		expect(before.folders).toStrictEqual(flow.folders('main').slice(1));

		const fixed = await flow.generate(
			'main',
			{ columns: ['id', 'full_name'], indexOn: 'full_name' },
			{ fixConflicts: true, hints: [renameName(dialect), indexAsUsual('full_name_ix')] },
		);
		expect([...fixed.deleted].sort()).toStrictEqual([...before.fix.migrations].sort());
		expect((await flow.check('main')).status).toBe('passed');
		expect(flow.state('main', fixed.folder)).toStrictEqual(
			await flow.schemaState({ columns: ['id', 'full_name'], indexOn: 'full_name' }),
		);
	});

	test('a custom migration stores no footprints', async () => {
		const flow = createFlow(dialect);
		await flow.generate('main', base);
		const custom = await flow.generate('main', base, { custom: true });

		const snapshot = diffSnapshot(flow, 'main', custom.folder);
		expect(snapshot.footprints).toStrictEqual([]);
		expect(snapshot.deltas).toStrictEqual([]);
	});

	test('check warns when the schema differs from the migrations', async () => {
		const flow = createFlow(dialect);
		await flow.generate('main', base);

		expect(await flow.schemaWarnings('main', base)).toStrictEqual([]);
		const warnings = await flow.schemaWarnings('main', { columns: ['id', 'name', 'email'] });
		expect(warnings.map((it) => it.kind)).toStrictEqual(['schema_changed']);
	});

	test('--ignore-conflicts fails and names --fix-conflicts', () => {
		expect(() => assertConflictOptions('generate', dialect, { ignoreConflicts: true })).toThrow(
			/generate --fix-conflicts/,
		);
		expect(() => assertConflictOptions('generate', dialect, { fixConflicts: true })).not.toThrow();
	});

	test('an old snapshot asks for drizzle-kit up, and a newer snapshot is unsupported', async () => {
		const flow = createFlow(dialect);
		await flow.generate('main', base);
		const [folder] = flow.folders('main');
		const current = flow.snapshot('main', folder);

		flow.downgradeToOldFormat('main');
		await expect(flow.check('main')).rejects.toThrow(/is not of the latest version, please run "drizzle-kit up"/);
		await expect(flow.generate('main', base)).rejects.toThrow(/please run "drizzle-kit up"/);

		const newer = { ...current, version: String(Number(version) + 1) };
		flow.overwriteSnapshot('main', folder, JSON.stringify(newer, null, 2));
		await expect(flow.check('main')).rejects.toThrow(/snapshot is of unsupported version/);
		await expect(flow.generate('main', base)).rejects.toThrow(/snapshot is of unsupported version/);
	});

	test('up converts an old folder and keeps every state', async () => {
		const flow = createFlow(dialect);
		await flow.generate('main', base);
		await flow.generate('main', { columns: ['id', 'name', 'email'] });
		const before = statesOf(flow, 'main');

		flow.downgradeToOldFormat('main');
		await flow.up('main');

		expect(statesOf(flow, 'main')).toStrictEqual(before);
		const versions = flow.folders('main').map((folder) => flow.snapshot('main', folder).version);
		expect(versions).toStrictEqual([version, version]);
	});

	test('up converts an old fork and keeps every state', async () => {
		const flow = createFlow(dialect);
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

	test('deleting a middle migration stops every command with the missing parent and the fix', async () => {
		const flow = createFlow(dialect);
		await generateLinear(flow, 3);
		const missing = flow.snapshot('main', '20260101120002_main').id;
		flow.deleteFolder('main', '20260101120002_main');
		const before = flow.files('main');

		const message =
			`Cannot reconstruct snapshot 20260101120003_main: snapshot ${missing} is missing from the migrations folder. `
			+ 'Restore the missing migration folder from git, '
			+ 'or delete 20260101120003_main and every later migration, then run generate again.';
		await expect(flow.check('main')).rejects.toThrow(message);
		await expect(flow.generate('main', linear[2])).rejects.toThrow(message);
		await expect(flow.pull('main')).rejects.toThrow(message);
		// `up` does not throw for this broken folder, because every snapshot is of the latest format. `up` checks the
		// history only of a folder that holds a snapshot to convert, and then it checks every snapshot of the folder.
		expect(await flow.up('main')).toStrictEqual([]);
		expect(flow.files('main')).toStrictEqual(before);
		expect(errorToEnvelope(await flow.check('main').catch((e) => e))).toStrictEqual({
			status: 'error',
			error: {
				code: 'check_error',
				kind: 'malformed',
				snapshot: expect.stringMatching(/20260101120003_main[/\\]snapshot\.json$/),
				parentId: missing,
			},
		});
	});

	test('deleting the first migration stops every command because the base is missing', async () => {
		const flow = createFlow(dialect);
		await generateLinear(flow, 2);
		flow.deleteFolder('main', '20260101120001_main');

		const message = 'Cannot reconstruct snapshot 20260101120002_main: its history does not reach a base snapshot. '
			+ 'Restore the first migration folder from git, '
			+ 'or delete 20260101120002_main and every later migration, then run generate again.';
		await expect(flow.check('main')).rejects.toThrow(message);
		await expect(flow.generate('main', linear[2])).rejects.toThrow(message);
		expect(flow.folders('main')).toStrictEqual(['20260101120002_main']);
	});

	// Branches a and b start from an empty folder, so the first generate on each branch writes a base snapshot.
	test('a second base snapshot stops check, generate and pull, and the error names both migration folders', async () => {
		const flow = createFlow(dialect);
		flow.branch('a');
		flow.branch('b');
		await flow.generate('a', base);
		await flow.generate('b', { columns: ['id'] });
		flow.merge('main', 'a', 'b');
		const before = flow.files('main');

		const message = 'The migrations folder has two base snapshots, in 20260101120001_a and 20260101120002_b. '
			+ 'A folder must have one base snapshot, which is its first migration. Delete one of the two migration folders '
			+ 'together with every migration that follows it, then run generate again.';
		await expect(flow.check('main')).rejects.toThrow(message);
		await expect(flow.generate('main', base)).rejects.toThrow(message);
		await expect(flow.pull('main')).rejects.toThrow(message);
		expect(errorToEnvelope(await flow.check('main').catch((e) => e))).toStrictEqual({
			status: 'error',
			error: {
				code: 'check_error',
				kind: 'malformed',
				snapshot: expect.stringMatching(/20260101120002_b[/\\]snapshot\.json$/),
				baseSnapshot: expect.stringMatching(/20260101120001_a[/\\]snapshot\.json$/),
			},
		});
		expect(flow.files('main')).toStrictEqual(before);
	});

	test('a folder that sorts before its parent stops every command and names both folders and the migrations table', async () => {
		const flow = createFlow(dialect);
		await generateLinear(flow, 2);
		flow.renameFolder('main', '20260101120002_main', '20260101115959_main');

		await expect(flow.check('main')).rejects.toThrow(sortsBeforeMessage(dialect));
		await expect(flow.generate('main', linear[2])).rejects.toThrow(sortsBeforeMessage(dialect));
		expect(errorToEnvelope(await flow.check('main').catch((e) => e))).toStrictEqual(sortsBeforeEnvelope);
	});

	test('a snapshot file that does not parse stops every command and names that file', async () => {
		const flow = createFlow(dialect);
		await generateLinear(flow, 3);
		flow.overwriteSnapshot('main', '20260101120002_main', conflictMarkers);
		const before = flow.files('main');

		const message =
			/20260101120002_main[/\\]snapshot\.json data is malformed\. Restore the file from git, or fix the JSON in it by hand\.$/;
		await expect(flow.check('main')).rejects.toThrow(message);
		await expect(flow.generate('main', linear[2])).rejects.toThrow(message);
		await expect(flow.up('main')).rejects.toThrow(message);
		expect(errorToEnvelope(await flow.check('main').catch((e) => e))).toStrictEqual({
			status: 'error',
			error: {
				code: 'check_error',
				kind: 'malformed',
				snapshot: expect.stringMatching(/20260101120002_main[/\\]snapshot\.json$/),
			},
		});
		expect(flow.files('main')).toStrictEqual(before);
	});

	test('a base snapshot file that does not parse stops check and names that file', async () => {
		const flow = createFlow(dialect);
		await generateLinear(flow, 2);
		flow.overwriteSnapshot('main', '20260101120001_main', conflictMarkers);

		await expect(flow.check('main')).rejects.toThrow(
			/20260101120001_main[/\\]snapshot\.json data is malformed\. Restore the file from git, or fix the JSON in it by hand\.$/,
		);
	});

	test('up writes nothing when an old snapshot is malformed', async () => {
		const flow = createFlow(dialect);
		await generateLinear(flow, 2);
		flow.downgradeToOldFormat('main');
		const folder = '20260101120002_main';
		const broken: Record<string, unknown> = { ...flow.snapshot('main', folder) };
		delete broken.ddl;
		flow.overwriteSnapshot('main', folder, JSON.stringify(broken, null, 2));
		const before = flow.files('main');

		const error = await flow.up('main').catch((e: unknown) => e);

		expect((error as Error).message).toBe(
			`Cannot convert migration ${folder} to snapshot format ${version}: its snapshot.json is malformed. No snapshot `
				+ `was converted. Restore ${join(flow.dirOf('main'), folder, 'snapshot.json')} from git, then run drizzle-kit `
				+ 'up again.',
		);
		expect(errorToEnvelope(error)).toStrictEqual(
			upError('malformed', { snapshot: expect.stringContaining(join(folder, 'snapshot.json')) }),
		);
		expect(flow.files('main')).toStrictEqual(before);
	});

	test('up refuses an old folder with a deleted middle migration and changes no file', async () => {
		const flow = createFlow(dialect);
		await generateLinear(flow, 3);
		flow.downgradeToOldFormat('main');
		const missing = flow.snapshot('main', '20260101120002_main').id;
		flow.deleteFolder('main', '20260101120002_main');
		const before = flow.files('main');

		const error = await flow.up('main').catch((e: unknown) => e);

		expect((error as Error).message).toBe(
			`Cannot convert the migrations folder to snapshot format ${version}: a migration was deleted in the middle of `
				+ `the history. Migration 20260101120003_main follows the snapshot ${missing}, and no migration in the folder `
				+ 'has this snapshot. No file was changed. Restore the missing migration from git. If that is not possible, '
				+ 'delete 20260101120003_main and every later migration, run drizzle-kit up, and generate them again.',
		);
		expect(errorToEnvelope(error)).toStrictEqual(upError('history', {
			snapshot: expect.stringContaining(join('20260101120003_main', 'snapshot.json')),
			parentId: missing,
		}));
		expect(flow.files('main')).toStrictEqual(before);
	});

	test('up refuses an old folder that sorts before its parent, with the error kind order', async () => {
		const flow = createFlow(dialect);
		await generateLinear(flow, 2);
		flow.downgradeToOldFormat('main');
		flow.renameFolder('main', '20260101120002_main', '20260101115959_main');
		const before = flow.files('main');

		const error = await flow.up('main').catch((e: unknown) => e);

		expect((error as Error).message).toBe(sortsBeforeMessage(dialect));
		expect(errorToEnvelope(error)).toStrictEqual(sortsBeforeEnvelope);
		expect(flow.files('main')).toStrictEqual(before);
	});

	// The folders a and b come from two git branches that each started from an empty folder. drizzle-kit
	// 1.0.0-rc.4 could merge such branches.
	test('up refuses an old folder with two first migrations, and changes no file', async () => {
		const flow = createFlow(dialect);
		flow.branch('a');
		flow.branch('b');
		await flow.generate('a', base);
		await flow.generate('b', { columns: ['id'] });
		flow.downgradeToOldFormat('a');
		flow.downgradeToOldFormat('b');
		flow.merge('main', 'a', 'b');
		const before = flow.files('main');

		const error = await flow.up('main').catch((e: unknown) => e);

		expect((error as Error).message).toBe(
			`Cannot convert the migrations folder to snapshot format ${version}: the folder has two first migrations, `
				+ '20260101120001_a and 20260101120002_b, and a folder must have one. No file was changed. Delete one of the '
				+ 'two migrations together with every migration that follows it, run drizzle-kit up again, and then run '
				+ 'drizzle-kit generate.',
		);
		expect(errorToEnvelope(error)).toStrictEqual(upError('history', {
			snapshot: expect.stringContaining(join('20260101120002_b', 'snapshot.json')),
			baseSnapshot: expect.stringContaining(join('20260101120001_a', 'snapshot.json')),
		}));
		expect(flow.files('main')).toStrictEqual(before);
	});
});

test('--fix-conflicts fails for a dialect without the delta format', () => {
	expect(() => assertConflictOptions('generate', 'singlestore', { fixConflicts: true })).toThrow(
		'--fix-conflicts is not supported for singlestore',
	);
});
