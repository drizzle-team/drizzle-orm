import { entityKind, is } from '~/entity.ts';
import type { TypedQueryBuilder } from '~/query-builders/query-builder.ts';
import type { SelectResultFields } from '~/query-builders/select.types.ts';
import type { Placeholder, Query, SQLWrapper } from '~/sql/sql.ts';
import { SQL, sql } from '~/sql/sql.ts';
import type { SQLiteDialect } from '~/sqlite-core/dialect.ts';
import type { IndexColumn } from '~/sqlite-core/indexes.ts';
import type { SQLitePreparedQuery } from '~/sqlite-core/session.ts';
import type { SQLiteSession } from '~/sqlite-core/session.ts';
import { SQLiteTable } from '~/sqlite-core/table.ts';
import type { Subquery } from '~/subquery.ts';
import { type InferInsertModel, Table } from '~/table.ts';
import { type Assume, type DrizzleTypeError, mapUpdateSet, orderSelectedFields } from '~/utils.ts';
import type { AnySQLiteColumn, SQLiteColumn } from '../columns/common.ts';
import { QueryBuilder } from './query-builder.ts';
import type { SelectedFieldsOrdered, SelectedFieldsReturning } from './select.types.ts';
import type { SQLiteUpdateSetSource } from './update.ts';

export interface SQLiteInsertConfig<TTable extends SQLiteTable = SQLiteTable> {
	table: TTable;
	values: Record<string, unknown>[] | TypedQueryBuilder<SQLiteInsertSelection<TTable>> | SQL;
	withList?: Subquery[];
	onConflict?: SQL[];
	returning?: SelectedFieldsOrdered;
	select?: boolean;
	columnList?: string[];
}

export type SQLiteInsertValue<
	TTable extends SQLiteTable,
	TColumnsList extends string[] | 'all' = 'all',
	TModel extends Record<string, any> = InferInsertModel<TTable>,
> =
	& {
		[K in keyof TModel as TColumnsList extends 'all' ? K : Extract<K, TColumnsList[number]>]:
			| TModel[K]
			| SQL
			| Placeholder;
	}
	& {};

export type SQLiteInsertSelection<
	TTable extends SQLiteTable,
	TColumnsList extends string[] | 'all' = 'all',
	TModel extends Record<string, unknown> = InferInsertModel<TTable>,
> =
	& {
		[K in keyof TModel as TColumnsList extends 'all' ? K : Extract<K, TColumnsList[number]>]:
			| AnySQLiteColumn
			| SQL
			| SQL.Aliased
			| TModel[K];
	}
	& {};

export type NoDuplicateColumns<
	T extends readonly unknown[],
	TSeen = never,
> = T extends readonly [infer Head, ...infer Tail] ? [
		Head extends TSeen ? DrizzleTypeError<`Duplicate columns are not allowed in insert selection: "${Head & string}"`>
			: Head,
		...NoDuplicateColumns<Tail, TSeen | Head>,
	]
	: T;

export type ValidateInsertSelectionKey<
	TTable extends SQLiteTable,
	TSelection extends SQLiteInsertSelection<any>,
	K extends keyof TSelection,
> = K extends keyof InferInsertModel<TTable> ? TSelection[K]
	: K extends keyof InferInsertModel<TTable, { override: true }> ? DrizzleTypeError<
			`Column "${
				& K
				& string}" in table "${TTable['_'][
				'name'
			]}" is a generated column - manual value insertion restricted`
		>
	: DrizzleTypeError<`Column "${K & string}" does not exist in table "${TTable['_']['name']}"`>;

export type NoUnknownKeysInInsertSelection<
	TTable extends SQLiteTable,
	TSelection extends SQLiteInsertSelection<any>,
	TColumnList extends string[] | 'all' = 'all',
> = {
	[K in keyof TSelection]: TColumnList extends string[]
		? K extends TColumnList[number] ? ValidateInsertSelectionKey<TTable, TSelection, K>
		: DrizzleTypeError<`Column "${K & string}" is not included in the insert column selection`>
		: ValidateInsertSelectionKey<TTable, TSelection, K>;
};

