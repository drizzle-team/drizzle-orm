import { randomUUID } from 'crypto';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import {
	integer as legacyInteger,
	type SQLiteTable as LegacyTable,
	sqliteTable as legacyTable,
	text as legacyText,
} from 'orm044/sqlite-core';
import { join } from 'path';
import { generateMigration } from 'src/cli/commands/generate-delta';
import { HintsHandler } from 'src/cli/hints';
import type { Driver } from 'src/cli/validations/common';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import type { SqliteEntity } from 'src/dialects/sqlite/ddl';
import { fromExports, SchemaSource } from 'src/dialects/sqlite/drizzle';
import type { SqliteDeltaSnapshot } from 'src/dialects/sqlite/snapshot';
import { serializeSQLite } from 'src/legacy/sqlite-v6/serializer';
import { readMigrations, stateOf } from 'src/migrations/history';
import { deltaFormats } from 'src/migrations/registry';
import { originUUID } from 'src/utils';
import { describe, expect, test } from 'vitest';
import { createMigrationBranches, generatedFolder } from '../other/migration-flow';
import * as s01 from './snapshots/schema01';
import * as s01new from './snapshots/schema01new';
import * as s02 from './snapshots/schema02';
import * as s02new from './snapshots/schema02new';
import * as s03 from './snapshots/schema03-generate';
import * as s03new from './snapshots/schema03new-generate';
import * as s04 from './snapshots/schema04';
import * as s04new from './snapshots/schema04new';

// Verifies that `drizzle-kit up` converts the sqlite and turso folders of older drizzle-kit versions: format 7
// migration folders, and drizzle-kit 0.x journal folders with format 5 and format 6 files. Every converted snapshot
// must reconstruct to the full state of its old file, an old rename must become one rename delta, and `check` and
// `generate` must work on the converted folder. It also checks the `migrations.js` bundle file of the expo and
// durable-sqlite drivers.

type Schema = Record<string, unknown>;
type Dialect = 'sqlite' | 'turso';

const users = (columns: 'email' | 'contact', table = 'users') =>
	sqliteTable(table, { id: integer().primaryKey(), [columns]: text() });

const createFlow = (dialect: Dialect) => {
	const format = deltaFormats[dialect];
	const flow = createMigrationBranches<SqliteDeltaSnapshot>(dialect);

	const tryGenerate = (schema: Schema, options: { driver?: Driver; custom?: boolean } = {}) =>
		flow.atTime(undefined, () =>
			generateMigration({
				dialect,
				filenames: [],
				schemaSource: SchemaSource.fromSchema(fromExports(schema)),
				out: flow.dirOf('main'),
				breakpoints: true,
				custom: options.custom ?? false,
				bundle: options.driver !== undefined,
				driver: options.driver,
				explain: false,
				hints: new HintsHandler(),
			}, format));

	const generate = async (schema: Schema, options?: { driver?: Driver; custom?: boolean }) =>
		generatedFolder('main', await tryGenerate(schema, options));

	// Writes `files` below the folder of the branch `main`, for example `meta/_journal.json`.
	const write = (files: Record<string, unknown>) => {
		for (const [path, content] of Object.entries(files)) {
			const full = join(flow.dirOf('main'), path);
			mkdirSync(join(full, '..'), { recursive: true });
			writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
		}
	};

	const state = (folder: string) => {
		const stored = readMigrations(flow.dirOf('main'), format);
		const file = stored.files.find((it) => it.folder === folder)!;
		return normalizeDDL(stateOf(stored, file.snapshot.id, format).entities.list());
	};

	const deltas = (folder: string) => {
		const it = flow.snapshot('main', folder);
		if (it.type !== 'diff') throw new Error(`${folder} is a ${it.type} snapshot. Pass the folder of a diff snapshot.`);
		return it.deltas;
	};

	// Returns the paths that `migrations.js` imports, and checks that each of these files exists.
	const bundleImports = () => {
		const text = readFileSync(join(flow.dirOf('main'), 'migrations.js'), 'utf8');
		const paths = [...text.matchAll(/^import \w+ from '\.\/(.+)';$/gm)].map((it) => it[1]);
		for (const path of paths) expect(existsSync(join(flow.dirOf('main'), path)), path).toBe(true);
		return { text, paths };
	};

	return { ...flow, format, tryGenerate, generate, write, state, deltas, bundleImports };
};

