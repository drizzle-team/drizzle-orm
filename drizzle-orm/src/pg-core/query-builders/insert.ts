import { entityKind, is } from '~/entity.ts';
import type { PgDialect } from '~/pg-core/dialect.ts';
import type { IndexColumn } from '~/pg-core/indexes.ts';
import type {
	PgBasePreparedQuery,
	PgQueryResultHKT,
	PgQueryResultKind,
	PgRunnableQueryMethods,
	PgSession,
} from '~/pg-core/session.ts';
import type { PgTable, TableConfig } from '~/pg-core/table.ts';
import type { TypedQueryBuilder } from '~/query-builders/query-builder.ts';
import type { QueryRuntimeHKT } from '~/query-builders/runtime.ts';
import type { SelectResultFields } from '~/query-builders/select.types.ts';
import { SelectionProxyHandler } from '~/selection-proxy.ts';
import type { ColumnsSelection, CommentInput, Placeholder, Query, SQLWrapper } from '~/sql/sql.ts';
import { SQL, sql } from '~/sql/sql.ts';
import type { Subquery } from '~/subquery.ts';
import type { InferInsertModel } from '~/table.ts';
import { getTableName, Table } from '~/table.ts';
import { type Assume, type DrizzleTypeError, mapUpdateSet, orderSelectedFields } from '~/utils.ts';
import type { AnyPgColumn, PgColumn } from '../columns/common.ts';
import { prepareMutation } from './prepare.ts';
import { QueryBuilder } from './query-builder.ts';
import type { SelectedFieldsOrdered, SelectedFieldsReturning } from './select.types.ts';
import type { PgUpdateSetSource } from './update.ts';

export interface PgInsertConfig<TTable extends PgTable = PgTable> {
	table: TTable;
	values: Record<string, unknown>[] | TypedQueryBuilder<PgInsertSelection<TTable>> | SQL;
	withList?: Subquery[];
	onConflict?: SQL;
	returningFields?: SelectedFieldsReturning;
	returning?: SelectedFieldsOrdered;
	shape?: any;
	select?: boolean;
	columnList?: string[];
	overridingSystemValue_?: boolean;
	comment?: SQL;
}

export type PgInsertValue<
	TTable extends PgTable<TableConfig>,
	OverrideT extends boolean = false,
	TColumnsList extends string[] | 'all' = 'all',
	TModel extends Record<string, any> = InferInsertModel<TTable, { override: OverrideT }>,
> =
	& {
		[K in keyof TModel as TColumnsList extends 'all' ? K : Extract<K, TColumnsList[number]>]:
			| TModel[K]
			| SQL
			| Placeholder;
	}
	& {};

export type PgInsertSelection<
	TTable extends PgTable<TableConfig>,
	OverrideT extends boolean = false,
	TColumnsList extends string[] | 'all' = 'all',
	TModel extends Record<string, unknown> = InferInsertModel<TTable, { override: OverrideT }>,