export interface SQLiteInsertBuilderConstructor {
	new(
		table: SQLiteTable,
		values: SQLiteInsertConfig['values'],
		session: SQLiteSession<any, any>,
		dialect: SQLiteDialect,
		withList?: Subquery[],
		select?: boolean,
		columnList?: string[],
	): AnySQLiteInsert;
}

export class SQLiteInsertBuilder<
	TTable extends SQLiteTable,
	TRunResult,
	TColumnList extends string[] | 'all' = 'all',
	THKT extends SQLiteInsertHKTBase = SQLiteInsertQueryBuilderHKT,
> {
	static readonly [entityKind]: string = 'SQLiteInsertBuilder';
	static [Symbol.hasInstance](value: unknown): boolean {
		return is(value, this);
	}

	constructor(
		protected table: TTable,
		protected session: SQLiteSession<any, any>,
		protected dialect: SQLiteDialect,
		private withList?: Subquery[],
		private columnList?: string[],
		private builder: SQLiteInsertBuilderConstructor = SQLiteInsertBase,
	) {}

	values(value: SQLiteInsertValue<TTable, TColumnList>): SQLiteInsertKind<THKT, TTable, TRunResult>;
	values(values: SQLiteInsertValue<TTable, TColumnList>[]): SQLiteInsertKind<THKT, TTable, TRunResult>;
	values(
		values: SQLiteInsertValue<TTable, TColumnList> | SQLiteInsertValue<TTable, TColumnList>[],
	): SQLiteInsertKind<THKT, TTable, TRunResult> {
		values = Array.isArray(values) ? values : [values];
		if (values.length === 0) {
			throw new Error('values() must be called with at least one value');
		}
		// if (values.length > 1 && values.some((t) => Object.keys(t).length === 0)) {
		// 	throw new Error(
		// 		`One of the values you want to insert is empty. In SQLite you can insert only one empty object per statement. For this case Drizzle with use "INSERT INTO ... DEFAULT VALUES" syntax`,
		// 	);
		// }

		return new this.builder(
			this.table,
			values,
			this.session,
			this.dialect,
			this.withList,
			false,
			this.columnList,
		) as any;
	}

	select<TSelection extends SQLiteInsertSelection<TTable, TColumnList>>(
		selectQuery: (
			qb: QueryBuilder,
		) => TypedQueryBuilder<NoUnknownKeysInInsertSelection<TTable, TSelection, TColumnList>>,
	): SQLiteInsertKind<THKT, TTable, TRunResult, undefined, true>;
	select(
		selectQuery: (qb: QueryBuilder) => SQL,
	): SQLiteInsertKind<THKT, TTable, TRunResult, undefined, true>;
	select(selectQuery: SQL): SQLiteInsertKind<THKT, TTable, TRunResult, undefined, true>;
	select<TSelection extends SQLiteInsertSelection<TTable, TColumnList>>(
		selectQuery: TypedQueryBuilder<NoUnknownKeysInInsertSelection<TTable, TSelection, TColumnList>>,
	): SQLiteInsertKind<THKT, TTable, TRunResult, undefined, true>;
	select(
		selectQuery:
			| SQL
			| TypedQueryBuilder<
				NoUnknownKeysInInsertSelection<TTable, SQLiteInsertSelection<TTable, TColumnList>, TColumnList>
			>
			| ((qb: QueryBuilder) =>
				| TypedQueryBuilder<
					NoUnknownKeysInInsertSelection<TTable, SQLiteInsertSelection<TTable, TColumnList>, TColumnList>
				>
				| SQL),
	): SQLiteInsertKind<THKT, TTable, TRunResult, undefined, true> {
		const select = typeof selectQuery === 'function' ? selectQuery(new QueryBuilder()) : selectQuery;
		if (!is(select, SQL)) {
			const insertCols = Object.keys(this.table[Table.Symbol.Columns]);
			const selected = Object.keys(select._.selectedFields);

			for (const col of selected) {
				if (!insertCols.includes(col)) {
					throw new Error(
						`Insert select error: column "${col}" does not exist in table "${this.table[Table.Symbol.Name]}"`,
					);
				}
			}
		}

		return new this.builder(
			this.table,
			select,
			this.session,
			this.dialect,
			this.withList,
			true,
			this.columnList,
		) as any;
	}
}

