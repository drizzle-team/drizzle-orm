import { aliasedTable, aliasedTableSQL, getOriginalColumnFromAlias } from '~/alias.ts';
import { type CodecIdentifier, CodecsCollection, jsonObjectCodecs, type NormalizeCodec } from '~/codecs.ts';
import { Column } from '~/column.ts';
import { entityKind, is } from '~/entity.ts';
import { DrizzleError } from '~/errors.ts';
import type { TypedQueryBuilder } from '~/query-builders/query-builder.ts';
import {
	// AggregatedField,
	type AnyOne,
	type BuildRelationalQueryConfig,
	type BuildRelationalQueryResult,
	buildRqbColumns,
	collectSubquery,
	type DBQueryConfig,
	getTableAsAliasSQL,
	makeDefaultRqbMapper,
	makeJitRqbMapper,
	relationalQueryWhereToSQL,
	type RelationalRowsMapperGenerator,
	type RelationalWithSubqueries,
	relationExtrasToSQL,
	relationsOrderToSQL,
	relationToSQL,
	type RqbCustomColumn,
	type WithContainer,
} from '~/relations.ts';
import { commonStringChunks, StringChunk } from '~/sql/common-chunks.ts';
import type { Name, Placeholder } from '~/sql/index.ts';
import type { JsonArray, JsonObject } from '~/sql/sql.ts';
import { type Query, SQL, sql, type SQLChunk } from '~/sql/sql.ts';
import { chunkKindOf, chunkKinds, isChunk, isSQLWrapper, unqualifyColumns } from '~/sql/sql.ts';
import { ValueRows } from '~/sql/sql.ts';
import { resolveSQLiteTypeAlias, resolveUnionType, type SQLiteCodecs, type SQLiteType } from '~/sqlite-core/codecs.ts';
import { SQLiteColumn } from '~/sqlite-core/columns/index.ts';
import type {
	AnySQLiteSelectQueryBuilder,
	SQLiteDeleteConfig,
	SQLiteInsertConfig,
	SQLiteUpdateConfig,
} from '~/sqlite-core/query-builders/index.ts';
import { SQLiteTable } from '~/sqlite-core/table.ts';
import type { Subquery } from '~/subquery.ts';
import { getTableName, Qualifier, Table, TableColumns } from '~/table.ts';
import {
	getColumnFromDecoder,
	makeDefaultQueryMapper,
	makeJitQueryMapper,
	memoizeEscape,
	orderSelectedFields,
	type RowsMapperGenerator,
	type UpdateSet,
} from '~/utils.ts';
import { ViewBaseConfig } from '~/view-common.ts';
import { View } from '~/view.ts';
import type {
	SelectedFieldsOrdered,
	SQLiteSelectConfig,
	SQLiteSelectJoinConfig,
} from './query-builders/select.types.ts';
import type { SQLiteViewBase } from './view-base.ts';

export interface SQLiteDialectConfig {
	codecs?: SQLiteCodecs;
	useJitMappers?: boolean;
}

const escapeSQLiteName = memoizeEscape((name) => `"${name.replace(/"/g, '""')}"`);
// Stored separately - differ per dialect
const sqliteCommonStringChunks = {
	json: new StringChunk('json'),
	object: new StringChunk('_object('),
	groupArray: new StringChunk('_group_array(json_object('),
	groupArrayClose: new StringChunk('))'),
	relationFrom: new StringChunk(' as "r" from ('),
	relationClose: new StringChunk(') as "t") as '),
	jsonObjectOpen: new StringChunk('json_object('),
	jsonArrayOpen: new StringChunk('json_group_array('),
	jsonArrayClose: new StringChunk(')'),
} as const;

export interface SQLiteBuildRelationalQueryConfig
	extends Omit<BuildRelationalQueryConfig<DBQueryConfig<'many'>>, 'strategy'>
{
	jsonb: SQL;
}

export class SQLiteDialect {
	static readonly [entityKind]: string = 'SQLiteDialect';
	static [Symbol.hasInstance](value: unknown): boolean {
		return is(value, this);
	}

	readonly codecs: CodecsCollection<SQLiteType>;
	readonly mapperGenerators: {
		rows: RowsMapperGenerator;
		relationalRows: RelationalRowsMapperGenerator;
	};

	constructor(config?: SQLiteDialectConfig) {
		this.codecs = new CodecsCollection<SQLiteType>('sqlite', resolveSQLiteTypeAlias, config?.codecs);
		this.mapperGenerators = config?.useJitMappers
			? {
				rows: makeJitQueryMapper,
				relationalRows: makeJitRqbMapper,
			}
			: {
				rows: makeDefaultQueryMapper,
				relationalRows: makeDefaultRqbMapper,
			};
	}

