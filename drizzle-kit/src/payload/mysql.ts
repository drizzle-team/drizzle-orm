import type { Relations } from 'drizzle-orm/_relations';
import type { AnyMySqlTable } from 'drizzle-orm/mysql-core';
import type { Hint } from '../cli/hints';
import type { MysqlCredentials } from '../cli/validations/mysql';
import type { MysqlEntity } from '../dialects/mysql/ddl';
import { createDDL, fromEntities, interimToDDL } from '../dialects/mysql/ddl';
import type { mysqlFormat } from '../dialects/mysql/format';
import type { MysqlDeltaSnapshot, MysqlSchemaState } from '../dialects/mysql/snapshot';
import type { OldSnapshot } from '../migrations/convert';
import type { MigrationHistory } from '../migrations/history';
import { originUUID } from '../utils';
import type { DB } from '../utils';

const schemaState = (id: string, prevIds: string[], ddl: MysqlEntity[]): MysqlSchemaState => {
	const parents = prevIds.filter((it) => it && it !== originUUID);
	return {
		version: '7',
		dialect: 'mysql',
		id,
		prevIds: parents.length === 0 ? [originUUID] : parents,
		ddl,
	};
};

export const generateDrizzleJson = async (
	imports: Record<string, unknown>,
	prevId?: string,
): Promise<MysqlSchemaState> => {
	const { randomUUID } = await import('crypto');
	const { humanLog, mysqlSchemaError } = await import('../cli/views');
	const { fromDrizzleSchema, prepareFromExports } = await import('../dialects/mysql/drizzle');
	const prepared = prepareFromExports(imports);

	const { schema: interim } = fromDrizzleSchema(prepared.tables, prepared.views);

	const { ddl, errors } = interimToDDL(interim);

	if (errors.length > 0) {
		humanLog(errors.map((it) => mysqlSchemaError(it)).join('\n'));
		process.exit(1);
	}

	return schemaState(randomUUID(), prevId ? [prevId] : [], ddl.entities.list());
};

// Returns the SQL statements that turn `prev` into `cur`, the snapshot that the migrations folder stores for them,
// and the hints that the run applied. Each argument is a schema state or a full state of an older format, and `prev`
// is usually the result of `reconstruct`. If `prev` is not given or has the origin id, the snapshot is a base
// snapshot. Otherwise it is a diff snapshot. Its parents are the `leafIds` of `prev`, or only `prev` without them.
export const generateMigration = async (
	prev: MysqlSchemaState | Record<string, any> | null | undefined,
	cur: MysqlSchemaState | Record<string, any>,
	options?: { hints?: Hint[]; interactive?: boolean },
): Promise<{ sqlStatements: string[]; snapshot: MysqlDeltaSnapshot; hints: Hint[] }> => {
	const { randomUUID } = await import('crypto');
	const { resolverOf } = await import('../cli/prompts');
	const { runWithApiHints } = await import('../cli/hints');
	const { ddlDiff } = await import('../dialects/mysql/diff');
	const { footprintsOf } = await import('../dialects/mysql/commutativity');
	const { mysqlFormat } = await import('../dialects/mysql/format');

	if (!cur) {
		throw new Error(
			'generateMigration has no `cur` state. Pass the result of generateDrizzleJson. '
				+ 'To drop every entity, pass the result of generateDrizzleJson({}).',
		);
	}
	const parent = prev ? upState(mysqlFormat, prev) : undefined;
	const leafIds: string[] = prev?.leafIds ?? (parent ? [parent.id] : []);
	const parentIds = leafIds.filter((it) => it !== originUUID);
	const to = fromEntities(upState(mysqlFormat, cur).ddl);

	return runWithApiHints(options?.hints ?? [], async (hints) => {
		// `ddlDiff` changes `to`, and the base snapshot stores the changed `to`, as generate does.
		const { sqlStatements, groupedStatements, deltas } = await ddlDiff(
			parent ? fromEntities(parent.ddl) : createDDL(),
			to,
			resolverOf(hints),
			'default',
		);
		hints.throwIfMissingHints();

		const header = { version: '7', dialect: 'mysql', id: randomUUID() } as const;
		// Every branch of a folder shares its only base, so the conflict check never compares the footprints of a base.
		const snapshot: MysqlDeltaSnapshot = parentIds.length > 0
			? { type: 'diff', ...header, prevIds: parentIds, footprints: footprintsOf(groupedStatements), deltas }
			: { type: 'base', ...header, prevIds: [originUUID], footprints: [], ddl: to.entities.list() };
		return { sqlStatements, snapshot, hints: hints.resolvedHints };
	}, options?.interactive);
};

