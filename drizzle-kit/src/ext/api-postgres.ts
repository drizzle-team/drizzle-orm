import type { Relations } from 'drizzle-orm/_relations';
import type { AnyPgTable } from 'drizzle-orm/pg-core';
import type { PgAsyncDatabase } from 'drizzle-orm/pg-core/async';
import type { Hint } from '../cli/hints';
import type { EntitiesFilterConfig } from '../cli/validations/common';
import type { PostgresCredentials } from '../cli/validations/postgres';
import type {
	CheckConstraint,
	Column,
	Enum,
	ForeignKey,
	Index,
	Policy,
	PostgresEntities,
	PostgresEntity,
	PrimaryKey,
	Role,
	Schema,
	Sequence,
	UniqueConstraint,
	View,
} from '../dialects/postgres/ddl';
import { createDDL, fromEntities, interimToDDL } from '../dialects/postgres/ddl';
import type { MigrationHistory } from '../dialects/postgres/folder';
import type {
	AnyDeltaPostgresSnapshot,
	PostgresBaseSnapshot,
	PostgresBaseSnapshotV9,
	PostgresSchemaState,
	PostgresSnapshot,
	PostgresSnapshotV8,
} from '../dialects/postgres/snapshot';
import { isDeltaSnapshot, isSnapshotV8, latestVersion, upToV10, upToV8 } from '../dialects/postgres/versions';
import { originUUID } from '../utils';
import type { DB } from '../utils';

const schemaState = (id: string, prevIds: string[], ddl: PostgresEntity[]): PostgresSchemaState => {
	const parents = prevIds.filter((it) => it && it !== originUUID);
	return {
		version: latestVersion,
		dialect: 'postgres',
		id,
		prevIds: parents.length === 0 ? [originUUID] : parents,
		ddl,
	};
};

export const generateDrizzleJson = async (
	imports: Record<string, unknown>,
	prevId?: string,
	schemaFilters?: string[],
): Promise<PostgresSchemaState> => {
	const { randomUUID } = await import('crypto');
	const { prepareEntityFilter } = await import('src/dialects/pull-utils');
	const { humanLog, postgresSchemaError, postgresSchemaWarning } = await import('../cli/views');
	const { fromDrizzleSchema, fromExports } = await import('../dialects/postgres/drizzle');
	const { extractPostgresExisting } = await import('../dialects/drizzle');
	const prepared = fromExports(imports);

	const existing = extractPostgresExisting(prepared.schemas, prepared.views, prepared.matViews);

	const filter = prepareEntityFilter('postgresql', {
		schemas: schemaFilters ?? [],
		tables: [],
		entities: undefined,
		extensions: [],
	}, existing);

	// TODO: do we wan't to export everything or ignore .existing and respect entity filters in config
	const { schema: interim, errors, warnings } = fromDrizzleSchema(prepared, filter);

	const { ddl, errors: err2 } = interimToDDL(interim);
	if (warnings.length > 0) {
		humanLog(warnings.map((it) => postgresSchemaWarning(it)).join('\n\n'));
	}

	if (errors.length > 0) {
		humanLog(errors.map((it) => postgresSchemaError(it)).join('\n'));
		process.exit(1);
	}

	if (err2.length > 0) {
		humanLog(err2.map((it) => postgresSchemaError(it)).join('\n'));
		process.exit(1);
	}

	return schemaState(randomUUID(), prevId ? [prevId] : [], ddl.entities.list());
};

