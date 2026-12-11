// `cockroachFormat` describes cockroach to the shared delta-format code: snapshot version 2, the status check,
// the diff, the schema loader and the footprints. Its `up` reads format 1 full-state snapshots and converts them
// with `convertMigrations`.

import { cockroachSchemaError, cockroachSchemaWarning } from '../../cli/views';
import { convertMigrations } from '../../migrations/convert';
import type { DeltaFormat } from '../../migrations/delta-format';
import { footprintsOf } from './commutativity';
import { type CockroachDDL, fromEntities } from './ddl';
import { snapshotValidatorV1, validateSnapshot } from './snapshot';
import type { JsonStatement } from './statements';

export const cockroachFormat: DeltaFormat<CockroachDDL, JsonStatement> = {
	dialect: 'cockroach',
	snapshotDialect: 'cockroach',
	version: '2',
	fromEntities,
	validate: validateSnapshot,
	footprintsOf,
	diff: async (from, to, resolverOf, { metadata } = {}) =>
		(await import('./diff')).ddlDiff(from, to, resolverOf, 'default', metadata),
	loadSchema: async (filenames) => {
		const { prepareFromSchemaFiles } = await import('./drizzle');
		const { stateOfSchema } = await import('./serializer');
		const { errors, warnings, ...state } = stateOfSchema(await prepareFromSchemaFiles(filenames));
		return { ...state, errors: errors.map(cockroachSchemaError), warnings: warnings.map(cockroachSchemaWarning) };
	},
	up: {
		oldVersion: '1',
		readSnapshot: (raw) => {
			if (raw.version !== '1') return raw;
			return snapshotValidatorV1.parse(raw).data ?? undefined;
		},
		convert: (files) => convertMigrations(files, cockroachFormat),
	},
};
