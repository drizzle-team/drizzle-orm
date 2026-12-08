import { randomUUID } from 'crypto';
import type { TypeOf } from 'zod';
import { any, array as zodArray, boolean, enum as enumType, literal, number, object, record, string } from 'zod';
import type { Footprint } from '../../commutativity/engine';
import { normalizeDDL } from '../ddl-canonical';
import { type Delta, parseEntityKey } from '../dialect';
import { array, validator } from '../simpleValidator';
import type { PostgresDDL, PostgresEntity } from './ddl';
import { createDDL } from './ddl';
import { latestVersion } from './versions';

const indexV2 = object({
	name: string(),
	columns: record(
		string(),
		object({
			name: string(),
		}),
	),
	isUnique: boolean(),
}).strict();

const columnV2 = object({
	name: string(),
	type: string(),
	primaryKey: boolean(),
	notNull: boolean(),
	default: any().optional(),
	references: string().optional(),
}).strict();

const tableV2 = object({
	name: string(),
	columns: record(string(), columnV2),
	indexes: record(string(), indexV2),
}).strict();

const enumSchemaV1 = object({
	name: string(),
	values: record(string(), string()),
}).strict();

const enumSchema = object({
	name: string(),
	schema: string(),
	values: string().array(),
}).strict();

export const pgSchemaV2 = object({
	version: literal('2'),
	tables: record(string(), tableV2),
	enums: record(string(), enumSchemaV1),
}).strict();

// ------- V1 --------
const references = object({
	foreignKeyName: string(),
	table: string(),
	column: string(),
	onDelete: string().optional(),
	onUpdate: string().optional(),
}).strict();

const columnV1 = object({
	name: string(),
	type: string(),
	primaryKey: boolean(),
	notNull: boolean(),
	default: any().optional(),
	references: references.optional(),
}).strict();

const tableV1 = object({
	name: string(),
	columns: record(string(), columnV1),
	indexes: record(string(), indexV2),
}).strict();

export const pgSchemaV1 = object({
	version: literal('1'),
	tables: record(string(), tableV1),
	enums: record(string(), enumSchemaV1),
}).strict();

const indexColumn = object({
	expression: string(),
	isExpression: boolean(),
	asc: boolean(),
	nulls: string().optional(),
	opclass: string().optional(),
});

export type IndexColumnType = TypeOf<typeof indexColumn>;

const index = object({
	name: string(),
	columns: indexColumn.array(),
	isUnique: boolean(),
	with: record(string(), any()).optional(),
	method: string().default('btree'),
	where: string().optional(),
	concurrently: boolean().default(false),
}).strict();

const indexV4 = object({
	name: string(),
	columns: string().array(),
	isUnique: boolean(),
	with: record(string(), string()).optional(),
	method: string().default('btree'),
	where: string().optional(),
	concurrently: boolean().default(false),
}).strict();

const indexV5 = object({
	name: string(),
	columns: string().array(),
	isUnique: boolean(),
	with: record(string(), string()).optional(),
	method: string().default('btree'),
	where: string().optional(),
	concurrently: boolean().default(false),
}).strict();

const indexV6 = object({
	name: string(),
	columns: string().array(),
	isUnique: boolean(),
	with: record(string(), string()).optional(),
	method: string().default('btree'),
	where: string().optional(),
	concurrently: boolean().default(false),
}).strict();

const fk = object({
	name: string(),
	tableFrom: string(),
	columnsFrom: string().array(),
	tableTo: string(),
	schemaTo: string().optional(),
	columnsTo: string().array(),
	onUpdate: string().optional(),
	onDelete: string().optional(),
}).strict();

export const sequenceSchema = object({
	name: string(),
	increment: string().optional(),
	minValue: string().optional(),
	maxValue: string().optional(),
	startWith: string().optional(),
	cache: string().optional(),
	cycle: boolean().optional(),
	schema: string(),
}).strict();

export const identitySchema = sequenceSchema.omit({ schema: true }).merge(
	object({ type: enumType(['always', 'byDefault']) }),
);