	escapeName(name: string): string {
		return escapeSQLiteName(name);
	}

	escapeParam(_num: number): string {
		return '?';
	}

	escapeString(str: string): string {
		return `'${str.replace(/'/g, "''")}'`;
	}

	private collectJsonValue(
		collectTo: SQLChunk[],
		value: SQLChunk,
		decoder: Column | CodecIdentifier | undefined,
	): void {
		if (!decoder) {
			collectTo.push(value);
			return;
		}

		const { jsonSelectIdentifier, dimensions } = decoder as Column & RqbCustomColumn;
		// Codec bypass for custom columns with enabled legacy JSON api
		collectTo.push(
			jsonSelectIdentifier
				? jsonSelectIdentifier.call(decoder as Column, new SQL([value]), sql, dimensions)
				: this.codecs.apply(decoder, 'castInJson', value),
		);
	}

	private buildJsonField(field: unknown, collectTo: SQLChunk[]): void {
		const kind = chunkKindOf(field);
		if (isChunk(field, kind, chunkKinds.column)) {
			this.collectJsonValue(collectTo, field, field);
		} else if (isChunk(field, kind, chunkKinds.sql)) {
			this.collectJsonValue(collectTo, field, getColumnFromDecoder(field));
		} else if (isChunk(field, kind, chunkKinds.aliased)) {
			this.collectJsonValue(collectTo, field.isSelectionField ? field : field.sql, getColumnFromDecoder(field));
		} else if (isChunk(field, kind, chunkKinds.subquery)) {
			const value = field._.isWith
				? field
				: new SQL([commonStringChunks['('], field._.sql, commonStringChunks[')']]);
			const innerField = Object.values(field._.selectedFields)[0];
			const innerKind = chunkKindOf(innerField);

			if (
				isChunk(innerField, innerKind, chunkKinds.jsonObject) || isChunk(innerField, innerKind, chunkKinds.jsonArray)
			) {
				// Objects and arrays stored outside of JSON lose their JSON subtype and become text
				this.collectJsonValue(collectTo, sql`json(${value})`, jsonObjectCodecs.sqlite);
				return;
			}

			this.collectJsonValue(
				collectTo,
				value,
				isChunk(innerField, innerKind, chunkKinds.column)
					? innerField
					: isSQLWrapper(innerField)
					? getColumnFromDecoder(innerField)
					: undefined,
			);
		} else if (isChunk(field, kind, chunkKinds.jsonObject) || isChunk(field, kind, chunkKinds.jsonArray)) {
			// Objects and arrays stored outside of JSON lose their JSON subtype and become text
			const value = field.origin !== undefined && field.alias !== undefined
				? sql`json(${sql.identifier(field.origin)}.${sql.identifier(field.alias)})`
				: new SQL(
					isChunk(field, kind, chunkKinds.jsonObject) ? this.buildJsonObject(field) : this.buildJsonArray(field),
				);
			this.collectJsonValue(collectTo, value, jsonObjectCodecs.sqlite);
		} else if (isSQLWrapper(field)) {
			this.collectJsonValue(collectTo, field, getColumnFromDecoder(field));
		}
	}

	buildJsonObject = (object: JsonObject, collectTo: SQLChunk[] = []): SQLChunk[] => {
		const entries = Object.entries(object.selection);

		collectTo.push(sqliteCommonStringChunks.jsonObjectOpen);
		for (let i = 0; i < entries.length; ++i) {
			const [key, field] = entries[i]!;
			if (i > 0) collectTo.push(commonStringChunks[', ']);
			collectTo.push(new StringChunk(this.escapeString(key)), commonStringChunks[', ']);
			this.buildJsonField(field, collectTo);
		}
		collectTo.push(commonStringChunks[')']);

		return collectTo;
	};

	buildJsonArray = (array: JsonArray, collectTo: SQLChunk[] = []): SQLChunk[] => {
		collectTo.push(sqliteCommonStringChunks.jsonArrayOpen);
		this.buildJsonField(array.item, collectTo);
		collectTo.push(sqliteCommonStringChunks.jsonArrayClose);

		return collectTo;
	};

	private buildWithCTE(queries: Subquery[] | undefined): SQL | undefined {
		if (!queries?.length) return undefined;

		const queriesLen = queries.length;
		const withSqlChunks: SQLChunk[] = new Array(queriesLen + 1);
		let writeIdx = 0;
		withSqlChunks[writeIdx++] = commonStringChunks['with '];

		for (let i = 0; i < queriesLen; ++i) {
			const w = queries[i]!;
			withSqlChunks[writeIdx++] = (i < queriesLen - 1)
				? sql`${sql.identifier(w._.alias)} as (${w._.sql}), `
				: sql`${sql.identifier(w._.alias)} as (${w._.sql}) `;
		}

		return new SQL(withSqlChunks);
	}

