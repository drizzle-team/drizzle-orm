import { type BaseSnapshot, deltaFormatValidator, type DiffSnapshot } from '../../migrations/delta-format';
import { array, validator } from '../simpleValidator';
import type { MssqlEntity } from './ddl';
import { createDDL, createDDLV1 } from './ddl';

// v1
// old
const ddlV1 = createDDLV1();
export const snapshotValidatorV1 = validator({
	version: ['1'],
	dialect: ['mssql'],
	id: 'string',
	prevIds: array<string>((_) => true),
	ddl: array((it) => ddlV1.entities.validate(it)),
	renames: array<string>((_) => true),
});

const ddl = createDDL();
// The snapshots of format 2 store the full state and the rename strings of their migration. `up` reads them and
// writes format 3.
export const snapshotValidator = validator({
	version: ['2'],
	dialect: ['mssql'],
	id: 'string',
	prevIds: array<string>((_) => true),
	ddl: array((it) => ddl.entities.validate(it)),
	renames: array<string>((_) => true),
});

export type MssqlSnapshotV1 = typeof snapshotValidatorV1.shape;
export type MssqlSnapshot = typeof snapshotValidator.shape;

export const validateSnapshot = deltaFormatValidator('3', 'mssql', ddl);

export type MssqlBaseSnapshot = BaseSnapshot<MssqlEntity, '3', 'mssql'>;
export type MssqlDiffSnapshot = DiffSnapshot<'3', 'mssql'>;
// A merge snapshot is a diff snapshot with several parents, so it needs no shape of its own.
export type MssqlDeltaSnapshot = MssqlBaseSnapshot | MssqlDiffSnapshot;

// The full state that the programmatic API returns and takes. It has the id and the parents of a snapshot,
// and a migrations folder never holds it.
export type MssqlSchemaState = {
	version: '3';
	dialect: 'mssql';
	id: string;
	prevIds: string[];
	ddl: MssqlEntity[];
	// The parents of the next migration, with the newest folder name first. `reconstruct` sets them when it gets no
	// snapshot id. With several leaves, `ddl` is their combined state, and `id` is the id of the first leaf.
	leafIds?: string[];
};