export const roleSchema = object({
	name: string(),
	createDb: boolean().optional(),
	createRole: boolean().optional(),
	inherit: boolean().optional(),
}).strict();

export const sequenceSquashed = object({
	name: string(),
	schema: string(),
	values: string(),
}).strict();

const columnV7 = object({
	name: string(),
	type: string(),
	typeSchema: string().optional(),
	primaryKey: boolean(),
	notNull: boolean(),
	default: any().optional(),
	isUnique: any().optional(),
	uniqueName: string().optional(),
	nullsNotDistinct: boolean().optional(),
}).strict();

const column = object({
	name: string(),
	type: string(),
	typeSchema: string().optional(),
	primaryKey: boolean(),
	notNull: boolean(),
	default: any().optional(),
	generated: object({
		type: literal('stored'),
		as: string(),
	}).optional(),
	identity: identitySchema.optional(),
}).strict();

const checkConstraint = object({
	name: string(),
	value: string(),
}).strict();

const columnSquashed = object({
	name: string(),
	type: string(),
	typeSchema: string().optional(),
	primaryKey: boolean(),
	notNull: boolean(),
	default: any().optional(),
	isUnique: any().optional(),
	uniqueName: string().optional(),
	nullsNotDistinct: boolean().optional(),
	generated: object({
		type: literal('stored'),
		as: string(),
	}).optional(),
	identity: string().optional(),
}).strict();

const tableV3 = object({
	name: string(),
	columns: record(string(), column),
	indexes: record(string(), index),
	foreignKeys: record(string(), fk),
}).strict();

const compositePK = object({
	name: string(),
	columns: string().array(),
}).strict();

const uniqueConstraint = object({
	name: string(),
	columns: string().array(),
	nullsNotDistinct: boolean(),
}).strict();

export const policy = object({
	name: string(),
	as: enumType(['PERMISSIVE', 'RESTRICTIVE']).optional(),
	for: enumType(['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE']).optional(),
	to: string().array().optional(),
	using: string().optional(),
	withCheck: string().optional(),
	on: string().optional(),
	schema: string().optional(),
}).strict();

export const policySquashed = object({
	name: string(),
	values: string(),
}).strict();

const viewWithOption = object({
	checkOption: enumType(['local', 'cascaded']).optional(),
	securityBarrier: boolean().optional(),
	securityInvoker: boolean().optional(),
}).strict();

const matViewWithOption = object({
	fillfactor: number().optional(),
	toastTupleTarget: number().optional(),
	parallelWorkers: number().optional(),
	autovacuumEnabled: boolean().optional(),
	vacuumIndexCleanup: enumType(['auto', 'off', 'on']).optional(),
	vacuumTruncate: boolean().optional(),
	autovacuumVacuumThreshold: number().optional(),
	autovacuumVacuumScaleFactor: number().optional(),
	autovacuumVacuumCostDelay: number().optional(),
	autovacuumVacuumCostLimit: number().optional(),
	autovacuumFreezeMinAge: number().optional(),
	autovacuumFreezeMaxAge: number().optional(),
	autovacuumFreezeTableAge: number().optional(),
	autovacuumMultixactFreezeMinAge: number().optional(),
	autovacuumMultixactFreezeMaxAge: number().optional(),
	autovacuumMultixactFreezeTableAge: number().optional(),
	logAutovacuumMinDuration: number().optional(),
	userCatalogTable: boolean().optional(),
}).strict();

export const mergedViewWithOption = viewWithOption.merge(matViewWithOption).strict();

export const view = object({
	name: string(),
	schema: string(),
	columns: record(string(), column),
	definition: string().optional(),
	materialized: boolean(),
	with: mergedViewWithOption.optional(),
	isExisting: boolean(),
	withNoData: boolean().optional(),
	using: string().optional(),
	tablespace: string().optional(),
}).strict();

const tableV4 = object({
	name: string(),
	schema: string(),
	columns: record(string(), column),
	indexes: record(string(), indexV4),
	foreignKeys: record(string(), fk),
}).strict();