	buildDeleteQuery({
		table,
		where,
		returning,
		withList,
		limit,
		orderBy,
	}: SQLiteDeleteConfig): SQL {
		const withSql = this.buildWithCTE(withList);

		const returningSql = returning
			? sql` returning ${this.buildSelection(returning, { isSingleTable: true, table })}`
			: undefined;

		const whereSql = where ? sql` where ${where}` : undefined;

		const orderBySql = this.buildOrderBy(orderBy);

		const limitSql = this.buildLimit(limit);

		return sql`${withSql}delete from ${table}${whereSql}${returningSql}${orderBySql}${limitSql}`;
	}

	buildUpdateSet(table: SQLiteTable, set: UpdateSet): SQL {
		const tableColumns = table[Table.Symbol.Columns];

		const columnNames = Object.keys(tableColumns).filter(
			(colName) =>
				set[colName] !== undefined
				|| tableColumns[colName]?.onUpdateFn !== undefined,
		);

		const setLength = columnNames.length;
		const setArr: SQLChunk[] = new Array(setLength);

		for (let i = 0; i < columnNames.length; ++i) {
			const colName = columnNames[i]!;
			const col = tableColumns[colName]!;

			let value;
			if (set[colName] !== undefined) {
				value = set[colName];
			} else {
				const updateRes = col.onUpdateFn?.();
				value = is(updateRes, SQL) ? updateRes : sql.param(updateRes, col);
			}

			setArr[i] = i < setLength - 1
				? sql`${sql.identifier(col.name)} = ${value}, `
				: sql`${sql.identifier(col.name)} = ${value}`;
		}

		return new SQL(setArr);
	}

	buildUpdateQuery({
		table,
		set,
		where,
		returning,
		withList,
		joins,
		from,
		limit,
		orderBy,
	}: SQLiteUpdateConfig): SQL {
		const withSql = this.buildWithCTE(withList);

		const setSql = this.buildUpdateSet(table, set);

		const fromSql = from && new SQL([commonStringChunks[' from '], this.buildFromTable(from)]);

		const joinsSql = this.buildJoins(joins);

		const returningSql = returning
			? sql` returning ${this.buildSelection(returning, { isSingleTable: true, table })}`
			: undefined;

		const whereSql = where ? sql` where ${where}` : undefined;

		const orderBySql = this.buildOrderBy(orderBy);

		const limitSql = this.buildLimit(limit);

		return sql`${withSql}update ${table} set ${setSql}${fromSql}${joinsSql}${whereSql}${returningSql}${orderBySql}${limitSql}`;
	}