export interface SQLiteInsertHKTBase {
	table: unknown;
	resultType: unknown;
	runResult: unknown;
	returning: unknown;
	mayReturnEmpty: boolean;
	dynamic: boolean;
	excludedMethods: string;
	result: unknown;
	_type: unknown;
}

export interface SQLiteInsertQueryBuilderHKT extends SQLiteInsertHKTBase {
	_type: SQLiteInsertBase<
		SQLiteInsertQueryBuilderHKT,
		Assume<this['table'], SQLiteTable>,
		this['runResult'],
		this['returning'],
		this['mayReturnEmpty'],
		this['dynamic'],
		this['excludedMethods']
	>;
}

export type SQLiteInsertKind<
	T extends SQLiteInsertHKTBase,
	TTable extends SQLiteTable,
	TRunResult,
	TReturning = undefined,
	TMayReturnEmpty extends boolean = false,
	TDynamic extends boolean = false,
	TExcludedMethods extends string = never,
> = (T & {
	table: TTable;
	runResult: TRunResult;
	returning: TReturning;
	mayReturnEmpty: TMayReturnEmpty;
	dynamic: TDynamic;
	excludedMethods: TExcludedMethods;
})['_type'];

export type SQLiteInsertWithout<T extends AnySQLiteInsert, TDynamic extends boolean, K extends keyof T & string> =
	TDynamic extends true ? T
		: Omit<
			SQLiteInsertKind<
				T['_']['hkt'],
				T['_']['table'],
				T['_']['runResult'],
				T['_']['returning'],
				T['_']['mayReturnEmpty'],
				TDynamic,
				T['_']['excludedMethods'] | K
			>,
			T['_']['excludedMethods'] | K
		>;

export type SQLiteInsertReturning<
	T extends AnySQLiteInsert,
	TDynamic extends boolean,
	TSelectedFields extends SelectedFieldsReturning,
> = SQLiteInsertWithout<
	SQLiteInsertKind<
		T['_']['hkt'],
		T['_']['table'],
		T['_']['runResult'],
		SelectResultFields<TSelectedFields>,
		T['_']['mayReturnEmpty'],
		TDynamic,
		T['_']['excludedMethods']
	>,
	TDynamic,
	'returning'
>;

export type SQLiteInsertReturningAll<
	T extends AnySQLiteInsert,
	TDynamic extends boolean,
> = SQLiteInsertWithout<
	SQLiteInsertKind<
		T['_']['hkt'],
		T['_']['table'],
		T['_']['runResult'],
		T['_']['table']['$inferSelect'],
		T['_']['mayReturnEmpty'],
		TDynamic,
		T['_']['excludedMethods']
	>,
	TDynamic,
	'returning'
>;

export type SQLiteInsertOnConflict<
	T extends AnySQLiteInsert,
	TDynamic extends boolean,
	TMayReturnEmpty extends boolean,
> = [TDynamic] extends [false] ? SQLiteInsertWithout<
		SQLiteInsertKind<
			T['_']['hkt'],
			T['_']['table'],
			T['_']['runResult'],
			T['_']['returning'],
			TMayReturnEmpty,
			false,
			T['_']['excludedMethods']
		>,
		false,
		never
	>
	: SQLiteInsertKind<
		T['_']['hkt'],
		T['_']['table'],
		T['_']['runResult'],
		T['_']['returning'],
		TMayReturnEmpty,
		true,
		never
	>;

export type SQLiteInsertOnConflictDoUpdateConfig<T extends AnySQLiteInsert> = {
	target: IndexColumn | IndexColumn[];
	/** @deprecated - use either `targetWhere` or `setWhere` */
	where?: SQL;
	// TODO: add tests for targetWhere and setWhere
	targetWhere?: SQL;
	setWhere?: SQL;
	set: SQLiteUpdateSetSource<T['_']['table']>;
};

export type SQLiteInsertDynamic<T extends AnySQLiteInsert> = SQLiteInsertKind<
	T['_']['hkt'],
	T['_']['table'],
	T['_']['runResult'],
	T['_']['returning'],
	T['_']['mayReturnEmpty'],
	true,
	never