const tableV5 = object({
	name: string(),
	schema: string(),
	columns: record(string(), column),
	indexes: record(string(), indexV5),
	foreignKeys: record(string(), fk),
	compositePrimaryKeys: record(string(), compositePK),
	uniqueConstraints: record(string(), uniqueConstraint).default({}),
}).strict();

const tableV6 = object({
	name: string(),
	schema: string(),
	columns: record(string(), column),
	indexes: record(string(), indexV6),
	foreignKeys: record(string(), fk),
	compositePrimaryKeys: record(string(), compositePK),
	uniqueConstraints: record(string(), uniqueConstraint).default({}),
}).strict();

const tableV7 = object({
	name: string(),
	schema: string(),
	columns: record(string(), columnV7),
	indexes: record(string(), index),
	foreignKeys: record(string(), fk),
	compositePrimaryKeys: record(string(), compositePK),
	uniqueConstraints: record(string(), uniqueConstraint).default({}),
}).strict();

const table = object({
	name: string(),
	schema: string(),
	columns: record(string(), column),
	indexes: record(string(), index),
	foreignKeys: record(string(), fk),
	compositePrimaryKeys: record(string(), compositePK),
	uniqueConstraints: record(string(), uniqueConstraint).default({}),
	policies: record(string(), policy).default({}),
	checkConstraints: record(string(), checkConstraint).default({}),
	isRLSEnabled: boolean().default(false).optional(),
}).strict();

const schemaHash = object({
	id: string(),
	prevIds: zodArray(string()),
});

const schemaHashV7 = object({
	id: string(),
	prevId: string(),
});

export const kitInternals = object({
	tables: record(
		string(),
		object({
			columns: record(
				string(),
				object({
					isArray: boolean().optional(),
					dimensions: number().optional(),
					rawType: string().optional(),
					isDefaultAnExpression: boolean().optional(),
				}).optional(),
			),
		}).optional(),
	),
}).optional();

export const pgSchemaInternalV3 = object({
	version: literal('3'),
	dialect: literal('pg'),
	tables: record(string(), tableV3),
	enums: record(string(), enumSchemaV1),
}).strict();

export const pgSchemaInternalV4 = object({
	version: literal('4'),
	dialect: literal('pg'),
	tables: record(string(), tableV4),
	enums: record(string(), enumSchemaV1),
	schemas: record(string(), string()),
}).strict();

// "table" -> "schema.table" for schema proper support
export const pgSchemaInternalV5 = object({
	version: literal('5'),
	dialect: literal('pg'),
	tables: record(string(), tableV5),
	enums: record(string(), enumSchemaV1),
	schemas: record(string(), string()),
	_meta: object({
		schemas: record(string(), string()),
		tables: record(string(), string()),
		columns: record(string(), string()),
	}),
	internal: kitInternals,
}).strict();

export const pgSchemaInternalV6 = object({
	version: literal('6'),
	dialect: literal('postgresql'),
	tables: record(string(), tableV6),
	enums: record(string(), enumSchema),
	schemas: record(string(), string()),
	_meta: object({
		schemas: record(string(), string()),
		tables: record(string(), string()),
		columns: record(string(), string()),
	}),
	internal: kitInternals,
}).strict();

export const pgSchemaExternal = object({
	version: literal('5'),
	dialect: literal('pg'),
	tables: zodArray(table),
	enums: zodArray(enumSchemaV1),
	schemas: zodArray(object({ name: string() })),
	_meta: object({
		schemas: record(string(), string()),
		tables: record(string(), string()),
		columns: record(string(), string()),
	}),
}).strict();

export const pgSchemaInternalV7 = object({
	version: literal('7'),
	dialect: literal('postgresql'),
	tables: record(string(), tableV7),
	enums: record(string(), enumSchema),
	schemas: record(string(), string()),
	sequences: record(string(), sequenceSchema),
	_meta: object({
		schemas: record(string(), string()),
		tables: record(string(), string()),
		columns: record(string(), string()),
	}),
	internal: kitInternals,
}).strict();