	/**
	 * Builds selection SQL with provided fields/expressions
	 *
	 * Examples:
	 *
	 * `select <selection> from`
	 *
	 * `insert ... returning <selection>`
	 *
	 * If `isSingleTable` is true, then columns won't be prefixed with table name
	 */
	private buildSelection(
		fields: SelectedFieldsOrdered,
		{ isSingleTable = false, table }: {
			isSingleTable?: boolean;
			table?: SQLiteTable | SQLiteViewBase | SQL | Subquery;
		} = {},
	): SQL {
		const { length: columnsLen } = fields;
		const chunks: SQLChunk[] = [];
		const tableKind = chunkKindOf(table);
		const tableName = table
			? isChunk(table, tableKind, chunkKinds.sql) || isChunk(table, tableKind, chunkKinds.subquery)
				? undefined
				: (table[Table.Symbol.IsAlias] || table[Table.Symbol.Schema] === undefined
					? table[Table.Symbol.Name]
					: `${table[Table.Symbol.Schema]}.${table[Table.Symbol.Name]}`)
			: undefined;

		for (let i = 0; i < columnsLen; ++i) {
			const { field, fieldType } = fields[i]!;

			switch (fieldType) {
				case 'Column': {
					let name: Name | Column;
					if (isSingleTable) {
						name = field.isAlias
							? sql.identifier(getOriginalColumnFromAlias(field).name)
							: sql.identifier(field.name);
					} else {
						name = field.isAlias ? getOriginalColumnFromAlias(field) : field;
					}

					chunks.push(field.isAlias ? sql`${name} as ${field}` : name);

					break;
				}
				case 'SQL.Aliased': {
					if (field.isSelectionField) {
						const query = !isSingleTable && field.origin !== undefined
							? sql`${sql.identifier(field.origin)}.${sql.identifier(field.fieldAlias)}`
							: sql.identifier(field.fieldAlias);
						chunks.push(query);
					} else {
						if (isSingleTable && tableName !== undefined) {
							const { queryChunks } = field.sql;
							const newChunks: SQLChunk[] = new Array(queryChunks.length);
							let abort = false;

							for (let i = 0; i < queryChunks.length; ++i) {
								const c = queryChunks[i]!;
								if (is(c, Column)) {
									const { table } = c;
									const columnTableName = table[Table.Symbol.IsAlias] || table[Table.Symbol.Schema] === undefined
										? table[Table.Symbol.Name]
										: `${table[Table.Symbol.Schema]}.${table[Table.Symbol.Name]}`;
									if (columnTableName !== tableName) {
										abort = true;
										break;
									}

									newChunks[i] = sql.identifier(c.name);
								} else {
									newChunks[i] = c;
								}
							}

							if (abort) {
								chunks.push(
									field.sql,
								);
							} else {
								const newSql = new SQL(newChunks);

								if (field.sql.shouldInlineParams) newSql.inlineParams();
								chunks.push(
									newSql,
								);
							}
						} else {
							chunks.push(
								field.sql,
							);
						}

						chunks.push(sql` as ${sql.identifier(field.fieldAlias)}`);
					}

					break;
				}
				case 'SQL': {
					if (isSingleTable && tableName !== undefined) {
						const { queryChunks } = field;
						const newChunks: SQLChunk[] = new Array(queryChunks.length);
						let abort = false;

						for (let i = 0; i < queryChunks.length; ++i) {
							const c = queryChunks[i]!;
							if (is(c, Column)) {
								const { table } = c;
								const columnTableName = table[Table.Symbol.IsAlias] || table[Table.Symbol.Schema] === undefined
									? table[Table.Symbol.Name]
									: `${table[Table.Symbol.Schema]}.${table[Table.Symbol.Name]}`;
								if (columnTableName !== tableName) {
									abort = true;
									break;
								}

								newChunks[i] = sql.identifier(c.name);
							} else {
								newChunks[i] = c;
							}
						}

						if (abort) {
							chunks.push(field);
						} else {
							const newSql = new SQL(newChunks);
							if (field.shouldInlineParams) newSql.inlineParams();
							chunks.push(newSql);
						}
					} else chunks.push(field);

					break;
				}
				case 'Subquery': {
					if (!field._.isWith) {
						const inner = sql`(${field._.sql})`;
						chunks.push(
							sql`${inner} ${sql.identifier(field._.alias)}`,
						);
					} else {
						chunks.push(field);
					}

					break;
				}
				case 'JsonObject':
				case 'JsonArray': {
					if (field.origin !== undefined && field.alias !== undefined) {
						const query = !isSingleTable
							? sql`${sql.identifier(field.origin)}.${sql.identifier(field.alias)}`
							: sql.identifier(field.alias);
						chunks.push(query);
						break;
					}

					if (fieldType === 'JsonObject') this.buildJsonObject(field, chunks);
					else this.buildJsonArray(field, chunks);

					if (field.alias !== undefined) chunks.push(commonStringChunks[' as '], sql.identifier(field.alias));
					break;
				}
			}

			if (i < columnsLen - 1) {
				chunks.push(commonStringChunks[', ']);
			}
		}

		return new SQL(chunks);
	}

	private buildJoins(
		joins: SQLiteSelectJoinConfig[] | undefined,
	): SQL | undefined {
		if (!joins || joins.length === 0) {
			return undefined;
		}

		const joinsArray: SQLChunk[] = [];

		if (joins) {
			for (const [index, joinMeta] of joins.entries()) {
				if (index === 0) {
					joinsArray.push(commonStringChunks[' ']);
				}
				const table = joinMeta.table;
				const onSql = joinMeta.on ? sql` on ${joinMeta.on}` : undefined;

				if (is(table, SQLiteTable)) {
					joinsArray.push(
						sql`${new StringChunk(joinMeta.joinType)} join ${
							table[Table.Symbol.IsAlias] ? aliasedTableSQL(table) : table
						}${onSql}`,
					);
				} else if (is(table, View)) {
					const viewName = table[ViewBaseConfig].name;
					const viewSchema = table[ViewBaseConfig].schema;
					const origViewName = table[ViewBaseConfig].originalName;
					const alias = viewName === origViewName ? undefined : joinMeta.alias;
					joinsArray.push(
						sql`${new StringChunk(joinMeta.joinType)} join ${
							viewSchema ? sql`${sql.identifier(viewSchema)}.` : undefined
						}${sql.identifier(origViewName)}${alias && sql` ${sql.identifier(alias)}`}${onSql}`,
					);
				} else {
					joinsArray.push(
						sql`${new StringChunk(joinMeta.joinType)} join ${table}${onSql}`,
					);
				}
				if (index < joins.length - 1) {
					joinsArray.push(commonStringChunks[' ']);
				}
			}
		}

		return new SQL(joinsArray);
	}

