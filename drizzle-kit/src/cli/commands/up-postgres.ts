import chalk from 'chalk';
import { readFileSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import type { DDL, Row } from '../../dialects/dialect';
import { DuplicateEntityError, fromEntities, type PostgresDDL, type PostgresEntity } from '../../dialects/postgres/ddl';
import {
	type AnyDeltaPostgresSnapshot,
	type PostgresSnapshot,
	type PostgresSnapshotV8,
	snapshotValidator,
} from '../../dialects/postgres/snapshot';
import { isDeltaSnapshot, isSnapshotV8, latestVersion, upToV10, upToV8 } from '../../dialects/postgres/versions';
import { upToV9, withStateKeyNames } from '../../dialects/postgres/versions-v9';
import { UnsupportedMergeError } from '../../migrations/convert';
import { stateDifference } from '../../migrations/delta-format';
import { folderOrderError, sortsAfter } from '../../migrations/history';
import { type MigrationSnapshot, stateWalk } from '../../migrations/reconstruct';
import { originUUID } from '../../utils';
import type { Dialect } from '../../utils/schemaValidator';
import { assertSnapshotStatus, prepareOutFolder, validatorForDialect } from '../../utils/utils-node';
import { outputFormat } from '../context';
import { CheckCliError, CommandOutputCliError, DrizzleCliError, UnsupportedSnapshotVersionCliError } from '../errors';
import { applyFoldersV3, planFoldersV3 } from './utils';

// What `up` needs from a dialect with the delta format. `TOld` is a snapshot of the last format that stores the
// full state in `ddl`. A snapshot of the delta format has a `type`, and `TOld` has none.
export type UpDialect<
	TRow extends Row,
	TState extends Pick<DDL, 'entities' | 'key' | '_'> & { clone: () => TState },
	TSnapshot extends MigrationSnapshot & { version: string },
	TOld extends { id: string; prevIds: string[]; version: string; ddl: TRow[] },
> = {
	dialect: Dialect;
	// The format that `up` writes, and the last format with the full state.
	version: string;
	oldVersion: string;
	// Reads a snapshot that the status check did not reject. It gives undefined for a file that does not have
	// the shape of its format, because the status check reads only the version of an older file.
	readSnapshot: (raw: any) => TOld | TSnapshot | undefined;
	convert: (files: { folder: string; snapshot: TOld | TSnapshot }[]) => Promise<TSnapshot[]>;
	snapshotValidator: { parse: (it: unknown) => { errors?: string[] } };
	fromEntities: (rows: TRow[]) => TState;
	// Gives the rows of an old snapshot with the generated names that `state` holds, when the two can differ.
	normalizeRows?: (rows: TRow[], state: TState) => TRow[];
	// Gives the reason and the fix for an error of `convert` that only this dialect throws.
	describeError?: (e: unknown) => { reason: string; fix: string } | undefined;
};

const reportIssueHint =
	'Keep the current snapshot files and report this issue at https://github.com/drizzle-team/drizzle-orm/issues.';

// Reports a migration that would sort before its parent after the move out of a journal folder. The migration
// folders do not exist yet, so the message names the journal entries. The JSON output matches `folderOrderError`.
const journalOrderError = (file: { name: string; path: string }, parent: { name: string; path: string }) =>
	new CheckCliError(
		'order',
		`After drizzle-kit up moves the migrations into folders, migration ${file.name} sorts before its parent `
			+ `${parent.name}, so migrate can run it first. drizzle-kit up names each folder after the time in \`when\` `
			+ `of its journal entry. No file was changed. In meta/_journal.json, set \`when\` of ${file.name} to a time at `
			+ `least one second after \`when\` of ${parent.name}, then run drizzle-kit up again.`,
		{ snapshot: file.path, parentSnapshot: parent.path },
	);

// Converts the snapshots of the migrations folder `out` to the delta format of `dialect` and returns the paths
// of the written files. It moves and writes files only after every snapshot is converted and checked, so a
// failure leaves the folder as it was. A journal folder (the drizzle-kit 0.x layout) is read in place and moved
// last.
export const upToDeltaFormat = async <
	TRow extends Row,
	TState extends Pick<DDL, 'entities' | 'key' | '_'> & { clone: () => TState },
	TSnapshot extends MigrationSnapshot & { version: string },
	TOld extends { id: string; prevIds: string[]; version: string; ddl: TRow[] },
>(
	out: string,
	dialect: UpDialect<TRow, TState, TSnapshot, TOld>,
): Promise<string[]> => {
	const conversionError = (name: string, reason: string, next: string, meta: Record<string, string>) =>
		new CommandOutputCliError(
			'up',
			`Cannot convert migration ${name} to snapshot format ${dialect.version}: ${reason}. No snapshot was `
				+ `converted. ${next}`,
			meta,
		);

	// Reports a migration history that `up` cannot convert. `reason` and `fix` must be full sentences with a final
	// period, because the message joins them with no punctuation.
	const historyError = (reason: string, fix: string, meta: Record<string, string> = {}) =>
		new CommandOutputCliError(
			'up',
			`Cannot convert the migrations folder to snapshot format ${dialect.version}: ${reason} No file was changed. `
				+ fix,
			{ kind: 'history', ...meta },
		);

	const moves = planFoldersV3(out);
	const withoutSql = moves?.find((it) => !it.sqlPath);
	if (withoutSql) {
		const sql = join(out, `${withoutSql.tag}.sql`);
		throw historyError(
			`the journal entry ${withoutSql.tag} has no SQL file. drizzle-kit expects it at ${sql}.`,
			'Restore this file from git, then run drizzle-kit up again.',
			{ entry: withoutSql.tag, sql },
		);
	}

	const validate = validatorForDialect(dialect.dialect);
	// The errors below are thrown before the move, so `path` and `name` are the file and the migration name
	// before the move. `folder` is the migration folder after the move.
	const sources = (moves
		? moves.map((it) => ({ path: it.snapshotPath, folder: it.folder, name: it.tag }))
		: prepareOutFolder(out).snapshots.map((path) => ({
			path,
			folder: basename(dirname(path)),
			name: basename(dirname(path)),
		})))
		.map((it) => {
			let raw: any;
			try {
				raw = JSON.parse(readFileSync(it.path, 'utf8'));
			} catch {
				assertSnapshotStatus(it.path, 'malformed');
			}
			const { status } = validate(raw);
			if (status === 'unsupported') throw new UnsupportedSnapshotVersionCliError(it.path);
			return { ...it, raw, status };
		});

	// A folder that holds only snapshots of the new format needs no conversion. `check` validates such a folder,
	// so `up` does not validate it here.
	const converted: { path: string; text: string }[] = [];
	if (sources.some((it) => it.status === 'nonLatest')) {
		const files = sources.sort((a, b) => (a.folder < b.folder ? -1 : 1)).map(({ raw, status, ...it }) => {
			const snapshot = status === 'malformed' ? undefined : dialect.readSnapshot(raw);
			if (!snapshot) {
				throw conversionError(
					it.name,
					'its snapshot.json is malformed',
					`Restore ${it.path} from git, then run drizzle-kit up again.`,
					{ kind: 'malformed', snapshot: it.path },
				);
			}
			return { ...it, snapshot };
		});

		const fileOf = new Map(files.map((it) => [it.snapshot.id, it]));
		for (const file of files) {
			for (const parentId of file.snapshot.prevIds) {
				if (!parentId || parentId === originUUID) continue;
				const parent = fileOf.get(parentId);
				if (!parent) {
					throw historyError(
						`a migration was deleted in the middle of the history. Migration ${file.name} follows the snapshot `
							+ `${parentId}, and no migration in the folder has this snapshot.`,
						`Restore the missing migration from git. If that is not possible, delete ${file.name} and every later `
							+ 'migration, run drizzle-kit up, and generate them again.',
						{ snapshot: file.path, parentId },
					);
				}
				if (!sortsAfter(file.folder, parent.folder)) {
					throw moves ? journalOrderError(file, parent) : folderOrderError(file, parent);
				}
			}
		}

		// The conversion turns each snapshot with no parent into a base snapshot. A folder can hold one base
		// snapshot, so a `second` snapshot with no parent is an error.
		const [first, second] = files.filter((it) => it.snapshot.prevIds.every((id) => !id || id === originUUID));
		if (second) {
			throw historyError(
				`the folder has two first migrations, ${first.name} and ${second.name}, and a folder must have one.`,
				'Delete one of the two migrations together with every migration that follows it, run drizzle-kit up '
					+ 'again, and then run drizzle-kit generate.',
				{ snapshot: second.path, baseSnapshot: first.path },
			);
		}

		let snapshotTexts: string[];
		try {
			snapshotTexts = (await dialect.convert(files)).map((it) => JSON.stringify(it, null, 2));
		} catch (e) {
			if (e instanceof DrizzleCliError) throw e;
			if (e instanceof UnsupportedMergeError) {
				const snapshot = files.find((it) => it.folder === e.folder)!.path;
				throw historyError(
					e.message,
					`Snapshot format ${dialect.version} does not support a merge of such branches. Delete the merge `
						+ `migration ${e.folder}, every later migration, and the migrations of one of its branches after the `
						+ 'fork point. After that, run drizzle-kit up again, and then run drizzle-kit generate. A database '
						+ 'that ran a deleted migration must be reset.',
					{ snapshot },
				);
			}
			const known = dialect.describeError?.(e);
			if (known) throw historyError(known.reason, known.fix);
			throw historyError((e as Error).message, reportIssueHint);
		}

		// `written` parses `snapshotTexts` back, so the checks below see the same JSON that is written to disk.
		const written = snapshotTexts.map((it) => JSON.parse(it) as TSnapshot);
		const byId = new Map(written.map((it) => [it.id, it]));
		const walk = stateWalk(byId, written.map((it) => it.prevIds[0]), dialect.fromEntities);
		for (const [idx, { path, folder, name, snapshot }] of files.entries()) {
			if (snapshot.version === dialect.version) {
				walk.next(written[idx]);
				continue;
			}
			const { errors } = dialect.snapshotValidator.parse(written[idx]);
			if (errors) {
				throw conversionError(name, `the new snapshot is not valid (${errors.join('; ')})`, reportIssueHint, {
					kind: 'invalid_snapshot',
					snapshot: path,
				});
			}
			const state = walk.next(written[idx]);
			// Only a snapshot of the full-state format has a state to compare with.
			const entity = 'type' in snapshot
				? undefined
				: stateDifference(
					dialect.fromEntities(dialect.normalizeRows?.(snapshot.ddl, state) ?? snapshot.ddl),
					state,
				);
			if (entity !== undefined) {
				throw conversionError(
					name,
					`its reconstructed state differs from the format ${dialect.oldVersion} state at ${entity}`,
					reportIssueHint,
					{
						kind: 'state_mismatch',
						snapshot: path,
						entity,
					},
				);
			}
			converted.push({ path: join(out, folder, 'snapshot.json'), text: snapshotTexts[idx] });
		}
	}

	if (moves) applyFoldersV3(out, moves);
	for (const { path, text } of converted) {
		writeFileSync(path, text);
		if (outputFormat() === 'text') console.log(`[${chalk.green('✓')}] ${path}`);
	}

	if (outputFormat() === 'text') console.log("Everything's fine 🐶🔥");

	return converted.map((it) => it.path);
};

// Every file goes to format 8 (`upToV8`), the folder goes to format 9 (`upToV9`), and every snapshot goes to the
// latest format (`upToV10`).
export const upPgHandler = (out: string): Promise<string[]> =>
	upToDeltaFormat<PostgresEntity, PostgresDDL, AnyDeltaPostgresSnapshot, PostgresSnapshotV8>(out, {
		dialect: 'postgresql',
		version: latestVersion,
		oldVersion: '8',
		// `validate` gives `nonLatest` for an older file without a check of its shape, so the shape is checked here.
		readSnapshot: (raw) => {
			const snapshot: PostgresSnapshotV8 | AnyDeltaPostgresSnapshot = Number(raw.version) < 8
				? upToV8(raw).snapshot
				: raw;
			if (snapshot.version === '8') return isSnapshotV8(snapshot) ? snapshot : undefined;
			return isDeltaSnapshot(snapshot) ? snapshot : undefined;
		},
		convert: async (files): Promise<PostgresSnapshot[]> => upToV10(await upToV9(files)),
		snapshotValidator,
		fromEntities,
		normalizeRows: withStateKeyNames,
		describeError: (e) =>
			e instanceof DuplicateEntityError
				? {
					reason: `a snapshot lists two rows of ${e.entityType} with the key ${e.key}.`,
					fix: 'Postgres does not allow two such entities with one name, so the SQL of this folder cannot run. '
						+ 'Give them different names in the schema, delete the migrations folder and generate the migrations '
						+ 'again.',
				}
				: undefined,
	});