// Returns the SQL statements that turn `prev` into `cur`, the snapshot that the migrations folder stores for them,
// and the hints that the run applied. Each argument is a schema state or a full state of an older format, and `prev`
// is usually the result of `reconstruct`. If `prev` is not given or has the origin id, the snapshot is a base
// snapshot. Otherwise it is a diff snapshot. Its parents are the `leafIds` of `prev`, or only `prev` without them.
export const generateMigration = async (
	prev: PostgresSchemaState | Record<string, any> | null | undefined,
	cur: PostgresSchemaState | Record<string, any>,
	options?: { hints?: Hint[]; interactive?: boolean; createSchemaIfNotExists?: boolean },
): Promise<{ sqlStatements: string[]; snapshot: PostgresSnapshot; hints: Hint[] }> => {
	const { randomUUID } = await import('crypto');
	const { resolver } = await import('../cli/prompts');
	const { runWithApiHints } = await import('../cli/hints');
	const { ddlDiff } = await import('../dialects/postgres/diff');
	const { fromJson } = await import('../dialects/postgres/convertor');
	const { footprintsOf } = await import('../dialects/postgres/commutativity');

	if (!cur) {
		throw new Error(
			'generateMigration has no `cur` state. Pass the result of generateDrizzleJson. '
				+ 'To drop every entity, pass the result of generateDrizzleJson({}).',
		);
	}
	const parent = prev ? upState(prev).snapshot : undefined;
	// `upState` does not return `leafIds`, so they come from `prev` itself.
	const leafIds: string[] = prev?.leafIds ?? (parent ? [parent.id] : []);
	const parentIds = leafIds.filter((it) => it !== originUUID);
	const to = fromEntities(upState(cur).snapshot.ddl);

	return runWithApiHints(options?.hints ?? [], async (hints) => {
		// `ddlDiff` changes `to`. The base snapshot stores the changed `to`, because its auto-named constraints then
		// have the names that the SQL leaves in the database.
		const diff = await ddlDiff(
			parent ? fromEntities(parent.ddl) : createDDL(),
			to,
			resolver<Schema>('schema', hints),
			resolver<Enum>('enum', hints),
			resolver<Sequence>('sequence', hints),
			resolver<Policy>('policy', hints),
			resolver<Role>('role', hints),
			resolver<PostgresEntities['tables']>('table', hints),
			resolver<Column>('column', hints),
			resolver<View>('view', hints),
			resolver<UniqueConstraint>('unique', hints),
			resolver<Index>('index', hints),
			resolver<CheckConstraint>('check', hints),
			resolver<PrimaryKey>('primary_key', hints),
			resolver<ForeignKey>('foreign key', hints),
			'default',
		);
		hints.throwIfMissingHints();

		const { sqlStatements, groupedStatements } = options?.createSchemaIfNotExists
			? fromJson(diff.statements.map((it) => (it.type === 'create_schema' ? { ...it, ifNotExists: true } : it)))
			: diff;
		const header = { version: latestVersion, dialect: 'postgres', id: randomUUID() } as const;
		// Every branch of a folder shares its only base, so the conflict check never compares the footprints of a base.
		const snapshot: PostgresSnapshot = parentIds.length > 0
			? {
				type: 'diff',
				...header,
				prevIds: parentIds,
				footprints: footprintsOf(groupedStatements),
				deltas: diff.deltas,
			}
			: { type: 'base', ...header, prevIds: [originUUID], footprints: [], ddl: to.entities.list() };
		return { sqlStatements, snapshot, hints: hints.resolvedHints };
	}, options?.interactive);
};

