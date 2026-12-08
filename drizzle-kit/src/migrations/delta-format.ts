// The snapshot types of the delta format and `DeltaFormat`, the object that describes a dialect to the shared
// generate, check and up code. The file also holds the footprint check, `deltaFormatValidator`, which gives the
// status of a snapshot, the snapshot builders `baseSnapshot` and `diffSnapshot`, and `stateDifference`.

import type { Footprint } from '../commutativity/engine';
import { normalizeDDL } from '../dialects/ddl-canonical';
import { type DDL, type Def, type Delta, parseEntityKey, type Row } from '../dialects/dialect';
import type { ConcurrentlyResolver } from '../dialects/postgres/diff';
import type { SchemaSource } from '../dialects/postgres/drizzle';
import { array, validator } from '../dialects/simpleValidator';
import type { SchemaMetadata } from '../dialects/utils';
import type { Dialect } from '../utils/schemaValidator';
import type { ValidationResult } from '../utils/utils-node';
import type { OldSnapshot, RenameResolverOf } from './convert';
import type { State } from './history';
import type { MigrationSnapshot } from './reconstruct';

// The shape of a snapshot of the delta format. `version` and `dialect` are literal types of a dialect, and the
// entity rows come from its DDL.
export type BaseSnapshot<TRow, TVersion extends string, TDialect extends string> = {
	type: 'base';
	version: TVersion;
	dialect: TDialect;
	id: string;
	prevIds: string[];
	footprints: Footprint[];
	ddl: TRow[];
};

export type DiffSnapshot<TVersion extends string, TDialect extends string> = {
	type: 'diff';
	version: TVersion;
	dialect: TDialect;
	id: string;
	prevIds: string[];
	footprints: Footprint[];
	deltas: Delta[];
};

export type DeltaSnapshot<TRow, TVersion extends string, TDialect extends string> =
	| BaseSnapshot<TRow, TVersion, TDialect>
	| DiffSnapshot<TVersion, TDialect>;

type Grouped<TStatement> = { jsonStatement: TStatement; sqlStatements: string[] }[];

// Everything that the shared commands need from a dialect with the delta format. The registry maps each dialect
// to its description, and generate, check, up and the history rules take it. The schema loader and the diff
// import their modules inside the function, because the CLI loads the registry before it checks that
// drizzle-orm is installed. The defaults erase the types of a dialect, for the registry and the history rules.
export type DeltaFormat<TState extends State = any, TStatement = any> = {
	dialect: Dialect;
	// The `dialect` and the `version` fields of a snapshot.
	snapshotDialect: 'postgres';
	version: string;
	fromEntities: (entities: Row[]) => TState;
	validate: (snapshot: object) => ValidationResult;
	footprintsOf: (grouped: Grouped<TStatement>) => Footprint[];
	// Runs the diff of the dialect. `keepGeneratedNames` and `concurrentlyResolver` are the options of the same name
	// of a diff that has them. `noTransaction` is true when the statements can't run inside a transaction.
	diff: (
		from: TState,
		to: TState,
		resolverOf: RenameResolverOf,
		options?: { metadata?: SchemaMetadata; keepGeneratedNames?: boolean; concurrentlyResolver?: ConcurrentlyResolver },
	) => Promise<{
		sqlStatements: string[];
		groupedStatements: Grouped<TStatement>;
		statements: TStatement[];
		deltas: Delta[];
		noTransaction?: boolean;
	}>;
	// Converts the schema files to a state, with the errors and the warnings as text. A dialect that reads
	// `schemaSource` loads it in place of the files. `ddl` is null when `stage` failed.
	loadSchema: (filenames: string[], schemaSource?: SchemaSource) => Promise<
		{ stage: string; ddl: TState | null; metadata: SchemaMetadata; errors: string[]; warnings: string[] }
	>;
	// The conversion of the last format that stores the full state in `ddl`.
	up: {
		oldVersion: string;
		// Reads a snapshot that the status check did not reject. It gives undefined for a file that does not have
		// the shape of its format, because the status check reads only the version of an older file.
		readSnapshot: (raw: any) => OldSnapshot<Row> | undefined;
		convert: (files: { folder: string; snapshot: OldSnapshot<Row> }[]) => Promise<MigrationSnapshot[]>;
		// Gives the rows of an old snapshot with the generated names that `state` holds, when the two can differ.
		normalizeRows?: (rows: Row[], state: TState) => Row[];
		// Gives the reason and the fix for an error of `convert` that only this dialect throws.
		describeError?: (e: unknown) => { reason: string; fix: string } | undefined;
	};
};

const isStringList = (it: unknown): it is string[] =>
	Array.isArray(it) && it.every((value) => typeof value === 'string');