const rowsOf = async (dialect: Dialect, schema: Schema) =>
	(await deltaFormats[dialect].loadSchema([], SchemaSource.fromSchema(fromExports(schema)))).ddl!.entities.list();

// A format 7 file as drizzle-kit 1.0.0-beta.2 to 1.0.0-rc.6 wrote it.
const format7 = (id: string, prevIds: string[], ddl: SqliteEntity[], renames: string[] = []) => ({
	version: '7',
	dialect: 'sqlite',
	id,
	prevIds,
	ddl,
	renames,
});

// A format 6 file as drizzle-kit 0.x wrote it. `_meta` holds the renames of its migration with quoted names.
const format6 = async (
	id: string,
	prevId: string,
	schema: Record<string, LegacyTable>,
	meta: { tables?: Record<string, string>; columns?: Record<string, string> } = {},
) => ({
	...await serializeSQLite(schema, undefined),
	id,
	prevId,
	_meta: { tables: meta.tables ?? {}, columns: meta.columns ?? {} },
});

// drizzle-kit 0.x wrote format 5 before views existed. A format 5 file is a format 6 file without views.
const format5 = async (id: string, prevId: string, schema: Record<string, LegacyTable>) => {
	const { views: _, internal: __, ...rest } = await format6(id, prevId, schema);
	return { ...rest, version: '5' };
};

const legacyUsers = (column: 'email' | 'contact', table = 'users') =>
	legacyTable(table, { id: legacyInteger().primaryKey(), [column]: legacyText() });