	private buildLimit(limit: number | Placeholder | undefined): SQL | undefined {
		return limit === undefined
			? undefined
			: sql` limit ${limit}`;
	}

	private buildOrderBy(
		orderBy: (SQLiteColumn | SQL | SQL.Aliased)[] | undefined,
	): SQL | undefined {
		const orderByList: SQLChunk[] = [];

		if (orderBy) {
			for (const [index, orderByValue] of orderBy.entries()) {
				orderByList.push(orderByValue);

				if (index < orderBy.length - 1) {
					orderByList.push(commonStringChunks[', ']);
				}
			}
		}

		return orderByList.length > 0
			? sql` order by ${sql.join(orderByList)}`
			: undefined;
	}

	private buildFromTable(
		table: SQL | Subquery | SQLiteViewBase | SQLiteTable | undefined,
	): SQL | Subquery | SQLiteViewBase | SQLiteTable | undefined {
		if (is(table, Table) && table[Table.Symbol.IsAlias]) return aliasedTableSQL(table);

		if (is(table, View) && table[ViewBaseConfig].isAlias) {
			let fullName = sql`${sql.identifier(table[ViewBaseConfig].originalName)}`;
			if (table[ViewBaseConfig].schema) {
				fullName = sql`${sql.identifier(table[ViewBaseConfig].schema)}.${fullName}`;
			}
			return sql`${fullName} ${sql.identifier(table[ViewBaseConfig].name)}`;
		}

		return table;
	}

	buildSelectQuery({
		withList,
		fields,
		fieldsFlat,
		where,
		having,
		table,
		joins,
		orderBy,
		groupBy,
		limit,
		offset,
		distinct,
		setOperators,
	}: SQLiteSelectConfig): SQL {
		const fieldsList = fieldsFlat ?? orderSelectedFields<SQLiteColumn>(fields, undefined, this.codecs);

		const tableKind = chunkKindOf(table);
		const ownTableName = isChunk(table, tableKind, chunkKinds.subquery)
			? table._.alias
			: isChunk(table, tableKind, chunkKinds.view)
			? table[ViewBaseConfig].name
			: isChunk(table, tableKind, chunkKinds.sql)
			? undefined
			: getTableName(table);
		for (const f of fieldsList) {
			if (
				is(f.field, Column)
				&& getTableName(f.field.table) !== ownTableName
				&& !((table) =>
					joins?.some(
						({ alias }) =>
							alias
								=== (table[Table.Symbol.IsAlias]
									? getTableName(table)
									: table[Table.Symbol.BaseName]),
					))(f.field.table)
			) {
				const tableName = getTableName(f.field.table);
				throw new Error(
					`Your "${
						f.path.join(
							'->',
						)
					}" field references a column "${tableName}"."${f.field.name}", but the table "${tableName}" is not part of the query! Did you forget to join it?`,
				);
			}
		}

		const isSingleTable = !joins || joins.length === 0;

		const withSql = this.buildWithCTE(withList);

		const distinctSql = distinct ? sql` distinct` : undefined;

		const selection = this.buildSelection(fieldsList, {
			isSingleTable,
			table,
		});

		const tableSql = this.buildFromTable(table);

		const joinsSql = this.buildJoins(joins);

		const whereSql = where ? sql` where ${where}` : undefined;

		const havingSql = having ? sql` having ${having}` : undefined;

		const groupByList: SQLChunk[] = [];
		if (groupBy) {
			for (const [index, groupByValue] of groupBy.entries()) {
				groupByList.push(groupByValue);

				if (index < groupBy.length - 1) {
					groupByList.push(commonStringChunks[', ']);
				}
			}
		}

		const groupBySql = groupByList.length > 0
			? sql` group by ${sql.join(groupByList)}`
			: undefined;

		const orderBySql = this.buildOrderBy(orderBy);

		const limitSql = this.buildLimit(limit);

		const offsetSql = offset === undefined ? undefined : sql` offset ${offset}`;

		const finalQuery =
			sql`${withSql}select${distinctSql} ${selection} from ${tableSql}${joinsSql}${whereSql}${groupBySql}${havingSql}${orderBySql}${limitSql}${offsetSql}`;

		if (setOperators.length > 0) {
			return this.buildSetOperations(finalQuery, fieldsList, setOperators);
		}

		return finalQuery;
	}

