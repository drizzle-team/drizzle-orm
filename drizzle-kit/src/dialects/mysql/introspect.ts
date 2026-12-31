import type { IntrospectStage, IntrospectStatus } from '../../cli/views';
import { type DB, groupBy } from '../../utils';
import { escapeForSqlDefault } from '../grammar';
import type { EntityFilter } from '../pull-utils';
import { batchQuery, filterMigrationsSchema } from '../utils';
import type {
	CheckConstraint,
	ForeignKey,
	Index,
	InterimColumn,
	InterimSchema,
	PrimaryKey,
	Table,
	View,
	ViewColumn,
} from './ddl';
import { parseDefaultValue } from './grammar';

// ! Important note about column names in SELECT queries:
// * For consistency with MariaDB, we need to use uppercase for column names in SELECT queries,
// * because MySQL returns them in uppercase, and MariaDB in the same case as defined (usually lowercase).

export const fromDatabaseForDrizzle = async (
	db: DB,
	schema: string,
	filter: EntityFilter = () => true,
	progressCallback: ProgressCallback = () => {},
	migrations: {
		table: string;
		schema: string;
	},
): Promise<InterimSchema> => {
	const res = await fromDatabase(db, schema, filter, progressCallback);
	// JSON keeps table and name apart, so no pair of names can collide
	const serialColumns = new Set(
		res.columns.filter((c) => c.type === 'serial').map((c) => JSON.stringify([c.table, c.name])),
	);
	const fkNames = new Set(res.fks.map((fk) => JSON.stringify([fk.table, fk.name])));
	res.indexes = res.indexes.filter((x) => {
		let skip = x.isUnique === true && x.columns.length === 1 && x.columns[0].isExpression === false;
		skip &&= serialColumns.has(JSON.stringify([x.table, x.columns[0].value]));
		skip ||= fkNames.has(JSON.stringify([x.table, x.name]));
		return !skip;
	});

	filterMigrationsSchema(res, migrations);

	return res;
};

type ProgressCallback = (stage: IntrospectStage, count: number, status: IntrospectStatus) => void;
type QueryCallback = (id: string, rows: Record<string, unknown>[], error: Error | null) => void;

const sqlString = (value: string) => `'${escapeForSqlDefault(value)}'`;
const sqlList = (values: Iterable<string>) => [...values].map(sqlString).join(',');
const sqlIdentifier = (value: string) => `\`${value.replaceAll('`', '``')}\``;
// The batches go by name. Names are compared and ordered as bytes: the collation of INFORMATION_SCHEMA can ignore
// case and accents, and names it takes for equal, such as `Users` and `users`, would end one batch and be skipped by
// the next.
// `IN ()` is a syntax error, so a query with an empty list of names is not run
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

/**
 * The most rows each query reads at once, 100 000 by default. A host can lower them to keep each result small.
 * Primary keys are read together with the indexes, in batches of `indexes`: `pks` is kept for callers that pass it.
 */
export type BatchSizes = {
	tables?: number;
	views?: number;
	columns?: number;
	indexes?: number;
	pks?: number;
	fks?: number;
};

// A table or view, as `introspectCatalog` lists it
export type RelationListItem = { name: string; kind: 'table' | 'view' };

/**
 * The cheap part of introspection: the tables and views of the schema, without their details, and the default
 * character set and collation of the schema. `relations` is the input of `introspectDetails`, which fetches
 * columns, indexes, constraints and views. `filter` drops tables and views here already, so their details are never
 * fetched.
 */
