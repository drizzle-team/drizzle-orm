import { randomUUID } from 'crypto';
import { NO_TRANSACTION_DIRECTIVE } from 'drizzle-orm/migrator.utils';
import type { Footprint } from '../../commutativity/engine';
import type { DDL, Delta } from '../../dialects/dialect';
import type { FamilyStatement as Statement } from '../../dialects/postgres-family/commutativity-rules';
import { footprintsOf } from '../../dialects/postgres/commutativity';
import type {
	CheckConstraint,
	Column,
	Enum,
	ForeignKey,
	Index,
	Policy,
	PostgresDDL,
	PostgresEntities,
	PrimaryKey,
	Role,
	Schema,
	Sequence,
	UniqueConstraint,
	View,
} from '../../dialects/postgres/ddl';
import { createDDL } from '../../dialects/postgres/ddl';
import { ddlDiff, ddlDiffDry } from '../../dialects/postgres/diff';
import { prepareFromSchemaFiles } from '../../dialects/postgres/drizzle';
import type { SchemaSource } from '../../dialects/postgres/drizzle';
import { postgresMigrationDialect } from '../../dialects/postgres/folder';
import { prepareSnapshot, stateOfSchema } from '../../dialects/postgres/serializer';
import type { PostgresSnapshot } from '../../dialects/postgres/snapshot';
import { latestVersion } from '../../dialects/postgres/versions';
import type { SchemaMetadata } from '../../dialects/utils';
import {
	leafFolders,
	type MigrationDialect,
	type MigrationHistory,
	readMigrations,
	withoutMigrations,
} from '../../migrations/history';
import type { MigrationSnapshot } from '../../migrations/reconstruct';
import { originUUID } from '../../utils';
import { outputFormat } from '../context';
import { CommandOutputCliError } from '../errors';
import type { HintsHandler } from '../hints';
import { concurrentlyResolver, resolver } from '../prompts';
import { explain, explainJsonOutput, humanLog, postgresSchemaError, postgresSchemaWarning } from '../views';
import { checkSnapshots, conflictError } from './check';
import { applyConflictFix, describeAppliedFix, describeConflictFix } from './fix-conflicts';
import { writeResult } from './generate-common';
import type { ExportConfig, GenerateConfig } from './utils';

// What `generateMigration` needs from a dialect with the delta format.
export type GenerateDialect<TState extends Pick<DDL, 'entities' | 'key' | '_'>, TSnapshot extends MigrationSnapshot> =
	& MigrationDialect<TState>
	& {
		dialect: 'postgresql' | 'cockroach';
		snapshotDialect: 'postgres' | 'cockroach';
		version: string;
		// Gives the combined state of the leaves of `migrations` and the state of the schema. It exits when the
		// schema has errors.
		prepareSnapshot: (
			migrations: MigrationHistory<TSnapshot>,
			config: GenerateConfig<SchemaSource>,
		) => Promise<{ ddlPrev: TState; ddlCur: TState; metadata: SchemaMetadata }>;
		diff: (
			ddlPrev: TState,
			ddlCur: TState,
			hints: HintsHandler,
			metadata: SchemaMetadata,
		) => Promise<{
			sqlStatements: string[];
			groupedStatements: { jsonStatement: Statement; sqlStatements: string[] }[];
			statements: Statement[];
			deltas: Delta[];
			// The statements can't run inside a transaction
			noTransaction?: boolean;
		}>;
		footprintsOf: (grouped: { jsonStatement: Statement; sqlStatements: string[] }[]) => Footprint[];
	};

// Generates the next migration of a delta-format folder. It checks the folder for conflicts first, because
// with `fixConflicts` it deletes the conflicting migrations and generates from the rest.
export const generateMigration = async <
	TState extends Pick<DDL, 'entities' | 'key' | '_'>,
	TSnapshot extends MigrationSnapshot,