	buildSetOperations(
		leftSelect: SQL,
		outputSelection: SelectedFieldsOrdered,
		setOperators: SQLiteSelectConfig['setOperators'],
	): SQL {
		const operandTypes: (Set<SQLiteType> | undefined)[] = [];
		for (let i = 0; i < setOperators.length; ++i) {
			const setOperator = setOperators[i]!;

			leftSelect = this.buildSetOperationQuery({ leftSelect, setOperator });

			const rightSelection = orderSelectedFields(setOperator.rightSelect.getSelectedFields());
			for (let j = 0; j < outputSelection.length; ++j) {
				const l = outputSelection[j]!;
				const lPath = l.path.join('.');
				const r = rightSelection.find((e) => e.path.join('.') === lPath)!; // Equivalency of selections is a pre-requisite for unions

				const lc = (l.codecOverride ?? l.column?.codec) as SQLiteType | undefined;
				const rc = (r.codecOverride ?? r.column?.codec) as SQLiteType | undefined;

				if (i === 0 && lc) (operandTypes[j] = new Set<SQLiteType>()).add(l.column?.codec as SQLiteType ?? lc);
				if (rc) (operandTypes[j] ??= new Set()).add(r.column?.codec as SQLiteType ?? rc);
				l.codecOverride = lc && rc ? resolveUnionType(lc, rc) : lc;
			}
		}

		for (let i = 0; i < outputSelection.length; ++i) {
			const out = outputSelection[i]!;
			if (!out.codecOverride) continue;

			const types = operandTypes[i];
			// `blob:bigint` rows arrive as blobs (objects: `Buffer`, `Uint8Array`, `ArrayBuffer`, byte arrays), `numeric:bigint`
			// rows as numbers, bigints or text - unions of both are decoded per row by the storage class they came in
			if (types?.has('blob:bigint') && types.has('numeric:bigint')) {
				const fromBlob = this.codecs.get(out.column!, 'normalize', 'blob:bigint') as NormalizeCodec | undefined;
				const fromNumeric = this.codecs.get(out.column!, 'normalize', 'numeric:bigint') as NormalizeCodec | undefined;
				if (fromBlob && fromNumeric) {
					out.codec = (value: unknown) => typeof value === 'object' ? fromBlob(value) : fromNumeric(value);
					continue;
				}
			}

			out.codec = this.codecs.get(out.column!, 'normalize', out.codecOverride as SQLiteType);
		}

		return leftSelect;
	}

	buildSetOperationQuery({
		leftSelect,
		setOperator: { type, isAll, rightSelect, limit, orderBy, offset },
	}: {
		leftSelect: SQL;
		setOperator: SQLiteSelectConfig['setOperators'][number];
	}): SQL {
		// SQLite doesn't support parenthesis in set operations
		const leftChunk = sql`${leftSelect.getSQL()} `;
		const rightChunk = sql`${rightSelect.getSQL()}`;

		let orderBySql;
		if (orderBy && orderBy.length > 0) {
			const orderByValues: (SQL<unknown> | Name)[] = [];

			// The next bit is necessary because the sql operator replaces ${table.column} with `table`.`column`
			// which is invalid Sql syntax, Table from one of the SELECTs cannot be used in global ORDER clause
			for (const singleOrderBy of orderBy) {
				if (is(singleOrderBy, SQLiteColumn)) {
					orderByValues.push(sql.identifier(singleOrderBy.name));
				} else if (is(singleOrderBy, SQL)) {
					orderByValues.push(sql`${unqualifyColumns(singleOrderBy)}`);
				} else {
					orderByValues.push(sql`${singleOrderBy}`);
				}
			}

			orderBySql = sql` order by ${sql.join(orderByValues, commonStringChunks[', '])}`;
		}

		const limitSql = limit === undefined
			? undefined
			: sql` limit ${limit}`;

		const operatorChunk = new StringChunk(`${type} ${isAll ? 'all ' : ''}`);

		const offsetSql = offset === undefined ? undefined : sql` offset ${offset}`;

		return sql`${leftChunk}${operatorChunk}${rightChunk}${orderBySql}${limitSql}${offsetSql}`;
	}