export const introspectCatalog = async (
	db: DB,
	schema: string,
	filter: EntityFilter = () => true,
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
	batchSizes: BatchSizes = {},
) => {
	// TODO revise: perfomance_schema contains 'users' table
	// Tables and views in one query. Only base tables with a CREATE_TIME are listed. Views of MariaDB have no
	// CREATE_TIME, so the batches go by name.
	progressCallback('tables', 0, 'fetching');
	const relationsQuery = traced(
		'tables',
		queryCallback,
		batchQuery<
			{ TABLE_NAME: string; TABLE_TYPE: string; CREATE_TIME: Date | string | null }
		>(
			db,
			({ limit, cursor }) => `
			SELECT
				TABLE_NAME, 
				TABLE_TYPE,
				CREATE_TIME
			FROM INFORMATION_SCHEMA.TABLES
			WHERE TABLE_SCHEMA = ${sqlString(schema)}
				AND TABLE_TYPE IN ('BASE TABLE', 'VIEW')
				${cursor ? `AND CAST(TABLE_NAME AS BINARY) > ${sqlString(cursor.TABLE_NAME)}` : ''}
			ORDER BY CAST(TABLE_NAME AS BINARY)
			LIMIT ${limit}
		`,
			(count) => {
				progressCallback('tables', count, 'fetching');
			},
			batchSizes.tables,
		),
	).then((rows) => rows.filter((it) => filter({ type: 'table', schema: false, name: it.TABLE_NAME })));

	const defaultsQuery = traced(
		'schema',
		queryCallback,
		db.query<{ DEFAULT_CHARACTER_SET_NAME: string; DEFAULT_COLLATION_NAME: string }>(`
		SELECT
			DEFAULT_CHARACTER_SET_NAME,
			DEFAULT_COLLATION_NAME
		FROM INFORMATION_SCHEMA.SCHEMATA
		WHERE SCHEMA_NAME = ${sqlString(schema)};
	`),
	);

	const [relationRows, [schemaDefaults]] = await Promise.all([relationsQuery, defaultsQuery]);

	// tables keep the order they had: by CREATE_TIME, then by name
	const time = (value: Date | string) => value instanceof Date ? value.getTime() : Date.parse(value);
	const tables: Table[] = relationRows
		.filter((it) => it.TABLE_TYPE === 'BASE TABLE' && it.CREATE_TIME !== null)
		.map((it) => ({ name: it.TABLE_NAME, time: time(it.CREATE_TIME!), lower: it.TABLE_NAME.toLowerCase() }))
		.sort((a, b) => a.time - b.time || (a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : 0))
		.map((it) => ({ entityType: 'tables', name: it.name }));
	progressCallback('tables', tables.length, 'done');

	const relations: RelationListItem[] = [
		...tables.map((it) => ({ name: it.name, kind: 'table' as const })),
		...relationRows.filter((it) => it.TABLE_TYPE === 'VIEW').map((it) => ({
			name: it.TABLE_NAME,
			kind: 'view' as const,
		})),
	];

	return {
		schema,
		tables,
		relations,
		defaultCharSet: schemaDefaults?.DEFAULT_CHARACTER_SET_NAME ?? null,
		defaultCollation: schemaDefaults?.DEFAULT_COLLATION_NAME ?? null,
	};
};

export type IntrospectCatalog = Awaited<ReturnType<typeof introspectCatalog>>;

/**
 * Columns, indexes and constraints of the given tables, and the given views.
 * `relations` is `catalog.relations` or a part of it.
 * Names are compared in SQL with the collation of INFORMATION_SCHEMA, which can ignore case, so the rows are matched
 * to the names exactly once more here.
 */
