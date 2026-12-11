import type { MsSqlDatabase } from 'drizzle-orm/mssql-core';
import type { Hint } from '../cli/hints';
import type { EntitiesFilterConfig } from '../cli/validations/common';
import type { MssqlCredentials } from '../cli/validations/mssql';
import type { MssqlEntity } from '../dialects/mssql/ddl';
import { createDDL, fromEntities, interimToDDL } from '../dialects/mssql/ddl';
import type { mssqlFormat } from '../dialects/mssql/format';
import type { MssqlDeltaSnapshot, MssqlSchemaState } from '../dialects/mssql/snapshot';
import type { OldSnapshot } from '../migrations/convert';
import type { MigrationHistory } from '../migrations/history';
import { originUUID } from '../utils';
import type { DB } from '../utils';

const schemaState = (id: string, prevIds: string[], ddl: MssqlEntity[]): MssqlSchemaState => {
	const parents = prevIds.filter((it) => it && it !== originUUID);
	return {
		version: '3',
		dialect: 'mssql',
		id,
		prevIds: parents.length === 0 ? [originUUID] : parents,
		ddl,
	};
};

export const generateDrizzleJson = async (
	imports: Record<string, unknown>,
	prevId?: string,
	schemaFilters?: string[],
): Promise<MssqlSchemaState> => {
	const { randomUUID } = await import('crypto');
	const { prepareEntityFilter } = await import('src/dialects/pull-utils');
	const { humanLog, mssqlSchemaError } = await import('../cli/views');
	const { fromDrizzleSchema, fromExports } = await import('../dialects/mssql/drizzle');
	const { extractMssqlExisting } = await import('../dialects/drizzle');
	const prepared = fromExports(imports);

	const existing = extractMssqlExisting(prepared.schemas, prepared.views);

	const filter = prepareEntityFilter('mssql', {
		schemas: schemaFilters ?? [],
		tables: [],
		entities: undefined,
		extensions: [],
	}, existing);

	const { schema: interim, errors } = fromDrizzleSchema(prepared, filter);

	const { ddl, errors: err2 } = interimToDDL(interim);

	if (errors.length > 0) {
		humanLog(errors.map((it) => mssqlSchemaError(it)).join('\n'));
		process.exit(1);
	}

	if (err2.length > 0) {
		humanLog(err2.map((it) => mssqlSchemaError(it)).join('\n'));
		process.exit(1);
	}

	return schemaState(randomUUID(), prevId ? [prevId] : [], ddl.entities.list());
};

// Returns the SQL statements that turn `prev` into `cur`, the snapshot that the migrations folder stores for them,
// and the hints that the run applied. Each argument is a schema state or a full state of an older format, and `prev`
// is usually the result of `reconstruct`. If `prev` is not given or has the origin id, the snapshot is a base
// snapshot. Otherwise it is a diff snapshot. Its parents are the `leafIds` of `prev`, or only `prev` without them.
export const generateMigration = async (
	prev: MssqlSchemaState | Record<string, any> | null | undefined,
	cur: MssqlSchemaState | Record<string, any>,
	options?: { hints?: Hint[]; interactive?: boolean },
): Promise<{ sqlStatements: string[]; snapshot: MssqlDeltaSnapshot; hints: Hint[] }> => {
	const { randomUUID } = await import('crypto');
	const { resolverOf } = await import('../cli/prompts');
	const { runWithApiHints } = await import('../cli/hints');
	const { ddlDiff } = await import('../dialects/mssql/diff');
	const { footprintsOf } = await import('../dialects/mssql/commutativity');
	const { mssqlFormat } = await import('../dialects/mssql/format');

	if (!cur) {
		throw new Error(
			'generateMigration has no `cur` state. Pass the result of generateDrizzleJson. '
				+ 'To drop every entity, pass the result of generateDrizzleJson({}).',
		);
	}
	const parent = prev ? upState(mssqlFormat, prev) : undefined;
	const leafIds: string[] = prev?.leafIds ?? (parent ? [parent.id] : []);
	const parentIds = leafIds.filter((it) => it !== originUUID);
	const to = fromEntities(upState(mssqlFormat, cur).ddl);

	return runWithApiHints(options?.hints ?? [], async (hints) => {
		// `ddlDiff` changes `to`, and the base snapshot stores the changed `to`, as generate does.
		const { sqlStatements, groupedStatements, deltas } = await ddlDiff(
			parent ? fromEntities(parent.ddl) : createDDL(),
			to,
			resolverOf(hints, 'dbo'),
			'default',
		);
		hints.throwIfMissingHints();

		const header = { version: '3', dialect: 'mssql', id: randomUUID() } as const;
		// Every branch of a folder shares its only base, so the conflict check never compares the footprints of a base.
		const snapshot: MssqlDeltaSnapshot = parentIds.length > 0
			? { type: 'diff', ...header, prevIds: parentIds, footprints: footprintsOf(groupedStatements), deltas }
			: { type: 'base', ...header, prevIds: [originUUID], footprints: [], ddl: to.entities.list() };
		return { sqlStatements, snapshot, hints: hints.resolvedHints };
	}, options?.interactive);
};

