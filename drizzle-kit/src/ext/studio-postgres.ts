import type {
	CheckConstraint,
	Column,
	Enum,
	ForeignKey,
	InterimColumn,
	InterimIndex,
	InterimSchema,
	Policy,
	PostgresDDL,
	PrimaryKey,
	Privilege,
	Role,
	Schema,
	Sequence,
	UniqueConstraint,
	View,
	ViewColumn,
} from '../dialects/postgres/ddl';
import { interimToDDL } from '../dialects/postgres/ddl';
import { ddlDiff } from '../dialects/postgres/diff';
import {
	type DuckDbIntrospectCatalog,
	type DuckDbRelationListItem,
	existingRelationIds as derl,
	fromDatabase as dfd,
	introspectCatalog as dic,
	introspectRelations as dir,
} from '../dialects/postgres/duckdb-introspect';
import {
	catalogTableIds,
	existingRelationIds as erl,
	fetchPartitions as fp,
	fetchTablesUsingEnum as ftue,
	fromDatabase as fd,
	type IntrospectCatalog,
	introspectCatalog as ic,
	introspectPoliciesOf as ipo,
	introspectPrivilegesOf as ipr,
	introspectRelations as ir,
	introspectRoles as irl,
	type TableListItem,
} from '../dialects/postgres/introspect';
import { trimChar } from '../utils';
// import { ddlToTypeScript as dtt } from '../dialects/postgres/typescript';
import { mockResolver } from '../utils/mocks';

export type Interim<T> = Omit<T, 'entityType'>;

export type InterimTable = {
	schema: string;
	name: string;
	columns: Interim<InterimColumn>[];
	indexes: Interim<InterimIndex>[];
	checks: Interim<CheckConstraint>[];
	uniques: Interim<UniqueConstraint>[];
	pks: Interim<PrimaryKey>[];
	fks: Interim<ForeignKey>[];
	isRlsEnabled: boolean;
	partitionBy: string | null;
	partitionsCount: number;
};

export type InterimView = {
	schema: string;
	name: string;
	materialized: boolean;
	columns: Interim<Column>[];
	definition: string | null;
};

export type InterimStudioSchema = {
	schemas: Schema[];
	tables: InterimTable[];
	views: InterimView[];
	enums: Enum[];
	sequences: Sequence[];
	roles: Role[];
	privileges: Privilege[];
	policies: Policy[];
};

const fromInterims = ({
	schemas,
	tables,
	enums,
	policies,
	roles,
	privileges,
	sequences,
	views,
}: InterimStudioSchema): InterimSchema => {
	const tbls: InterimSchema['tables'] = tables.map((it) => ({
		entityType: 'tables',
		name: it.name,
		schema: it.schema,
		isRlsEnabled: it.isRlsEnabled,
	}));
	const columns: InterimColumn[] = tables
		.map((table) => {
			return table.columns.map((it) => {
				return {
					entityType: 'columns',
					...it,
				} satisfies InterimColumn;
			});
		})
		.flat(1);

	const indexes: InterimIndex[] = tables
		.map((table) => {
			return table.indexes.map((it) => {
				return { entityType: 'indexes', ...it } satisfies InterimIndex;
			});
		})
		.flat(1);

	const checks: CheckConstraint[] = tables
		.map((table) => {
			return table.checks.map((it) => {
				return { entityType: 'checks', ...it } satisfies CheckConstraint;
			});
		})
		.flat(1);
	const uniques: UniqueConstraint[] = tables
		.map((table) => {
			return table.uniques.map((it) => {
				return { entityType: 'uniques', ...it } satisfies UniqueConstraint;
			});
		})
		.flat(1);
	const fks: ForeignKey[] = tables
		.map((table) => {
			return table.fks.map((it) => {
				return { entityType: 'fks', ...it } satisfies ForeignKey;
			});
		})
		.flat(1);
	const pks: PrimaryKey[] = tables
		.map((table) => {
			return table.pks.map((it) => {
				return { entityType: 'pks', ...it } satisfies PrimaryKey;
			});
		})
		.flat(1);

	const vws: View[] = views.map(({ columns: _, ...it }) => {
		return {
			entityType: 'views',
			tablespace: it.schema,
			using: null,
			with: null,
			withNoData: null,
			definition: it.definition,
			materialized: it.materialized,
			name: it.name,
			schema: it.schema,
		};
	});
	const viewColumns: ViewColumn[] = views
		.map((table) => {
			return table.columns.map((it) => {
				return {
					view: table.name,
					typeDimensions: 0, // never user in studio
					...it,
				} satisfies ViewColumn;
			});
		})
		.flat(1);

	return {
		schemas,
		tables: tbls,
		columns: columns,
		pks,
		fks,
		checks,
		uniques,
		indexes,
		views: vws,
		viewColumns,
		procedures: [],
		enums,
		sequences,
		roles,
		privileges,
		policies,
	};
};

