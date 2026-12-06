import type { IntrospectStage, IntrospectStatus } from '../../cli/views';
import { areStringArraysEqual, type DB } from '../../utils';
import type { EntityFilter } from '../pull-utils';
import { filterMigrationsSchema } from '../utils';
import type {
	CheckConstraint,
	Column,
	ForeignKey,
	Index,
	InterimColumn,
	PrimaryKey,
	SqliteEntities,
	UniqueConstraint,
	View,
	ViewColumn,
} from './ddl';
import type { Generated } from './grammar';
import {
	extractGeneratedColumns,
	isColumnRef,
	nameForForeignKey,
	nameForPk,
	nameForUnique,
	parseDefault,
	parseSqliteDdl,
	parseSqliteFks,
	parseSqliteIndex,
	parseViewSQL,
	sqlTypeFrom,
} from './grammar';

export const fromDatabaseForDrizzle = async (
	db: DB,
	filter: EntityFilter = () => true,
	progressCallback: ProgressCallback = () => {},
	migrations: {
		table: string;
		schema: string;
	},
) => {
	const res = await fromDatabase(db, filter, progressCallback);
	res.indexes = res.indexes.filter((it) => it.origin !== 'auto');

	filterMigrationsSchema(res, migrations);

	return res;
};

type ProgressCallback = (stage: IntrospectStage, count: number, status: IntrospectStatus) => void;
type QueryCallback = (id: string, rows: Record<string, unknown>[], error: Error | null) => void;

// SQLite strings have no backslash escapes, only a quote is doubled
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
const sqlList = (values: Iterable<string>) => [...values].map(sqlString).join(',');
// `IN ()` is valid in SQLite, but the queries with no names are not run at all
const ifAny = <T>(namesSQL: string, query: () => Promise<T[]>): Promise<T[]> =>
	namesSQL ? query() : Promise.resolve([]);
// passes the rows of a query, or its error, to `queryCallback` under `id`
const traced = <T>(id: string, queryCallback: QueryCallback, query: Promise<T[]>): Promise<T[]> =>
	query.then((rows) => {
		queryCallback(id, rows as Record<string, unknown>[], null);
		return rows;
	}, (err) => {
		queryCallback(id, [], err);
		throw err;
	});

// tables of SQLite itself and of the platforms that host it
const notSystem = (column: string) =>
	["'\\_cf\\_%'", "'\\_litestream\\_%'", "'libsql\\_%'", "'sqlite\\_%'", "'d1\\_%'"]
		.map((pattern) => `AND ${column} NOT LIKE ${pattern} ESCAPE '\\'`)
		.join('\n\t\t\t');

// SQLite compares names of tables ignoring the case of ASCII letters only
const nameKey = (name: string) => name.replace(/[A-Z]/g, (it) => it.toLowerCase());

// A table or view, as `introspectCatalog` lists it
export type RelationListItem = { name: string; kind: 'table' | 'view' };

/**
 * The cheap part of introspection: the tables and views, without their details. `relations` is the input of
 * `introspectRelations`, which fetches columns, indexes, constraints and views. `filter` drops tables and views here
 * already, so their details are never fetched.
 */
export const introspectCatalog = async (
	db: DB,
	filter: EntityFilter = () => true,
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
) => {
	// TODO: fetch tables and views list with system filter from grammar
	// shadow tables of virtual tables are left out: pragma_table_list lists them as 'shadow'
	const rows = await traced(
		'relations',
		queryCallback,
		db.query<{ name: string; kind: 'table' | 'view' }>(`
		SELECT DISTINCT m.name AS "name", 'table' AS "kind", m.rowid AS "position"
		FROM sqlite_master AS m
			JOIN pragma_table_list(m.name) AS l
		WHERE m.type = 'table'
			AND (l.type = 'table' OR l.type = 'virtual')
			${notSystem('m.tbl_name')}
		UNION ALL
		SELECT m.name AS "name", 'view' AS "kind", m.rowid AS "position"
		FROM sqlite_master AS m
		WHERE m.type = 'view'
			${notSystem('m.tbl_name')}
		ORDER BY "position";
	`),
	).then((rows) => rows.filter((it) => filter({ type: 'table', schema: false, name: it.name })));

	const relations: RelationListItem[] = rows.map((it) => ({ name: it.name, kind: it.kind }));
	const tables: SqliteEntities['tables'][] = relations.filter((it) => it.kind === 'table').map((it) => ({
		entityType: 'tables',
		name: it.name,
	}));
	progressCallback('tables', tables.length, 'done');

	return { tables, relations };
};

