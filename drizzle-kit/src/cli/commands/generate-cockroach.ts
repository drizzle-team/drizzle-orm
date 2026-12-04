import { footprintsOf } from '../../dialects/cockroach/commutativity';
import type {
	CheckConstraint,
	CockroachDDL,
	CockroachEntities,
	Column,
	Enum,
	ForeignKey,
	Index,
	Policy,
	PrimaryKey,
	Schema,
	Sequence,
	View,
} from '../../dialects/cockroach/ddl';
import { createDDL } from '../../dialects/cockroach/ddl';
import { ddlDiff, ddlDiffDry } from '../../dialects/cockroach/diff';
import { prepareFromSchemaFiles } from '../../dialects/cockroach/drizzle';
import { cockroachFolder } from '../../dialects/cockroach/folder';
import { prepareSnapshot, stateOfSchema } from '../../dialects/cockroach/serializer';
import type { CockroachSnapshot } from '../../dialects/cockroach/snapshot';
import { CommandOutputCliError } from '../errors';
import { resolver } from '../prompts';
import { cockroachSchemaError, cockroachSchemaWarning } from '../views';
import { type GenerateHandler, generateMigration } from './generate-postgres';
import type { ExportConfig } from './utils';

export const handle: GenerateHandler = (config) =>
	generateMigration<CockroachDDL, CockroachSnapshot>(config, {
		...cockroachFolder,
		version: '2',
		prepareSnapshot: (migrations, config) => prepareSnapshot(migrations, config.filenames),
		diff: (ddlPrev, ddlCur, hints, metadata) =>
			ddlDiff(
				ddlPrev,
				ddlCur,
				resolver<Schema>('schema', hints),
				resolver<Enum>('enum', hints),
				resolver<Sequence>('sequence', hints),
				resolver<Policy>('policy', hints),
				resolver<CockroachEntities['tables']>('table', hints),
				resolver<Column>('column', hints),
				resolver<View>('view', hints),
				resolver<Index>('index', hints),
				resolver<CheckConstraint>('check', hints),
				resolver<PrimaryKey>('primary_key', hints),
				resolver<ForeignKey>('foreign key', hints),
				'default',
				metadata,
			),
		footprintsOf,
	});

export const handleExport = async (config: ExportConfig) => {
	const { stage, ddl, metadata, errors, warnings } = stateOfSchema(await prepareFromSchemaFiles(config.filenames));

	if (!ddl || errors.length > 0) {
		throw new CommandOutputCliError('export', errors.map((it) => cockroachSchemaError(it)).join('\n'), {
			stage,
			dialect: 'cockroach',
		});
	}

	const { sqlStatements } = await ddlDiffDry(createDDL(), ddl, 'default', metadata);
	return {
		statements: sqlStatements,
		warnings: warnings.map((it) => cockroachSchemaWarning(it)),
	};
};
