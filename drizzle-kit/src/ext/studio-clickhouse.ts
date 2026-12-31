import {
	fromDatabase as fd,
	type IntrospectCatalog,
	introspectCatalog as ic,
	introspectDetails as id,
	type TableListItem,
} from '../dialects/clickhouse/introspect';

export const fromDatabase = fd;

// On-demand introspection. `fromDatabase` reads the whole database at once. Instead, studio can:
// 1. call `introspectCatalog` for the list of tables, without their columns;
// 2. call `introspectDetails` with the tables it opens, for their columns.
// After a change of the schema, call `introspectCatalog` again.

export type StudioCatalog = IntrospectCatalog;
export type RelationRef = { name: string };

export const introspectCatalog = (
	db: Parameters<typeof ic>[0],
	database?: Parameters<typeof ic>[1],
	filter?: Parameters<typeof ic>[2],
	progressCallback?: Parameters<typeof ic>[3],
	queryCallback?: Parameters<typeof ic>[4],
) => ic(db, database, filter, progressCallback, queryCallback);

/**
 * Columns of the given tables. `notFound` lists the refs that are not in the catalog: created after it was fetched,
 * or dropped by its filter; and the refs the catalog lists but the database no longer has, dropped since.
 */
export const introspectDetails = async (
	db: Parameters<typeof id>[0],
	catalog: StudioCatalog,
	refs: RelationRef[],
	queryCallback?: Parameters<typeof id>[4],
) => {
	const byName = new Map(catalog.relations.map((it) => [it.name, it]));
	const found: TableListItem[] = [];
	const notFound: RelationRef[] = [];
	for (const ref of refs) {
		const relation = byName.get(ref.name);
		if (relation) found.push(relation);
		else notFound.push({ name: ref.name });
	}

	const { columns } = await id(db, catalog, found, undefined, queryCallback);
	// every ClickHouse table has a column: one without any is gone
	const existing = new Set(columns.map((it) => it.table));
	return {
		tables: catalog.tables.filter((it) => existing.has(it.name)),
		columns,
		notFound: [...notFound, ...found.filter((it) => !existing.has(it.name)).map(({ name }) => ({ name }))],
	};
};
