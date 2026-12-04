import { type BaseSnapshot, deltaFormatValidator, type DiffSnapshot } from '../../folder/delta-format';
import { array, validator } from '../simpleValidator';
import { type CockroachEntity, createDDL } from './ddl';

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

export const validateSnapshot = deltaFormatValidator('2', 'cockroach', ddl);

export type CockroachBaseSnapshot = BaseSnapshot<CockroachEntity, '2', 'cockroach'>;
export type CockroachDiffSnapshot = DiffSnapshot<'2', 'cockroach'>;
// A merge snapshot is a diff snapshot with several parents, so it needs no shape of its own.
export type CockroachSnapshot = CockroachBaseSnapshot | CockroachDiffSnapshot;