> =
	& {
		[K in keyof TModel as TColumnsList extends 'all' ? K : Extract<K, TColumnsList[number]>]:
			| AnyPgColumn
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
	TTable extends PgTable<TableConfig>,
	TSelection extends PgInsertSelection<any, any>,
	OverrideT extends boolean,
	K extends keyof TSelection,
> = K extends keyof InferInsertModel<TTable, { override: OverrideT }> ? TSelection[K]
	: K extends keyof InferInsertModel<TTable, { override: true }> ? DrizzleTypeError<
			`Column "${
				& K
				& string}" in table "${TTable['_'][
				'name'
			]}" is a generated column. Use \`.overridingSystemValue()\` to manually insert into this column`
		>
	: DrizzleTypeError<`Column "${K & string}" does not exist in table "${TTable['_']['name']}"`>;

export type NoUnknownKeysInInsertSelection<
	TTable extends PgTable<TableConfig>,
	TSelection extends PgInsertSelection<any, any>,
	OverrideT extends boolean = false,
	TColumnList extends string[] | 'all' = 'all',
> = {
	[K in keyof TSelection]: TColumnList extends string[]
		? K extends TColumnList[number] ? ValidateInsertSelectionKey<TTable, TSelection, OverrideT, K>
		: DrizzleTypeError<`Column "${K & string}" is not included in the insert column selection`>
		: ValidateInsertSelectionKey<TTable, TSelection, OverrideT, K>;
};

export interface PgInsertBuilderConstructor {
	new(
		table: PgTable,
		values: PgInsertConfig['values'],
		session: PgSession,
		dialect: PgDialect,
		withList?: Subquery[],
		select?: boolean,
		columnList?: string[],
		overridingSystemValue_?: boolean,
	): AnyPgInsert;
}

export class PgInsertBuilder<
	TTable extends PgTable,
	TQueryResult extends PgQueryResultHKT,
	TColumnList extends string[] | 'all' = 'all',
	OverrideT extends boolean = false,
	TBuilderHKT extends PgInsertHKTBase = PgInsertHKT,
> {
	static readonly [entityKind]: string = 'PgInsertBuilder';
	static [Symbol.hasInstance](value: unknown): boolean {
		return is(value, this);
	}

	constructor(
		private table: TTable,
		private session: PgSession,
		private dialect: PgDialect,
		private withList?: Subquery[],
		private overridingSystemValue_?: boolean,
		private columnList?: string[],
		private builder: PgInsertBuilderConstructor = PgInsertBase,
	) {}

	overridingSystemValue(): Omit<
		PgInsertBuilder<TTable, TQueryResult, TColumnList, true, TBuilderHKT>,
		'overridingSystemValue'
	> {
		this.overridingSystemValue_ = true;
		return this as any;
	}

	values(value: PgInsertValue<TTable, OverrideT, TColumnList>): PgInsertKind<TBuilderHKT, TTable, TQueryResult>;
	values(value: PgInsertValue<TTable, OverrideT, TColumnList>[]): PgInsertKind<TBuilderHKT, TTable, TQueryResult>;
	values(
		values: PgInsertValue<TTable, OverrideT, TColumnList> | PgInsertValue<TTable, OverrideT, TColumnList>[],
	): PgInsertKind<TBuilderHKT, TTable, TQueryResult> {
		values = Array.isArray(values) ? values : [values] as any[];
		if (values.length === 0) {
			throw new Error('values() must be called with at least one value');
		}

		const builder = new this.builder(
			this.table,
			values,
			this.session,
			this.dialect,
			this.withList,
			false,
			this.columnList,
			this.overridingSystemValue_,
		);

		return builder as any;
	}

	select<TSelection extends PgInsertSelection<TTable, OverrideT, TColumnList>>(
		selectQuery: (
			qb: QueryBuilder,
		) => TypedQueryBuilder<NoUnknownKeysInInsertSelection<TTable, TSelection, OverrideT, TColumnList>>,
	): PgInsertKind<TBuilderHKT, TTable, TQueryResult>;
	select(selectQuery: (qb: QueryBuilder) => SQL): PgInsertKind<TBuilderHKT, TTable, TQueryResult>;
	select(selectQuery: SQL): PgInsertBase<TBuilderHKT, TTable, TQueryResult>;
	select<TSelection extends PgInsertSelection<TTable, OverrideT, TColumnList>>(
		selectQuery: TypedQueryBuilder<NoUnknownKeysInInsertSelection<TTable, TSelection, OverrideT, TColumnList>>,
	): PgInsertKind<TBuilderHKT, TTable, TQueryResult>;
	select(
		selectQuery:
			| SQL
			| TypedQueryBuilder<
				NoUnknownKeysInInsertSelection<
					TTable,
					PgInsertSelection<TTable, OverrideT, TColumnList>,
					OverrideT,
					TColumnList
				>
			>
			| ((qb: QueryBuilder) =>
				| TypedQueryBuilder<
					NoUnknownKeysInInsertSelection<
						TTable,
						PgInsertSelection<TTable, OverrideT, TColumnList>,
						OverrideT,
						TColumnList
					>
				>
				| SQL),
	): PgInsertKind<TBuilderHKT, TTable, TQueryResult> {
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

		const builder = new this.builder(
			this.table,
			select,
			this.session,
			this.dialect,
			this.withList,
			true,
			this.columnList,
			this.overridingSystemValue_,
		) as any;

		return builder as any;
	}
}

export interface PgInsertHKTBase {
	/** How the builder's runtime wraps its results */
	runtime: QueryRuntimeHKT;
	table: unknown;
	queryResult: unknown;
	selectedFields: unknown;
	returning: unknown;
	dynamic: boolean;
	excludedMethods: string;
	result: unknown;
	_type: unknown;
}

export interface PgInsertHKT extends PgInsertHKTBase {
	_type: PgInsertBase<
		PgInsertHKT,
		Assume<this['table'], PgTable>,
		Assume<this['queryResult'], PgQueryResultHKT>,
		this['selectedFields'],
		this['returning'],
		this['dynamic'],
		this['excludedMethods']
	>;
}

export type PgInsertKind<
	T extends PgInsertHKTBase,
	TTable extends PgTable,
	TQueryResult extends PgQueryResultHKT,
	TSelectedFields extends ColumnsSelection | undefined = undefined,
	TReturning extends Record<string, unknown> | undefined = undefined,
	TDynamic extends boolean = false,
	TExcludedMethods extends string = never,
> = (T & {
	table: TTable;
	queryResult: TQueryResult;
	selectedFields: TSelectedFields;
	returning: TReturning;
	dynamic: TDynamic;
	excludedMethods: TExcludedMethods;
})['_type'];

export type PgInsertWithout<T extends AnyPgInsert, TDynamic extends boolean, K extends string> = TDynamic extends true
	? T
	: Omit<
		PgInsertKind<
			T['_']['hkt'],
			T['_']['table'],
			T['_']['queryResult'],
			T['_']['selectedFields'],
			T['_']['returning'],
			TDynamic,
			T['_']['excludedMethods'] | K
		>,
		T['_']['excludedMethods'] | K
	>;

export type PgInsertReturning<
	T extends AnyPgInsert,
	TDynamic extends boolean,
	TSelectedFields extends SelectedFieldsReturning,
> = T extends any ? PgInsertWithout<
		PgInsertKind<
			T['_']['hkt'],
			T['_']['table'],
			T['_']['queryResult'],
			TSelectedFields,
			SelectResultFields<TSelectedFields>,
			TDynamic,
			T['_']['excludedMethods']
		>,
		TDynamic,
		'returning'
	>
	: never;

export type PgInsertReturningAll<T extends AnyPgInsert, TDynamic extends boolean> = T extends any ? PgInsertWithout<
		PgInsertKind<
			T['_']['hkt'],
			T['_']['table'],
			T['_']['queryResult'],
			T['_']['table']['_']['columns'],
			T['_']['table']['$inferSelect'],
			TDynamic,
			T['_']['excludedMethods']
		>,
		TDynamic,
		'returning'
	>
	: never;

export interface PgOnConflictDoUpdateConfig<TTable extends PgTable> {
	target: IndexColumn | IndexColumn[];
	/** @deprecated use either `targetWhere` or `setWhere` */
	where?: SQL;
	// TODO: add tests for targetWhere and setWhere
	targetWhere?: SQL;
	setWhere?: SQL;
	set: PgUpdateSetSource<TTable>;
}

export interface PgInsertOnConflictDoUpdateConfig<T extends AnyPgInsert>
	extends PgOnConflictDoUpdateConfig<T['_']['table']>
{}

export interface PgOnConflictDoNothingConfig {
	target?: IndexColumn | IndexColumn[];
	where?: SQL;
}

const conflictTarget = (dialect: PgDialect, target: IndexColumn | IndexColumn[]) =>
	sql.raw(
		Array.isArray(target)
			? target.map((it) => dialect.escapeName(it.name)).join(',')
			: dialect.escapeName(target.name),
	);

/** What follows `on conflict` for `onConflictDoNothing(config)`: shared by insert() and bulkInsert() */
export function onConflictDoNothingSql(dialect: PgDialect, config: PgOnConflictDoNothingConfig = {}): SQL {
	if (config.target === undefined) return sql`do nothing`;
	const whereSql = config.where ? sql` where ${config.where}` : undefined;
	return sql`(${conflictTarget(dialect, config.target)})${whereSql} do nothing`;
}

/** What follows `on conflict` for `onConflictDoUpdate(config)`: shared by insert() and bulkInsert() */
export function onConflictDoUpdateSql<TTable extends PgTable>(
	dialect: PgDialect,
	table: TTable,
	config: PgOnConflictDoUpdateConfig<TTable>,
): SQL {
	if (config.where && (config.targetWhere || config.setWhere)) {
		throw new Error(
			'You cannot use both "where" and "targetWhere"/"setWhere" at the same time - "where" is deprecated, use "targetWhere" or "setWhere" instead.',
		);
	}
	const whereSql = config.where ? sql` where ${config.where}` : undefined;
	const targetWhereSql = config.targetWhere ? sql` where ${config.targetWhere}` : undefined;
	const setWhereSql = config.setWhere ? sql` where ${config.setWhere}` : undefined;
	const setSql = dialect.buildUpdateSet(table, mapUpdateSet(table, config.set));
	return sql`(${
		conflictTarget(dialect, config.target)
	})${targetWhereSql} do update set ${setSql}${whereSql}${setWhereSql}`;
}

export type PgInsertDynamic<T extends AnyPgInsert> = PgInsertKind<
	T['_']['hkt'],
	T['_']['table'],
	T['_']['queryResult'],
	T['_']['selectedFields'],
	T['_']['returning'],
	true,
	never
>;

export type AnyPgInsert = PgInsertBase<any, any, any, any, any, any, any>;

export type PgInsert<
	TTable extends PgTable = PgTable,
	TQueryResult extends PgQueryResultHKT = PgQueryResultHKT,
	TSelectedFields extends ColumnsSelection | undefined = ColumnsSelection | undefined,
	TReturning extends Record<string, unknown> | undefined = Record<string, unknown> | undefined,
> = PgInsertBase<PgInsertHKT, TTable, TQueryResult, TSelectedFields, TReturning, true, never>;

export interface PgInsertBase<
	THKT extends PgInsertHKTBase,
	TTable extends PgTable,
	TQueryResult extends PgQueryResultHKT,
	TSelectedFields = undefined,
	TReturning = undefined,
	TDynamic extends boolean = false,
	TExcludedMethods extends string = never,
> extends
	TypedQueryBuilder<
		TSelectedFields,
		TReturning extends undefined ? PgQueryResultKind<TQueryResult, never> : TReturning[]
	>,
	SQLWrapper,
	PgRunnableQueryMethods<
		THKT['runtime'],
		TReturning extends undefined ? PgQueryResultKind<TQueryResult, never> : TReturning[]
	>
{
	readonly _: {
		readonly dialect: 'pg';
		readonly hkt: THKT;
		readonly table: TTable;
		readonly queryResult: TQueryResult;
		readonly selectedFields: TSelectedFields;
		readonly returning: TReturning;
		readonly dynamic: TDynamic;
		readonly excludedMethods: TExcludedMethods;
		readonly result: TReturning extends undefined ? PgQueryResultKind<TQueryResult, never> : TReturning[];
	};
}

export class PgInsertBase<
	// oxlint-disable-next-line no-unused-vars
	THKT extends PgInsertHKTBase,
	TTable extends PgTable,
	TQueryResult extends PgQueryResultHKT,
	TSelectedFields = undefined,
	TReturning = undefined,
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	TDynamic extends boolean = false,
	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	TExcludedMethods extends string = never,
> implements
	TypedQueryBuilder<
		TSelectedFields,
		TReturning extends undefined ? PgQueryResultKind<TQueryResult, never> : TReturning[]
	>,
	SQLWrapper
{
	static readonly [entityKind]: string = 'PgInsert';
	static [Symbol.hasInstance](value: unknown): boolean {
		return is(value, this);
	}

	protected config: PgInsertConfig<TTable>;

	constructor(
		table: TTable,
		values: PgInsertConfig['values'],
		protected session: PgSession,
		protected dialect: PgDialect,
		withList?: Subquery[],
		select?: boolean,
		columnList?: string[],
		overridingSystemValue_?: boolean,
	) {
		this.config = { table, values: values as any, withList, select, columnList, overridingSystemValue_ };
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
	returning(): PgInsertReturningAll<this, TDynamic>;
	returning<TSelectedFields extends SelectedFieldsReturning>(
		fields: TSelectedFields,
	): PgInsertReturning<this, TDynamic, TSelectedFields>;
	returning(
		fields: SelectedFieldsReturning = this.config.table[Table.Symbol.Columns],
	): PgInsertReturningAll<this, TDynamic> | PgInsertReturning<this, TDynamic, SelectedFieldsReturning> {
		this.config.returningFields = fields;
		this.config.returning = orderSelectedFields<PgColumn>(
			this.config.returningFields,
			undefined,
			this.dialect.codecs,
		);
		this.config.shape = undefined;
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
		config: PgOnConflictDoNothingConfig = {},
	): PgInsertWithout<this, TDynamic, 'onConflictDoNothing' | 'onConflictDoUpdate'> {
		this.config.onConflict = onConflictDoNothingSql(this.dialect, config);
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
	 *     targetWhere: sql`${cars.createdAt} > '2023-01-01'::date`,
	 *   });
	 * ```
	 */
	onConflictDoUpdate(
		config: PgInsertOnConflictDoUpdateConfig<this>,
	): PgInsertWithout<this, TDynamic, 'onConflictDoNothing' | 'onConflictDoUpdate'> {
		// `this['_']['table']` is TTable, which the compiler can't prove through `this`
		this.config.onConflict = onConflictDoUpdateSql(
			this.dialect,
			this.config.table,
			config as unknown as PgOnConflictDoUpdateConfig<TTable>,
		);
		return this as any;
	}

	/**
	 * Attach [sqlcommenter](https://google.github.io/sqlcommenter) comment to a query
	 */
	comment(comment: CommentInput): PgInsertWithout<this, TDynamic, 'comment'> {
		this.config.comment = sql.comment(comment);
		return this as any;
	}

	getSQL(): SQL {
		return this.dialect.buildInsertQuery(this.config);
	}

	toSQL(): Query {
		return this.dialect.sqlToQuery(this.getSQL());
	}

	/** @internal */
	getSelectedFields(): this['_']['selectedFields'] {
		return (
			this.config.returningFields
				? new Proxy(
					this.config.returningFields,
					new SelectionProxyHandler({
						alias: getTableName(this.config.table),
						sqlAliasedBehavior: 'alias',
						sqlBehavior: 'error',
					}),
				)
				: undefined
		) as this['_']['selectedFields'];
	}

	$dynamic(): PgInsertDynamic<this> {
		return this as any;
	}

	/**
	 * Prepares the query on the session, for both runtimes. The runtime's builder narrows the return type.
	 *
	 * @internal
	 */
	_prepare(name?: string, generateName = false): PgBasePreparedQuery {
		const { session, dialect, config } = this;
		return prepareMutation(
			session,
			dialect,
			config,
			() => this.getSQL(),
			undefined,
			name ?? generateName,
		);
	}
}