export const pgSchemaInternal = object({
	version: literal('7'),
	dialect: literal('postgresql'),
	tables: record(string(), table),
	enums: record(string(), enumSchema),
	schemas: record(string(), string()),
	views: record(string(), view).default({}),
	sequences: record(string(), sequenceSchema).default({}),
	roles: record(string(), roleSchema).default({}),
	policies: record(string(), policy).default({}),
	_meta: object({
		schemas: record(string(), string()),
		tables: record(string(), string()),
		columns: record(string(), string()),
	}),
	internal: kitInternals,
}).strict();

const tableSquashed = object({
	name: string(),
	schema: string(),
	columns: record(string(), columnSquashed),
	indexes: record(string(), string()),
	foreignKeys: record(string(), string()),
	compositePrimaryKeys: record(string(), string()),
	uniqueConstraints: record(string(), string()),
	policies: record(string(), string()),
	checkConstraints: record(string(), string()),
	isRLSEnabled: boolean().default(false),
}).strict();

const tableSquashedV4 = object({
	name: string(),
	schema: string(),
	columns: record(string(), column),
	indexes: record(string(), string()),
	foreignKeys: record(string(), string()),
}).strict();

export const pgSchemaSquashedV4 = object({
	version: literal('4'),
	dialect: literal('pg'),
	tables: record(string(), tableSquashedV4),
	enums: record(string(), enumSchemaV1),
	schemas: record(string(), string()),
}).strict();

export const pgSchemaSquashedV6 = object({
	version: literal('6'),
	dialect: literal('postgresql'),
	tables: record(string(), tableSquashed),
	enums: record(string(), enumSchema),
	schemas: record(string(), string()),
}).strict();

export const pgSchemaSquashed = object({
	version: literal('7'),
	dialect: literal('postgresql'),
	tables: record(string(), tableSquashed),
	enums: record(string(), enumSchema),
	schemas: record(string(), string()),
	views: record(string(), view),
	sequences: record(string(), sequenceSquashed),
	roles: record(string(), roleSchema).default({}),
	policies: record(string(), policySquashed).default({}),
}).strict();

export const pgSchemaV3 = pgSchemaInternalV3.merge(schemaHash);
export const pgSchemaV4 = pgSchemaInternalV4.merge(schemaHash);
export const pgSchemaV5 = pgSchemaInternalV5.merge(schemaHash);
export const pgSchemaV6 = pgSchemaInternalV6.merge(schemaHash);
export const pgSchemaV7 = pgSchemaInternal.merge(schemaHashV7);
export const pgSchema = pgSchemaInternal.merge(schemaHash);

export type PgSchemaV1 = TypeOf<typeof pgSchemaV1>;
export type PgSchemaV2 = TypeOf<typeof pgSchemaV2>;
export type PgSchemaV3 = TypeOf<typeof pgSchemaV3>;
export type PgSchemaV4 = TypeOf<typeof pgSchemaV4>;
export type PgSchemaV5 = TypeOf<typeof pgSchemaV5>;
export type PgSchemaV6 = TypeOf<typeof pgSchemaV6>;
export type PgSchemaV7 = TypeOf<typeof pgSchemaV7>;
export type PgSchema = TypeOf<typeof pgSchema>;

export type Index = TypeOf<typeof index>;
export type TableV5 = TypeOf<typeof tableV5>;
export type Column = TypeOf<typeof column>;

export type PostgresSnapshotV8 = {
	version: '8';
	dialect: 'postgres';
	id: string;
	prevIds: string[];
	ddl: PostgresEntity[];
	renames: string[];
};

const ddl = createDDL();
const definitions = ddl._.defs;

