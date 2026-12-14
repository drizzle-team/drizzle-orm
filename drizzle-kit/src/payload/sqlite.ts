/// <reference types="@cloudflare/workers-types" />
import type { Relations } from 'drizzle-orm/_relations';
import type { AnySQLiteTable } from 'drizzle-orm/sqlite-core';
import type { SQLiteAsyncDatabase } from 'drizzle-orm/sqlite-core/async';
import type { Hint } from '../cli/hints';
import type { EntitiesFilterConfig } from '../cli/validations/common';
import type { SqliteCredentials } from '../cli/validations/sqlite';
import type { SqliteEntity } from '../dialects/sqlite/ddl';
import { createDDL, fromEntities, interimToDDL } from '../dialects/sqlite/ddl';
import type { sqliteFormat } from '../dialects/sqlite/format';
import type { SqliteDeltaSnapshot, SqliteSchemaState } from '../dialects/sqlite/snapshot';
import type { OldSnapshot } from '../migrations/convert';
import type { MigrationHistory } from '../migrations/history';
import { originUUID } from '../utils';
import type { SQLiteClient } from '../utils';

const schemaState = (id: string, prevIds: string[], ddl: SqliteEntity[]): SqliteSchemaState => {
	const parents = prevIds.filter((it) => it && it !== originUUID);
	return {
		version: '8',
		dialect: 'sqlite',
		id,
		prevIds: parents.length === 0 ? [originUUID] : parents,
		ddl,
	};
};

export const generateDrizzleJson = async (
	imports: Record<string, unknown>,
	prevId?: string,
): Promise<SqliteSchemaState> => {
	const { randomUUID } = await import('crypto');
	const { humanLog, sqliteSchemaError } = await import('../cli/views');
	const { fromDrizzleSchema, fromExports } = await import('../dialects/sqlite/drizzle');
	const prepared = fromExports(imports);

	const { schema: interim } = fromDrizzleSchema(prepared.tables, prepared.views);

	const { ddl, errors } = interimToDDL(interim);

	if (errors.length > 0) {
		humanLog(errors.map((it) => sqliteSchemaError(it)).join('\n'));
		process.exit(1);
	}

	return schemaState(randomUUID(), prevId ? [prevId] : [], ddl.entities.list());
};

// Returns the SQL statements that turn `prev` into `cur`, the snapshot that the migrations folder stores for them,
// and the hints that the run applied. Each argument is a schema state or a full state of an older format, and `prev`
// is usually the result of `reconstruct`. If `prev` is not given or has the origin id, the snapshot is a base
// snapshot. Otherwise it is a diff snapshot. Its parents are the `leafIds` of `prev`, or only `prev` without them.
export const generateMigration = async (
	prev: SqliteSchemaState | Record<string, any> | null | undefined,
	cur: SqliteSchemaState | Record<string, any>,
	options?: { hints?: Hint[]; interactive?: boolean },
): Promise<{ sqlStatements: string[]; snapshot: SqliteDeltaSnapshot; hints: Hint[] }> => {
	const { randomUUID } = await import('crypto');
	const { resolverOf } = await import('../cli/prompts');
	const { runWithApiHints } = await import('../cli/hints');
	const { ddlDiff } = await import('../dialects/sqlite/diff');
	const { footprintsOf } = await import('../dialects/sqlite/commutativity');
	const { sqliteFormat } = await import('../dialects/sqlite/format');

	if (!cur) {
		throw new Error(
			'generateMigration has no `cur` state. Pass the result of generateDrizzleJson. '
				+ 'To drop every entity, pass the result of generateDrizzleJson({}).',
		);
	}
	const parent = prev ? upState(sqliteFormat, prev) : undefined;
	const leafIds: string[] = prev?.leafIds ?? (parent ? [parent.id] : []);
	const parentIds = leafIds.filter((it) => it !== originUUID);
	const to = fromEntities(upState(sqliteFormat, cur).ddl);

	return runWithApiHints(options?.hints ?? [], async (hints) => {
		// `ddlDiff` changes `to`, and the base snapshot stores the changed `to`, as generate does.
		const { sqlStatements, groupedStatements, deltas } = await ddlDiff(
			parent ? fromEntities(parent.ddl) : createDDL(),
			to,
			resolverOf(hints),
			'default',
		);
		hints.throwIfMissingHints();

		const header = { version: '8', dialect: 'sqlite', id: randomUUID() } as const;
		// Every branch of a folder shares its only base, so the conflict check never compares the footprints of a base.
		const snapshot: SqliteDeltaSnapshot = parentIds.length > 0
			? { type: 'diff', ...header, prevIds: parentIds, footprints: footprintsOf(groupedStatements), deltas }
			: { type: 'base', ...header, prevIds: [originUUID], footprints: [], ddl: to.entities.list() };
		return { sqlStatements, snapshot, hints: hints.resolvedHints };
	}, options?.interactive);
};

