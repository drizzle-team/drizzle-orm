import type {
	CheckConstraint,
	Column,
	ForeignKey,
	Index,
	InterimColumn,
	InterimSchema,
	MysqlDDL,
	MysqlEntities,
	PrimaryKey,
	View,
	ViewColumn,
} from '../dialects/mysql/ddl';
import { interimToDDL } from '../dialects/mysql/ddl';
import { ddlDiff } from '../dialects/mysql/diff';
import {
	type BatchSizes,
	fromDatabase as fd,
	type IntrospectCatalog,
	introspectCatalog as ic,
	introspectRelations as ir,
	type RelationListItem,
} from '../dialects/mysql/introspect';
// import { ddlToTypeScript as dtt } from '../dialects/mysql/typescript';
import { mockResolver } from '../utils/mocks';

export type Interim<T> = Omit<T, 'entityType'>;

export type InterimTable = {
	name: string;
	columns: Interim<InterimColumn>[];
	indexes: Interim<Index>[];
	checks: Interim<CheckConstraint>[];
	pks: Interim<PrimaryKey>[];
	fks: Interim<ForeignKey>[];
};

export type InterimView = {
	name: string;
	columns: Interim<Column>[];
	definition: string;
	algorithm: 'undefined' | 'merge' | 'temptable';
	sqlSecurity: 'definer' | 'invoker';
	withCheckOption: 'local' | 'cascaded' | null;
};

export type InterimStudioSchema = {
	tables: InterimTable[];
	views: InterimView[];
};

const fromInterims = ({
	tables,
	views,
}: InterimStudioSchema): InterimSchema => {
	const tbls: MysqlEntities['tables'][] = tables.map((it) => ({
		entityType: 'tables',
		name: it.name,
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

	const indexes: Index[] = tables
		.map((table) => {
			return table.indexes.map((it) => {
				return { entityType: 'indexes', ...it } satisfies Index;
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
			algorithm: it.algorithm,
			definition: it.definition,
			name: it.name,
			sqlSecurity: it.sqlSecurity,
			withCheckOption: it.withCheckOption,
		};
	});
	const viewColumns: ViewColumn[] = views
		.map((table) => {
			return table.columns.map((it) => {
				return {
					view: table.name,
					...it,
				} satisfies ViewColumn;
			});
		})
		.flat(1);

	return {
		tables: tbls,
		columns: columns,
		pks,
		fks,
		checks,
		indexes,
		views: vws,
		viewColumns,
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

export const diffMySql = async (ddl1: MysqlDDL, ddl2: MysqlDDL, renamesArr: string[]) => {
	const renames = new Set(renamesArr);

	const { sqlStatements, groupedStatements, statements } = await ddlDiff(
		ddl1,
		ddl2,
		mockResolver(renames),
		mockResolver(renames),
		mockResolver(renames),
		'default',
	);

	return { sqlStatements, groupedStatements, statements };
};

export const fromDatabase = fd;

// On-demand introspection. `fromDatabase` reads the whole schema at once. Instead, studio can:
// 1. call `introspectCatalog` for the list of tables and views, without their details;
// 2. call `introspectTables` with the tables and views it opens, for their columns, indexes and constraints, and the
//    foreign keys of other tables that point at them.
// After a change of the schema, call `introspectCatalog` again.

export type StudioCatalog = IntrospectCatalog;
export type RelationRef = { name: string };

export const introspectCatalog = (
	db: Parameters<typeof ic>[0],
	schema: Parameters<typeof ic>[1],
	filter?: Parameters<typeof ic>[2],
	progressCallback?: Parameters<typeof ic>[3],
	queryCallback?: Parameters<typeof ic>[4],
	batchSizes?: BatchSizes,
) => ic(db, schema, filter, progressCallback, queryCallback, batchSizes);

/**
 * Details of the given tables and views. `notFound` lists the refs that are not in the catalog: created after it was
 * fetched, or dropped by its filter; and the refs the catalog lists but the database no longer has.
 * `referencingFks` are the foreign keys of other tables in the catalog that point at the given tables, read in the
 * same query as `fks`. A foreign key between two given tables, or of a table to itself, is in `fks` only.
 */
export const introspectTables = async (
	db: Parameters<typeof ir>[0],
	catalog: StudioCatalog,
	refs: RelationRef[],
	queryCallback?: Parameters<typeof ir>[4],
	batchSizes?: BatchSizes,
) => {
	const byName = new Map(catalog.relations.map((it) => [it.name, it]));
	const found: RelationListItem[] = [];
	const notFound: RelationRef[] = [];
	for (const ref of refs) {
		const relation = byName.get(ref.name);
		if (relation) found.push(relation);
		else notFound.push(ref);
	}
	const details = await ir(db, catalog, found, undefined, queryCallback, { referencingFks: true, batchSizes });
	// a table has a column and a view has its row in VIEWS, even a broken one: the ones without came back empty
	// because they are gone
	const tablesBack = new Set(details.columns.map((it) => it.table));
	const viewsBack = new Set(details.views.map((it) => it.name));
	const gone = found.filter((it) => !(it.kind === 'table' ? tablesBack : viewsBack).has(it.name));
	const goneNames = new Set(gone.map((it) => it.name));
	const tableNames = new Set(found.filter((it) => it.kind === 'table' && !goneNames.has(it.name)).map((it) => it.name));
	return {
		tables: catalog.tables.filter((it) => tableNames.has(it.name)),
		...details,
		notFound: [...notFound, ...gone.map((it) => ({ name: it.name }))],
	};
};

// export const ddlToTypeScript = (schema: InterimStudioSchema) => {
// 	const interimSchema = fromInterims(schema);
// 	const { ddl } = interimToDDL(interimSchema);
// 	return dtt(ddl, interimSchema.viewColumns, 'camel', 'mysql');
// };