// Converts one full state of any format to a schema state, with the steps that `drizzle-kit up` takes for the file
// of a migration without a parent.
const upState = (format: typeof mysqlFormat, it: Record<string, any>): MysqlSchemaState => {
	if (it.type === 'diff') {
		throw new Error(
			`Snapshot ${it.id} is a diff snapshot, so it holds only the changes of one migration. `
				+ `Call reconstruct first to get the state of ${it.id}, and pass that state.`,
		);
	}
	const snapshot: Record<string, any> | undefined = format.up.readSnapshot(it);
	if (!snapshot || !Array.isArray(snapshot.ddl) || !Array.isArray(snapshot.prevIds)) {
		throw new Error(
			`State ${it.id} has no \`ddl\` or no \`prevIds\` array. Pass the result of generateDrizzleJson, `
				+ 'or a full state of an older format.',
		);
	}
	return schemaState(snapshot.id, snapshot.prevIds, snapshot.ddl);
};

// Reconstructs the schema state of snapshot `id`. Without `id`, it reconstructs the state that the next migration
// starts from: the state of the only leaf, or the combined state of several leaves. It throws when the branches of
// the leaves conflict. `files` maps each migration folder name to the parsed JSON of its snapshot.json.
export const reconstruct = async (files: Record<string, unknown>, id?: string): Promise<MysqlSchemaState> => {
	const { combinedState, migrationHistoryOf, stateOf } = await import('../migrations/history');
	const { mysqlFormat } = await import('../dialects/mysql/format');

	// `entries` are sorted by folder name, because a merge applies the rest of its history in that order.
	const entries = Object.keys(files).sort().map((folder) => ({ folder, path: folder, raw: files[folder] }));
	// A format 6 file has no `type` too, and the status check asks to run `drizzle-kit up` for it.
	const fullState = entries.find(({ raw }) => isFullState(raw) && Number(raw.version) >= 7);
	if (fullState) {
		throw new Error(
			`Snapshot ${fullState.folder} is a full state without a \`type\`, such as a result of generateDrizzleJson. `
				+ 'Convert the folder with up, or store the snapshot that generateMigration returns.',
		);
	}
	const migrations = migrationHistoryOf<MysqlDeltaSnapshot>(entries, mysqlFormat);

	if (id !== undefined) {
		const state = stateOf(migrations, id, mysqlFormat);
		return schemaState(id, migrations.snapshots.get(id)!.prevIds, state.entities.list());
	}

	const { leafIds } = migrations;
	if (leafIds.length === 0) {
		throw new Error('The migrations folder has no snapshots. Pass the snapshot files of at least one migration.');
	}
	if (leafIds.length > 1) await assertNoConflicts(migrations);
	const state = combinedState(migrations, mysqlFormat);
	const { prevIds } = migrations.snapshots.get(leafIds[0])!;
	return { ...schemaState(leafIds[0], prevIds, state.entities.list()), leafIds };
};

const assertNoConflicts = async ({ files }: MigrationHistory<MysqlDeltaSnapshot>) => {
	const { detectBranchConflicts } = await import('../commutativity/engine');
	const { conflictError } = await import('../cli/commands/check');
	const { CheckCliError } = await import('../cli/errors');

	// The report names the directory of each `path`, so `path` must be a file in the migration folder.
	const inputs = files.map(({ folder, snapshot }) => ({ path: `${folder}/snapshot.json`, snapshot }));
	const report = detectBranchConflicts(inputs);
	if (report.conflicts.length === 0) return;

	const { humanMessage, meta } = conflictError(report);
	throw new CheckCliError(
		'conflicts',
		`${humanMessage}\n\nTo fix the conflicts, choose one branch and delete its conflicting migrations together with `
			+ 'every migration that follows them. Then generate these migrations again. Every database that already ran '
			+ 'a deleted migration must be reset.',
		meta,
	);
};

const isFullState = (raw: unknown): raw is Record<string, any> =>
	typeof raw === 'object' && raw !== null && !('type' in raw);

const isDeltaSnapshot = (it: Record<string, any>): it is MysqlDeltaSnapshot =>
	Array.isArray(it.prevIds) && Array.isArray(it.type === 'diff' ? it.deltas : it.ddl);