describe.each<Dialect>(['sqlite', 'turso'])('%s', (dialect) => {
	// The folder holds a fork: two branches start after the rename, and a merge migration has both leaves as parents.
	test('up converts a format 7 folder with a rename and a merge', async () => {
		const flow = createFlow(dialect);
		const ids = new Array(5).fill(null).map(() => randomUUID());
		const age = sqliteTable('users', { id: integer().primaryKey(), contact: text(), age: integer() });
		const posts = sqliteTable('posts', { id: integer().primaryKey() });
		const merged = sqliteTable('users', { id: integer().primaryKey(), contact: text(), age: integer(), name: text() });
		const schemas = [
			{ users: users('email') },
			{ users: users('contact') },
			{ users: age },
			{ users: users('contact'), posts },
			{ users: merged, posts },
		];
		const states = await Promise.all(schemas.map((it) => rowsOf(dialect, it)));
		const folders = [
			'20260101120001_init',
			'20260101120002_contact',
			'20260101120003_age',
			'20260101120004_posts',
			'20260101120005_merge',
		];
		// pull wrote the first file of a folder with no parent, and generate wrote it with the parent `originUUID`.
		const parents = [[], [ids[0]], [ids[1]], [ids[1]], [ids[3], ids[2]]];
		flow.write(Object.fromEntries(folders.flatMap((folder, idx) => [
			[
				`${folder}/snapshot.json`,
				format7(ids[idx], parents[idx], states[idx], idx === 1 ? ['users.email->users.contact'] : []),
			],
			[`${folder}/migration.sql`, ''],
		])));

		await expect(flow.check('main')).rejects.toThrow('please run "drizzle-kit up"');
		expect(await flow.up('main')).toHaveLength(5);

		const snapshots = folders.map((folder) => flow.snapshot('main', folder));
		expect(snapshots.map((it) => [it.id, it.type, it.version, it.dialect, it.prevIds])).toStrictEqual([
			[ids[0], 'base', '8', 'sqlite', [originUUID]],
			...parents.slice(1).map((prevIds, idx) => [ids[idx + 1], 'diff', '8', 'sqlite', prevIds]),
		]);
		for (const it of snapshots) expect(flow.format.validate(it).status).toBe('valid');
		expect(flow.deltas(folders[1])).toStrictEqual([
			{ op: 'rename', key: 'columns\0["users","email"]', set: { name: 'contact' } },
		]);
		for (const [idx, folder] of folders.entries()) {
			expect(flow.state(folder)).toStrictEqual(normalizeDDL(states[idx]));
		}

		expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
		expect(await flow.tryGenerate(schemas[4])).toMatchObject({ status: 'no_changes' });
		const before = flow.files('main');
		expect(await flow.up('main')).toStrictEqual([]);
		expect(flow.files('main')).toStrictEqual(before);
	});

	// drizzle-kit 0.x kept the SQL files next to `meta/_journal.json`, and the expo bundle imported them from there.
	test('up converts a 0.x journal folder of format 5 and 6 files, and rewrites the bundle file', async () => {
		const flow = createFlow(dialect);
		const ids = [randomUUID(), randomUUID(), randomUUID()];
		const tags = ['0000_init', '0001_contact', '0002_accounts'];
		const when = (idx: number) => Date.UTC(2024, 4, 1, 12, 0, idx);
		flow.write({
			'meta/_journal.json': {
				version: '7',
				dialect: 'sqlite',
				entries: tags.map((tag, idx) => ({
					idx,
					version: idx === 0 ? '5' : '6',
					when: when(idx),
					tag,
					breakpoints: true,
				})),
			},
			'meta/0000_snapshot.json': await format5(ids[0], originUUID, { users: legacyUsers('email') }),
			'meta/0001_snapshot.json': await format6(ids[1], ids[0], { users: legacyUsers('contact') }, {
				columns: { '"users"."email"': '"users"."contact"' },
			}),
			'meta/0002_snapshot.json': await format6(ids[2], ids[1], { accounts: legacyUsers('contact', 'accounts') }, {
				tables: { '"users"': '"accounts"' },
			}),
			'0000_init.sql': 'CREATE TABLE `users` (\n\t`id` integer PRIMARY KEY NOT NULL,\n\t`email` text\n);\n',
			'0001_contact.sql': 'ALTER TABLE `users` RENAME COLUMN `email` TO `contact`;',
			'0002_accounts.sql': 'ALTER TABLE `users` RENAME TO `accounts`;',
			'migrations.js': [
				"import journal from './meta/_journal.json';",
				...tags.map((tag, idx) => `import m000${idx} from './${tag}.sql';`),
				'export default { journal, migrations: { m0000, m0001, m0002 } };',
			].join('\n'),
		});

		await flow.up('main');

		const folders = flow.folders('main');
		expect(folders).toStrictEqual(['20240501120000_init', '20240501120001_contact', '20240501120002_accounts']);
		expect(folders.map((folder) => [flow.snapshot('main', folder).id, flow.snapshot('main', folder).prevIds]))
			.toStrictEqual([[ids[0], [originUUID]], [ids[1], [ids[0]]], [ids[2], [ids[1]]]]);
		expect(flow.sql('main', folders[2])).toBe('ALTER TABLE `users` RENAME TO `accounts`;');
		expect(flow.deltas(folders[1])).toStrictEqual([
			{ op: 'rename', key: 'columns\0["users","email"]', set: { name: 'contact' } },
		]);
		expect(flow.deltas(folders[2])).toContainEqual({
			op: 'rename',
			key: 'tables\0["users"]',
			set: { name: 'accounts' },
		});
		expect(flow.bundleImports().paths).toStrictEqual(folders.map((folder) => `${folder}/migration.sql`));

		const accounts = { accounts: users('contact', 'accounts') };
		expect(flow.state(folders[2])).toStrictEqual(normalizeDDL(await rowsOf(dialect, accounts)));
		expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
		expect(await flow.tryGenerate(accounts)).toMatchObject({ status: 'no_changes' });
	});

	// drizzle-kit 1.0.0-beta.1 wrote format 7 files with one parent in `prevId`, in a journal folder.
	test('up converts a journal folder of format 7 files with one parent in prevId', async () => {
		const flow = createFlow(dialect);
		const ids = [randomUUID(), randomUUID()];
		const states = [
			await rowsOf(dialect, { users: users('email') }),
			await rowsOf(dialect, { users: users('contact') }),
		];
		const beta = (idx: number, prevId: string) => {
			const { prevIds: _, ...rest } = format7(
				ids[idx],
				[],
				states[idx],
				idx === 1 ? ['users.email->users.contact'] : [],
			);
			return { ...rest, prevId };
		};
		flow.write({
			'meta/_journal.json': {
				version: '7',
				dialect: 'sqlite',
				entries: [
					{ idx: 0, version: '7', when: Date.UTC(2025, 10, 3, 12, 0, 0), tag: '0000_init', breakpoints: true },
					{ idx: 1, version: '7', when: Date.UTC(2025, 10, 3, 12, 0, 5), tag: '0001_contact', breakpoints: true },
				],
			},
			'meta/0000_snapshot.json': beta(0, ''),
			'meta/0001_snapshot.json': beta(1, ids[0]),
			'0000_init.sql': '',
			'0001_contact.sql': 'ALTER TABLE `users` RENAME COLUMN `email` TO `contact`;',
		});

		await flow.up('main');

		const folders = flow.folders('main');
		expect(folders.map((folder) => [flow.snapshot('main', folder).id, flow.snapshot('main', folder).prevIds]))
			.toStrictEqual([[ids[0], [originUUID]], [ids[1], [ids[0]]]]);
		expect(flow.deltas(folders[1])).toStrictEqual([
			{ op: 'rename', key: 'columns\0["users","email"]', set: { name: 'contact' } },
		]);
		expect(flow.state(folders[1])).toStrictEqual(normalizeDDL(states[1]));
		expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
		expect(await flow.tryGenerate({ users: users('contact') })).toMatchObject({ status: 'no_changes' });
	});

	test('up refuses a malformed format 6 file and changes no file', async () => {
		const flow = createFlow(dialect);
		const { tables: _, ...broken } = await format6(randomUUID(), originUUID, { users: legacyUsers('email') });
		flow.write({ '20240501120000_init/snapshot.json': broken, '20240501120000_init/migration.sql': '' });
		const before = flow.files('main');

		await expect(flow.up('main')).rejects.toThrow(
			'Cannot convert migration 20240501120000_init to snapshot format 8: its snapshot.json is malformed.',
		);
		expect(flow.files('main')).toStrictEqual(before);
	});
});

