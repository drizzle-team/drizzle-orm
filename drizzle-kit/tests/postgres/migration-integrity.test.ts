import { integer, pgTable, text, varchar } from 'drizzle-orm/pg-core';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { checkHandler } from 'src/cli/commands/check';
import { prepareOutFolder } from 'src/utils/utils-node';
import { expect, test } from 'vitest';
import { ORIGIN, writeSnapshot } from '../other/check-fixtures';
import { createMigrationFlow, forkFlow, schemaState, step, tempDir } from './migration-flow';

// Verifies that `generate` keeps working after the newest migrations are deleted, and that a new folder sorts
// after its newest parent when the clock is behind. A sqlite folder with a broken history still loads.

const v1 = { users: pgTable('users', { id: integer() }) };
const v2 = { users: pgTable('users', { id: integer(), email: varchar() }) };
const v3 = { users: pgTable('users', { id: integer(), email: varchar(), age: integer() }) };

test('deleting the newest migration leaves generate working', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);
	await flow.generate('main', v2);
	await flow.generate('main', v3);
	flow.deleteFolder('main', '20260101120003_main');
	const redo = { users: pgTable('users', { id: integer(), email: varchar(), name: text() }) };

	const { folder } = await flow.generate('main', redo);

	expect(folder).toBe('20260101120004_main');
	expect(flow.snapshot('main', folder).prevIds).toStrictEqual([flow.snapshot('main', '20260101120002_main').id]);
	expect(flow.sql('main', folder)).toBe('ALTER TABLE "users" ADD COLUMN "name" text;');
	expect(flow.state('main', folder)).toStrictEqual(schemaState(redo));
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.migrate('main', redo)).toStrictEqual([]);
});

test('deleting a migration and every later one leaves generate working', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);
	await flow.generate('main', v2);
	await flow.generate('main', v3);
	flow.deleteFolder('main', '20260101120002_main');
	flow.deleteFolder('main', '20260101120003_main');
	const redo = { users: pgTable('users', { id: integer(), name: text() }) };

	const { folder } = await flow.generate('main', redo);

	expect(flow.folders('main')).toStrictEqual(['20260101120001_main', '20260101120004_main']);
	expect(flow.snapshot('main', folder).prevIds).toStrictEqual([flow.snapshot('main', '20260101120001_main').id]);
	expect(flow.sql('main', folder)).toBe('ALTER TABLE "users" ADD COLUMN "name" text;');
	expect(flow.state('main', folder)).toStrictEqual(schemaState(redo));
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.migrate('main', redo)).toStrictEqual([]);
});

test('generate names the folder after its newest parent when the clock is behind', async () => {
	const flow = createMigrationFlow();
	await flow.generate('main', v1);

	const behind = await flow.generate('main', v2, { at: new Date(Date.UTC(2025, 11, 31, 23, 0, 0)) });
	const sameSecond = await flow.generate('main', v3, { at: new Date(Date.UTC(2026, 0, 1, 12, 0, 2, 500)) });

	expect(behind.folder).toBe('20260101120002_main');
	expect(sameSecond.folder).toBe('20260101120003_main');
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.migrate('main', v3)).toStrictEqual([]);
});

test('a merge folder sorts after its newest parent when the clock is behind', async () => {
	const users = pgTable('users', { id: integer() });
	const likes = pgTable('likes', { id: integer() });
	const groups = pgTable('groups', { id: integer() });
	const { flow } = await forkFlow({
		base: { users },
		branches: [
			[step({ users, likes })],
			[{ schema: { users, groups }, at: new Date(Date.UTC(2026, 0, 1, 13, 0, 0)) }],
		],
	});
	const merged = { users: pgTable('users', { id: integer(), email: varchar() }), likes, groups };

	const { folder } = await flow.generate('main', merged, { at: new Date(Date.UTC(2026, 0, 1, 12, 30, 0)) });

	expect(flow.folders('main')).toStrictEqual([
		'20260101120001_main',
		'20260101120002_a',
		'20260101130000_b',
		'20260101130001_main',
	]);
	expect(folder).toBe('20260101130001_main');
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.migrate('main', merged)).toStrictEqual([]);
});

test('folders of other dialects keep loading with a broken history', async () => {
	const out = tempDir('dk-singlestore-integrity-');
	const singlestore = (id: string, prevIds: string[]) => ({
		version: '2',
		dialect: 'singlestore',
		id,
		prevIds,
		ddl: [],
		renames: [],
	});
	writeSnapshot(out, '20260101120001_first', singlestore('a', [ORIGIN]));
	writeSnapshot(out, '20260101120000_second', singlestore('b', ['a']));
	writeSnapshot(out, '20260101120002_third', singlestore('c', ['gone']));
	mkdirSync(join(out, '20260101120003_broken'));
	writeFileSync(join(out, '20260101120003_broken', 'snapshot.json'), '<<<<<<< HEAD\n{ "id": "a" }\n');

	expect(prepareOutFolder(out).snapshots).toHaveLength(4);
	await expect(checkHandler(out, 'singlestore')).rejects.toThrow(
		/20260101120003_broken[/\\]snapshot\.json data is malformed\. Restore the file from git, or fix the JSON in it by hand\.$/,
	);
});