	buildInsertQuery({
		table,
		values: valuesOrSelect,
		onConflict,
		returning,
		withList,
		select,
		columnList,
	}: SQLiteInsertConfig): SQL {
		// const isSingleValue = values.length === 1;
		const columns: Record<string, SQLiteColumn> = table[Table.Symbol.Columns];

		const colEntries: [string, SQLiteColumn][] = columnList
			? columnList.map((name) => [name, columns[name]!])
			: Object.entries(columns);
		const colEntriesFiltered: [string, SQLiteColumn][] = select && !is(valuesOrSelect, SQL)
			? Object
				.keys((valuesOrSelect as TypedQueryBuilder<any>).getSelectedFields())
				.map((key) => [key, columns[key]] as [string, SQLiteColumn])
			: colEntries.filter(([_, col]) => !col.shouldDisableInsert());

		const insertOrderArr: SQLChunk[] = new Array(colEntriesFiltered.length * 2 + 1);
		let writeIdx = 0;
		insertOrderArr[writeIdx++] = commonStringChunks['('];
		for (let i = 0; i < colEntriesFiltered.length; ++i) {
			const [, { name }] = colEntriesFiltered[i]!;
			insertOrderArr[writeIdx++] = sql.identifier(name);

			if (i < colEntriesFiltered.length - 1) insertOrderArr[writeIdx++] = commonStringChunks[', '];
		}
		insertOrderArr[writeIdx++] = commonStringChunks[')'];
		const insertOrder = new SQL(insertOrderArr);

		let valuesSqlList: SQLChunk[];

		if (select) {
			valuesSqlList = [(valuesOrSelect as AnySQLiteSelectQueryBuilder | SQL).getSQL()];
		} else {
			const values = valuesOrSelect as Record<string, unknown>[];
			const cells: unknown[] = new Array(values.length * colEntriesFiltered.length);

			let writeIdx = 0;

			for (let valueIndex = 0; valueIndex < values.length; ++valueIndex) {
				const value = values[valueIndex]!;

				for (let i = 0; i < colEntriesFiltered.length; ++i) {
					const [fieldName, col] = colEntriesFiltered[i]!;
					const colValue = value[fieldName];
					if (colValue === undefined) {
						if (col.defaultFn !== undefined) {
							cells[writeIdx++] = col.defaultFn();
							// eslint-disable-next-line unicorn/no-negated-condition
						} else if (col.default !== null && col.default !== undefined) {
							cells[writeIdx++] = col.default;
							// eslint-disable-next-line unicorn/no-negated-condition
						} else if (col.onUpdateFn !== undefined) {
							cells[writeIdx++] = col.onUpdateFn();
						} else {
							cells[writeIdx++] = commonStringChunks['null'];
						}
					} else {
						cells[writeIdx++] = colValue;
					}
				}
			}

			valuesSqlList = [commonStringChunks['values '], new ValueRows(cells, colEntriesFiltered.map(([, col]) => col))];
		}

		const withSql = this.buildWithCTE(withList);

		const valuesSql = new SQL(valuesSqlList);

		const returningSql = returning
			? sql` returning ${this.buildSelection(returning, { isSingleTable: true, table })}`
			: undefined;

		const onConflictSql = onConflict?.length ? sql.join(onConflict) : undefined;

		// if (isSingleValue && valuesSqlList.length === 0){
		// 	return sql`insert into ${table} default values ${onConflictSql}${returningSql}`;
		// }

		return sql`${withSql}insert into ${table} ${insertOrder} ${valuesSql}${onConflictSql}${returningSql}`;
	}

	sqlToQuery(sql: SQL, invokeSource?: 'indexes' | undefined): Query {
		return sql.toQuery({
			escapeName: this.escapeName,
			escapeParam: this.escapeParam,
			escapeString: this.escapeString,
			buildJsonObject: this.buildJsonObject,
			buildJsonArray: this.buildJsonArray,
			codecs: this.codecs,
			invokeSource,
		});
	}

	buildRelationalQuery(
		config: Omit<SQLiteBuildRelationalQueryConfig, 'through'>,
	): BuildRelationalQueryResult {
		const chunks: SQLChunk[] = [];
		const selection = this.collectRelationalQuery(config, chunks);

		return {
			sql: new SQL(chunks),
			selection,
		};
	}