export const pushSchema = async (
	imports: Record<string, unknown>,
	drizzleInstance: PgAsyncDatabase<any>,
	entitiesConfig?: EntitiesFilterConfig,
	migrationsConfig?: {
		table?: string;
		schema?: string;
	},
	options?: { hints?: Hint[]; interactive?: boolean },
) => {
	const { prepareEntityFilter } = await import('src/dialects/pull-utils');
	const { resolver } = await import('../cli/prompts');
	const { runWithApiHints } = await import('../cli/hints');
	const { fromDatabaseForDrizzle } = await import('src/dialects/postgres/introspect');
	const { fromDrizzleSchema, fromExports } = await import('../dialects/postgres/drizzle');
	const { suggestions } = await import('../cli/commands/push-postgres');
	const { extractPostgresExisting } = await import('../dialects/drizzle');
	const { ddlDiff } = await import('../dialects/postgres/diff');
	const { sql } = await import('drizzle-orm');

	const migrations = {
		schema: migrationsConfig?.schema || 'drizzle',
		table: migrationsConfig?.table || '__drizzle_migrations',
	};

	const db: DB = {
		query: async (query: string, _params?: any[]) => {
			const res = await drizzleInstance.execute(sql.raw(query));
			return res.rows;
		},
	};
	const prepared = fromExports(imports);

	const filterConfig = entitiesConfig ?? {
		tables: [],
		schemas: [],
		extensions: [],
		entities: undefined,
	} satisfies EntitiesFilterConfig;
	const existing = extractPostgresExisting(prepared.schemas, prepared.views, prepared.matViews);
	const filter = prepareEntityFilter('postgresql', filterConfig, existing);

	const prev = await fromDatabaseForDrizzle(db, filter, () => {}, migrations);

	// TODO: filter?
	// TODO: do we wan't to export everything or ignore .existing and respect entity filters in config
	const { schema: cur } = fromDrizzleSchema(prepared, filter);

	const { ddl: from, errors: _err1 } = interimToDDL(prev);
	const { ddl: to, errors: _err2 } = interimToDDL(cur);

	// TODO: handle errors, for now don't throw

	// With `interactive`, the data loss checks do not ask for confirmations. They return `warnings`, and the caller
	// shows them before it calls `apply`.
	const { sqlStatements, warnings, hints } = await runWithApiHints(options?.hints ?? [], async (userHints) => {
		const { sqlStatements, statements } = await ddlDiff(
			from,
			to,
			resolver<Schema>('schema', userHints),
			resolver<Enum>('enum', userHints),
			resolver<Sequence>('sequence', userHints),
			resolver<Policy>('policy', userHints),
			resolver<Role>('role', userHints),
			resolver<PostgresEntities['tables']>('table', userHints),
			resolver<Column>('column', userHints),
			resolver<View>('view', userHints),
			resolver<UniqueConstraint>('unique', userHints),
			resolver<Index>('index', userHints),
			resolver<CheckConstraint>('check', userHints),
			resolver<PrimaryKey>('primary_key', userHints),
			resolver<ForeignKey>('foreign key', userHints),
			'push',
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
			const losses = warnings.map((x) => x.statement).filter((x) => typeof x !== 'undefined');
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
	credentials: PostgresCredentials,
	options?: {
		host?: string;
		port?: number;
		key?: string;
		cert?: string;
	},
) => {
	const { is } = await import('drizzle-orm');
	const { PgTable, getTableConfig } = await import('drizzle-orm/pg-core');
	const { Relations } = await import('drizzle-orm/_relations');
	const { drizzleForPostgres, prepareServer } = await import('../cli/commands/studio');
	const { humanLog: studioLog } = await import('../cli/views');

	const pgSchema: Record<string, Record<string, AnyPgTable>> = {};
	const relations: Record<string, Relations> = {};

	Object.entries(imports).forEach(([k, t]) => {
		if (is(t, PgTable)) {
			const schema = getTableConfig(t).schema || 'public';
			pgSchema[schema] = pgSchema[schema] || {};
			pgSchema[schema][k] = t;
		}

		if (is(t, Relations)) {
			relations[k] = t;
		}
	});

	const setup = await drizzleForPostgres(credentials, pgSchema, relations, []);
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
				studioLog(`Studio is running at ${options?.key ? 'https' : 'http'}://${host}:${port}`);
			}
		},
	});
};

// Converts one full state of any format to a schema state. `drizzle-kit up` converts a whole migrations folder,
// and this function takes the same steps for one state as `drizzle-kit up` takes for a base snapshot: `upToV8`,
// and then the steps from format 9 on. A base snapshot keeps its full state in format 9, so a state of format 8
// holds the rows of a format 9 base snapshot and goes on to `upToV10` as one.
const upState = (it: Record<string, any>): { snapshot: PostgresSchemaState; hints: string[] } => {
	if (it.type === 'diff') {
		throw new Error(
			`Snapshot ${it.id} is a diff snapshot, so it holds only the changes of one migration. `
				+ `Call reconstruct first to get the state of ${it.id}, and pass that state.`,
		);
	}
	const { snapshot, hints } = Number(it.version) >= 8 ? { snapshot: it, hints: [] } : upToV8(it);
	if (!isSnapshotV8(snapshot)) {
		throw new Error(
			`State ${it.id} has no \`ddl\` or no \`prevIds\` array. Pass the result of generateDrizzleJson, `
				+ 'or a full state of an older format.',
		);
	}
	// A state has no `type` and no `footprints`, so the base snapshot gets them. `schemaState` drops them again.
	// create `base` snapshot to ba able to `up` to the latest
	const base: PostgresBaseSnapshotV9 | PostgresBaseSnapshot = {
		type: 'base',
		version: snapshot.version === '8' ? '9' : String(snapshot.version) as '10',
		dialect: 'postgres',
		id: snapshot.id,
		prevIds: snapshot.prevIds,
		ddl: snapshot.ddl,
		footprints: [],
	};
	const [latest] = upToV10([base]) as PostgresBaseSnapshot[];
	return { snapshot: schemaState(latest.id, latest.prevIds, latest.ddl), hints };
};

