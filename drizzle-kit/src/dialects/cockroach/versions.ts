import { convertFolder } from '../../folder/convert';
import { footprintsOf } from './commutativity';
import { fromEntities } from './ddl';
import { ddlDiff } from './diff';
import type { CockroachSnapshot, CockroachSnapshotV1 } from './snapshot';

// Converts the snapshots of a migrations folder to format 2 for `up`. `files` must be in folder-name order.
export const upToV2 = async (
	files: { folder: string; snapshot: CockroachSnapshotV1 | CockroachSnapshot }[],
): Promise<CockroachSnapshot[]> =>
	convertFolder(files, {
		version: '2',
		dialect: 'cockroach',
		fromEntities,
		diff: (from, to, resolverOf) =>
			ddlDiff(
				from,
				to,
				resolverOf('schemas'),
				resolverOf('enums'),
				resolverOf('sequences'),
				resolverOf('policies'),
				resolverOf('tables'),
				resolverOf('columns'),
				resolverOf('views'),
				resolverOf('indexes'),
				resolverOf('checks'),
				resolverOf('pks'),
				resolverOf('fks'),
				'default',
			),
		footprintsOf,
	});