describe.each<Driver>(['expo', 'durable-sqlite'])('generate with the %s driver', (driver) => {
	test('the bundle file imports every migration of the folder', async () => {
		const flow = createFlow('sqlite');

		const first = await flow.generate({ users: users('email') }, { driver });
		expect(flow.bundleImports().paths).toStrictEqual([`${first.folder}/migration.sql`]);

		const schema = { users: users('email'), posts: sqliteTable('posts', { id: integer() }) };
		const second = await flow.generate(schema, { driver });
		const third = await flow.generate(schema, { driver, custom: true });
		const { text, paths } = flow.bundleImports();

		expect(paths).toStrictEqual([first, second, third].map((it) => `${it.folder}/migration.sql`));
		expect(text).toContain(`"${third.folder}": m0002`);
		expect(text.startsWith('// This file is required for Expo')).toBe(driver === 'expo');
	});
});

// Each pair is a schema for drizzle-orm 0.44 with foreign keys, indexes, checks and defaults, and the same schema
// for the current drizzle-orm. drizzle-kit 0.x wrote the format 6 file of the old schema.
test.each([
	['schema01', s01, s01new],
	['schema02', s02, s02new],
	['schema03', s03, s03new],
	['schema04', s04, s04new],
])('after up on a 0.x journal folder of %s, generate with the same schema writes no migration', async (_, old, cur) => {
	const flow = createFlow('sqlite');
	flow.write({
		'meta/_journal.json': {
			version: '7',
			dialect: 'sqlite',
			entries: [{ idx: 0, version: '6', when: Date.UTC(2024, 4, 1, 12), tag: '0000_init', breakpoints: true }],
		},
		'meta/0000_snapshot.json': { ...await serializeSQLite(old, undefined), id: randomUUID(), prevId: originUUID },
		'0000_init.sql': '',
	});

	expect(await flow.up('main')).toHaveLength(1);

	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate(cur)).toMatchObject({ status: 'no_changes' });
});