	private collectRelationalQuery({
		schema,
		table,
		tableConfig,
		queryConfig: config,
		relationWhere,
		mode,
		nested,
		errorPath,
		depth,
		through,
		jsonb,
		withSubqueries,
	}: SQLiteBuildRelationalQueryConfig, collectTo: SQLChunk[]): BuildRelationalQueryResult['selection'] {
		const selection: BuildRelationalQueryResult['selection'] = [];
		const isSingle = mode === 'first';
		const params = config === true ? undefined : config;
		const currentPath = errorPath ?? '';
		const currentDepth = depth ?? 0;
		const collector: RelationalWithSubqueries = withSubqueries ?? { subqueries: new Map() };
		if (!currentDepth) {
			collectSubquery(collector, table);
			table = aliasedTable(table, `d${currentDepth}`);
		}
		const tableRef = table[Qualifier];

		const limit = isSingle ? 1 : params?.limit;
		const offset = params?.offset;

		const { sql: where } = relationalQueryWhereToSQL(
			table,
			params,
			tableConfig.relations,
			schema,
			collector,
			relationWhere,
		);
		const order = params?.orderBy
			? relationsOrderToSQL(table, params.orderBy, tableConfig.relations, schema, collector)
			: undefined;

		const withParam = params ? (params as WithContainer).with : undefined;
		const withKeys: string[] = [];
		if (withParam) {
			for (const key of Object.keys(withParam)) {
				if (withParam[key]) withKeys.push(key);
			}
		}

		// Reserved for `with` clause, filled once all subqueries are collected
		const withIdx = currentDepth ? -1 : collectTo.length;
		if (!currentDepth) collectTo.push(undefined);

		collectTo.push(commonStringChunks['select ']);
		const hasColumns = buildRqbColumns(
			tableRef,
			tableConfig.table[TableColumns],
			selection,
			!!nested,
			tableConfig.name,
			this.codecs,
			collectTo,
			params?.columns,
		);
		let selected = hasColumns ? 1 : 0;
		if (params?.extras) {
			const mark = collectTo.length;
			if (selected) collectTo.push(commonStringChunks[', ']);
			const extras = relationExtrasToSQL(table, params.extras, this.codecs, !!nested, collectTo);
			selection.push(...extras.selection);
			if (extras.sql) ++selected;
			else collectTo.length = mark;
		}

		if (!selected && !withKeys.length) {
			throw new DrizzleError({
				message: `No fields selected for table "${tableConfig.name}"${currentPath ? ` ("${currentPath}")` : ''}`,
			});
		}

		for (const k of withKeys) {
			const join = withParam![k]!;

			const relation = tableConfig.relations[k];
			if (!relation) throw new DrizzleError({ message: `Unknown relation "${tableConfig.name}" -> "${k}"` });
			const isSingle = relation.relationType === 'one';
			collectSubquery(collector, relation.targetTable);
			collectSubquery(collector, relation.throughTable);

			const targetTable = aliasedTable(
				relation.targetTable,
				`d${currentDepth + 1}`,
			);
			const throughTable = relation.throughTable
				? aliasedTable(relation.throughTable, `tr${currentDepth}`)
				: undefined;

			const { filter, joinCondition } = relationToSQL(
				relation,
				table,
				targetTable,
				throughTable,
			);

			if (selected++) collectTo.push(commonStringChunks[', ']);
			// Reserved for JSON of relation's fields, known once relation's query is built
			const jsonIdx = collectTo.length;
			collectTo.push(undefined, sqliteCommonStringChunks.relationFrom);
			const innerSelection = this.collectRelationalQuery({
				table: targetTable,
				mode: isSingle ? 'first' : 'many',
				schema,
				queryConfig: join as DBQueryConfig,
				tableConfig: schema[relation.targetTableName]!,
				relationWhere: filter,
				nested: true,
				errorPath: `${currentPath.length ? `${currentPath}.` : ''}${k}`,
				depth: currentDepth + 1,
				withSubqueries: collector,
				through: throughTable ? { table: throughTable, condition: joinCondition! } : undefined,
				jsonb,
			}, collectTo);
			collectTo.push(sqliteCommonStringChunks.relationClose, sql.identifier(k));

			const jsonChunks: SQLChunk[] = [
				commonStringChunks['(select '],
				nested ? jsonb : sqliteCommonStringChunks.json,
				isSingle ? sqliteCommonStringChunks.object : sqliteCommonStringChunks.groupArray,
			];
			for (let i = 0; i < innerSelection.length; ++i) {
				const s = innerSelection[i]!;
				if (i) jsonChunks.push(commonStringChunks[', ']);
				jsonChunks.push(new StringChunk(this.escapeString(s.key)), commonStringChunks[', ']);
				if (s.selection) {
					jsonChunks.push(jsonb, commonStringChunks['('], sql.identifier(s.key), commonStringChunks[')']);
				} else {
					jsonChunks.push(sql.identifier(s.key));
				}
			}
			jsonChunks.push(isSingle ? commonStringChunks[')'] : sqliteCommonStringChunks.groupArrayClose);
			collectTo[jsonIdx] = new SQL(jsonChunks);

			selection.push({
				field: targetTable,
				fieldType: 'Nested',
				key: k,
				selection: innerSelection,
				isArray: !isSingle,
				isOptional: ((relation as AnyOne).optional ?? false)
					|| (join !== true
						&& !!(join as Exclude<typeof join, boolean | undefined>)
							.where),
			});
		}

		collectTo.push(commonStringChunks[' from ']);
		getTableAsAliasSQL(table, collectTo);
		if (through) {
			collectTo.push(commonStringChunks[' inner join ']);
			getTableAsAliasSQL(through.table, collectTo);
			collectTo.push(commonStringChunks[' on '], ...through.condition);
		}
		if (where) collectTo.push(commonStringChunks[' where '], ...where);
		if (order) collectTo.push(commonStringChunks[' order by '], ...order);
		if (limit !== undefined) collectTo.push(commonStringChunks[' limit '], limit as SQLChunk);
		if (offset !== undefined) collectTo.push(commonStringChunks[' offset '], offset as SQLChunk);

		if (withIdx !== -1) collectTo[withIdx] = this.buildWithCTE([...collector.subqueries.values()]);

		return selection;
	}
}
