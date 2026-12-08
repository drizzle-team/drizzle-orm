import { convertMigrations } from '../../migrations/convert';
import { footprintsOf } from './commutativity';
import { fromEntities, type PostgresDDL, type PostgresEntity } from './ddl';
import { ddlDiff } from './diff';
import { defaultNameForPK } from './grammar';
import type { AnyDeltaPostgresSnapshot, PostgresSnapshotV8 } from './snapshot';

// Gives the rows of a format 8 file with the primary key names that the database has. Postgres keeps the name
// <table>_pkey when a table is renamed, and drizzle-kit 0.x wrote no SQL for the key. A converted 0.x file names
// such a key after the new table, so the key takes its name from `state`. A composite key of 0.x keeps its stored
// name, because 0.x dropped it and added it under the new name.
export const withStateKeyNames = (rows: PostgresEntity[], state: PostgresDDL): PostgresEntity[] =>
	rows.map((row) => {
		if (row.entityType !== 'pks' || row.nameExplicit || row.name !== defaultNameForPK(row.table)) return row;
		const key = state.pks.one({ schema: row.schema, table: row.table });
		return key ? { ...row, name: key.name } : row;
	});

// Converts the format 8 snapshots of a migrations folder to format 9 for `up`. `files` must be in folder-name
// order. A snapshot of format 9 or later stays as it is, because a merged folder can hold such snapshots next to
// format 8 ones. `upToV10` converts the result further.
// The function is not in versions.ts, because it loads diff.ts. The programmatic API imports versions.ts at
// module load, and the API must load diff.ts only inside its functions.
export const upToV9 = async (
	files: { folder: string; snapshot: PostgresSnapshotV8 | AnyDeltaPostgresSnapshot }[],
): Promise<AnyDeltaPostgresSnapshot[]> =>
	// The snapshots of format 9 or later in `files` come back as they are.
	convertMigrations(files, {
		version: '9',
		dialect: 'postgres',
		fromEntities,
		normalizeRows: withStateKeyNames,
		diff: (from, to, resolverOf, keepGeneratedNames) =>
			ddlDiff(
				from,
				to,
				resolverOf('schemas'),
				resolverOf('enums'),
				resolverOf('sequences'),
				resolverOf('policies'),
				resolverOf('roles'),
				resolverOf('tables'),
				resolverOf('columns'),
				resolverOf('views'),
				resolverOf('uniques'),
				resolverOf('indexes'),
				resolverOf('checks'),
				resolverOf('pks'),
				resolverOf('fks'),
				'default',
				undefined,
				keepGeneratedNames,
			),
		footprintsOf,
	}) as Promise<AnyDeltaPostgresSnapshot[]>;
