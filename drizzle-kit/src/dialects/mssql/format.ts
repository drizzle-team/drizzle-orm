// `mssqlFormat` describes mssql to the shared delta-format code: snapshot version 3, the status check, the diff,
// the schema loader, the footprints and the statements that generate refuses. Its `up` brings format 1 files to the
// format 2 full state with `upToV2` and converts them with `convertMigrations`.

import { UnsupportedSchemaChangeError } from '../../cli/cli-error';
import { mssqlSchemaError } from '../../cli/views';
import { convertMigrations } from '../../migrations/convert';
import type { DeltaFormat } from '../../migrations/delta-format';
import { footprintsOf } from './commutativity';
import { fromEntities, type MssqlDDL } from './ddl';
import { mentionsName } from './grammar';
import { snapshotValidator, snapshotValidatorV1, validateSnapshot } from './snapshot';
import type { JsonStatement, RenameColumn } from './statements';
import { upToV2 } from './versions';

// Gives the error of push and generate for a statement that SQL Server rejects. SQL Server refuses to rename a
// column that a check constraint uses. Push does not compare check texts, so any check of the table blocks the rename.
export const unsupportedChangeOf = (
	statement: JsonStatement,
	ddl2: MssqlDDL,
): UnsupportedSchemaChangeError | undefined => {
	if (statement.type === 'rename_schema') {
		return new UnsupportedSchemaChangeError({
			kind: 'rename_schema_unsupported',
			from: statement.from.name,
			to: statement.to.name,
			dialect: 'mssql',
		});
	}
	if (
		statement.type === 'rename_column' && ddl2.checks.one({ schema: statement.to.schema, table: statement.to.table })
	) {
		return new UnsupportedSchemaChangeError({
			kind: 'rename_blocked_by_check_constraint',
			schema: statement.to.schema ?? 'dbo',
			table: statement.to.table,
			from: statement.from.name,
			to: statement.to.name,
		});
	}
	return undefined;
};

// A check keeps its text unless generate drops it before the rename, and a `rename_check` runs after the rename.
// `mentionsName` can find a name that the server does not see as the column, which gives an error, never broken SQL.
const checkBlocksRename = (rename: RenameColumn, statements: JsonStatement[], ddl2: MssqlDDL) => {
	const before = statements.slice(0, statements.indexOf(rename));
	return ddl2.checks.list({ schema: rename.to.schema, table: rename.to.table }).some((check) => {
		const renamed = statements.find((it) =>
			it.type === 'rename_check' && it.to.schema === check.schema && it.to.name === check.name
		);
		const old = renamed?.type === 'rename_check' ? renamed.from : check;
		return mentionsName(old.value, rename.from.name)
			&& !before.some((it) => it.type === 'drop_check' && it.check.schema === old.schema && it.check.name === old.name);
	});
};

// Throws instead of returning messages, because a returned message gives the code `command_output_error`. Generate
// must give the error code and fields of push: `unsupported_schema_change` with its kind.
const statementErrors = (statements: JsonStatement[], ddl2: MssqlDDL): string[] => {
	for (const statement of statements) {
		const unsupported = unsupportedChangeOf(statement, ddl2);
		if (statement.type === 'rename_column' && !checkBlocksRename(statement, statements, ddl2)) continue;
		if (unsupported) throw unsupported;
	}
	return [];
};

const addIdentityWarning = 'You are about to add an identity property to an existing column.\n'
	+ 'This operation may result in data loss as the column must be recreated. Identity columns cannot be added to '
	+ 'existing ones and do not permit manual value insertion.\n'
	+ 'All existing data in the column will be overwritten with new identity values';

export const mssqlFormat: DeltaFormat<MssqlDDL, JsonStatement> = {
	dialect: 'mssql',
	snapshotDialect: 'mssql',
	version: '3',
	defaultSchema: 'dbo',
	fromEntities,
	validate: validateSnapshot,
	footprintsOf,
	statementErrors,
	diff: async (from, to, resolverOf, { metadata } = {}) => {
		const result = await (await import('./diff')).ddlDiff(from, to, resolverOf, 'default', metadata);
		const addsIdentity = result.statements.some((it) =>
			it.type === 'recreate_identity_column' && Boolean(it.column.identity?.to) && !it.column.identity?.from
		);
		return { ...result, warnings: addsIdentity ? [addIdentityWarning] : [] };
	},
	loadSchema: async (filenames) => {
		const { prepareFromSchemaFiles } = await import('./drizzle');
		const { stateOfSchema } = await import('./serializer');
		const { errors, ...state } = stateOfSchema(await prepareFromSchemaFiles(filenames));
		return { ...state, errors: errors.map(mssqlSchemaError) };
	},
	up: {
		oldVersion: '2',
		// `validate` gives `nonLatest` for an older file without a check of its shape, so the shape is checked here.
		readSnapshot: (raw) => {
			if (raw.version === '2') return snapshotValidator.parse(raw).data ?? undefined;
			if (raw.version !== '1') return raw;
			const snapshot = snapshotValidatorV1.parse(raw).data;
			return snapshot ? upToV2(snapshot).snapshot : undefined;
		},
		convert: (files) => convertMigrations(files, mssqlFormat),
	},
};
