// `sqliteFormat` describes sqlite to the shared delta-format code: snapshot version 8, the status check, the
// diff, the schema loader and the footprints. Its `up` brings older files to the format 7 full state with `upToV7`
// and converts them with `convertMigrations`. `tursoFormat` is the same format under the dialect name `turso`,
// because both dialects write the same snapshots.

import { sqliteSchemaError } from '../../cli/views';
import { convertMigrations } from '../../migrations/convert';
import type { DeltaFormat } from '../../migrations/delta-format';
import { footprintsOf } from './commutativity';
import { fromEntities, type SQLiteDDL } from './ddl';
import { snapshotValidator, validateSnapshot } from './snapshot';
import type { JsonStatement } from './statements';
import { upToV7 } from './versions';

export const sqliteFormat: DeltaFormat<SQLiteDDL, JsonStatement> = {
	dialect: 'sqlite',
	snapshotDialect: 'sqlite',
	version: '8',
	fromEntities,
	validate: validateSnapshot,
	footprintsOf,
	diff: async (from, to, resolverOf, { metadata } = {}) =>
		(await import('./diff')).ddlDiff(from, to, resolverOf, 'default', metadata),
	loadSchema: async (filenames, schemaSource) => {
		const { prepareFromSchemaFiles } = await import('./drizzle');
		const { stateOfSchema } = await import('./serializer');
		const prepared = schemaSource ? await schemaSource.load() : await prepareFromSchemaFiles(filenames);
		const { errors, ...state } = stateOfSchema(prepared);
		return { ...state, errors: errors.map(sqliteSchemaError) };
	},
	up: {
		oldVersion: '7',
		// `validate` gives `nonLatest` for an older file without a check of its shape, so the shape is checked here.
		readSnapshot: (raw) => {
			const snapshot = Number(raw.version) < 7 ? upToV7(raw) : raw;
			if (snapshot?.version !== '7') return snapshot;
			// drizzle-kit 1.0.0-beta.1 wrote format 7 files with one parent in `prevId`.
			const { prevId, ...rest } = snapshot;
			const withParents = typeof prevId === 'string' && rest.prevIds === undefined
				? { ...rest, prevIds: [prevId] }
				: snapshot;
			return snapshotValidator.parse(withParents).data ?? undefined;
		},
		convert: (files) => convertMigrations(files, sqliteFormat),
	},
};

export const tursoFormat: DeltaFormat<SQLiteDDL, JsonStatement> = { ...sqliteFormat, dialect: 'turso' };