export const introspectDetails = async (
	db: DB,
	catalog: IntrospectCatalog,
	relations: RelationListItem[],
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
	options: {
		// also the foreign keys of other tables in the catalog that point at the given ones, in `referencingFks`
		referencingFks?: boolean;
		batchSizes?: BatchSizes;
	} = {},
) => {
	const batchSizes = options.batchSizes ?? {};
	const { schema } = catalog;
	const schemaSQL = sqlString(schema);

	const tableNames = new Set(relations.filter((it) => it.kind === 'table').map((it) => it.name));
	const viewNames = new Set(relations.filter((it) => it.kind === 'view').map((it) => it.name));
	const columnSources = relations.map((it) => it.name);
	const tableNamesSQL = sqlList(tableNames);
	const viewNamesSQL = sqlList(viewNames);
	const columnSourcesSQL = sqlList(columnSources);

	// indexes and primary keys: MySQL names every primary key PRIMARY, and lists its columns here like an index's
	progressCallback('indexes', 0, 'fetching');
	const indexesQuery = ifAny(tableNamesSQL, () =>
		traced(
			'indexes',
			queryCallback,
			batchQuery<{
				TABLE_NAME: string;
				INDEX_NAME: string;
				COLUMN_NAME: string;
				NON_UNIQUE: number;
				EXPRESSION: string | null | undefined; // MariaDB doesn't have this column, so we use * in query and handle it in code
				SEQ_IN_INDEX: number;
			}>(
				db,
				({ limit, cursor }) => `
				SELECT
					*
				FROM INFORMATION_SCHEMA.STATISTICS
				WHERE INFORMATION_SCHEMA.STATISTICS.TABLE_SCHEMA = ${schemaSQL}
					AND INFORMATION_SCHEMA.STATISTICS.TABLE_NAME IN (${tableNamesSQL})
					${
					cursor
						? `AND (CAST(TABLE_NAME AS BINARY) > ${sqlString(cursor.TABLE_NAME)} OR (CAST(TABLE_NAME AS BINARY) = ${
							sqlString(cursor.TABLE_NAME)
						}
							AND (CAST(INDEX_NAME AS BINARY) > ${sqlString(cursor.INDEX_NAME)} OR (CAST(INDEX_NAME AS BINARY) = ${
							sqlString(cursor.INDEX_NAME)
						}
							AND SEQ_IN_INDEX > ${Number(cursor.SEQ_IN_INDEX)}))))`
						: ''
				}
				ORDER BY CAST(TABLE_NAME AS BINARY), CAST(INDEX_NAME AS BINARY), SEQ_IN_INDEX
				LIMIT ${limit}
			`,
				(count) => {
					progressCallback('indexes', count, 'fetching');
				},
				batchSizes.indexes,
			),
		)).then((rows) => rows.filter((it) => tableNames.has(it.TABLE_NAME)));

	progressCallback('columns', 0, 'fetching');
	const columnsQuery = ifAny(columnSourcesSQL, () =>
		traced(
			'columns',
			queryCallback,
			batchQuery<{
				TABLE_NAME: string;
				COLUMN_NAME: string;
				IS_NULLABLE: string;
				COLUMN_TYPE: string;
				DATA_TYPE: string;
				COLUMN_DEFAULT: string | null;
				COLLATION_NAME: string;
				CHARACTER_SET_NAME: string;
				GENERATION_EXPRESSION: string;
				EXTRA: string;
				ORDINAL_POSITION: number;
			}>(
				db,
				({ limit, cursor }) => `
			SELECT
				TABLE_NAME,
				COLUMN_NAME,
				IS_NULLABLE,
				COLUMN_TYPE,
				DATA_TYPE,
				COLUMN_DEFAULT,
				COLLATION_NAME,
				CHARACTER_SET_NAME,
				GENERATION_EXPRESSION,
				EXTRA,
				ORDINAL_POSITION
			FROM INFORMATION_SCHEMA.COLUMNS
			WHERE TABLE_SCHEMA = ${schemaSQL}
				AND TABLE_NAME IN (${columnSourcesSQL})
				${
					cursor
						? `AND (CAST(TABLE_NAME AS BINARY) > ${sqlString(cursor.TABLE_NAME)} OR (CAST(TABLE_NAME AS BINARY) = ${
							sqlString(cursor.TABLE_NAME)
						} AND ORDINAL_POSITION > ${Number(cursor.ORDINAL_POSITION)}))`
						: ''
				}
			ORDER BY CAST(TABLE_NAME AS BINARY), ORDINAL_POSITION
			LIMIT ${limit}
		`,
				(count) => {
					progressCallback('columns', count, 'fetching');
				},
				batchSizes.columns,
			),
		));

	// With `referencingFks`, the foreign keys of other tables that point at the given ones come in the same query
	const fksWhere = options.referencingFks
		? `(kcu.TABLE_NAME IN (${tableNamesSQL})
			OR (kcu.REFERENCED_TABLE_SCHEMA = ${schemaSQL} AND kcu.REFERENCED_TABLE_NAME IN (${tableNamesSQL})))`
		: `kcu.TABLE_NAME IN (${tableNamesSQL})`;
	progressCallback('fks', 0, 'fetching');
	const fksQuery = ifAny(tableNamesSQL, () =>
		traced(
			'fks',
			queryCallback,
			batchQuery<{
				TABLE_SCHEMA: string;
				TABLE_NAME: string;
				CONSTRAINT_NAME: string;
				ORDINAL_POSITION: number;
				COLUMN_NAME: string;
				REFERENCED_TABLE_SCHEMA: string;
				REFERENCED_TABLE_NAME: string;
				REFERENCED_COLUMN_NAME: string;
				UPDATE_RULE: string;
				DELETE_RULE: string;
			}>(
				db,
				({ limit, cursor }) => `
			SELECT
				kcu.TABLE_SCHEMA,
				kcu.TABLE_NAME,
				kcu.CONSTRAINT_NAME,
				kcu.ORDINAL_POSITION,
				kcu.COLUMN_NAME,
				kcu.REFERENCED_TABLE_SCHEMA,
				kcu.REFERENCED_TABLE_NAME,
				kcu.REFERENCED_COLUMN_NAME,
				rc.UPDATE_RULE,
				rc.DELETE_RULE
			FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
			LEFT JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc ON kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA
			WHERE kcu.TABLE_SCHEMA = ${schemaSQL}
				AND ${fksWhere}
				AND kcu.CONSTRAINT_NAME != 'PRIMARY'
				AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
				${
					cursor
						? `AND (CAST(kcu.TABLE_NAME AS BINARY) > ${
							sqlString(cursor.TABLE_NAME)
						} OR (CAST(kcu.TABLE_NAME AS BINARY) = ${sqlString(cursor.TABLE_NAME)}
							AND (CAST(kcu.CONSTRAINT_NAME AS BINARY) > ${
							sqlString(cursor.CONSTRAINT_NAME)
						} OR (CAST(kcu.CONSTRAINT_NAME AS BINARY) = ${
							sqlString(cursor.CONSTRAINT_NAME)
						} AND kcu.ORDINAL_POSITION > ${Number(cursor.ORDINAL_POSITION)}))))`
						: ''
				}
			-- the columns of a key in their order
			ORDER BY CAST(kcu.TABLE_NAME AS BINARY), CAST(kcu.CONSTRAINT_NAME AS BINARY), kcu.ORDINAL_POSITION
			LIMIT ${limit}
		`,
				(count) => {
					progressCallback('fks', count, 'fetching');
				},
				batchSizes.fks,
			),
		));

	progressCallback('checks', 0, 'fetching');
	const checksQuery = ifAny(tableNamesSQL, () =>
		traced(
			'checks',
			queryCallback,
			// Check names are unique per schema in MySQL, but per table in MariaDB, which names a check of a column after
			// the column. MariaDB has CHECK_CONSTRAINTS.TABLE_NAME and MySQL does not, so `cc.*` reads it where there is
			// one and the rows of checks of other tables with the same name are dropped below.
			db.query<{
				TC_TABLE_NAME: string;
				TC_CONSTRAINT_NAME: string;
				TABLE_NAME: string | undefined;
				CHECK_CLAUSE: string;
			}>(`
			SELECT
				tc.TABLE_NAME AS TC_TABLE_NAME,
				tc.CONSTRAINT_NAME AS TC_CONSTRAINT_NAME,
				cc.*
			FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
			JOIN INFORMATION_SCHEMA.CHECK_CONSTRAINTS cc
				ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA
				AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME
			WHERE tc.CONSTRAINT_SCHEMA = ${schemaSQL}
				AND tc.TABLE_NAME IN (${tableNamesSQL})
				AND tc.CONSTRAINT_TYPE = 'CHECK';
		`),
		));

	progressCallback('views', 0, 'fetching');
	const viewsQuery = ifAny(viewNamesSQL, () =>
		traced(
			'views',
			queryCallback,
			batchQuery<{
				TABLE_NAME: string;
				VIEW_DEFINITION: string;
				CHECK_OPTION: string | null;
				SECURITY_TYPE: string;
			}>(
				db,
				({ limit, cursor }) =>
					`SELECT
					TABLE_NAME,
					VIEW_DEFINITION,
					CHECK_OPTION,
					SECURITY_TYPE
				FROM INFORMATION_SCHEMA.VIEWS
				WHERE TABLE_SCHEMA = ${schemaSQL}
					AND TABLE_NAME IN (${viewNamesSQL})
					${cursor ? `AND CAST(TABLE_NAME AS BINARY) > ${sqlString(cursor.TABLE_NAME)}` : ''}
				ORDER BY CAST(TABLE_NAME AS BINARY)
				LIMIT ${limit}`,
				(count) => {
					progressCallback('views', count, 'fetching');
				},
				batchSizes.views,
			),
		)).then((rows) => rows.filter((it) => viewNames.has(it.TABLE_NAME)));

	const [indexRows, columnsList, fksList, checksList, viewsList] = await Promise.all([
		indexesQuery,
		columnsQuery,
		fksQuery,
		checksQuery,
		viewsQuery,
	]);

	// INDEXES

	const idxs = indexRows.filter((it) => it.INDEX_NAME !== 'PRIMARY');
	const uniqueIndexRowsByColumn = groupBy(
		idxs.filter((it) => it.NON_UNIQUE === 0),
		(it) => JSON.stringify([it.TABLE_NAME, it.COLUMN_NAME]),
	);

	const groupedIndexes = idxs.reduce<Record<string, Index>>((acc, it) => {
		const name = it.INDEX_NAME;
		const table = it.TABLE_NAME;
		const column = it.COLUMN_NAME;
		const isUnique = it.NON_UNIQUE === 0;
		const expression = it.EXPRESSION;

		const key = `${table}:${name}`;

		if (key in acc) {
			const entry = acc[key];
			entry.columns.push({
				value: expression ? expression : column,
				isExpression: !!expression,
			});
		} else {
			acc[key] = {
				entityType: 'indexes',
				table,
				name,
				columns: [{
					value: expression ? expression : column,
					isExpression: !!expression,
				}],
				isUnique,
				algorithm: null,
				lock: null,
				using: null,
				nameExplicit: true,
			} satisfies Index;
		}
		return acc;
	}, {} as Record<string, Index>);

	const indexes: Index[] = Object.values(groupedIndexes);
	progressCallback('indexes', indexes.length, 'done');

	// COLUMNS

	const columns: InterimColumn[] = [];
	for (const column of columnsList) {
		if (!tableNames.has(column.TABLE_NAME)) continue;

		const table = column.TABLE_NAME;
		const name: string = column.COLUMN_NAME;
		const isNullable = column.IS_NULLABLE === 'YES'; // 'YES', 'NO'
		const columnType = column.COLUMN_TYPE; // varchar(256)
		const columnDefault: string | undefined = column.COLUMN_DEFAULT ?? undefined;
		const dbCollation: string = column.COLLATION_NAME;
		const dbCharSet: string = column.CHARACTER_SET_NAME;
		const generatedExpression: string = column.GENERATION_EXPRESSION;

		const extra = column.EXTRA ?? '';
		// const isDefaultAnExpression = extra.includes('DEFAULT_GENERATED'); // 'auto_increment', ''
		// const dataType = column.DATA_TYPE; // varchar
		// const isPrimary = column.COLUMN_KEY === 'PRI'; // 'PRI', ''
		// const numericPrecision = column.NUMERIC_PRECISION;
		// const numericScale = column.NUMERIC_SCALE;
		const isAutoincrement = extra === 'auto_increment';
		const onUpdateNow: boolean = extra.includes('on update CURRENT_TIMESTAMP');

		const onUpdateNowFspMatch = typeof extra === 'string'
			? extra.match(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\((\d+)\))?/i)
			: null;
		const onUpdateNowFsp = onUpdateNow && onUpdateNowFspMatch && onUpdateNowFspMatch[1]
			? Number(onUpdateNowFspMatch[1])
			: null;

		let changedType = columnType.replace('decimal(10,0)', 'decimal');

		if (columnType === 'bigint unsigned' && !isNullable && isAutoincrement) {
			const uniqueIdx = uniqueIndexRowsByColumn.get(JSON.stringify([table, name]));
			if (uniqueIdx && uniqueIdx.length === 1) {
				changedType = columnType.replace('bigint unsigned', 'serial');
			}
		}

		const def = parseDefaultValue(changedType, columnDefault);

		let charSet: string | null = dbCharSet;
		let collation: string | null = dbCollation;
		if (catalog.defaultCharSet === dbCharSet && catalog.defaultCollation === dbCollation) {
			charSet = null;
			collation = null;
		}

		columns.push({
			entityType: 'columns',
			table: table,
			name: name,
			type: changedType,
			notNull: !isNullable,
			autoIncrement: isAutoincrement,
			collation: collation,
			charSet: charSet,
			onUpdateNow,
			onUpdateNowFsp,
			default: def,
			generated: generatedExpression
				? {
					as: generatedExpression,
					type: extra === 'VIRTUAL GENERATED' ? 'virtual' : 'stored',
				}
				: null,
			isUnique: false,
			// If to create "unique + not null" column, mysql shows it as "PRI"
			// need to check by constraints only
			isPK: false,
			uniqueName: null,
		});
	}
	progressCallback('columns', columns.length, 'done');

	// PRIMARY KEYS

	// the rows come in the order of the columns in the key
	const tableToPKs = indexRows.filter((it) => it.INDEX_NAME === 'PRIMARY').reduce<Record<string, PrimaryKey>>(
		(acc, it) => {
			const table: string = it.TABLE_NAME;
			const column: string = it.COLUMN_NAME;

			if (table in acc) {
				acc[table].columns.push(column);
			} else {
				acc[table] = {
					entityType: 'pks',
					table,
					name: it.INDEX_NAME,
					columns: [column],
				};
			}
			return acc;
		},
		{} as Record<string, PrimaryKey>,
	);
	const pks: PrimaryKey[] = Object.values(tableToPKs);

	// FOREIGN KEYS

	// a foreign key of a given table goes to `fks`, even when it points at another given table or at its own table.
	// Others are in `referencingFks` when their table is in the catalog and they point at a given table.
	const catalogTableNames = new Set(catalog.tables.map((it) => it.name));
	const isOwn = (it: (typeof fksList)[number]) => tableNames.has(it.TABLE_NAME);
	const isReferencing = (it: (typeof fksList)[number]) =>
		!!options.referencingFks
		&& catalogTableNames.has(it.TABLE_NAME)
		&& it.REFERENCED_TABLE_SCHEMA === schema
		&& tableNames.has(it.REFERENCED_TABLE_NAME);

	const groupFKs = (rows: typeof fksList) =>
		Object.values(rows.reduce<Record<string, ForeignKey>>(
			(acc, it) => {
				const name = it.CONSTRAINT_NAME;
				const table: string = it.TABLE_NAME;
				const column: string = it.COLUMN_NAME;
				const refTable: string = it.REFERENCED_TABLE_NAME;
				const refColumn: string = it.REFERENCED_COLUMN_NAME;
				const updateRule: string = it.UPDATE_RULE;
				const deleteRule: string = it.DELETE_RULE;

				const key = `${table}:${name}`;

				if (key in acc) {
					const entry = acc[key];
					entry.columns.push(column);
					entry.columnsTo.push(refColumn);
				} else {
					acc[key] = {
						entityType: 'fks',
						name,
						table,
						tableTo: refTable,
						columns: [column],
						columnsTo: [refColumn],
						onDelete: deleteRule?.toUpperCase() as ForeignKey['onUpdate'] ?? 'NO ACTION',
						onUpdate: updateRule?.toUpperCase() as ForeignKey['onUpdate'] ?? 'NO ACTION',
						nameExplicit: true,
					} satisfies ForeignKey;
				}
				return acc;
			},
			{} as Record<string, ForeignKey>,
		));

	const fks = groupFKs(fksList.filter(isOwn));
	const referencingFks = groupFKs(fksList.filter((it) => !isOwn(it) && isReferencing(it)));
	progressCallback('fks', fks.length, 'done');

	// CHECKS

	const checks: CheckConstraint[] = checksList
		.filter((it) => tableNames.has(it.TC_TABLE_NAME))
		.filter((it) => it.TABLE_NAME === undefined || it.TABLE_NAME === it.TC_TABLE_NAME)
		.map((check) => ({
			entityType: 'checks',
			table: check.TC_TABLE_NAME,
			name: check.TC_CONSTRAINT_NAME,
			// MySQL escapes quotes and backslashes of the clause one more time. MariaDB, which has TABLE_NAME, does not.
			value: check.TABLE_NAME === undefined ? check.CHECK_CLAUSE.replace(/\\(.)/gs, '$1') : check.CHECK_CLAUSE,
		}));
	progressCallback('checks', checks.length, 'done');

	// VIEWS

	const columnsByTable = groupBy(columnsList, (it) => it.TABLE_NAME);
	// A view dropped after the VIEWS query fails its SHOW CREATE VIEW. It is left out, as if it was gone before:
	// on-demand callers report it as not found. Any other error is thrown.
	const createStatements = await Promise.all(
		viewsList.map((view) =>
			db.query(`SHOW CREATE VIEW ${sqlIdentifier(schema)}.${sqlIdentifier(view.TABLE_NAME)};`).then(
				([it]) => it as Record<string, string>,
				async (err) => {
					const [stillThere] = await db.query(
						`SELECT 1 FROM INFORMATION_SCHEMA.VIEWS
						WHERE TABLE_SCHEMA = ${schemaSQL} AND CAST(TABLE_NAME AS BINARY) = CAST(${
							sqlString(view.TABLE_NAME)
						} AS BINARY);`,
					);
					if (stillThere) throw err;
					return null;
				},
			)
		),
	);

	const views: View[] = [];
	const viewColumns: ViewColumn[] = [];
	for (const [i, view] of viewsList.entries()) {
		const createStatement = createStatements[i];
		if (!createStatement) continue;
		const name = view.TABLE_NAME;
		const definition = view.VIEW_DEFINITION;
		const checkOption = view.CHECK_OPTION;

		const withCheckOption = !checkOption || checkOption === 'NONE'
			? null
			: checkOption.toLowerCase();

		const sqlSecurity = view.SECURITY_TYPE.toLowerCase() as 'definer' | 'invoker';

		const algorithmMatch = createStatement['Create View']!.match(/ALGORITHM=([^ ]+)/);
		const algorithm = algorithmMatch ? algorithmMatch[1]!.toLowerCase() : null;

		for (const column of columnsByTable.get(name) ?? []) {
			const columnType = column['COLUMN_TYPE'].replace('decimal(10,0)', 'decimal');

			viewColumns.push({
				view: name,
				name: column['COLUMN_NAME'],
				notNull: column['IS_NULLABLE'] === 'NO',
				type: columnType,
			});
		}

		views.push({
			entityType: 'views',
			name,
			definition,
			algorithm: algorithm as View['algorithm'],
			sqlSecurity,
			withCheckOption: withCheckOption as 'local' | 'cascaded' | null,
		});
	}
	progressCallback('views', views.length, 'done');

	return { columns, indexes, pks, fks, referencingFks, checks, views, viewColumns };
};

export const fromDatabase = async (
	db: DB,
	schema: string,
	filter: EntityFilter,
	progressCallback: ProgressCallback = () => {},
	queryCallback: QueryCallback = () => {},
	batchSizes: BatchSizes = {},
): Promise<InterimSchema> => {
	const catalog = await introspectCatalog(db, schema, filter, progressCallback, queryCallback, batchSizes);
	const { columns, indexes, pks, fks, checks, views, viewColumns } = await introspectDetails(
		db,
		catalog,
		catalog.relations,
		progressCallback,
		queryCallback,
		{ batchSizes },
	);
	return { tables: catalog.tables, columns, pks, fks, checks, indexes, views, viewColumns };
};
