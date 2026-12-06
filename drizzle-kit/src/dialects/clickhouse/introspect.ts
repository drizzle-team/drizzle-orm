import type { IntrospectStage, IntrospectStatus } from '../../cli/views';
import type { DB } from '../../utils';
import type { EntityFilter } from '../pull-utils';
import type { ClickhouseEntities, InterimColumn, InterimSchema } from './ddl';

type ProgressCallback = (stage: IntrospectStage, count: number, status: IntrospectStatus) => void;
type QueryCallback = (id: string, rows: Record<string, unknown>[], error: Error | null) => void;

export type TableListItem = { name: string };

const traced = <T extends Record<string, unknown>>(
	id: string,
	queryCallback: QueryCallback,
	query: Promise<T[]>,
): Promise<T[]> =>
	query.then((rows) => {
		queryCallback(id, rows, null);
		return rows;
	}).catch((err) => {
		queryCallback(id, [], err);
		throw err;
	});

// ClickHouse string literals take backslash escapes: both `\` and `'` are escaped
const sqlString = (value: string) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
const sqlList = (values: string[]) => values.map(sqlString).join(', ');

/**
 * The tables of the database that pass the filter, without their columns: see `introspectRelations`.
 */
export const introspectCatalog = async (
	db: DB,
	database: string = 'default',
	filter: EntityFilter = () => true,
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
) => {
	progressCallback('tables', 0, 'fetching');
	const tablesList = await traced(
		'tables',
		queryCallback,
		// the storage tables of materialized views (`.inner.<name>`, `.inner_id.<uuid>`) are internal
		db.query<TableListItem>(`
			SELECT name FROM system.tables
			WHERE database = ${sqlString(database)} AND NOT is_temporary AND NOT startsWith(name, '.inner')
			ORDER BY name
		`),
	);

	const relations = tablesList.filter((it) => filter({ type: 'table', schema: false, name: it.name }));
	const tables = relations.map<ClickhouseEntities['tables']>((it) => ({ entityType: 'tables', name: it.name }));
	progressCallback('tables', tables.length, 'done');

	return { database, tables, relations };
};

export type IntrospectCatalog = Awaited<ReturnType<typeof introspectCatalog>>;

/**
 * Columns of the given tables of the catalog. When they are every table of the catalog, the query has no list of
 * names: ClickHouse limits the size of a query (`max_query_size`, 256 KiB by default), and its rows are filtered here.
 */
export const introspectRelations = async (
	db: DB,
	catalog: IntrospectCatalog,
	relations: TableListItem[],
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
) => {
	const names = new Set(relations.map((it) => it.name));
	const everyTable = catalog.relations.every((it) => names.has(it.name));

	progressCallback('columns', 0, 'fetching');
	const columnsList = names.size === 0 ? [] : await traced(
		'columns',
		queryCallback,
		db.query<{ table: string; name: string; type: string }>(`
			SELECT table, name, type
			FROM system.columns
			WHERE database = ${sqlString(catalog.database)}${everyTable ? '' : ` AND table IN (${sqlList([...names])})`}
			ORDER BY table, position
		`),
	);

	const columns = columnsList
		.filter((it) => names.has(it.table))
		.map<InterimColumn>((it) => ({ entityType: 'columns', table: it.table, name: it.name, type: it.type }));
	progressCallback('columns', columns.length, 'done');

	return { columns };
};

export const fromDatabase = async (
	db: DB,
	database: string = 'default',
	filter: EntityFilter = () => true,
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
): Promise<InterimSchema> => {
	const catalog = await introspectCatalog(db, database, filter, progressCallback, queryCallback);
	const { columns } = await introspectRelations(db, catalog, catalog.relations, progressCallback, queryCallback);
	return { tables: catalog.tables, columns } satisfies InterimSchema;
};