>(
	config: GenerateConfig<SchemaSource>,
	dialect: GenerateDialect<TState, TSnapshot>,
) => {
	const { out: outFolder } = config;
	const json = outputFormat() === 'json';

	const stored = readMigrations<TSnapshot>(outFolder, dialect);
	const { report, fix } = await checkSnapshots(stored.files, dialect.dialect);
	if (fix && !config.fixConflicts) throw conflictError(report, fix);
	const kept = withoutMigrations(stored, fix?.migrations ?? []);
	const { ddlCur, ddlPrev, metadata } = await dialect.prepareSnapshot(kept, config);
	const prevIds = kept.leafIds;
	const parentFolders = leafFolders(kept);

	// Builds the snapshot of the new migration. `deltas` turn `ddlPrev` into `state`, and `footprints` follow
	// the order of the SQL.
	const snapshotOf = (state: TState, deltas: Delta[], footprints: Footprint[]) => {
		const header = { version: dialect.version, dialect: dialect.snapshotDialect, id: randomUUID() };
		if (prevIds.length === 0) {
			return { type: 'base' as const, ...header, prevIds: [originUUID], footprints, ddl: state.entities.list() };
		}
		return { type: 'diff' as const, ...header, prevIds, footprints, deltas };
	};

	// Deletes the migrations of the conflict fix and lists them for the response. It runs after the new
	// migration is written, so a `missing_hints` response deletes nothing.
	const deleteConflictingMigrations = (): { deleted_migrations?: string[]; deleted_custom_migrations?: string[] } => {
		if (!fix || config.explain) return {};
		applyConflictFix(fix);
		humanLog(describeAppliedFix(fix));
		return {
			deleted_migrations: fix.migrations,
			...(fix.customMigrations.length > 0 && { deleted_custom_migrations: fix.customMigrations }),
		};
	};

	if (config.custom) {
		return {
			...writeResult({
				snapshot: snapshotOf(ddlPrev, [], []),
				sqlStatements: [],
				outFolder,
				name: config.name,
				breakpoints: config.breakpoints,
				dialect: dialect.dialect,
				type: 'custom',
				snapshots: [],
				parentFolders,
			}),
			...deleteConflictingMigrations(),
		};
	}

	// `diff` changes `ddlPrev` and `ddlCur`. `snapshotOf` stores the changed `ddlCur`, because its auto-named
	// constraints then have the names that the SQL leaves in the database.
	const { sqlStatements, groupedStatements, statements, deltas, noTransaction } = await dialect.diff(
		ddlPrev,
		ddlCur,
		config.hints,
		metadata,
	);

	if (config.hints.hasMissingHints()) {
		return config.hints.toResponse();
	}

	if (!config.explain) {
		return {
			...writeResult({
				snapshot: snapshotOf(ddlCur, deltas, dialect.footprintsOf(groupedStatements)),
				sqlStatements,
				noTransactionDirective: noTransaction ? NO_TRANSACTION_DIRECTIVE : undefined,
				outFolder,
				name: config.name,
				breakpoints: config.breakpoints,
				dialect: dialect.dialect,
				snapshots: [],
				parentFolders,
			}),
			...deleteConflictingMigrations(),
		};
	}

	if (json) {
		if (sqlStatements.length === 0) {
			return { status: 'no_changes' as const, dialect: dialect.dialect, ...(fix && { fix }) };
		}
		return { ...explainJsonOutput(dialect.dialect, statements, []), ...(fix && { fix }) };
	}

	const explainMessage = explain(dialect.snapshotDialect, groupedStatements, []);
	if (explainMessage) {
		humanLog(explainMessage);
	}
	if (fix) humanLog(describeConflictFix(fix, sqlStatements.length > 0));

	return { status: 'ok' as const, dialect: dialect.dialect };
};

export type GenerateHandler = (config: GenerateConfig<SchemaSource>) => ReturnType<typeof generateMigration>;

export const handle: GenerateHandler = (config) =>
	generateMigration<PostgresDDL, PostgresSnapshot>(config, {
		...postgresMigrationDialect,
		version: latestVersion,
		prepareSnapshot: async (migrations, config) => prepareSnapshot(migrations, await config.schemaSource.load()),
		diff: (ddlPrev, ddlCur, hints, metadata) =>
			ddlDiff(
				ddlPrev,
				ddlCur,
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
				metadata,
				// true is the def value in ddlDiff
				true,
				concurrentlyResolver(hints),
			),
		footprintsOf,
	});

export const handleExport = async (config: ExportConfig) => {
	const { stage, ddl, metadata, errors, warnings } = stateOfSchema(await prepareFromSchemaFiles(config.filenames));

	if (!ddl || errors.length > 0) {
		throw new CommandOutputCliError('export', errors.map((it) => postgresSchemaError(it)).join('\n'), {
			stage,
			dialect: 'postgresql',
		});
	}

	const { sqlStatements } = await ddlDiffDry(createDDL(), ddl, 'default', metadata);
	return {
		statements: sqlStatements,
		warnings: warnings.map((it) => postgresSchemaWarning(it)),
	};
};