const footprintFields = new Set(['statementType', 'statementTarget', 'writes', 'reads', 'sharedWrites', 'sqlHash']);

export const isFootprint = (it: any): it is Footprint =>
	typeof it === 'object' && it !== null && !Array.isArray(it)
	&& Object.keys(it).every((field) => footprintFields.has(field))
	&& typeof it.statementType === 'string'
	&& isStringList(it.statementTarget) && it.statementTarget.length >= 2
	&& isStringList(it.writes)
	&& (it.reads === undefined || isStringList(it.reads))
	&& (it.sharedWrites === undefined || isStringList(it.sharedWrites))
	&& (it.sqlHash === undefined || typeof it.sqlHash === 'string');

// Checks the `footprints` field of both snapshot types: one footprint for each statement of the migration.
const footprints = array(isFootprint);

// Builds the status check of the delta-format snapshots of a dialect. A file of another `version` is older or
// unsupported, and a row and a delta must match the entity definitions of `ddl`.
export const deltaFormatValidator = <TRow extends Row>(
	version: string,
	dialect: string,
	ddl: { _: { defs: Record<string, Def> }; entities: { validate: (row: unknown) => row is TRow } },
): (snapshot: object) => ValidationResult => {
	const definitions = ddl._.defs;
	const isEntity = (row: unknown): row is TRow => ddl.entities.validate(row);
	const isDelta = (it: any): it is Delta => {
		if (it?.op === 'create') return Object.hasOwn(definitions, it.row?.entityType) && isEntity(it.row);
		if (!['drop', 'alter', 'rename'].includes(it?.op)) return false;
		if (typeof it.key !== 'string' || !it.key.includes('\0')) return false;
		const [type] = parseEntityKey(it.key);
		if (!Object.hasOwn(definitions, type)) return false;
		if (it.op === 'drop') return true;
		return typeof it.set === 'object' && it.set !== null
			&& Object.keys(it.set).every((field) => Object.hasOwn(definitions[type], field));
	};
	const header = {
		version: [version],
		dialect: [dialect],
		id: 'string' as const,
		prevIds: array((it) => typeof it === 'string'),
	};
	const baseValidator = validator({ type: ['base'], ...header, ddl: array(isEntity), footprints });
	const diffValidator = validator({ type: ['diff'], ...header, deltas: array(isDelta), footprints });

	return (snapshot) => {
		const current = 'version' in snapshot ? Number(snapshot.version) : undefined;
		if (!current || current > Number(version)) return { status: 'unsupported' };
		if (current < Number(version)) return { status: 'nonLatest' };
		const { parse } = 'type' in snapshot && snapshot.type === 'diff' ? diffValidator : baseValidator;
		const { errors } = parse(snapshot);
		return errors ? { status: 'malformed', errors } : { status: 'valid' };
	};
};

type SnapshotFormat<TVersion extends string, TDialect extends string> = {
	version: TVersion;
	snapshotDialect: TDialect;
};

// The key order of the builders is the order of the fields in a stored snapshot.json.
export const baseSnapshot = <TRow, TVersion extends string, TDialect extends string>(
	{ version, snapshotDialect: dialect }: SnapshotFormat<TVersion, TDialect>,
	id: string,
	prevIds: string[],
	footprints: Footprint[],
	ddl: TRow[],
): BaseSnapshot<TRow, TVersion, TDialect> => ({ type: 'base', version, dialect, id, prevIds, footprints, ddl });

export const diffSnapshot = <TVersion extends string, TDialect extends string>(
	{ version, snapshotDialect: dialect }: SnapshotFormat<TVersion, TDialect>,
	id: string,
	prevIds: string[],
	footprints: Footprint[],
	deltas: Delta[],
): DiffSnapshot<TVersion, TDialect> => ({ type: 'diff', version, dialect, id, prevIds, footprints, deltas });

const entityName = (json: string) => {
	const row = JSON.parse(json);
	return `${row.entityType} ${[row.schema, row.table, row.name].filter(Boolean).join('.')}`;
};

// Gives the name of the first entity that differs between two states, or undefined when they are equal. `up`
// uses it to check each converted snapshot against the state that its old snapshot held.
export const stateDifference = (
	expected: Pick<DDL, 'entities'>,
	reconstructed: Pick<DDL, 'entities'>,
): string | undefined => {
	const [a, b] = [normalizeDDL(expected.entities.list()), normalizeDDL(reconstructed.entities.list())];
	const [inA, inB] = [new Set(a), new Set(b)];
	const differing = a.find((it) => !inB.has(it)) ?? b.find((it) => !inA.has(it));
	return differing === undefined ? undefined : entityName(differing);
};
