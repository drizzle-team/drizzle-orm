import { randomUUID } from 'crypto';
import type { Footprint } from '../../commutativity/engine';
import { deltaFormatValidators } from '../../folder/delta-format';
import { array, validator } from '../simpleValidator';
import type { CockroachDDL } from './ddl';
import { createDDL } from './ddl';

const ddl = createDDL();

// The snapshots of format 1 store the full state and the rename strings of their migration. `up` reads them
// and writes format 2.
export const snapshotValidatorV1 = validator({
	version: ['1'],
	dialect: ['cockroach'],
	id: 'string',
	prevIds: array<string>((_) => true),
	ddl: array((it) => ddl.entities.validate(it)),
	renames: array<string>((_) => true),
});

export type CockroachSnapshotV1 = typeof snapshotValidatorV1.shape;

const { baseValidator, diffValidator, snapshotValidator } = deltaFormatValidators('2', 'cockroach', ddl);

export { snapshotValidator };

export type CockroachBaseSnapshot = typeof baseValidator.shape;
export type CockroachDiffSnapshot = typeof diffValidator.shape;
// A merge snapshot is a diff snapshot with several parents, so it needs no shape of its own.
export type CockroachSnapshot = CockroachBaseSnapshot | CockroachDiffSnapshot;

export const toJsonSnapshot = (
	ddl: CockroachDDL,
	prevIds: string[],
	footprints: Footprint[],
): CockroachBaseSnapshot => {
	return {
		type: 'base',
		version: '2',
		dialect: 'cockroach',
		id: randomUUID(),
		prevIds,
		footprints,
		ddl: ddl.entities.list(),
	};
};
