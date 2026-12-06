import type {
	CheckConstraint,
	Column,
	ForeignKey,
	Index,
	InterimColumn,
	PrimaryKey,
	SQLiteDDL,
	SqliteEntities,
	UniqueConstraint,
	View,
	ViewColumn,
} from '../dialects/sqlite/ddl';
import { interimToDDL } from '../dialects/sqlite/ddl';
import { ddlDiff } from '../dialects/sqlite/diff';
import {
	fromDatabase as fd,
	type IntrospectCatalog,
	introspectCatalog as ic,
	introspectRelations as ir,
	type RelationListItem,
} from '../dialects/sqlite/introspect';
// import { ddlToTypeScript as dtt } from '../dialects/sqlite/typescript';
import { mockResolver } from '../utils/mocks';

export type Interim<T> = Omit<T, 'entityType'>;

export type InterimTable = {
	name: string;
	columns: Interim<InterimColumn>[];
	indexes: Interim<Index>[];
	checks: Interim<CheckConstraint>[];
	uniques: Interim<UniqueConstraint>[];
	pks: Interim<PrimaryKey>[];
	fks: Interim<ForeignKey>[];
};

export type InterimView = {
	name: string;
	columns: Interim<Column>[];
	definition: string | null;
};

export type InterimStudioSchema = {
	tables: InterimTable[];
	views: InterimView[];
};

const fromInterims = (tables: InterimTable[], views: InterimView[]) => {
	const tbls: SqliteEntities['tables'][] = tables.map((it) => ({
		entityType: 'tables',
		name: it.name,
	}));
	const columns: InterimColumn[] = tables.map((table) => {
		return table.columns.map((it) => {
			return {
				entityType: 'columns',
				...it,
			} satisfies InterimColumn;
		});
	}).flat(1);

	const indexes: Index[] = tables.map((table) => {
		return table.indexes.filter((it) => it.origin === 'manual').map((it) => {
			return { entityType: 'indexes', ...it } satisfies Index;
		});
	}).flat(1);

	const checks: CheckConstraint[] = tables.map((table) => {
		return table.checks.map((it) => {
			return { entityType: 'checks', ...it } satisfies CheckConstraint;
		});
	}).flat(1);
	const uniques: UniqueConstraint[] = tables.map((table) => {
		return table.uniques.map((it) => {
			return { entityType: 'uniques', ...it } satisfies UniqueConstraint;
		});
	}).flat(1);
	const fks: ForeignKey[] = tables.map((table) => {
		return table.fks.map((it) => {
			return { entityType: 'fks', ...it } satisfies ForeignKey;
		});
	}).flat(1);
	const pks: PrimaryKey[] = tables.map((table) => {
		return table.pks.map((it) => {
			return { entityType: 'pks', ...it } satisfies PrimaryKey;
		});
	}).flat(1);

	const vws: View[] = views.map((it) => {
		return { entityType: 'views', isExisting: false, error: null, definition: it.definition, name: it.name };
	});
	const viewsToColumns: Record<string, ViewColumn[]> = views.reduce((acc, table) => {
		acc[table.name] = table.columns.map((it) => {
			return {
				view: table.name,
				...it,
			} satisfies ViewColumn;
		});
		return acc;
	}, {} as Record<string, ViewColumn[]>);

	return {
		tables: tbls,
		columns: columns,
		pks,
		fks,
		checks,
		uniques,
		indexes,
		views: vws,
		viewsToColumns,
	};
};

export const studioSchemaToDDL = (schema: InterimStudioSchema) => {
	const interimSchema = fromInterims(schema.tables, schema.views);
	const { ddl, errors } = interimToDDL(interimSchema);

	if (errors.length > 0) {
		throw new Error(errors.map((it) => JSON.stringify(it)).join('\n'));
	}

	return ddl;
};

export const diffSqlite = async (
	ddl1: SQLiteDDL,
	ddl2: SQLiteDDL,
	renamesArr: string[],
) => {
	const renames = new Set(renamesArr);

	const { sqlStatements, statements, groupedStatements } = await ddlDiff(
		ddl1,
		ddl2,
		mockResolver(renames),
		mockResolver(renames),
		'default',
	);

	return { sqlStatements, statements, groupedStatements };
};

export const fromDatabase = fd;

// On-demand introspection. `fromDatabase` reads the whole database at once. Instead, studio can:
// 1. call `introspectCatalog` for the list of tables and views, without their details;
// 2. call `introspectTables` with the tables and views it opens, for their columns, indexes and constraints, and the
//    foreign keys of other tables that point at them.
// After a change of the schema, call `introspectCatalog` again.

export type StudioCatalog = IntrospectCatalog;
export type RelationRef = { name: string };

export const introspectCatalog = (
	db: Parameters<typeof ic>[0],
	filter?: Parameters<typeof ic>[1],
	progressCallback?: Parameters<typeof ic>[2],
	queryCallback?: Parameters<typeof ic>[3],
) => ic(db, filter, progressCallback, queryCallback);

/**
 * Details of the given tables and views. `notFound` lists the refs that are not in the catalog: created after it was
 * fetched, or dropped by its filter; and the refs the catalog lists but the database no longer has.
 * `referencingFks` are the foreign keys of other tables in the catalog that point at the given tables, read in the
 * same query as `fks`. A foreign key between two given tables, or of a table to itself, is in `fks` only.
 * Unnamed checks are numbered across the given tables, so a table loaded alone can number them differently than
 * `fromDatabase` does.
 */
export const introspectTables = async (
	db: Parameters<typeof ir>[0],
	catalog: StudioCatalog,
	refs: RelationRef[],
	queryCallback?: Parameters<typeof ir>[4],
) => {
	const byName = new Map(catalog.relations.map((it) => [it.name, it]));
	const found: RelationListItem[] = [];
	const notFound: RelationRef[] = [];
	for (const ref of refs) {
		const relation = byName.get(ref.name);
		if (relation) found.push(relation);
		else notFound.push(ref);
	}
	const details = await ir(db, catalog, found, undefined, queryCallback, { referencingFks: true });
	// tables come from their columns and views from their ddl, so the ones that are gone are not in them
	const back = new Set([...details.tables.map((it) => it.name), ...details.views.map((it) => it.name)]);
	const gone = found.filter((it) => !back.has(it.name)).map((it) => ({ name: it.name }));
	return { ...details, notFound: [...notFound, ...gone] };
};

// export const ddlToTypeScript = (schema: InterimStudioSchema) => {
// 	const interimSchema = fromInterims(schema.tables, schema.views);
// 	const { ddl } = interimToDDL(interimSchema);
// 	return dtt(ddl, 'camel', interimSchema.viewsToColumns, 'sqlite');
// };