// Converts one full state of any format to a schema state, with the steps that `drizzle-kit up` takes for the file
// of a migration without a parent.
const upState = (format: typeof sqliteFormat, it: Record<string, any>): SqliteSchemaState => {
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
export const reconstruct = async (files: Record<string, unknown>, id?: string): Promise<SqliteSchemaState> => {
	const { combinedState, migrationHistoryOf, stateOf } = await import('../migrations/history');
	const { sqliteFormat } = await import('../dialects/sqlite/format');

	// `entries` are sorted by folder name, because a merge applies the rest of its history in that order.
	const entries = Object.keys(files).sort().map((folder) => ({ folder, path: folder, raw: files[folder] }));
	// A format 7 file has no `type` too, and the status check asks to run `drizzle-kit up` for it.
	const fullState = entries.find(({ raw }) => isFullState(raw) && Number(raw.version) >= 8);
	if (fullState) {
		throw new Error(
			`Snapshot ${fullState.folder} is a full state without a \`type\`, such as a result of generateDrizzleJson. `
				+ 'Convert the folder with up, or store the snapshot that generateMigration returns.',
		);
	}
	const migrations = migrationHistoryOf<SqliteDeltaSnapshot>(entries, sqliteFormat);

	if (id !== undefined) {
		const state = stateOf(migrations, id, sqliteFormat);
		return schemaState(id, migrations.snapshots.get(id)!.prevIds, state.entities.list());
	}

	const { leafIds } = migrations;
	if (leafIds.length === 0) {
		throw new Error('The migrations folder has no snapshots. Pass the snapshot files of at least one migration.');
	}
	if (leafIds.length > 1) await assertNoConflicts(migrations);
	const state = combinedState(migrations, sqliteFormat);
	const { prevIds } = migrations.snapshots.get(leafIds[0])!;
	return { ...schemaState(leafIds[0], prevIds, state.entities.list()), leafIds };
};

const assertNoConflicts = async ({ files }: MigrationHistory<SqliteDeltaSnapshot>) => {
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

const isDeltaSnapshot = (it: Record<string, any>): it is SqliteDeltaSnapshot =>
	Array.isArray(it.prevIds) && Array.isArray(it.type === 'diff' ? it.deltas : it.ddl);

// Converts a migrations folder to base and diff snapshots of format 8, and returns each snapshot under its folder
// name. `files` maps each migration folder name to the parsed JSON of its snapshot.json. A full state of any format,
// such as a result of generateDrizzleJson, gets the snapshot of the folder before it as its parent. A base or a diff
// snapshot keeps its parents. A full state does not store renames, so the diff snapshot stores a rename between two
// full states as a drop and a create. The reconstructed states are equal to the full states. `hints` is always
// empty for sqlite.
export const up = async (
	files: Record<string, unknown>,
): Promise<{ snapshots: Record<string, SqliteDeltaSnapshot>; hints: string[] }> => {
	const { sqliteFormat } = await import('../dialects/sqlite/format');
	const folders = Object.keys(files).sort();
	const folderOfId = new Map<string, string>();
	let parentId = originUUID;
	const converted = folders.map((folder) => {
		const raw = files[folder];
		if (typeof raw !== 'object' || raw === null) {
			throw new Error(`Snapshot ${folder} is not a JSON object. Pass the parsed JSON of its snapshot.json.`);
		}
		const snapshot = isFullState(raw)
			? { ...upState(sqliteFormat, raw), version: '7' as const, prevIds: [parentId], renames: [] }
			: raw as Record<string, any>;
		if (snapshot.version !== '7' && !isDeltaSnapshot(snapshot)) {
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
		return { folder, snapshot: snapshot as OldSnapshot<SqliteEntity> };
	});

	const latest = await sqliteFormat.up.convert(converted) as SqliteDeltaSnapshot[];
	const snapshots = Object.fromEntries(folders.map((folder, i): [string, SqliteDeltaSnapshot] => {
		const snapshot = latest[i];
		// A new base gets no footprints, as in generateMigration. A base that `files` already holds stays as it is.
		return [
			folder,
			snapshot.type === 'base' && isFullState(files[folder]) ? { ...snapshot, footprints: [] } : snapshot,
		];
	}));
	return { snapshots, hints: [] };
};

// Returns the SQL statements that turn the database into the schema of `imports`, the data loss warnings, the hints
// that the run applied, and `apply`, which runs the statements. With `interactive`, the data loss checks do not ask
// for confirmations. They return `warnings`, and the caller shows them before it calls `apply`.
export const pushSchema = async (
	imports: Record<string, unknown>,
	drizzleInstance: SQLiteAsyncDatabase<any, any, any>,
	entitiesConfig?: EntitiesFilterConfig,
	migrationsConfig?: {
		table?: string;
		schema?: string;
	},
	options?: { hints?: Hint[]; interactive?: boolean },
) => {
	const { sql } = await import('drizzle-orm');
	const { resolverOf } = await import('../cli/prompts');
	const { prepareEntityFilter } = await import('../dialects/pull-utils');
	const { extractSqliteExisting } = await import('../dialects/drizzle');
	const { fromDatabaseForDrizzle } = await import('../dialects/sqlite/introspect');
	const { fromDrizzleSchema, fromExports } = await import('../dialects/sqlite/drizzle');
	const { suggestions } = await import('../cli/commands/push-sqlite');
	const { ddlDiff } = await import('../dialects/sqlite/diff');
	const { runWithApiHints } = await import('../cli/hints');

	const migrations = {
		schema: migrationsConfig?.schema || '',
		table: migrationsConfig?.table || '__drizzle_migrations',
	};

	const run = async (query: string) => {
		await drizzleInstance.run(sql.raw(query));
	};
	const db: SQLiteClient = {
		query: async <T>(query: string) => (await drizzleInstance.all(sql.raw(query))) as T[],
		run,
		// libsql and D1 run a batch in one transaction. Other drivers run the statements one by one.
		batch: async (statements: string[]) => {
			const batch = (drizzleInstance as { batch?: (items: unknown[]) => Promise<unknown> }).batch;
			if (batch && statements.length > 0) {
				await batch.call(drizzleInstance, statements.map((it) => drizzleInstance.run(sql.raw(it))));
				return;
			}
			for (const statement of statements) await run(statement);
		},
	};

	const prepared = fromExports(imports);
	const filterConfig = entitiesConfig ?? {
		tables: [],
		schemas: [],
		extensions: [],
		entities: undefined,
	} satisfies EntitiesFilterConfig;
	const filter = prepareEntityFilter('sqlite', filterConfig, extractSqliteExisting(prepared.views));

	const prev = await fromDatabaseForDrizzle(db, filter, () => {}, migrations);
	const { schema: cur, metadata } = fromDrizzleSchema(prepared.tables, prepared.views);

	const { ddl: from } = interimToDDL(prev);
	const { ddl: to } = interimToDDL(cur);

	const { sqlStatements, warnings, hints } = await runWithApiHints(options?.hints ?? [], async (userHints) => {
		const { sqlStatements, statements } = await ddlDiff(
			from,
			to,
			resolverOf(userHints),
			'push',
			metadata,
		);
		// An unresolved rename is diffed as a drop plus a create, so a data loss check on it would report a false drop.
		userHints.throwIfMissingHints();

		const warnings = await suggestions(db, statements, userHints);
		userHints.throwIfMissingHints();

		return { sqlStatements, warnings, hints: userHints.resolvedHints };
	}, options?.interactive);

	return {
		sqlStatements,
		warnings,
		hints,
		apply: async () => {
			const losses = warnings.map((x) => x.statement).filter((x): x is string => typeof x !== 'undefined');
			await db.batch([...losses, ...sqlStatements]);
		},
	};
};

export const startStudioServer = async (
	imports: Record<string, unknown>,
	credentials: SqliteCredentials | {
		driver: 'd1';
		binding: D1Database;
	},
	options?: {
		host?: string;
		port?: number;
		key?: string;
		cert?: string;
	},
) => {
	const { is } = await import('drizzle-orm');
	const { SQLiteTable } = await import('drizzle-orm/sqlite-core');
	const { Relations } = await import('drizzle-orm/_relations');
	const { drizzleForSQLite, prepareServer } = await import('../cli/commands/studio');
	const { humanLog } = await import('../cli/views');

	const sqliteSchema: Record<string, Record<string, AnySQLiteTable>> = {};
	const relations: Record<string, Relations> = {};

	Object.entries(imports).forEach(([k, t]) => {
		if (is(t, SQLiteTable)) {
			const schema = 'public'; // sqlite does not have schemas
			sqliteSchema[schema] = sqliteSchema[schema] || {};
			sqliteSchema[schema][k] = t;
		}

		if (is(t, Relations)) {
			relations[k] = t;
		}
	});

	const setup = await drizzleForSQLite(credentials, sqliteSchema, relations, []);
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
