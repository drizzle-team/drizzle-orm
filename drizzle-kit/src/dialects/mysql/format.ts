// `mysqlFormat` describes mysql to the shared delta-format code: snapshot version 7, the status check, the diff,
// the schema loader, the footprints and the statements that generate refuses. Its `up` brings older files to the
// format 6 full state with `upToV6` and converts them with `convertMigrations`.

import { dropReferencedPrimaryKeyWarning } from '../../cli/commands/warnings';
import { mysqlSchemaError } from '../../cli/views';
import { convertMigrations } from '../../migrations/convert';
import type { DeltaFormat } from '../../migrations/delta-format';
import { footprintsOf } from './commutativity';
import { fromEntities, type MysqlDDL } from './ddl';
import { snapshotValidator, validateSnapshot } from './snapshot';
import type { JsonStatement } from './statements';
import { upToV6 } from './versions';

const quote = (name: string) => `\`${name}\``;

// Returns the error messages for the statements that MySQL would refuse.
export const statementErrors = (jsonStatements: JsonStatement[], ddl2: MysqlDDL): string[] => {
	const errors: string[] = [];

	for (const statement of jsonStatements) {
		if (statement.type === 'create_fk' && statement.cause !== 'alter_pk') {
			const { columnsTo, table, tableTo, columns } = statement.fk;

			// https://github.com/drizzle-team/drizzle-orm/issues/6534
			// tableTo is not exported, but still we should not block generate or push
			// because we do not know if column is unique or not
			const tableToExist = ddl2.tables.one({ name: tableTo });
			if (!tableToExist) continue;

			const indexes = ddl2.indexes.list({ isUnique: true, table: tableTo });
			const pk = ddl2.pks.one({ table: tableTo });

			const columnsToSet = new Set(columnsTo);

			const isUniqueFound = indexes.some((index) => {
				if (index.columns.length !== columnsToSet.size) {
					return false;
				}

				return index.columns.every((col) => columnsToSet.has(col.value));
			});

			const isPkFound = pk
				&& pk.columns.length === columnsToSet.size
				&& pk.columns.every((col) => columnsToSet.has(col));

			if (isPkFound || isUniqueFound) continue;

			const composite = columnsTo.length > 1 ? 'composite ' : '';
			errors.push(
				`You are trying to add reference from ${quote(table)} (${columns.map(quote).join(', ')}) to ${
					quote(tableTo)
				} (${
					columnsTo.map(quote).join(', ')
				}). The referenced columns are not guaranteed to be unique together. A foreign key must point to a PRIMARY KEY or a set of columns with a UNIQUE constraint. You should add a ${composite}unique constraint to the referenced columns`,
			);

			continue;
		}

		if (statement.type === 'drop_pk') {
			const { table, columns } = statement.pk;

			const fks = ddl2.fks.list({ tableTo: table });
			const indexes = ddl2.indexes.list({ table: table });

			const fkFound = fks.filter((fk) => {
				if (fk.columnsTo.length !== columns.length) return false;

				return fk.columnsTo.every((fkCol) => columns.includes(fkCol));
			});

			if (fkFound.length === 0) continue;

			const indexesFound = indexes.some((index) => {
				if (index.columns.length !== columns.length) {
					return false;
				}

				return index.columns.every((col) => columns.includes(col.value));
			});

			if (indexesFound) continue;

			errors.push(dropReferencedPrimaryKeyWarning(quote(table), columns.map(quote)));

			continue;
		}
	}

	return errors;
};

export const mysqlFormat: DeltaFormat<MysqlDDL, JsonStatement> = {
	dialect: 'mysql',
	snapshotDialect: 'mysql',
	version: '7',
	fromEntities,
	validate: validateSnapshot,
	footprintsOf,
	statementErrors,
	diff: async (from, to, resolverOf, { metadata } = {}) =>
		(await import('./diff')).ddlDiff(from, to, resolverOf, 'default', metadata),
	loadSchema: async (filenames) => {
		const { prepareFromSchemaFiles } = await import('./drizzle');
		const { stateOfSchema } = await import('./serializer');
		const { errors, ...state } = stateOfSchema(await prepareFromSchemaFiles(filenames));
		return { ...state, errors: errors.map(mysqlSchemaError) };
	},
	up: {
		oldVersion: '6',
		// `validate` gives `nonLatest` for an older file without a check of its shape, so the shape is checked here.
		readSnapshot: (raw) => {
			const snapshot = Number(raw.version) < 6 ? upToV6(raw) : raw;
			if (snapshot.version !== '6') return snapshot;
			// drizzle-kit 1.0.0-beta.1 wrote format 6 files with one parent in `prevId`.
			const { prevId, ...rest } = snapshot;
			const withParents = typeof prevId === 'string' && rest.prevIds === undefined
				? { ...rest, prevIds: [prevId] }
				: snapshot;
			return snapshotValidator.parse(withParents).data ?? undefined;
		},
		convert: (files) => convertMigrations(files, mysqlFormat),
	},
};
