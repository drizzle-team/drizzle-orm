import type { IntrospectStage, IntrospectStatus } from '../../cli/views';
import { type DB, trimChar } from '../../utils';
import type { EntityFilter } from '../pull-utils';
import type {
	CheckConstraint,
	ForeignKey,
	InterimColumn,
	InterimIndex,
	InterimSchema,
	PrimaryKey,
	Schema,
	TableWithPartition,
	UniqueConstraint,
	View,
	ViewColumn,
} from './ddl';
import { defaultForColumn, isSystemNamespace, parseViewDefinition } from './grammar';

// DuckDB has no enums, sequences, indexes, roles, privileges or policies in its catalog that drizzle reads:
// the schema it introspects has schemas, tables, views and their columns and constraints only

type ProgressCallback = (stage: IntrospectStage, count: number, status: IntrospectStatus) => void;
type QueryCallback = (id: string, rows: Record<string, unknown>[], error: Error | null) => void;

/** DuckDB returns oids as strings: they are BIGINT */
type Oid = string;

export type DuckDbRelationListItem = {
	oid: Oid;
	schema: string;
	name: string;
	kind: 'table' | 'view';
	definition: string | null;
};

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

const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const sqlList = (values: string[]) => values.map(sqlString).join(', ');
// oids come from the database, but they are put into the SQL: only digits pass
const oidList = (oids: Oid[]) => oids.map((it) => String(BigInt(it))).join(', ');

// JSON keeps schema and name apart, so no pair of names can collide
const relationKey = (schema: string, name: string) => JSON.stringify([schema, name]);

/**
 * Schemas, tables and views of the database that pass the filter, without their details: see `introspectRelations`.
 */
export const introspectCatalog = async (
	db: DB,
	database: string,
	filter: EntityFilter,
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
) => {
	const namespaces = await traced(
		'namespaces',
		queryCallback,
		db.query<{ oid: Oid; name: string }>(
			`SELECT oid, schema_name AS "name" FROM duckdb_schemas()
			WHERE database_name = ${sqlString(database)} ORDER BY lower(schema_name)`,
		),
	);

	const filteredNamespaces = namespaces.filter((it) =>
		!isSystemNamespace(it.name) && filter({ type: 'schema', name: it.name })
	);
	const schemas = filteredNamespaces.map<Schema>((it) => ({ entityType: 'schemas', name: it.name }));

	const databaseSQL = sqlString(database);
	const schemaIds = oidList(filteredNamespaces.map((it) => it.oid));
	const relationsList = filteredNamespaces.length === 0 ? [] : await traced(
		'tables',
		queryCallback,
		db.query<DuckDbRelationListItem>(`
			SELECT table_oid AS "oid", schema_name AS "schema", table_name AS "name", 'table' AS "kind", NULL AS "definition"
			FROM duckdb_tables()
			WHERE database_name = ${databaseSQL} AND schema_oid IN (${schemaIds})

			UNION ALL

			SELECT view_oid AS "oid", schema_name AS "schema", view_name AS "name", 'view' AS "kind", sql AS "definition"
			FROM duckdb_views()
			WHERE database_name = ${databaseSQL} AND schema_oid IN (${schemaIds})
				AND NOT internal
			ORDER BY "schema", "name"
		`),
	);

	const relations = relationsList
		// when camel case name e.x. mySchema -> it gets wrapped to "mySchema"
		.map((it) => ({ ...it, oid: String(it.oid), schema: trimChar(it.schema, '"') }))
		.filter((it) => filter({ type: 'table', schema: it.schema, name: it.name }));

	const tables = relations.filter((it) => it.kind === 'table').map<TableWithPartition>((it) => ({
		entityType: 'tables',
		schema: it.schema,
		name: it.name,
		isRlsEnabled: false,
		partitionBy: null,
		partitionsCount: 0,
	}));

	progressCallback('tables', tables.length, 'done');

	return { database, schemas, tables, relations };
};

export type DuckDbIntrospectCatalog = Awaited<ReturnType<typeof introspectCatalog>>;

/**
 * The current schema and name of the given relations that still exist, by their oids. A catalog read earlier can list
 * relations that were dropped since or renamed, and a relation dropped and created again has a new oid.
 */
export const existingRelationIds = async (
	db: DB,
	database: string,
	relationIds: Oid[],
	queryCallback: QueryCallback = () => {},
): Promise<Map<string, { schema: string; name: string }>> => {
	if (relationIds.length === 0) return new Map();
	const ids = oidList(relationIds);
	const databaseSQL = sqlString(database);
	const rows = await traced(
		'existing',
		queryCallback,
		db.query<{ oid: Oid; schema: string; name: string }>(`
			SELECT table_oid AS "oid", schema_name AS "schema", table_name AS "name"
			FROM duckdb_tables() WHERE database_name = ${databaseSQL} AND table_oid IN (${ids})
			UNION ALL
			SELECT view_oid AS "oid", schema_name AS "schema", view_name AS "name"
			FROM duckdb_views() WHERE database_name = ${databaseSQL} AND view_oid IN (${ids})
		`),
	);
	return new Map(rows.map((it) => [String(it.oid), { schema: trimChar(it.schema, '"'), name: it.name }]));
};