// Reconstructs the schema state of snapshot `id`. Without `id`, it reconstructs the state that the next migration
// starts from: the state of the only leaf, or the combined state of several leaves. It throws when the branches of
// the leaves conflict. `files` maps each migration folder name to the parsed JSON of its snapshot.json.
export const reconstruct = async (files: Record<string, unknown>, id?: string): Promise<PostgresSchemaState> => {
	const { assertHistory, combinedState, stateOf, validFiles } = await import('../dialects/postgres/folder');
	const { buildMigrationHistory } = await import('../migrations/history');

	// `entries` are sorted by folder name, because a merge applies the rest of its history in that order.
	const entries = Object.keys(files).sort().map((folder) => ({ folder, path: folder, raw: files[folder] }));
	// A format 8 file has no `type` too, and the status check asks to run `drizzle-kit up` for it.
	const fullState = entries.find(({ raw }) => isFullState(raw) && Number(raw.version) >= 9);
	if (fullState) {
		throw new Error(
			`Snapshot ${fullState.folder} is a full state without a \`type\`, such as a result of generateDrizzleJson. `
				+ 'Convert the folder with up, or store the snapshot that generateMigration returns.',
		);
	}
	assertHistory(entries);
	const migrations = buildMigrationHistory(validFiles(entries));

	if (id !== undefined) {
		const state = stateOf(migrations, id);
		return schemaState(id, migrations.snapshots.get(id)!.prevIds, state.entities.list());
	}

	const { leafIds } = migrations;
	if (leafIds.length === 0) {
		throw new Error('The migrations folder has no snapshots. Pass the snapshot files of at least one migration.');
	}
	if (leafIds.length > 1) await assertNoConflicts(migrations);
	const state = combinedState(migrations);
	const { prevIds } = migrations.snapshots.get(leafIds[0])!;
	return { ...schemaState(leafIds[0], prevIds, state.entities.list()), leafIds };
};

const assertNoConflicts = async ({ files }: MigrationHistory) => {
	const { postgresCommutativity } = await import('../dialects/postgres/commutativity');
	const { conflictError } = await import('../cli/commands/check');
	const { CheckCliError } = await import('../cli/errors');

	// The report names the directory of each `path`, so `path` must be a file in the migration folder.
	const inputs = files.map(({ folder, snapshot }) => ({ path: `${folder}/snapshot.json`, snapshot }));
	const report = await postgresCommutativity.detectNonCommutative(inputs);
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

// Converts a migrations folder to base and diff snapshots of the latest format, and returns each snapshot under
// its folder name. `files` maps each migration folder name to the parsed JSON of its snapshot.json. A full state of
// any format, such as a result of generateDrizzleJson, gets the snapshot of the folder before it as its parent. A
// base or a diff snapshot keeps its parents. A full state does not store renames, so the diff snapshot stores a
// rename between two full states as a drop and a create. The reconstructed states are equal to the full states.
// `hints` lists the primary keys, unique constraints and indexes of format 7 and older states whose generated names
// differ from the names that drizzle-kit generates now.
export const up = async (
	files: Record<string, unknown>,
): Promise<{ snapshots: Record<string, PostgresSnapshot>; hints: string[] }> => {
	const { upToV9 } = await import('../dialects/postgres/versions-v9');

	const folders = Object.keys(files).sort();
	const folderOfId = new Map<string, string>();
	let parentId = originUUID;
	const hints: string[] = [];
	const converted = folders.map((folder) => {
		const raw = files[folder];
		if (typeof raw !== 'object' || raw === null) {
			throw new Error(`Snapshot ${folder} is not a JSON object. Pass the parsed JSON of its snapshot.json.`);
		}
		let snapshot: PostgresSnapshotV8 | AnyDeltaPostgresSnapshot;
		if (isFullState(raw)) {
			const state = upState(raw);
			hints.push(...state.hints.map((it) => `${folder}: ${it}`));
			snapshot = { ...state.snapshot, version: '8', prevIds: [parentId], renames: [] };
		} else {
			snapshot = raw as AnyDeltaPostgresSnapshot;
		}
		if (snapshot.version !== '8' && !isDeltaSnapshot(snapshot)) {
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
		return { folder, snapshot };
	});

	const latest = upToV10(await upToV9(converted));
	const snapshots = Object.fromEntries(folders.map((folder, i): [string, PostgresSnapshot] => {
		const snapshot = latest[i];
		// A new base gets no footprints, as in generateMigration. A base that `files` already holds stays as it is.
		return [
			folder,
			snapshot.type === 'base' && isFullState(files[folder]) ? { ...snapshot, footprints: [] } : snapshot,
		];
	}));
	return { snapshots, hints };
};

export type { MissingHintsError } from '../cli/errors';
export type { Hint, MissingHint } from '../cli/hints';
