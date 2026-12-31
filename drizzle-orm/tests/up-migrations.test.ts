import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { drizzle as betterSqlite } from '~/better-sqlite3/driver.ts';
import { migrate as migrateBetterSqlite } from '~/better-sqlite3/migrator.ts';
import { type MigrationMeta, readMigrationFiles } from '~/migrator.ts';
import { drizzle as pglite } from '~/pglite/driver.ts';
import { migrate as migratePglite } from '~/pglite/migrator.ts';
import { matchMigrationRows } from '~/up-migrations/utils.ts';

const sqlA = 'CREATE TABLE counter (n integer NOT NULL);\n--> statement-breakpoint\nINSERT INTO counter VALUES (0);';
const sqlB = 'UPDATE counter SET n = n + 1;';
const T = Date.UTC(2026, 0, 1);

/** Writes the migration folders and gives the hash of each one */
function writeFolders(folders: string[], sqls: string[]) {
	const dir = mkdtempSync(join(tmpdir(), 'drizzle-up-'));
	sqls.forEach((sql, i) => {
		mkdirSync(join(dir, folders[i]!));
		writeFileSync(join(dir, folders[i]!, 'migration.sql'), sql);
	});
	const local = readMigrationFiles({ migrationsFolder: dir });
	const hashes = folders.map((folder) => local.find((m) => m.name === folder)!.hash);
	return { dir, hashes };
}

/** A ledger row of the 0.x migrator: the index of its folder and its created_at, which is the journal `when` */
type LedgerRow = [folder: number, createdAt: number];

// The database state that the 0.x migrator leaves: the migrations applied, and a ledger with only id, hash and
// created_at
async function upgradePg(folders: string[], sqls: string[], rows: LedgerRow[]) {
	const { dir, hashes } = writeFolders(folders, sqls);
	const client = new PGlite();
	await client.exec(`CREATE SCHEMA drizzle;
		CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint);
		CREATE TABLE counter (n integer NOT NULL); INSERT INTO counter VALUES (0); UPDATE counter SET n = n + 1;`);
	for (const [folder, createdAt] of rows) {
		await client.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [
			hashes[folder],
			createdAt,
		]);
	}

	await migratePglite(pglite({ client }), { migrationsFolder: dir });

	const ledger = (await client.query<{ name: string }>('SELECT name FROM drizzle.__drizzle_migrations ORDER BY id'))
		.rows.map((r) => r.name);
	const counter = (await client.query<{ n: number }>('SELECT n FROM counter')).rows[0]!.n;
	await client.close();
	return { ledger, counter };
}

// The 0.x sqlite migrator created `id SERIAL PRIMARY KEY`, so sqlite stored NULL ids
function upgradeSqlite(folders: string[], sqls: string[], rows: LedgerRow[]) {
	const { dir, hashes } = writeFolders(folders, sqls);
	const client = new Database(':memory:');
	client.exec(`CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric);
		CREATE TABLE counter (n integer NOT NULL); INSERT INTO counter VALUES (0); UPDATE counter SET n = n + 1;`);
	for (const [folder, createdAt] of rows) {
		client.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(hashes[folder], createdAt);
	}

	migrateBetterSqlite(betterSqlite({ client }), { migrationsFolder: dir });

	const ledger = (client.prepare('SELECT name FROM __drizzle_migrations ORDER BY rowid').all() as { name: string }[])
		.map((r) => r.name);
	const counter = (client.prepare('SELECT n FROM counter').get() as { n: number }).n;
	client.close();
	return { ledger, counter };
}

