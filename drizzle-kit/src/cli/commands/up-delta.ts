// `upToDeltaFormat` converts the snapshots of a migrations folder, including the drizzle-kit 0.x journal layout,
// to the delta format of a dialect. It writes or moves files only after every snapshot is converted and checked.

import chalk from 'chalk';
import { readFileSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import { UnsupportedMergeError } from '../../migrations/convert';
import { type DeltaFormat, stateDifference } from '../../migrations/delta-format';
import { folderOrderError, sortsAfter } from '../../migrations/history';
import { stateWalk } from '../../migrations/reconstruct';
import { originUUID } from '../../utils';
import { assertSnapshotStatus, prepareOutFolder } from '../../utils/utils-node';
import { outputFormat } from '../context';
import { CheckCliError, CommandOutputCliError, DrizzleCliError, UnsupportedSnapshotVersionCliError } from '../errors';
import { applyFoldersV3, planFoldersV3 } from './utils';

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

// Converts the snapshots of the migrations folder `out` to the delta format of `format` and returns the paths
// of the written files. It moves and writes files only after every snapshot is converted and checked, so a
// failure leaves the folder as it was. A journal folder (the drizzle-kit 0.x layout) is read in place and moved
// last.
export const upToDeltaFormat = async (out: string, format: DeltaFormat): Promise<string[]> => {
	const { up } = format;
	const conversionError = (name: string, reason: string, next: string, meta: Record<string, string>) =>
		new CommandOutputCliError(
			'up',
			`Cannot convert migration ${name} to snapshot format ${format.version}: ${reason}. No snapshot was `
				+ `converted. ${next}`,
			meta,
		);

	// Reports a migration history that `up` cannot convert. `reason` and `fix` must be full sentences with a final
	// period, because the message joins them with no punctuation.
	const historyError = (reason: string, fix: string, meta: Record<string, string> = {}) =>
		new CommandOutputCliError(
			'up',
			`Cannot convert the migrations folder to snapshot format ${format.version}: ${reason} No file was changed. `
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
			const { status } = format.validate(raw);
			if (status === 'unsupported') throw new UnsupportedSnapshotVersionCliError(it.path);
			return { ...it, raw, status };
		});

	// A folder that holds only snapshots of the new format needs no conversion. `check` validates such a folder,
	// so `up` does not validate it here.
	const converted: { path: string; text: string }[] = [];
	if (sources.some((it) => it.status === 'nonLatest')) {
		const files = sources.sort((a, b) => (a.folder < b.folder ? -1 : 1)).map(({ raw, status, ...it }) => {
			const snapshot = status === 'malformed' ? undefined : up.readSnapshot(raw);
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
			snapshotTexts = (await up.convert(files)).map((it) => JSON.stringify(it, null, 2));
		} catch (e) {
			if (e instanceof DrizzleCliError) throw e;
			if (e instanceof UnsupportedMergeError) {
				const snapshot = files.find((it) => it.folder === e.folder)!.path;
				throw historyError(
					e.message,
					`Snapshot format ${format.version} does not support a merge of such branches. Delete the merge `
						+ `migration ${e.folder}, every later migration, and the migrations of one of its branches after the `
						+ 'fork point. After that, run drizzle-kit up again, and then run drizzle-kit generate. A database '
						+ 'that ran a deleted migration must be reset.',
					{ snapshot },
				);
			}
			const known = up.describeError?.(e);
			if (known) throw historyError(known.reason, known.fix);
			throw historyError((e as Error).message, reportIssueHint);
		}

		// `written` parses `snapshotTexts` back, so the checks below see the same JSON that is written to disk.
		const written = snapshotTexts.map((it) => JSON.parse(it));
		const byId = new Map(written.map((it) => [it.id, it]));
		const walk = stateWalk(byId, written.map((it) => it.prevIds[0]), format.fromEntities);
		for (const [idx, { path, folder, name, snapshot }] of files.entries()) {
			if (snapshot.version === format.version) {
				walk.next(written[idx]);
				continue;
			}
			const result = format.validate(written[idx]);
			if (result.status !== 'valid') {
				const reason = result.status === 'malformed' ? result.errors.join('; ') : result.status;
				throw conversionError(name, `the new snapshot is not valid (${reason})`, reportIssueHint, {
					kind: 'invalid_snapshot',
					snapshot: path,
				});
			}
			const state = walk.next(written[idx]);
			// Only a snapshot of the full-state format has a state to compare with.
			const entity = 'type' in snapshot
				? undefined
				: stateDifference(
					format.fromEntities(up.normalizeRows?.(snapshot.ddl!, state) ?? snapshot.ddl!),
					state,
				);
			if (entity !== undefined) {
				throw conversionError(
					name,
					`its reconstructed state differs from the format ${up.oldVersion} state at ${entity}`,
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