export const studioSchemaToDDL = (schema: InterimStudioSchema) => {
	const interimSchema = fromInterims(schema);
	const { ddl, errors } = interimToDDL(interimSchema);

	if (errors.length > 0) {
		throw new Error(errors.map((it) => JSON.stringify(it)).join('\n'));
	}

	return ddl;
};

export const diffPostgresql = async (ddl1: PostgresDDL, ddl2: PostgresDDL, renamesArr: string[]) => {
	const renames = new Set(renamesArr);

	const { sqlStatements, groupedStatements, statements } = await ddlDiff(
		ddl1,
		ddl2,
		mockResolver(renames), // schemas
		mockResolver(renames), // enums
		mockResolver(renames), // sequences
		mockResolver(renames), // policies
		mockResolver(renames), // roles
		mockResolver(renames), // tables
		mockResolver(renames), // columns
		mockResolver(renames), // views
		mockResolver(renames), // uniques
		mockResolver(renames), // indexes
		mockResolver(renames), // checks
		mockResolver(renames), // pks
		mockResolver(renames), // fks
		'default',
	);

	return { sqlStatements, groupedStatements, statements };
};

export const fromDatabase = (
	db: Parameters<typeof fd>[0],
	filter?: Parameters<typeof fd>[1],
	progressCallback?: Parameters<typeof fd>[2],
	queryCallback?: Parameters<typeof fd>[3],
) => fd(db, filter, progressCallback, queryCallback, { procedures: false });

// On-demand introspection. `fromDatabase` reads the whole database at once. Instead, studio can:
// 1. call `introspectCatalog` for the list of schemas, tables, views, enums and sequences, without their details;
// 2. call `introspectTables` with the tables and views it opens, for their columns, indexes, constraints and
//    policies, and the foreign keys of other tables that point at them;
// 3. call `introspectRoles` when it shows roles, and `introspectPrivileges` for the privileges on every table.
// The catalog keeps the oids of the tables. After a change of the schema, call `introspectCatalog` again.

export type StudioCatalog = IntrospectCatalog;
export type RelationRef = { schema: string; name: string };

// JSON keeps schema and name apart, so no pair of names can collide
const refKey = (it: RelationRef) => JSON.stringify([it.schema, it.name]);

const findRelations = (catalog: StudioCatalog, refs: RelationRef[]) => {
	const byKey = new Map(catalog.relations.map((it) => [refKey(it), it]));
	const found: TableListItem[] = [];
	const notFound: RelationRef[] = [];
	for (const ref of refs) {
		const relation = byKey.get(refKey(ref));
		if (relation) found.push(relation);
		else notFound.push(ref);
	}
	return { found, notFound };
};

export const introspectCatalog = (
	db: Parameters<typeof ic>[0],
	filter?: Parameters<typeof ic>[1],
	progressCallback?: Parameters<typeof ic>[2],
	queryCallback?: Parameters<typeof ic>[3],
) => ic(db, filter, progressCallback, queryCallback);

/**
 * Details of the given tables and views, without privileges: see `introspectPrivileges`. `notFound` lists the refs that are not in the catalog:
 * created after it was fetched, dropped by its filter, or partitions (see `fetchPartitions`); and the refs the catalog
 * lists but the database no longer has: dropped since, or dropped and created again, which a fresh catalog finds.
 * `referencingFks` are the foreign keys of other tables in the catalog that point at the given tables, read in the
 * same query as `fks`. A foreign key between two given tables, or of a table to itself, is in `fks` only.
 */
export const introspectTables = async (
	db: Parameters<typeof ir>[0],
	catalog: StudioCatalog,
	refs: RelationRef[],
	queryCallback?: Parameters<typeof ir>[4],
) => {
	const { found, notFound } = findRelations(catalog, refs);
	const [details, existing] = await Promise.all([
		ir(db, catalog, found, undefined, queryCallback, { referencingFks: true }),
		erl(db, found.map((it) => it.oid), queryCallback),
	]);
	const refOf = (it: TableListItem): RelationRef => ({ schema: trimChar(it.schema, "'"), name: it.name });
	// a relation that is gone has empty details, it is left out of them
	const gone = new Set(found.filter((it) => !existing.has(String(it.oid))).map((it) => refKey(refOf(it))));
	const tableKeys = new Set(
		found.filter((it) => it.kind === 'r' || it.kind === 'p').map((it) => refKey(refOf(it))).filter((it) =>
			!gone.has(it)
		),
	);
	return {
		tables: catalog.tables.filter((it) => tableKeys.has(refKey(it))),
		...details,
		views: details.views.filter((it) => !gone.has(refKey(it))),
		viewColumns: details.viewColumns.filter((it) => !gone.has(refKey({ schema: it.schema, name: it.view }))),
		notFound: [...notFound, ...found.map(refOf).filter((it) => gone.has(refKey(it)))],
	};
};