describe('matchMigrationRows', () => {
	const local = (name: string, second: number, hash: string): MigrationMeta => ({
		name,
		folderMillis: T + second * 1000,
		hash,
		sql: [],
		bps: true,
	});
	const row = (id: number, millis: number, hash: string) => ({ id, created_at: String(T + millis), hash });
	const names = (rows: ReturnType<typeof row>[], migrations: MigrationMeta[]) =>
		matchMigrationRows(rows, migrations).map((m) => [m.row.id, m.name]);

	test('a row goes to the migration with its hash, even when another migration is alone in its second', () => {
		expect(names([row(1, 100, 'a'), row(2, 200, 'b')], [local('a', 0, 'a'), local('b', 1, 'b')])).toEqual([
			[1, 'a'],
			[2, 'b'],
		]);
	});

	test('migrations with the same SQL go to the rows of their own second', () => {
		const migrations = [local('a', 0, 'same'), local('b', 1, 'same'), local('c', 2, 'same')];
		expect(names([row(1, 100, 'same'), row(2, 1100, 'same'), row(3, 2100, 'same')], migrations)).toEqual([
			[1, 'a'],
			[2, 'b'],
			[3, 'c'],
		]);
	});

	test('rows with an empty hash go to the only migration of their second', () => {
		expect(names([row(1, 100, ''), row(2, 1100, '')], [local('a', 0, 'a'), local('b', 1, 'b')])).toEqual([
			[1, 'a'],
			[2, 'b'],
		]);
	});

	test('a migration file edited after it was applied does not take the migration of a later row', () => {
		// Row 1 has the hash of the old file of b, and row 2 has the hash of c. Both folders are in one second
		expect(names([row(1, 100, 'old b'), row(2, 200, 'c')], [local('b', 0, 'new b'), local('c', 0, 'c')])).toEqual([
			[1, 'b'],
			[2, 'c'],
		]);
	});

	test('copies of one row get the same migration and leave the other migrations of their second unused', () => {
		expect(names([row(1, 100, 'a'), row(2, 100, 'a')], [local('a', 0, 'a'), local('c', 0, 'c')])).toEqual([
			[1, 'a'],
			[2, 'a'],
		]);
		expect(names([row(1, 100, ''), row(2, 100, '')], [local('a', 0, 'a')])).toEqual([
			[1, 'a'],
			[2, 'a'],
		]);
	});

	test('rows with the same created_at and hash go to their own migrations when there are enough', () => {
		expect(names([row(1, 100, 'same'), row(2, 100, 'same')], [local('a', 0, 'same'), local('b', 0, 'same')]))
			.toEqual([
				[1, 'a'],
				[2, 'b'],
			]);
	});

	test('rows that have no migration of their own are an error', () => {
		expect(() => names([row(1, 100, 'x'), row(2, 200, 'y')], [local('a', 0, 'a'), local('b', 0, 'b')])).toThrow(
			/\[id: 1, created_at: \d+, unused local migrations in the same second: a, b\]/,
		);
		expect(() => names([row(1, 100, 'a'), row(2, 200, 'a')], [local('a', 0, 'a')])).toThrow(
			/\[id: 2, created_at: \d+\]/,
		);
	});
});

describe.each(
	[
		['pg', upgradePg],
		['sqlite', upgradeSqlite],
	] as const,
)('%s: upgrade of a migrations table without names', (_, upgrade) => {
	test('both folders in the second of their rows', async () => {
		expect(await upgrade(['20260101000000_a', '20260101000000_b'], [sqlA, sqlB], [[0, T + 100], [1, T + 200]])).toEqual(
			{
				ledger: ['20260101000000_a', '20260101000000_b'],
				counter: 1,
			},
		);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/6653: drizzle-kit asks to move the `when` of a child migration
	// one second after its parent, but the database keeps the old created_at
	test('folder moved to the next second keeps its own name and does not run again', async () => {
		expect(await upgrade(['20260101000000_a', '20260101000001_b'], [sqlA, sqlB], [[0, T + 100], [1, T + 200]])).toEqual(
			{
				ledger: ['20260101000000_a', '20260101000001_b'],
				counter: 1,
			},
		);
	});

	test('two migrations with the same SQL keep their own names and do not run again', async () => {
		expect(await upgrade(['20260101000000_a', '20260101000001_b'], [sqlB, sqlB], [[0, T + 100], [1, T + 1100]]))
			.toEqual({
				ledger: ['20260101000000_a', '20260101000001_b'],
				counter: 1,
			});
	});

	// The 0.x migrator had no lock, so two deploys at the same time could both write the row of one migration
	test('a row written twice gets the same name both times', async () => {
		expect(await upgrade(['20260101000000_a'], [sqlA], [[0, T + 100], [0, T + 100]])).toEqual({
			ledger: ['20260101000000_a', '20260101000000_a'],
			counter: 1,
		});
	});
});
