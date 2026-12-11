import chalk from 'chalk';
import fs from 'fs';
import { render } from 'hanji';
import path, { join } from 'path';
import type { CockroachSnapshot } from '../../dialects/cockroach/snapshot';
import type { MssqlSnapshot } from '../../dialects/mssql/snapshot';
import type { MysqlSnapshot } from '../../dialects/mysql/snapshot';
import type { PostgresSnapshot } from '../../dialects/postgres/snapshot';
import type { SingleStoreSnapshot } from '../../dialects/singlestore/snapshot';
import type { SqliteSnapshot } from '../../dialects/sqlite/snapshot';
import type { DeltaSnapshot } from '../../migrations/delta-format';
import { BREAKPOINT } from '../../utils';
import { prepareMigrationMetadata } from '../../utils/words';
import { outputFormat } from '../context';
import type { Driver } from '../validations/common';
import { humanLog } from '../views';

type WriteResultConfigBase = {
	snapshot:
		| SqliteSnapshot
		| PostgresSnapshot
		| MysqlSnapshot
		| MssqlSnapshot
		| CockroachSnapshot
		| SingleStoreSnapshot
		| DeltaSnapshot<unknown, string, string>;
	sqlStatements: string[];
	// Set when the migration has statements that can't run inside a transaction block, such as postgres CONCURRENTLY.
	// Its file then starts with this line, and the migrator runs its statements without a transaction.
	noTransactionDirective?: string;
	outFolder: string;
	breakpoints: boolean;
	name?: string;
	bundle?: boolean;
	dialect?: string;
	driver?: Driver;
	renames?: string[];
	snapshots: string[];
	parentFolders?: string[];
};

export function writeResult(
	config: WriteResultConfigBase & { type: 'introspect'; init: boolean },
): { snapshotPath: string; migrationPath: string };
export function writeResult(
	config: WriteResultConfigBase & { type?: 'custom' | 'none' },
):
	| { status: 'no_changes'; dialect: string | undefined }
	| { status: 'ok'; dialect: string | undefined; migration_path: string };
export function writeResult(
	config:
		& WriteResultConfigBase
		& (
			| { type: 'introspect'; init: boolean }
			| { type?: 'custom' | 'none'; init?: never }
		),
) {
	const {
		snapshot,
		sqlStatements,
		noTransactionDirective,
		outFolder,
		breakpoints,
		name,
		renames,
		bundle = false,
		type = 'none',
		init,
		dialect,
		driver,
		snapshots,
		parentFolders,
	} = config;
	const json = outputFormat() === 'json';

	if (type === 'none') {
		if (sqlStatements.length === 0) {
			humanLog('No schema changes, nothing to migrate 😴');
			return { status: 'no_changes' as const, dialect };
		}
	}

	const { tag } = prepareMigrationMetadata(name, parentFolders);

	if (renames && 'renames' in snapshot) snapshot.renames = renames;

	fs.mkdirSync(join(outFolder, tag));
	fs.writeFileSync(
		join(outFolder, `${tag}/snapshot.json`),
		JSON.stringify(JSON.parse(JSON.stringify(snapshot)), null, 2),
	);

	// TODO Without a transaction, each statement has to run on its own, so the file always has breakpoints
	const sqlDelimiter = breakpoints ? BREAKPOINT : '\n';
	let sql = sqlStatements.join(sqlDelimiter);
	if (noTransactionDirective) sql = `${noTransactionDirective}\n${sql}`;

	if (type === 'introspect' && !init) {
		sql =
			`-- Current sql file was generated after introspecting the database\n-- If you want to run this migration please uncomment this code before executing migrations\n/*\n${sql}\n*/`;
	}

	if (type === 'custom') {
		humanLog('Prepared empty file for your custom SQL migration!');
		sql = '-- Custom SQL migration file, put your code below! --';
	}

	fs.writeFileSync(join(outFolder, `${tag}/migration.sql`), sql);
	const migrationPath = path.join(`${outFolder}/${tag}/migration.sql`);

	// js file with .sql imports for React Native / Expo and Durable Sqlite Objects
	if (bundle) {
		// adding new migration to the list of all migrations
		const js = embeddedMigrations([...snapshots || [], join(outFolder, `${tag}/snapshot.json`)], driver);
		fs.writeFileSync(`${outFolder}/migrations.js`, js);
	}

	if (!json) {
		render(`[${chalk.green('✓')}] Your SQL migration ➜ ${chalk.bold.underline.blue(migrationPath)} 🚀`);
		if (noTransactionDirective) {
			render(
				`[${chalk.yellow('i')}] This migration runs without a transaction, because some of its statements can't `
					+ 'run inside one. If a statement fails, the statements before it stay applied.',
			);
		}
	}

	if (type === 'introspect') {
		return { snapshotPath: join(outFolder, `${tag}/snapshot.json`), migrationPath };
	}

	return { status: 'ok' as const, dialect, migration_path: migrationPath };
}

export const embeddedMigrations = (snapshots: string[], driver?: Driver) => {
	let content = driver === 'expo'
		? '// This file is required for Expo/React Native SQLite migrations - https://orm.drizzle.team/quick-sqlite/expo\n\n'
		: '';

	const migrations: Record<string, string> = {};

	snapshots.forEach((entry, idx) => {
		const prefix = entry.split(path.sep)[entry.split(path.sep).length - 2];
		const importName = idx.toString().padStart(4, '0');
		content += `import m${importName} from './${prefix}/migration.sql';\n`;
		migrations[prefix] = importName;
	});

	content += `
  export default {
    migrations: {
      ${Object.entries(migrations).map(([key, query]) => `"${key}": m${query}`).join(',\n')}
}
  }
  `;

	return content;
};

// Builds the time prefix of a migration folder name. The prefix is in UTC, because the drizzle-orm migrator
// reads it back as a UTC time.
export const prepareSnapshotFolderName = (ms?: number) => {
	const now = ms ? new Date(ms) : new Date();
	return `${now.getUTCFullYear()}${two(now.getUTCMonth() + 1)}${
		two(
			now.getUTCDate(),
		)
	}${two(now.getUTCHours())}${two(now.getUTCMinutes())}${
		two(
			now.getUTCSeconds(),
		)
	}`;
};

export const snapshotFolderTime = (folder: string) => {
	const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(folder);
	return match ? Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]) : 0;
};

const two = (input: number): string => {
	return input.toString().padStart(2, '0');
};