const mapColumnType = (type: string) => {
	let mapped = type;
	if (mapped.startsWith('numeric(') || mapped.startsWith('decimal(')) {
		mapped = mapped.replace(',', ', ');
	}
	mapped = mapped
		.replace(/\bcharacter varying\b/, 'varchar')
		.replace(/ without time zone\b/, '')
		.replace(/\bcharacter\b/, 'char');
	return trimChar(mapped, '"');
};

// duckdb_constraints() has the whole clause, `CHECK((age > 0))`: the DDL keeps its expression
const checkExpression = (text: string) => {
	const match = /^CHECK\s*\(([\s\S]*)\)$/i.exec(text.trim());
	return match ? match[1] : text;
};

/**
 * Columns and constraints of the given tables, and definitions and columns of the given views, of the catalog.
 * With `referencingFks`, also the foreign keys of other tables in the catalog that point at the given tables.
 */
export const introspectRelations = async (
	db: DB,
	catalog: DuckDbIntrospectCatalog,
	relations: DuckDbRelationListItem[],
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
	options: { referencingFks: boolean } = { referencingFks: false },
) => {
	const { database } = catalog;
	const tablesList = relations.filter((it) => it.kind === 'table');
	const viewsList = relations.filter((it) => it.kind === 'view');

	const tablesById = new Map(tablesList.map((it) => [it.oid, it]));
	const viewsById = new Map(viewsList.map((it) => [it.oid, it]));
	const catalogTablesById = new Map(
		catalog.relations.filter((it) => it.kind === 'table').map((it) => [it.oid, it]),
	);
	const catalogTablesByName = new Map(
		catalog.relations.filter((it) => it.kind === 'table').map((it) => [relationKey(it.schema, it.name), it]),
	);

	const tableIds = oidList(tablesList.map((it) => it.oid));
	const relationIds = oidList(relations.map((it) => it.oid));

	// a foreign key has the name of the table it points at, without its schema: it is in the schema of its table
	const referencedNames = [...new Set(tablesList.map((it) => it.name))];
	const referencingFilter = options.referencingFks && referencedNames.length > 0
		? `constraint_type = 'FOREIGN KEY' AND referenced_table IN (${sqlList(referencedNames)})`
		: '';
	const constraintsFilter = [tableIds ? `table_oid IN (${tableIds})` : '', referencingFilter].filter(Boolean);

	type ConstraintRow = {
		schema: string;
		tableId: Oid;
		name: string;
		type: 'PRIMARY KEY' | 'UNIQUE' | 'FOREIGN KEY' | 'CHECK';
		definition: string;
		tableToName: string | null;
		columnsNames: string[];
		columnsToNames: string[];
	};
	type ColumnRow = {
		tableId: Oid;
		name: string;
		notNull: boolean;
		type: string;
		default: string | null;
	};

	const [constraintsList, columnsList] = await Promise.all([
		constraintsFilter.length === 0 ? Promise.resolve([] as ConstraintRow[]) : traced(
			'constraints',
			queryCallback,
			db.query<ConstraintRow>(`
				SELECT
					schema_name AS "schema",
					table_oid AS "tableId",
					constraint_name AS "name",
					constraint_type AS "type",
					constraint_text AS "definition",
					referenced_table AS "tableToName",
					constraint_column_names AS "columnsNames",
					referenced_column_names AS "columnsToNames"
				FROM duckdb_constraints()
				WHERE database_name = ${sqlString(database)}
					AND constraint_type IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY', 'CHECK')
					AND (${constraintsFilter.join(' OR ')})
				ORDER BY constraint_type, lower(constraint_name)
			`),
		),
		!relationIds ? Promise.resolve([] as ColumnRow[]) : traced(
			'columns',
			queryCallback,
			db.query<ColumnRow>(`
				SELECT
					table_oid AS "tableId",
					column_name AS "name",
					is_nullable = false AS "notNull",
					lower(data_type) AS "type",
					column_default AS "default"
				FROM duckdb_columns()
				WHERE database_name = ${sqlString(database)} AND table_oid IN (${relationIds})
				ORDER BY table_oid, column_index
			`),
		),
	]);
	for (const it of constraintsList) it.tableId = String(it.tableId);
	for (const it of columnsList) it.tableId = String(it.tableId);

	const ownConstraints = constraintsList.filter((it) => tablesById.has(it.tableId));

	// JSON keeps table id and column name apart, so no names can collide
	const columnKey = (tableId: Oid, name: string) => JSON.stringify([tableId, name]);
	const singleColumnConstraintsByKey = (type: 'UNIQUE' | 'PRIMARY KEY') =>
		new Map(
			ownConstraints
				.filter((it) => it.type === type && it.columnsNames.length === 1)
				.map((it) => [columnKey(it.tableId, it.columnsNames[0]), it]),
		);
	const uniquesByKey = singleColumnConstraintsByKey('UNIQUE');
	const pksByKey = singleColumnConstraintsByKey('PRIMARY KEY');

	const columns: InterimColumn[] = [];
	const viewColumns: ViewColumn[] = [];
	for (const column of columnsList) {
		const table = tablesById.get(column.tableId);
		if (table) {
			let type = column.type;
			let dimensions = 0;
			const arrayRegex = /\[(\d+)?\]$/;
			if (arrayRegex.test(type)) {
				type = type.replace(arrayRegex, '');
				dimensions = 1;
			}
			type = mapColumnType(type);

			const unique = uniquesByKey.get(columnKey(column.tableId, column.name)) ?? null;
			const pk = pksByKey.get(columnKey(column.tableId, column.name)) ?? null;

			columns.push({
				entityType: 'columns',
				schema: table.schema,
				table: table.name,
				name: column.name,
				type,
				typeSchema: null,
				dimensions,
				default: defaultForColumn(type, column.default, 0, false),
				unique: !!unique,
				uniqueName: unique ? unique.name : null,
				uniqueNullsNotDistinct: unique?.definition.includes('NULLS NOT DISTINCT') ?? false,
				notNull: column.notNull,
				pk: pk !== null,
				pkName: pk !== null ? pk.name : null,
				generated: null,
				identity: null,
			});
			continue;
		}

		const view = viewsById.get(column.tableId);
		if (!view) continue;
		viewColumns.push({
			schema: view.schema,
			view: view.name,
			name: column.name,
			type: mapColumnType(column.type.replace('[]', '')),
			notNull: column.notNull,
			dimensions: 0,
			typeSchema: null,
			typeDimensions: column.type.split('[]').length - 1,
		});
	}

	const uniques: UniqueConstraint[] = [];
	const pks: PrimaryKey[] = [];
	const checks: CheckConstraint[] = [];
	for (const it of ownConstraints) {
		const table = tablesById.get(it.tableId)!;
		if (it.type === 'UNIQUE') {
			uniques.push({
				entityType: 'uniques',
				schema: table.schema,
				table: table.name,
				name: it.name,
				nameExplicit: true,
				columns: it.columnsNames,
				nullsNotDistinct: it.definition.includes('NULLS NOT DISTINCT'),
			});
		} else if (it.type === 'PRIMARY KEY') {
			pks.push({
				entityType: 'pks',
				schema: table.schema,
				table: table.name,
				name: it.name,
				columns: it.columnsNames,
				nameExplicit: true,
			});
		} else if (it.type === 'CHECK') {
			checks.push({
				entityType: 'checks',
				schema: table.schema,
				table: table.name,
				name: it.name,
				value: checkExpression(it.definition),
			});
		}
	}

	const fks: ForeignKey[] = [];
	const referencingFks: ForeignKey[] = [];
	for (const it of constraintsList) {
		if (it.type !== 'FOREIGN KEY' || it.tableToName === null) continue;
		const own = tablesById.get(it.tableId);
		// another table's foreign key is read only with `referencingFks`, of a table in the catalog
		const table = own ?? catalogTablesById.get(it.tableId);
		if (!table) continue;
		const tableTo = catalogTablesByName.get(relationKey(table.schema, it.tableToName));
		// the foreign key points at a table the filter drops: it can't be resolved
		if (!tableTo) continue;
		// `referenced_table IN (...)` matches by name only: the table it points at must be one of the given tables
		if (!own && !tablesById.has(tableTo.oid)) continue;

		(own ? fks : referencingFks).push({
			entityType: 'fks',
			schema: table.schema,
			table: table.name,
			name: it.name,
			nameExplicit: true,
			columns: it.columnsNames,
			tableTo: tableTo.name,
			schemaTo: tableTo.schema,
			columnsTo: it.columnsToNames,
			onUpdate: 'NO ACTION',
			onDelete: 'NO ACTION',
		});
	}

	const views = viewsList.map<View>((view) => ({
		entityType: 'views',
		schema: view.schema,
		name: view.name,
		definition: parseViewDefinition(view.definition),
		with: null,
		materialized: false,
		tablespace: null,
		using: null,
		withNoData: null,
	}));

	const indexes: InterimIndex[] = [];

	progressCallback('columns', columns.length, 'done');
	progressCallback('indexes', indexes.length, 'done');
	progressCallback('fks', fks.length, 'done');
	progressCallback('checks', checks.length, 'done');
	progressCallback('views', views.length, 'done');

	return { columns, indexes, pks, fks, referencingFks, uniques, checks, views, viewColumns };
};

// TODO: tables/schema/entities -> filter: (entity: {type: ... , metadata: ... }) => boolean;
// TODO: since we by default only introspect public
export const fromDatabase = async (
	db: DB,
	database: string,
	filter: EntityFilter,
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
): Promise<InterimSchema & { tables: TableWithPartition[] }> => {
	const catalog = await introspectCatalog(db, database, filter, progressCallback, queryCallback);
	const { referencingFks: _, ...details } = await introspectRelations(
		db,
		catalog,
		catalog.relations,
		progressCallback,
		queryCallback,
	);

	return {
		schemas: catalog.schemas,
		tables: catalog.tables,
		...details,
		enums: [],
		sequences: [],
		roles: [],
		privileges: [],
		policies: [],
		procedures: [],
	} satisfies InterimSchema;
};