// Converts one full state of any format to a schema state, with the steps that `drizzle-kit up` takes for the file
// of a migration without a parent.
const upState = (format: typeof mssqlFormat, it: Record<string, any>): MssqlSchemaState => {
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
export const reconstruct = async (files: Record<string, unknown>, id?: string): Promise<MssqlSchemaState> => {
	const { combinedState, migrationHistoryOf, stateOf } = await import('../migrations/history');
	const { mssqlFormat } = await import('../dialects/mssql/format');

	// `entries` are sorted by folder name, because a merge applies the rest of its history in that order.
	const entries = Object.keys(files).sort().map((folder) => ({ folder, path: folder, raw: files[folder] }));
	// A format 1 or 2 file has no `type` too, and the status check asks to run `drizzle-kit up` for it.
	const fullState = entries.find(({ raw }) => isFullState(raw) && Number(raw.version) >= 3);
	if (fullState) {
		throw new Error(
			`Snapshot ${fullState.folder} is a full state without a \`type\`, such as a result of generateDrizzleJson. `
				+ 'Convert the folder with up, or store the snapshot that generateMigration returns.',
		);
	}
	const migrations = migrationHistoryOf<MssqlDeltaSnapshot>(entries, mssqlFormat);

	if (id !== undefined) {
		const state = stateOf(migrations, id, mssqlFormat);
		return schemaState(id, migrations.snapshots.get(id)!.prevIds, state.entities.list());
	}

	const { leafIds } = migrations;
	if (leafIds.length === 0) {
		throw new Error('The migrations folder has no snapshots. Pass the snapshot files of at least one migration.');
	}
	if (leafIds.length > 1) await assertNoConflicts(migrations);
	const state = combinedState(migrations, mssqlFormat);
	const { prevIds } = migrations.snapshots.get(leafIds[0])!;
	return { ...schemaState(leafIds[0], prevIds, state.entities.list()), leafIds };
};

const assertNoConflicts = async ({ files }: MigrationHistory<MssqlDeltaSnapshot>) => {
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

const isDeltaSnapshot = (it: Record<string, any>): it is MssqlDeltaSnapshot =>
	Array.isArray(it.prevIds) && Array.isArray(it.type === 'diff' ? it.deltas : it.ddl);

// Converts a migrations folder to base and diff snapshots of format 3, and returns each snapshot under its folder
// name. `files` maps each migration folder name to the parsed JSON of its snapshot.json. A full state of any format,
// such as a result of generateDrizzleJson, gets the snapshot of the folder before it as its parent. A base or a diff
// snapshot keeps its parents. A full state does not store renames, so the diff snapshot stores a rename between two
// full states as a drop and a create. The reconstructed states are equal to the full states. `hints` is always
// empty for mssql.
export const up = async (
	files: Record<string, unknown>,
): Promise<{ snapshots: Record<string, MssqlDeltaSnapshot>; hints: string[] }> => {
	const { mssqlFormat } = await import('../dialects/mssql/format');
	const folders = Object.keys(files).sort();
	const folderOfId = new Map<string, string>();
	let parentId = originUUID;
	const converted = folders.map((folder) => {
		const raw = files[folder];
		if (typeof raw !== 'object' || raw === null) {
			throw new Error(`Snapshot ${folder} is not a JSON object. Pass the parsed JSON of its snapshot.json.`);
		}
		const snapshot = isFullState(raw)
			? { ...upState(mssqlFormat, raw), version: '2' as const, prevIds: [parentId], renames: [] }
			: raw as Record<string, any>;
		if (snapshot.version !== '2' && !isDeltaSnapshot(snapshot)) {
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
		return { folder, snapshot: snapshot as OldSnapshot<MssqlEntity> };
	});

	const latest = await mssqlFormat.up.convert(converted) as MssqlDeltaSnapshot[];
	const snapshots = Object.fromEntries(folders.map((folder, i): [string, MssqlDeltaSnapshot] => {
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
	drizzleInstance: MsSqlDatabase<any, any>,
	entitiesConfig?: EntitiesFilterConfig,
	migrationsConfig?: {
		table?: string;
		schema?: string;
	},
	options?: { hints?: Hint[] },
) => {
	const { prepareEntityFilter } = await import('src/dialects/pull-utils');
	const { resolverOf } = await import('../cli/prompts');
	const { fromDatabaseForDrizzle } = await import('src/dialects/mssql/introspect');
	const { fromDrizzleSchema, fromExports } = await import('../dialects/mssql/drizzle');
	const { suggestions } = await import('../cli/commands/push-mssql');
	const { extractMssqlExisting } = await import('../dialects/drizzle');
	const { ddlDiff } = await import('../dialects/mssql/diff');
	const { runWithApiHints } = await import('../cli/hints');
	const { sql } = await import('drizzle-orm');

	const migrations = {
		schema: migrationsConfig?.schema || 'dbo',
		table: migrationsConfig?.table || '__drizzle_migrations',
	};

	const db: DB = {
		query: async (query: string, _params?: any[]) => {
			const res = await drizzleInstance.execute(sql.raw(query));
			return (res as any).recordset ?? res;
		},
	};
	const prepared = fromExports(imports);

	const filterConfig = entitiesConfig ?? {
		tables: [],
		schemas: [],
		extensions: [],
		entities: undefined,
	} satisfies EntitiesFilterConfig;
	const existing = extractMssqlExisting(prepared.schemas, prepared.views);
	const filter = prepareEntityFilter('mssql', filterConfig, existing);

	const prev = await fromDatabaseForDrizzle(db, filter, () => {}, migrations);

	const { schema: cur, metadata } = fromDrizzleSchema(prepared, filter);

	const { ddl: from } = interimToDDL(prev);
	const { ddl: to } = interimToDDL(cur);

	const { sqlStatements, hints } = await runWithApiHints(options?.hints ?? [], async (userHints) => {
		const { sqlStatements, statements } = await ddlDiff(
			from,
			to,
			resolverOf(userHints, 'dbo'),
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
	_imports: Record<string, unknown>,
	_credentials: MssqlCredentials,
	_options?: {
		host?: string;
		port?: number;
		key?: string;
		cert?: string;
	},
) => {
	throw new Error('Studio for MSSQL is not yet supported');
};

export type { MissingHintsError } from '../cli/errors';
export type { Hint, MissingHint } from '../cli/hints';