const isDelta = (it: any): it is Delta => {
	if (it?.op === 'create') return Object.hasOwn(definitions, it.row?.entityType) && ddl.entities.validate(it.row);
	if (!['drop', 'alter', 'rename'].includes(it?.op)) return false;
	if (typeof it.key !== 'string' || !it.key.includes('\0')) return false;
	const [type] = parseEntityKey(it.key);
	if (!Object.hasOwn(definitions, type)) return false;
	if (it.op === 'drop') return true;
	return typeof it.set === 'object' && it.set !== null
		&& Object.keys(it.set).every((field) => Object.hasOwn(definitions[type], field));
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

const baseValidator = validator({
	type: ['base'],
	version: [latestVersion],
	dialect: ['postgres'],
	id: 'string',
	prevIds: array((it) => typeof it === 'string'),
	ddl: array((it) => {
		const res = ddl.entities.validate(it);
		if (!res) {
			console.error(JSON.stringify(it));
		}
		return res;
	}),
	footprints,
});

const diffValidator = validator({
	type: ['diff'],
	version: [latestVersion],
	dialect: ['postgres'],
	id: 'string',
	prevIds: array((it) => typeof it === 'string'),
	deltas: array(isDelta),
	footprints,
});

export type PostgresBaseSnapshot = typeof baseValidator.shape;
export type PostgresDiffSnapshot = typeof diffValidator.shape;
export type PostgresSnapshot = PostgresBaseSnapshot | PostgresDiffSnapshot;

// Format 9 has the shape of the latest format, and the rows of indexes also have `concurrently`. drizzle-orm
// has no `.concurrently()` on indexes anymore, so format 10 dropped the field.
export type PostgresSnapshotV9 =
	| (Omit<PostgresBaseSnapshot, 'version'> & { version: '9' })
	| (Omit<PostgresDiffSnapshot, 'version'> & { version: '9' });

export type PostgresBaseSnapshotV9 = Omit<PostgresBaseSnapshot, 'version'> & { version: '9' };

// A snapshot of format 9 or later, which is a base or a diff snapshot. A new format adds its older format here.
export type AnyDeltaPostgresSnapshot = PostgresSnapshotV9 | PostgresSnapshot;
export type AnyPostgresDiffSnapshot = Extract<AnyDeltaPostgresSnapshot, { type: 'diff' }>;

// The full state that the programmatic API returns and takes. It has the id and the parents of a snapshot,
// and a migrations folder never holds it.
export type PostgresSchemaState = {
	version: typeof latestVersion;
	dialect: 'postgres';
	id: string;
	prevIds: string[];
	ddl: PostgresEntity[];
	// The parents of the next migration, with the newest folder name first. `reconstruct` sets them when it gets no
	// snapshot id. With several leaves, `ddl` is their combined state, and `id` is the id of the first leaf.
	leafIds?: string[];
};

export const snapshotValidator = {
	parse: (it: unknown) =>
		(it as { type?: unknown } | null)?.type === 'diff' ? diffValidator.parse(it) : baseValidator.parse(it),
};

const entityName = (json: string) => {
	const row = JSON.parse(json);
	return `${row.entityType} ${[row.schema, row.table, row.name].filter(Boolean).join('.')}`;
};

// Gives the name of the first entity that differs between two states, or undefined when they are equal. `up`
// uses it to check each converted snapshot against its format 8 state.
export const stateDifference = (expected: PostgresDDL, reconstructed: PostgresDDL): string | undefined => {
	const [a, b] = [normalizeDDL(expected.entities.list()), normalizeDDL(reconstructed.entities.list())];
	const [inA, inB] = [new Set(a), new Set(b)];
	const differing = a.find((it) => !inB.has(it)) ?? b.find((it) => !inA.has(it));
	return differing === undefined ? undefined : entityName(differing);
};

export const toJsonBaseSnapshot = (
	ddl: PostgresDDL,
	prevIds: string[],
	footprints: Footprint[],
): PostgresBaseSnapshot => {
	return {
		type: 'base',
		version: latestVersion,
		dialect: 'postgres',
		id: randomUUID(),
		prevIds,
		footprints,
		ddl: ddl.entities.list(),
	};
};