export const introspectRoles = irl;

/**
 * The policies of every table in the catalog, in one query: what `introspectTables` gives of the tables it loads,
 * without loading them. Partitions are not in the catalog, see `fetchPartitions`.
 */
export const introspectPolicies = (
	db: Parameters<typeof ipo>[0],
	catalog: StudioCatalog,
	queryCallback?: Parameters<typeof ipo>[2],
) => ipo(db, catalogTableIds(catalog), queryCallback);

/**
 * The privileges on every table in the catalog, in one query. `introspectTables` doesn't read them.
 */
export const introspectPrivileges = (
	db: Parameters<typeof ipr>[0],
	catalog: StudioCatalog,
	queryCallback?: Parameters<typeof ipr>[2],
) => ipr(db, catalogTableIds(catalog), queryCallback);

export const fromDuckDbDatabase = dfd;

// On-demand introspection of DuckDB, as of Postgres above: `introspectDuckDbCatalog`, then `introspectDuckDbTables`
// with the tables and views studio opens. DuckDB has no enums, sequences, roles, privileges or policies to read.

export type DuckDbStudioCatalog = DuckDbIntrospectCatalog;

export const introspectDuckDbCatalog = (
	db: Parameters<typeof dic>[0],
	database: Parameters<typeof dic>[1],
	filter?: Parameters<typeof dic>[2],
	progressCallback?: Parameters<typeof dic>[3],
	queryCallback?: Parameters<typeof dic>[4],
) => dic(db, database, filter ?? (() => true), progressCallback, queryCallback);

/**
 * Details of the given tables and views. `notFound` lists the refs that are not in the catalog: created after it was
 * fetched or dropped by its filter; and the refs the catalog lists but the database no longer has: dropped since, or
 * dropped and created again, which a fresh catalog finds. `referencingFks` are the foreign keys of other tables in the
 * catalog that point at the given tables. A foreign key between two given tables, or of a table to itself, is in `fks`
 * only.
 */
export const introspectDuckDbTables = async (
	db: Parameters<typeof dir>[0],
	catalog: DuckDbStudioCatalog,
	refs: RelationRef[],
	queryCallback?: Parameters<typeof dir>[4],
) => {
	const byKey = new Map(catalog.relations.map((it) => [refKey(it), it]));
	const found: DuckDbRelationListItem[] = [];
	const notFound: RelationRef[] = [];
	for (const ref of refs) {
		const relation = byKey.get(refKey(ref));
		if (relation) found.push(relation);
		else notFound.push(ref);
	}

	const [details, existing] = await Promise.all([
		dir(db, catalog, found, undefined, queryCallback, { referencingFks: true }),
		derl(db, catalog.database, found.map((it) => it.oid), queryCallback),
	]);
	// a relation that is gone has empty details, it is left out of them
	const gone = new Set(found.filter((it) => !existing.has(it.oid)).map(refKey));
	const tableKeys = new Set(found.filter((it) => it.kind === 'table').map(refKey).filter((it) => !gone.has(it)));
	return {
		tables: catalog.tables.filter((it) => tableKeys.has(refKey(it))),
		...details,
		views: details.views.filter((it) => !gone.has(refKey(it))),
		viewColumns: details.viewColumns.filter((it) => !gone.has(refKey({ schema: it.schema, name: it.view }))),
		notFound: [
			...notFound,
			...found.filter((it) => gone.has(refKey(it))).map(({ schema, name }) => ({ schema, name })),
		],
	};
};
export const fetchPartitions = fp;

/**
 * The tables with a column of this enum, or of an array of it, by one query: those a change of its values rewrites,
 * to load for its diff rather than every table.
 */
export const fetchTablesUsingEnum = ftue;

// export const ddlToTypeScript = (schema: InterimStudioSchema) => {
// 	const interimSchema = fromInterims(schema);
// 	const { ddl } = interimToDDL(interimSchema);
// 	return dtt(ddl, interimSchema.viewColumns, 'camel');
// };
