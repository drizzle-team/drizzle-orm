// Generates the next migration of a dialect with the delta format. `generateMigration` checks the migrations
// for conflicts, deletes the conflicting ones with --fix-conflicts, diffs the schema against the combined state
// of the leaves and writes a base or diff snapshot. `handleExport` gives the SQL of the schema for `export`.

import { randomUUID } from 'crypto';
import { NO_TRANSACTION_DIRECTIVE } from 'drizzle-orm/migrator.utils';
import type { Footprint } from '../../commutativity/engine';
import type { Delta } from '../../dialects/dialect';
import { baseSnapshot, type DeltaFormat, diffSnapshot } from '../../migrations/delta-format';
import { combinedState, leafFolders, type State, withoutMigrations } from '../../migrations/history';
import { originUUID } from '../../utils';
import { mockResolver } from '../../utils/mocks';
import { outputFormat } from '../context';
import { CommandOutputCliError } from '../errors';
import { concurrentlyResolver, resolverOf } from '../prompts';
import { withStyle } from '../validations/outputs';
import { explain, explainJsonOutput, humanLog, warning } from '../views';
import { checkDeltaMigrations } from './check';
import { applyConflictFix, describeAppliedFix, describeConflictFix } from './fix-conflicts';
import { writeResult } from './generate-common';
import type { ExportConfig, GenerateConfig } from './utils';

// Generates the next migration of a delta-format folder. It checks the folder for conflicts first, because
// with `fixConflicts` it deletes the conflicting migrations and generates from the rest. It exits when the schema
// has errors.
export const generateMigration = async <TState extends State>(
	config: GenerateConfig,
	format: DeltaFormat<TState>,
) => {
	const { out: outFolder } = config;
	const json = outputFormat() === 'json';

	const { stored, fix } = checkDeltaMigrations(outFolder, format, config.fixConflicts);
	const kept = withoutMigrations(stored, fix?.migrations ?? []);
	const ddlPrev = combinedState(kept, format);
	const { ddl: ddlCur, metadata, errors, warnings } = await format.loadSchema(config.filenames, config.schemaSource);
	if (warnings.length > 0) humanLog(warnings.join('\n\n'));
	if (!ddlCur || errors.length > 0) {
		humanLog(errors.join('\n'));
		process.exit(1);
	}
	const prevIds = kept.leafIds;
	const parentFolders = leafFolders(kept);
	// The bundle file of the expo and durable-sqlite drivers imports the SQL of every migration.
	const snapshots = kept.files.map((it) => it.path);

	// Builds the snapshot of the new migration. `deltas` turn `ddlPrev` into `state`, and `footprints` follow
	// the order of the SQL.
	const snapshotOf = (state: TState, deltas: Delta[], footprints: Footprint[]) => {
		const id = randomUUID();
		if (prevIds.length === 0) return baseSnapshot(format, id, [originUUID], footprints, state.entities.list());
		return diffSnapshot(format, id, prevIds, footprints, deltas);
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
				dialect: format.dialect,
				bundle: config.bundle,
				driver: config.driver,
				type: 'custom',
				snapshots,
				parentFolders,
			}),
			...deleteConflictingMigrations(),
		};
	}

	// `diff` changes `ddlPrev` and `ddlCur`. `snapshotOf` stores the changed `ddlCur`, because its auto-named
	// constraints then have the names that the SQL leaves in the database.
	const {
		sqlStatements,
		groupedStatements,
		statements,
		deltas,
		noTransaction,
		warnings: diffWarnings,
		parseWarnings = [],
	} = await format.diff(
		ddlPrev,
		ddlCur,
		resolverOf(config.hints, format.defaultSchema),
		{ metadata, concurrentlyResolver: concurrentlyResolver(config.hints) },
	);

	if (config.hints.hasMissingHints()) {
		return config.hints.toResponse();
	}

	const statementErrors = format.statementErrors?.(statements, ddlCur) ?? [];
	if (statementErrors.length > 0) {
		throw new CommandOutputCliError(
			'generate',
			statementErrors.map((it) => withStyle.errorWarning(it)).join('\n\n'),
			{ stage: 'suggestions', dialect: format.dialect },
		);
	}

	if (!json) {
		for (const it of diffWarnings ?? []) warning(it);
	}
	const parseWarningsField = parseWarnings.length > 0 && { parseWarnings };

	if (!config.explain) {
		return {
			...writeResult({
				snapshot: snapshotOf(ddlCur, deltas, format.footprintsOf(groupedStatements)),
				bundle: config.bundle,
				driver: config.driver,
				sqlStatements,
				noTransactionDirective: noTransaction ? NO_TRANSACTION_DIRECTIVE : undefined,
				outFolder,
				name: config.name,
				breakpoints: config.breakpoints,
				dialect: format.dialect,
				snapshots,
				parentFolders,
			}),
			...parseWarningsField,
			...deleteConflictingMigrations(),
		};
	}

	if (json) {
		if (sqlStatements.length === 0) {
			return { status: 'no_changes' as const, dialect: format.dialect, ...parseWarningsField, ...(fix && { fix }) };
		}
		return { ...explainJsonOutput(format.dialect, statements, []), ...parseWarningsField, ...(fix && { fix }) };
	}

	const explainMessage = explain(format.snapshotDialect, groupedStatements, []);
	if (explainMessage) {
		humanLog(explainMessage);
	}
	if (fix) humanLog(describeConflictFix(fix, sqlStatements.length > 0));

	return { status: 'ok' as const, dialect: format.dialect };
};

export const handleExport = async (config: ExportConfig, format: DeltaFormat) => {
	const { stage, ddl, metadata, errors, warnings } = await format.loadSchema(config.filenames);
	if (!ddl || errors.length > 0) {
		throw new CommandOutputCliError('export', errors.join('\n'), { stage, dialect: format.dialect });
	}
	const { sqlStatements } = await format.diff(format.fromEntities([]), ddl, () => mockResolver(new Set()), {
		metadata,
	});
	return { statements: sqlStatements, warnings };
};