>;

export type AnySQLiteInsert = SQLiteInsertBase<any, any, any, any, any, any, any>;

export type SQLiteInsert<
	TTable extends SQLiteTable = SQLiteTable,
	TRunResult = unknown,
	TReturning = any,
> = SQLiteInsertBase<SQLiteInsertQueryBuilderHKT, TTable, TRunResult, TReturning, boolean, true, never>;

export interface SQLiteInsertBase<
	THKT extends SQLiteInsertHKTBase,
	TTable extends SQLiteTable,
	TRunResult,
	TReturning = undefined,
	TMayReturnEmpty extends boolean = false,
	TDynamic extends boolean = false,
	TExcludedMethods extends string = never,
> extends SQLWrapper {
	readonly _: {
		readonly dialect: 'sqlite';
		readonly hkt: THKT;
		readonly table: TTable;
		readonly runResult: TRunResult;
		readonly returning: TReturning;
		readonly mayReturnEmpty: TMayReturnEmpty;
		readonly dynamic: TDynamic;
		readonly excludedMethods: TExcludedMethods;
		readonly result: TReturning extends undefined ? TRunResult : TReturning[];
	};
}

export class SQLiteInsertBase<
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	THKT extends SQLiteInsertHKTBase,
	TTable extends SQLiteTable,
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	TRunResult,
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	TReturning = undefined,
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	TMayReturnEmpty extends boolean = false,
	TDynamic extends boolean = false,
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	TExcludedMethods extends string = never,
> implements SQLWrapper {
	static readonly [entityKind]: string = 'SQLiteInsert';
	static [Symbol.hasInstance](value: unknown): boolean {
		return is(value, this);
	}

	/** @internal */
	config: SQLiteInsertConfig<TTable>;

	constructor(
		table: TTable,
		values: SQLiteInsertConfig['values'],
		protected session: SQLiteSession<any, any>,
		protected dialect: SQLiteDialect,
		withList?: Subquery[],
		select?: boolean,
		columnList?: string[],
	) {
		this.config = { table, values: values as any, withList, select, columnList };
	}

	/**
	 * Adds a `returning` clause to the query.
	 *
	 * Calling this method will return the specified fields of the inserted rows. If no fields are specified, all fields will be returned.
	 *
	 * See docs: {@link https://orm.drizzle.team/docs/insert#insert-returning}
	 *
	 * @example
	 * ```ts
	 * // Insert one row and return all fields
	 * const insertedCar: Car[] = await db.insert(cars)
	 *   .values({ brand: 'BMW' })
	 *   .returning();
	 *
	 * // Insert one row and return only the id
	 * const insertedCarId: { id: number }[] = await db.insert(cars)
	 *   .values({ brand: 'BMW' })
	 *   .returning({ id: cars.id });
	 * ```
	 */
	returning(): SQLiteInsertReturningAll<this, TDynamic>;
	returning<TSelectedFields extends SelectedFieldsReturning>(
		fields: TSelectedFields,
	): SQLiteInsertReturning<this, TDynamic, TSelectedFields>;
	returning(
		fields: SelectedFieldsReturning = this.config.table[SQLiteTable.Symbol.Columns],
	): SQLiteInsertWithout<AnySQLiteInsert, TDynamic, 'returning'> {
		this.config.returning = orderSelectedFields<SQLiteColumn>(fields, undefined, this.dialect.codecs);
		return this as any;
	}

	/**
	 * Adds an `on conflict do nothing` clause to the query.
	 *
	 * Calling this method simply avoids inserting a row as its alternative action.
	 *
	 * See docs: {@link https://orm.drizzle.team/docs/insert#on-conflict-do-nothing}
	 *
	 * @param config The `target` and `where` clauses.
	 *
	 * @example
	 * ```ts
	 * // Insert one row and cancel the insert if there's a conflict
	 * await db.insert(cars)
	 *   .values({ id: 1, brand: 'BMW' })
	 *   .onConflictDoNothing();
	 *
	 * // Explicitly specify conflict target
	 * await db.insert(cars)
	 *   .values({ id: 1, brand: 'BMW' })
	 *   .onConflictDoNothing({ target: cars.id });
	 * ```
	 */
	onConflictDoNothing(
		config: { target?: IndexColumn | IndexColumn[]; where?: SQL } = {},
	): SQLiteInsertOnConflict<this, TDynamic, true> {
		if (!this.config.onConflict) this.config.onConflict = [];

		if (config.target === undefined) {
			this.config.onConflict.push(sql` on conflict do nothing`);
		} else {
			const targetSql = Array.isArray(config.target) ? sql`${config.target}` : sql`${[config.target]}`;
			const whereSql = config.where ? sql` where ${config.where}` : sql``;
			this.config.onConflict.push(sql` on conflict ${targetSql}${whereSql} do nothing`);
		}
		return this as any;
	}

	/**
	 * Adds an `on conflict do update` clause to the query.
	 *
	 * Calling this method will update the existing row that conflicts with the row proposed for insertion as its alternative action.
	 *
	 * See docs: {@link https://orm.drizzle.team/docs/insert#upserts-and-conflicts}
	 *
	 * @param config The `target`, `set` and `where` clauses.
	 *
	 * @example
	 * ```ts
	 * // Update the row if there's a conflict
	 * await db.insert(cars)
	 *   .values({ id: 1, brand: 'BMW' })
	 *   .onConflictDoUpdate({
	 *     target: cars.id,
	 *     set: { brand: 'Porsche' }
	 *   });
	 *
	 * // Upsert with 'where' clause
	 * await db.insert(cars)
	 *   .values({ id: 1, brand: 'BMW' })
	 *   .onConflictDoUpdate({
	 *     target: cars.id,
	 *     set: { brand: 'newBMW' },
	 *     where: sql`${cars.createdAt} > '2023-01-01'::date`,
	 *   });
	 * ```
	 */
	onConflictDoUpdate(
		config: SQLiteInsertOnConflictDoUpdateConfig<this> & { where?: undefined; setWhere?: undefined },
	): SQLiteInsertOnConflict<this, TDynamic, this['_']['mayReturnEmpty']>;
	onConflictDoUpdate(config: SQLiteInsertOnConflictDoUpdateConfig<this>): SQLiteInsertOnConflict<this, TDynamic, true>;
	onConflictDoUpdate(
		config: SQLiteInsertOnConflictDoUpdateConfig<this>,
	): SQLiteInsertOnConflict<this, TDynamic, boolean> {
		if (config.where && (config.targetWhere || config.setWhere)) {
			throw new Error(
				'You cannot use both "where" and "targetWhere"/"setWhere" at the same time - "where" is deprecated, use "targetWhere" or "setWhere" instead.',
			);
		}

		if (!this.config.onConflict) this.config.onConflict = [];

		const whereSql = config.where ? sql` where ${config.where}` : undefined;
		const targetWhereSql = config.targetWhere ? sql` where ${config.targetWhere}` : undefined;
		const setWhereSql = config.setWhere ? sql` where ${config.setWhere}` : undefined;
		const targetSql = Array.isArray(config.target) ? sql`${config.target}` : sql`${[config.target]}`;
		const setSql = this.dialect.buildUpdateSet(this.config.table, mapUpdateSet(this.config.table, config.set));
		this.config.onConflict.push(
			sql` on conflict ${targetSql}${targetWhereSql} do update set ${setSql}${whereSql}${setWhereSql}`,
		);
		return this as any;
	}

	getSQL(): SQL {
		return this.dialect.buildInsertQuery(this.config);
	}

	toSQL(): Query {
		return this.dialect.sqlToQuery(this.getSQL());
	}

	$dynamic(): SQLiteInsertDynamic<this> {
		return this as any;
	}

	/**
	 * Prepares the query on the session, for every runtime. The runtime's builder narrows the return type.
	 *
	 * @internal
	 */
	_prepare(prepare = false): SQLitePreparedQuery {
		return this.session.prepareQuery(
			this.dialect.sqlToQuery(this.getSQL()),
			'arrays',
			prepare,
			this.config.returning ? 'all' : 'run',
			this.config.returning ? this.dialect.mapperGenerators.rows(this.config.returning, undefined) : undefined,
		);
	}
}