export type IntrospectCatalog = Awaited<ReturnType<typeof introspectCatalog>>;

/**
 * Columns, indexes and constraints of the given tables, and the given views.
 * `relations` is `catalog.relations` or a part of it.
 * Unnamed checks are named `<table>_check_<n>`, numbered across the tables of the catalog: a table loaded alone gets the
 * names a load of every table gives it.
 */
export const introspectRelations = async (
	db: DB,
	catalog: IntrospectCatalog,
	relations: RelationListItem[],
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
	options: {
		// also the foreign keys of other tables in the catalog that point at the given ones, in `referencingFks`
		referencingFks?: boolean;
	} = {},
) => {
	const tableNames = new Set(relations.filter((it) => it.kind === 'table').map((it) => it.name));
	const viewNames = new Set(relations.filter((it) => it.kind === 'view').map((it) => it.name));
	const tableNamesSQL = sqlList(tableNames);
	const viewNamesSQL = sqlList(viewNames);
	// `fromDatabase` reads every table and view. Then the names stay out of the SQL, whose size is limited (100 KB on
	// D1), and the rows of other tables are dropped here.
	const everyTable = catalog.tables.every((it) => tableNames.has(it.name));
	const everyView = catalog.relations.every((it) => it.kind !== 'view' || viewNames.has(it.name));
	const inTables = (column: string) => everyTable ? `(1 = 1 ${notSystem(column)})` : `${column} IN (${tableNamesSQL})`;
	const inViews = (column: string) => everyView ? `(1 = 1 ${notSystem(column)})` : `${column} IN (${viewNamesSQL})`;

	const tableColumnsQuery = ifAny(tableNamesSQL, () =>
		traced(
			'columns',
			queryCallback,
			db.query<{
				table: string;
				name: string;
				columnType: string;
				notNull: number;
				defaultValue: string;
				pk: number;
				hidden: number;
				sql: string;
				type: 'table' | 'virtual';
			}>(
				`SELECT 
				m.name as "table", 
				p.name as "name", 
				p.type as "columnType",
				p."notnull" as "notNull", 
				p.dflt_value as "defaultValue",
				p.pk as pk,
				p.hidden as hidden,
				m.sql,
				l.type as type
			FROM sqlite_master AS m 
				JOIN pragma_table_list(m.name) AS l
				JOIN pragma_table_xinfo(m.name) AS p
			WHERE 
				(l.type = 'table' OR l.type = 'virtual')
				AND ${inTables('m.name')}
			ORDER BY p.cid;
		`,
			),
		)).then((rows) => rows.filter((it) => tableNames.has(it.table)));

	const viewsQuery = ifAny(viewNamesSQL, () =>
		traced(
			'views',
			queryCallback,
			db.query<{
				name: string;
				sql: string;
			}>(
				`SELECT
				m.name as "name",
				m.sql
			FROM sqlite_master AS m
			WHERE m.type = 'view'
				AND ${inViews('m.name')}
			ORDER BY m.name COLLATE NOCASE
			;`,
			),
		)).then((rows) =>
			rows.filter((it) => viewNames.has(it.name)).map((it): View => {
				const definition = parseViewSQL(it.sql);

				if (!definition) {
					throw new Error(`Could not process view ${it.name}:\n${it.sql}`);
				}

				return {
					entityType: 'views',
					name: it.name,
					definition,
					isExisting: false,
					error: null,
				};
			})
		);

	type ViewColumnRow = {
		table: string;
		name: string;
		columnType: string;
		notNull: number;
		defaultValue: string;
		pk: number;
		hidden: number;
	};
	// fails when a view reads a table or column that is gone, then the views are read one by one below
	const viewColumnsQuery = ifAny(viewNamesSQL, () =>
		traced(
			'viewColumns',
			queryCallback,
			db.query<ViewColumnRow>(
				`SELECT 
				m.name as "table", 
				p.name as "name", 
				p.type as "columnType",
				p."notnull" as "notNull", 
				p.dflt_value as "defaultValue",
				p.pk as pk,
				p.hidden as hidden,
				m.sql,
				m.type as type
			FROM sqlite_master AS m 
				JOIN pragma_table_xinfo(m.name) AS p
			WHERE 
				m.type = 'view'
				AND ${inViews('m.name')}
			ORDER BY m.name COLLATE NOCASE, p.cid;
		`,
			),
		)).then((rows) => rows.filter((it) => viewNames.has(it.table)), () => null);

	const tablesWithSequencesQuery = ifAny(tableNamesSQL, () =>
		traced(
			'tablesWithSequences',
			queryCallback,
			db.query<{
				name: string;
			}>(
				`SELECT * FROM sqlite_master WHERE name != 'sqlite_sequence' 
				AND ${inTables('name')}
				AND sql GLOB '*[ *' || CHAR(9) || CHAR(10) || CHAR(13) || ']AUTOINCREMENT[^'']*';`,
			),
		)).then((rows) => rows.filter((it) => tableNames.has(it.name)));

	const indexesQuery = ifAny(tableNamesSQL, () =>
		traced(
			'indexes',
			queryCallback,
			db.query<{
				table: string;
				name: string;
				sql: string | null; // null for indexes implicitly created by UNIQUE/PRIMARY KEY constraints
				column: string;
				isUnique: number;
				isPartial: number;
				origin: string; // u=auto c=manual pk
				cid: number;
			}>(`
			SELECT
				m.tbl_name    AS "table",
				il.name       AS "name",
				idx.sql       AS "sql",
				ii.name       AS "column",
				il."unique"   AS "isUnique",
				il."partial"  AS "isPartial",
				il.origin     AS "origin",
				ii.cid        AS "cid"
			FROM sqlite_master AS m
			JOIN pragma_index_list(m.name)  AS il
			JOIN pragma_index_info(il.name) AS ii
			LEFT JOIN sqlite_master AS idx
				ON idx.type = 'index'
				AND idx.name = il.name
			WHERE m.type = 'table'
				AND ${inTables('m.name')}
			ORDER BY m.name COLLATE NOCASE, il.seq, ii.seqno;
		`),
		)).then((rows) => rows.filter((it) => tableNames.has(it.table)));

	// With `referencingFks`, the foreign keys of other tables that point at the given ones come in the same query.
	// A foreign key names its table as it was written, and SQLite matches table names ignoring the case.
	const fksWhere = options.referencingFks
		? `(${inTables('m.name')} OR f."table" COLLATE NOCASE IN (${tableNamesSQL}))`
		: inTables('m.name');
	const fksQuery = ifAny(tableNamesSQL, () =>
		traced(
			'fks',
			queryCallback,
			db.query<{
				tableFrom: string;
				tableTo: string;
				from: string;
				to: string;
				onUpdate: string;
				onDelete: string;
				seq: number;
				id: number;
				sql: string;
			}>(
				`SELECT
			  m.name        AS "tableFrom",
			  f.id          AS "id",
			  f."table"     AS "tableTo",
			  f."from"      AS "from",
			  f.seq         AS "seq",
			  -- implicit FKs have no "to", they reference the target's PK columns in order (pk is 1-based, seq is 0-based)
			  COALESCE(f."to", (
			    SELECT ti.name FROM pragma_table_info(f."table") ti WHERE ti.pk = f.seq + 1
			  ))            AS "to",
			  f.on_update   AS "onUpdate",
			  f.on_delete   AS "onDelete",
			  m.sql         AS "sql"
			FROM sqlite_master m
			JOIN pragma_foreign_key_list(m.name) f
			WHERE m.type = 'table'
			  AND ${fksWhere}
			ORDER BY m.name, f.id, f.seq;`,
			),
		));

	const [dbTableColumns, views, bulkViewColumns, dbTablesWithSequences, dbIndexes, fkRows] = await Promise.all([
		tableColumnsQuery,
		viewsQuery,
		viewColumnsQuery,
		tablesWithSequencesQuery,
		indexesQuery,
		fksQuery,
	]);

	let dbViewColumns: ViewColumnRow[] = bulkViewColumns ?? [];
	if (bulkViewColumns === null) {
		for (const view of views) {
			try {
				const viewColumns = await traced(
					`viewColumns:${view.name}`,
					queryCallback,
					db.query<ViewColumnRow>(
						`SELECT 
						${sqlString(view.name)} as "table",
						p.name as "name", 
						p.type as "columnType",
						p."notnull" as "notNull", 
						p.dflt_value as "defaultValue",
						p.pk as pk,
						p.hidden as hidden
					FROM pragma_table_xinfo(${sqlString(view.name)}) AS p
					ORDER BY p.name COLLATE NOCASE, p.cid
					;
					`,
					),
				);
				dbViewColumns.push(...viewColumns);
			} catch (error) {
				const errorMessage = (error as Error).message;
				const viewIndex = views.findIndex((v) => v.name === view.name);
				views[viewIndex] = {
					...views[viewIndex],
					error: errorMessage,
				};
			}
		}
	}

	let columnsCount = 0;
	let indexesCount = 0;
	let foreignKeysCount = 0;
	let checksCount = 0;
	let viewsCount = 0;

	type DBIndex = typeof dbIndexes[number];
	type TableIndex = {
		index: DBIndex;
		columns: { value: string; isExpression: boolean }[];
		where: string | null;
	};
	// append primaryKeys by table

	const tableToPk = dbTableColumns.reduce((acc, it) => {
		const isPrimary = it.pk !== 0;
		if (isPrimary) {
			if (it.table in acc) {
				acc[it.table].push(it.name);
			} else {
				acc[it.table] = [it.name];
			}
		}
		return acc;
	}, {} as { [tname: string]: string[] });

	const tableToGenerated = dbTableColumns.reduce((acc, it) => {
		if (it.hidden !== 2 && it.hidden !== 3) return acc;
		acc[it.table] = extractGeneratedColumns(it.sql);
		return acc;
	}, {} as Record<string, Record<string, Generated>>);

	const tableToIndexColumns = dbIndexes.reduce((acc, it) => {
		const indexes = acc[it.table] ??= {};
		// implicit indexes have no ddl of their own, they have neither expressions nor a predicate
		const parsed = it.sql ? parseSqliteIndex(it.sql) : { columns: [], where: null };
		const index = indexes[it.name] ??= { index: it, columns: [], where: it.isPartial ? parsed.where : null };

		// `pragma_index_info` reports NULL as a name of an expression column and reports a plain name for
		// a column with a `DESC`/`COLLATE` modifier, only the ddl has the key part as it was declared
		const declared = parsed.columns[index.columns.length] ?? null;
		const isExpression = it.cid === -2 || (declared !== null && !isColumnRef(declared, it.column));
		const value = isExpression ? declared ?? '' : it.column;
		index.columns.push({ value, isExpression });
		return acc;
	}, {} as Record<string, Record<string, TableIndex>>);

	const tablesToSQL = dbTableColumns.reduce((acc, it) => {
		if (it.table in acc) return acc;

		acc[it.table] = it.sql;
		return acc;
	}, {} as Record<string, string>) || {};

	const tableToParsedDdl = Object.entries(tablesToSQL).reduce((acc, [table, sql]) => {
		acc[table] = parseSqliteDdl(sql);
		return acc;
	}, {} as Record<string, ReturnType<typeof parseSqliteDdl>>);

	const tables: SqliteEntities['tables'][] = [
		...new Set(dbTableColumns.map((it) => it.table)),
	].map((it) => ({
		entityType: 'tables',
		name: it,
	}));

	const pks: PrimaryKey[] = [];
	for (const [key, value] of Object.entries(tableToPk)) {
		if (value.length === 1) continue;

		const parsed = tableToParsedDdl[key];

		pks.push({
			entityType: 'pks',
			table: key,
			name: parsed.pk.name ?? nameForPk(key),
			columns: value,
			nameExplicit: false,
		});
	}

	const tablesWithSequences = new Set(dbTablesWithSequences.map((it) => it.name));
	const tableToIndexList = new Map(
		Object.entries(tableToIndexColumns).map(([table, indexes]) => [table, Object.values(indexes)]),
	);

	const columns: InterimColumn[] = [];
	for (const column of dbTableColumns) {
		columnsCount += 1;

		progressCallback('columns', columnsCount, 'fetching');

		const name = column.name;
		const notNull = column.notNull === 1; // 'YES', 'NO'
		const type = sqlTypeFrom(column.columnType); // varchar(256)
		const isPrimary = column.pk !== 0;

		const columnDefault: Column['default'] = parseDefault(column.columnType, column.defaultValue);
		const autoincrement = isPrimary && tablesWithSequences.has(column.table);
		const pk = tableToPk[column.table];
		const primaryKey = isPrimary && pk && pk.length === 1;
		const generated = tableToGenerated[column.table]?.[column.name] || null;

		const tableIndexes = tableToIndexList.get(column.table) ?? [];
		// implicit indexes carry no sql of their own, their constraint is declared in the table ddl
		const parsedDdl = tableToParsedDdl[column.table];

		const unique = primaryKey
			? null // if pk, no UNIQUE
			: tableIndexes.filter((it) => {
				const idx = it.index;

				// we can only safely define UNIQUE column when there is automatically(origin=u) created unique index on the column(only 1)
				return idx.origin === 'u' && idx.isUnique && it.columns.length === 1 && idx.table === column.table
					&& idx.column === column.name;
			}).map((it) => {
				const constraint = parsedDdl.uniques.find((parsedUnique) =>
					areStringArraysEqual(it.columns.map((indexCol) => indexCol.value), parsedUnique.columns)
				);
				if (!constraint) return null;

				return { name: constraint.name };
			})[0] || null;

		const pkName = !primaryKey
			? null // if pk, no UNIQUE
			: tableIndexes.filter((it) => {
				const idx = it.index;

				// we can only safely define PRIMARY KEY column when there is automatically(origin=pk) created unique index on the column(only 1)
				return idx.origin === 'pk' && idx.isUnique && it.columns.length === 1 && idx.table === column.table
					&& idx.column === column.name;
			}).map(() => {
				if (parsedDdl.pk.columns.length > 1) return;

				const constraint = areStringArraysEqual(parsedDdl.pk.columns, [name]) ? parsedDdl.pk : null;
				if (!constraint) return { name: null };

				return { name: constraint.name };
			})[0] || null;

		columns.push({
			entityType: 'columns',
			table: column.table,
			default: columnDefault,
			autoincrement,
			name,
			pk: primaryKey,
			pkName: pkName?.name ?? nameForPk(column.table),
			type,
			notNull,
			generated,
			isUnique: !!unique,
			uniqueName: unique?.name ?? null,
		});
	}

	progressCallback('columns', columnsCount, 'done');

	type DBFK = typeof fkRows[number];
	// the names of foreign keys are in the ddl of their table, which comes with each row
	const parsedFksByTable = new Map<string, ReturnType<typeof parseSqliteFks>>();
	const parsedFksOf = (row: DBFK) => {
		let parsed = parsedFksByTable.get(row.tableFrom);
		if (!parsed) {
			parsed = parseSqliteFks(row.sql);
			parsedFksByTable.set(row.tableFrom, parsed);
		}
		return parsed;
	};

	const groupFks = (rows: DBFK[]) => {
		const fksToColumns = rows.reduce((acc, it) => {
			if (!it.to) {
				throw Error(
					`Table ${it.tableTo} has no primary key, so the foreign key from ${it.tableFrom}.${it.from} to ${it.tableTo} cannot be resolved`,
				);
			}
			const key = JSON.stringify([it.tableFrom, it.id]);
			if (key in acc) {
				acc[key].columnsFrom.push(it.from);
				acc[key].columnsTo.push(it.to);
			} else {
				acc[key] = {
					fk: it,
					columnsFrom: [it.from],
					columnsTo: [it.to],
				};
			}
			return acc;
		}, {} as Record<string, { fk: DBFK; columnsFrom: string[]; columnsTo: string[] }>);

		return Object.values(fksToColumns).map(({ columnsFrom, columnsTo, fk }): ForeignKey => {
			const constraint = parsedFksOf(fk).find((it) =>
				areStringArraysEqual(it.fromColumns, columnsFrom) && areStringArraysEqual(it.toColumns, columnsTo)
				&& (it.toTable === fk.tableTo) && (it.fromTable === fk.tableFrom)
			);

			const name = constraint?.name
				?? nameForForeignKey({ table: fk.tableFrom, columns: columnsFrom, tableTo: fk.tableTo, columnsTo });

			return {
				entityType: 'fks',
				table: fk.tableFrom,
				name: name,
				tableTo: fk.tableTo,
				columns: columnsFrom,
				columnsTo: columnsTo,
				nameExplicit: true,
				onDelete: fk.onDelete ?? 'NO ACTION',
				onUpdate: fk.onUpdate ?? 'NO ACTION',
			};
		});
	};

	// a foreign key of a given table goes to `fks`, even when it points at another given table or at its own table.
	// Others are in `referencingFks` when their table is in the catalog and they point at a given table.
	const tableKeys = new Set([...tableNames].map(nameKey));
	const catalogTableNames = new Set(catalog.tables.map((it) => it.name));
	const fks = groupFks(fkRows.filter((it) => tableNames.has(it.tableFrom)));
	const referencingFks = options.referencingFks
		? groupFks(
			fkRows.filter((it) =>
				!tableNames.has(it.tableFrom) && catalogTableNames.has(it.tableFrom) && tableKeys.has(nameKey(it.tableTo))
			),
		)
		: [];
	foreignKeysCount = fks.length;
	progressCallback('fks', foreignKeysCount, 'done');

	const indexes: Index[] = [];
	for (const [table, index] of Object.entries(tableToIndexColumns)) {
		const values = Object.values(index);
		for (const { index, columns, where } of values) {
			indexesCount += 1;
			progressCallback('indexes', indexesCount, 'fetching');

			const origin = index.origin === 'u' || index.origin === 'pk' ? 'auto' : index.origin === 'c' ? 'manual' : null;
			if (!origin) throw new Error(`Index with unexpected origin: ${index.origin}`);

			indexes.push({
				entityType: 'indexes',
				table,
				name: index.name,
				isUnique: index.isUnique === 1,
				origin,
				where,
				columns,
			});
		}
	}
	progressCallback('indexes', indexesCount, 'done');
	progressCallback('enums', 0, 'done');

	const viewsToColumns = dbViewColumns.reduce((acc, it) => {
		const column: ViewColumn = {
			view: it.table,
			name: it.name,
			type: sqlTypeFrom(it.columnType),
			notNull: it.notNull === 1,
		};
		if (it.table in acc) {
			acc[it.table].push(column);
		} else {
			acc[it.table] = [column];
		}
		return acc;
	}, {} as Record<string, ViewColumn[]>);

	viewsCount = Object.keys(viewsToColumns).length;
	progressCallback('views', viewsCount, 'fetching');

	progressCallback('views', viewsCount, 'done');

	// Unnamed checks are numbered across the tables of the catalog, in its order: names pulled before stay the same.
	// A table loaded without the tables before it continues their count, so it gets the names a read of every table
	// gives it. Their sql is read for that only when a loaded table has an unnamed check.
	const unnamedChecks = (parsed: ReturnType<typeof parseSqliteDdl>) => parsed.checks.filter((it) => !it.name).length;
	// the last loaded table with an unnamed check: only the tables before it count
	let lastWithUnnamed = -1;
	catalog.tables.forEach((it, index) => {
		if (it.name in tableToParsedDdl && unnamedChecks(tableToParsedDdl[it.name]) > 0) lastWithUnnamed = index;
	});
	const precedingNotLoaded = catalog.tables.slice(0, Math.max(lastWithUnnamed, 0))
		.filter((it) => !(it.name in tableToParsedDdl));
	const precedingSQL = precedingNotLoaded.length === 0 ? new Map<string, string>() : await traced(
		'checksBefore',
		queryCallback,
		db.query<{ name: string; sql: string | null }>(
			`SELECT name, sql FROM sqlite_master WHERE type = 'table' ${notSystem('tbl_name')};`,
		),
	).then((rows) => new Map(rows.map((it) => [it.name, it.sql ?? ''])));

	let checkCounter = 0;
	const checks: CheckConstraint[] = [];
	for (const { name: table } of catalog.tables) {
		const parsed = tableToParsedDdl[table];
		if (!parsed) {
			const sql = precedingSQL.get(table);
			if (sql) checkCounter += unnamedChecks(parseSqliteDdl(sql));
			continue;
		}
		for (const { name, value } of parsed.checks) {
			const checkName = name ? name : `${table}_check_${++checkCounter}`;
			checks.push({ entityType: 'checks', table, name: checkName, value: value.trim() });
		}
	}
	checksCount = checks.length;

	progressCallback('checks', checksCount, 'done');

	const uniques: UniqueConstraint[] = [];
	for (const [table, item] of Object.entries(tableToIndexColumns)) {
		// only implicitly created(origin=u) indexes stand for a UNIQUE constraint declared in the table ddl
		const implicitUniques = Object.values(item).filter((it) => it.index.isUnique && it.index.origin === 'u');
		for (const { columns } of implicitUniques) {
			if (columns.length === 1) continue;

			const constraint = tableToParsedDdl[table].uniques.find((parsedUnique) =>
				areStringArraysEqual(columns.map((it) => it.value), parsedUnique.columns)
			);
			if (!constraint) continue;

			uniques.push({
				entityType: 'uniques',
				table,
				name: constraint.name ?? nameForUnique(table, columns.map((it) => it.value)),
				nameExplicit: true,
				columns: columns.map((it) => it.value),
			});
		}
	}

	return {
		tables,
		columns,
		pks,
		fks,
		referencingFks,
		indexes,
		checks,
		uniques,
		views,
		viewsToColumns,
	};
};

export const fromDatabase = async (
	db: DB,
	filter: EntityFilter,
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
) => {
	const catalog = await introspectCatalog(db, filter, progressCallback, queryCallback);
	const { referencingFks: _, ...details } = await introspectRelations(
		db,
		catalog,
		catalog.relations,
		progressCallback,
		queryCallback,
	);
	return details;
};