// Converts a migrations folder to base and diff snapshots of format 7, and returns each snapshot under its folder
// name. `files` maps each migration folder name to the parsed JSON of its snapshot.json. A full state of any format,
// such as a result of generateDrizzleJson, gets the snapshot of the folder before it as its parent. A base or a diff
// snapshot keeps its parents. A full state does not store renames, so the diff snapshot stores a rename between two
// full states as a drop and a create. The reconstructed states are equal to the full states. `hints` is always
// empty for mysql.
export const up = async (
	files: Record<string, unknown>,
): Promise<{ snapshots: Record<string, MysqlDeltaSnapshot>; hints: string[] }> => {
	const { mysqlFormat } = await import('../dialects/mysql/format');
	const folders = Object.keys(files).sort();
	const folderOfId = new Map<string, string>();
	let parentId = originUUID;
	const converted = folders.map((folder) => {
		const raw = files[folder];
		if (typeof raw !== 'object' || raw === null) {
			throw new Error(`Snapshot ${folder} is not a JSON object. Pass the parsed JSON of its snapshot.json.`);
		}
		const snapshot = isFullState(raw)
			? { ...upState(mysqlFormat, raw), version: '6' as const, prevIds: [parentId], renames: [] }
			: raw as Record<string, any>;
		if (snapshot.version !== '6' && !isDeltaSnapshot(snapshot)) {
			throw new Error(`Snapshot ${folder} is malformed. Restore it from git, or pass a full state in its place.`);
		}
		const other = folderOfId.get(snapshot.id);
		if (other) {
			throw new Error(
				`Snapshots ${other} and ${folder} have the same id ${snapshot.id}. Give each snapshot its own id.`,
			);
		}
		folderOfId.set(snapshot.id, folder);
		parentId = snapshot.id;
		return { folder, snapshot: snapshot as OldSnapshot<MysqlEntity> };
	});

	const latest = await mysqlFormat.up.convert(converted) as MysqlDeltaSnapshot[];
	const snapshots = Object.fromEntries(folders.map((folder, i): [string, MysqlDeltaSnapshot] => {
		const snapshot = latest[i];
		// A new base gets no footprints, as in generateMigration. A base that `files` already holds stays as it is.
		return [
			folder,
			snapshot.type === 'base' && isFullState(files[folder]) ? { ...snapshot, footprints: [] } : snapshot,
		];
	}));
	return { snapshots, hints: [] };
};

export const pushSchema = async (
	imports: Record<string, unknown>,
	db: DB,
	database: string,
	migrationsConfig?: {
		table?: string;
		schema?: string;
	},
	options?: { hints?: Hint[] },
) => {
	const { resolverOf } = await import('../cli/prompts');
	const { fromDatabaseForDrizzle } = await import('src/dialects/mysql/introspect');
	const { fromDrizzleSchema, prepareFromExports } = await import('../dialects/mysql/drizzle');
	const { suggestions } = await import('../cli/commands/push-mysql');
	const { ddlDiff } = await import('../dialects/mysql/diff');
	const { runWithApiHints } = await import('../cli/hints');

	const migrations = {
		schema: migrationsConfig?.schema || '',
		table: migrationsConfig?.table || '__drizzle_migrations',
	};

	const prepared = prepareFromExports(imports);

	const prev = await fromDatabaseForDrizzle(db, database, () => true, () => {}, migrations);
	const { schema: cur, metadata } = fromDrizzleSchema(prepared.tables, prepared.views);

	const { ddl: from } = interimToDDL(prev);
	const { ddl: to } = interimToDDL(cur);

	const { sqlStatements, hints } = await runWithApiHints(options?.hints ?? [], async (userHints) => {
		const { sqlStatements, statements } = await ddlDiff(
			from,
			to,
			resolverOf(userHints),
			'push',
			metadata,
		);
		// An unresolved rename is diffed as a drop plus a create, so a data loss check on it would report a false drop.
		userHints.throwIfMissingHints();

		const hints = await suggestions(db, statements, to, userHints);
		userHints.throwIfMissingHints();

		return { sqlStatements, hints };
	});

	return {
		sqlStatements,
		hints,
		apply: async () => {
			const losses = hints.map((x) => x.statement).filter((x): x is string => typeof x !== 'undefined');
			for (const st of losses) {
				await db.query(st);
			}
			for (const st of sqlStatements) {
				await db.query(st);
			}
		},
	};
};

export const startStudioServer = async (
	imports: Record<string, unknown>,
	credentials: MysqlCredentials,
	options?: {
		host?: string;
		port?: number;
		key?: string;
		cert?: string;
	},
) => {
	const { is } = await import('drizzle-orm');
	const { MySqlTable, getTableConfig } = await import('drizzle-orm/mysql-core');
	const { Relations } = await import('drizzle-orm/_relations');
	const { drizzleForMySQL, prepareServer } = await import('../cli/commands/studio');
	const { humanLog } = await import('../cli/views');

	const mysqlSchema: Record<string, Record<string, AnyMySqlTable>> = {};
	const relations: Record<string, Relations> = {};

	Object.entries(imports).forEach(([k, t]) => {
		if (is(t, MySqlTable)) {
			const schema = getTableConfig(t).schema || 'public';
			mysqlSchema[schema] = mysqlSchema[schema] || {};
			mysqlSchema[schema][k] = t;
		}

		if (is(t, Relations)) {
			relations[k] = t;
		}
	});

	const setup = await drizzleForMySQL(credentials, mysqlSchema, relations, []);
	const server = await prepareServer(setup);

	const host = options?.host || '127.0.0.1';
	const port = options?.port || 4983;
	server.start({
		host,
		port,
		key: options?.key,
		cert: options?.cert,
		cb: (err) => {
			if (err) {
				console.error(err);
			} else {
				humanLog(`Studio is running at ${options?.key ? 'https' : 'http'}://${host}:${port}`);
			}
		},
	});
};

export type { MissingHintsError } from '../cli/errors';
export type { Hint, MissingHint } from '../cli/hints';
