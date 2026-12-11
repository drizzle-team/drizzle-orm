import { readFileSync } from 'fs';
import { join } from 'path';
import { errorToEnvelope } from 'src/cli/errors';
import { deltaFormats } from 'src/migrations/registry';
import { expect, test } from 'vitest';
import { createMigrationFlow } from './migration-flow';
import { finalSchema } from './up-fixtures/schema';

// Verifies that one run of `up` converts a format 1 mssql folder to format 3. The fixture folder
// `up-fixtures/format1` was written by the diff and the snapshot code of drizzle-kit of 2025-12-15, the last code
// that wrote format 1, for the same schema changes as `up-fixtures/format2`. Format 1 stores the columns of
// an index as names, and it wraps the definition of a view in parentheses.

const format = deltaFormats.mssql;
const fixture = join(__dirname, 'up-fixtures', 'format1');

const deltasOf = (flow: ReturnType<typeof createMigrationFlow>, folder: string) => {
	const snapshot = flow.snapshot('main', folder);
	return snapshot.type === 'diff' ? snapshot.deltas : [];
};

const seededFlow = () => {
	const flow = createMigrationFlow();
	flow.seed('main', fixture);
	return flow;
};

test('one run of up converts a format 1 folder to format 3', async () => {
	const flow = seededFlow();
	const folders = flow.folders('main');

	await expect(flow.check('main')).rejects.toThrow('please run "drizzle-kit up"');
	expect(await flow.up('main')).toHaveLength(5);

	for (const folder of folders) {
		const snapshot = flow.snapshot('main', folder);
		expect(snapshot.version).toBe('3');
		expect(format.validate(snapshot).status).toBe('valid');
	}
	// The same statements as the old SQL of each migration.
	expect(folders.slice(1).map((folder) => flow.footprints('main', folder).map((it) => it.statementType)))
		.toStrictEqual([
			['rename_table', 'drop_check', 'rename_column', 'add_check'],
			['rename_view', 'rename_column', 'rename_index', 'rename_check', 'rename_unique'],
			['move_view', 'move_table'],
			['drop_default', 'add_column', 'create_default', 'create_index', 'add_check'],
		]);
	expect(deltasOf(flow, '20260101120003_renames')).toContainEqual({
		op: 'rename',
		key: 'indexes\0["dbo","accounts","users_age_idx"]',
		set: { name: 'accounts_age_idx' },
	});
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', finalSchema)).toMatchObject({ status: 'no_changes' });
});

// A merge of two git branches can leave a format 1 file without its `ddl` field.
test('up refuses a format 1 file without ddl as malformed, and changes no file', async () => {
	const flow = seededFlow();
	const folder = '20260101120002_accounts';
	const { ddl: _, ...broken } = JSON.parse(readFileSync(join(fixture, folder, 'snapshot.json'), 'utf8'));
	flow.overwriteSnapshot('main', folder, JSON.stringify(broken, null, 2));
	const before = flow.files('main');

	const error = await flow.up('main').catch((e: unknown) => e);

	expect((error as Error).message).toMatch(
		/^Cannot convert migration 20260101120002_accounts to snapshot format 3: its snapshot\.json is malformed\. No snapshot was converted\. Restore .+snapshot\.json from git, then run drizzle-kit up again\.$/,
	);
	expect(errorToEnvelope(error)).toStrictEqual({
		status: 'error',
		error: {
			code: 'command_output_error',
			command: 'up',
			kind: 'malformed',
			snapshot: expect.stringContaining(join(folder, 'snapshot.json')),
		},
	});
	expect(flow.files('main')).toStrictEqual(before);
});
