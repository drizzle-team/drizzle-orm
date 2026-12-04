import type { ColumnsSelection, Placeholder, SQL } from '~/sql/sql.ts';
import type { SQLiteColumn } from '~/sqlite-core/columns/index.ts';
import type { SQLiteTable, SQLiteTableWithColumns } from '~/sqlite-core/table.ts';
import type { Assume, ValidateShape } from '~/utils.ts';
import type { UpdateViewConfig, View } from '~/view.ts';

import type {
	SelectedFields as SelectFieldsBase,
	SelectedFieldsFlat as SelectFieldsFlatBase,
	SelectedFieldsOrdered as SelectFieldsOrderedBase,
	SelectedFieldsReturning as SelectedFieldsReturningBase,
	SelectedFieldsReturningNested as SelectedFieldsReturningNestedBase,
} from '~/operations.ts';
import type { TypedQueryBuilder } from '~/query-builders/query-builder.ts';
import type {
	AppendToNullabilityMap,
	AppendToResult,
	BuildSubquerySelection,
	GetSelectTableName,
	JoinNullability,
	JoinType,
	MapColumnsToTableAlias,
	MapSelectionToAlias,
	SelectMode,
	SelectResult,
	SetOperator,
} from '~/query-builders/select.types.ts';
import type { Subquery } from '~/subquery.ts';
import type { Table, UpdateTableConfig } from '~/table.ts';
import type { SQLiteViewBase } from '../view-base.ts';
import type { SQLiteViewWithSelection } from '../view.ts';
import type { SQLiteSelectBase } from './select.ts';

export interface SQLiteSelectJoinConfig {
	on: SQL | undefined;
	table: SQLiteTable | Subquery | SQLiteViewBase | SQL;
	alias: string | undefined;
	joinType: JoinType;
}

export type BuildAliasTable<TTable extends SQLiteTable | View, TAlias extends string> = TTable extends Table
	? SQLiteTableWithColumns<
		UpdateTableConfig<TTable['_'], {
			name: TAlias;
			columns: MapColumnsToTableAlias<TTable['_']['columns'], TAlias, 'sqlite'>;
			isAlias: true;
		}>
	>
	: TTable extends View ? SQLiteViewWithSelection<
			UpdateViewConfig<TTable['_'], {
				name: TAlias;
				selectedFields: MapSelectionToAlias<TTable['_']['selectedFields'], TAlias, 'sqlite'>;
				isAlias: true;
			}>
		>
	: never;

export interface SQLiteSelectConfig {
	withList?: Subquery[];
	fields: Record<string, unknown>;
	fieldsFlat?: SelectedFieldsOrdered;
	mapper?: (raw: any) => any;
	where?: SQL;
	having?: SQL;
	table: SQLiteTable | Subquery | SQLiteViewBase | SQL;
	limit?: number | Placeholder;
	offset?: number | Placeholder;
	joins?: SQLiteSelectJoinConfig[];
	orderBy?: (SQLiteColumn | SQL | SQL.Aliased)[];
	groupBy?: (SQLiteColumn | SQL | SQL.Aliased)[];
	distinct?: boolean;
	setOperators: {
		rightSelect: TypedQueryBuilder<any, any>;
		type: SetOperator;
		isAll: boolean;
		orderBy?: (SQLiteColumn | SQL | SQL.Aliased)[];
		limit?: number | Placeholder;
		offset?: number | Placeholder;
	}[];
}

export type SQLiteSelectJoin<
	T extends AnySQLiteSelectQueryBuilder,
	TDynamic extends boolean,
	TJoinType extends JoinType,
	TJoinedTable extends SQLiteTable | Subquery | SQLiteViewBase | SQL,
	TJoinedName extends GetSelectTableName<TJoinedTable> = GetSelectTableName<TJoinedTable>,
> = T extends any ? SQLiteSelectWithout<
		SQLiteSelectKind<
			T['_']['hkt'],
			T['_']['tableName'],
			T['_']['runResult'],
			AppendToResult<
				T['_']['tableName'],
				T['_']['selection'],
				TJoinedName,
				TJoinedTable extends SQLiteTable ? TJoinedTable['_']['columns']
					: TJoinedTable extends Subquery | View ? TJoinedTable['_']['selectedFields']
					: never,
				T['_']['selectMode']
			>,
			T['_']['selectMode'] extends 'partial' ? T['_']['selectMode'] : 'multiple',
			AppendToNullabilityMap<T['_']['nullabilityMap'], TJoinedName, TJoinType>,
			T['_']['dynamic'],
			T['_']['excludedMethods']
		>,
		TDynamic,
		T['_']['excludedMethods']
	>
	: never;

export type SQLiteSelectJoinFn<
	T extends AnySQLiteSelectQueryBuilder,
	TDynamic extends boolean,
	TJoinType extends JoinType,
> = <
	TJoinedTable extends SQLiteTable | Subquery | SQLiteViewBase | SQL,
	TJoinedName extends GetSelectTableName<TJoinedTable> = GetSelectTableName<TJoinedTable>,
>(
	table: TJoinedTable,
	on: ((aliases: T['_']['selection']) => SQL | undefined) | SQL | undefined,
) => SQLiteSelectJoin<T, TDynamic, TJoinType, TJoinedTable, TJoinedName>;

export type SQLiteSelectCrossJoinFn<
	T extends AnySQLiteSelectQueryBuilder,
	TDynamic extends boolean,
> = <
	TJoinedTable extends SQLiteTable | Subquery | SQLiteViewBase | SQL,
	TJoinedName extends GetSelectTableName<TJoinedTable> = GetSelectTableName<TJoinedTable>,
>(table: TJoinedTable) => SQLiteSelectJoin<T, TDynamic, 'cross', TJoinedTable, TJoinedName>;

export type SelectedFieldsFlat = SelectFieldsFlatBase<SQLiteColumn>;

export type SelectedFieldsReturning = SelectedFieldsReturningBase<SQLiteColumn>;

export type SelectedFieldsReturningNested = SelectedFieldsReturningNestedBase<SQLiteColumn, SQLiteTable>;

export type SelectedFields = SelectFieldsBase<SQLiteColumn, SQLiteTable>;

export type SelectedFieldsOrdered = SelectFieldsOrderedBase<SQLiteColumn>;

export interface SQLiteSelectHKTBase {
	tableName: string | undefined;
	resultType: unknown;
	runResult: unknown;
	selection: unknown;
	selectMode: SelectMode;
	nullabilityMap: unknown;
	dynamic: boolean;
	excludedMethods: string;
	result: unknown;
	selectedFields: unknown;
	_type: unknown;
}

export type SQLiteSelectKind<
	T extends SQLiteSelectHKTBase,
	TTableName extends string | undefined,
	TRunResult,
	TSelection extends ColumnsSelection,
	TSelectMode extends SelectMode,
	TNullabilityMap extends Record<string, JoinNullability>,
	TDynamic extends boolean,
	TExcludedMethods extends string,
	TResult = SelectResult<TSelection, TSelectMode, TNullabilityMap>[],
	TSelectedFields = BuildSubquerySelection<TSelection, TNullabilityMap>,
> = (T & {
	tableName: TTableName;
	runResult: TRunResult;
	selection: TSelection;
	selectMode: TSelectMode;
	nullabilityMap: TNullabilityMap;
	dynamic: TDynamic;
	excludedMethods: TExcludedMethods;
	result: TResult;
	selectedFields: TSelectedFields;
})['_type'];

export interface SQLiteSelectQueryBuilderHKT extends SQLiteSelectHKTBase {
	_type: SQLiteSelectBase<
		SQLiteSelectQueryBuilderHKT,
		this['tableName'],
		this['runResult'],
		Assume<this['selection'], ColumnsSelection>,
		this['selectMode'],
		Assume<this['nullabilityMap'], Record<string, JoinNullability>>,
		this['dynamic'],
		this['excludedMethods'],
		Assume<this['result'], any[]>,
		Assume<this['selectedFields'], ColumnsSelection>
	>;
}

export type SQLiteSetOperatorExcludedMethods =
	| 'leftJoin'
	| 'rightJoin'
	| 'innerJoin'
	| 'fullJoin'
	| 'where'
	| 'having'
	| 'groupBy';

export type CreateSQLiteSelectFromBuilderMode<
	TBuilderMode extends 'db' | 'qb',
	THKT extends SQLiteSelectHKTBase,
	TTableName extends string | undefined,
	TRunResult,
	TSelection extends ColumnsSelection,
	TSelectMode extends SelectMode,
> = TBuilderMode extends 'db' ? SQLiteSelectKind<
		THKT,
		TTableName,
		TRunResult,
		TSelection,
		TSelectMode,
		TTableName extends string ? Record<TTableName, 'not-null'> : {},
		false,
		never
	>
	: SQLiteSelectBase<
		SQLiteSelectQueryBuilderHKT,
		TTableName,
		TRunResult,
		TSelection,
		TSelectMode
	>;

export type SQLiteSelectWithout<
	T extends AnySQLiteSelectQueryBuilder,
	TDynamic extends boolean,
	K extends keyof T & string,
	TResetExcluded extends boolean = false,
> = TDynamic extends true ? T : Omit<
	SQLiteSelectKind<
		T['_']['hkt'],
		T['_']['tableName'],
		T['_']['runResult'],
		T['_']['selection'],
		T['_']['selectMode'],
		T['_']['nullabilityMap'],
		TDynamic,
		TResetExcluded extends true ? K : T['_']['excludedMethods'] | K,
		T['_']['result'],
		T['_']['selectedFields']
	>,
	TResetExcluded extends true ? K : T['_']['excludedMethods'] | K
>;

export type SQLiteSelectExecute<T extends AnySQLiteSelect> = T['_']['result'];

export type SQLiteSelectDynamic<T extends AnySQLiteSelectQueryBuilder> = SQLiteSelectKind<
	T['_']['hkt'],
	T['_']['tableName'],
	T['_']['runResult'],
	T['_']['selection'],
	T['_']['selectMode'],
	T['_']['nullabilityMap'],
	true,
	never,
	T['_']['result'],
	T['_']['selectedFields']
>;

export type SQLiteSelectQueryBuilder<
	THKT extends SQLiteSelectHKTBase = SQLiteSelectQueryBuilderHKT,
	TTableName extends string | undefined = string | undefined,
	TRunResult = unknown,
	TSelection extends ColumnsSelection = ColumnsSelection,
	TSelectMode extends SelectMode = SelectMode,
	TNullabilityMap extends Record<string, JoinNullability> = Record<string, JoinNullability>,
	TResult extends any[] = unknown[],
	TSelectedFields extends ColumnsSelection = ColumnsSelection,
> = SQLiteSelectBase<
	THKT,
	TTableName,
	TRunResult,
	TSelection,
	TSelectMode,
	TNullabilityMap,
	true,
	never,
	TResult,
	TSelectedFields
>;

export type AnySQLiteSelectQueryBuilder = SQLiteSelectBase<
	any,
	any,
	any,
	any,
	any,
	any,
	any,
	any,
	any,
	any
>;

export type AnySQLiteSetOperatorInterface = SQLiteSetOperatorInterface<
	any,
	any,
	any,
	any,
	any,
	any,
	any,
	any,
	any
>;

export interface SQLiteSetOperatorInterface<
	THKT extends SQLiteSelectHKTBase,
	TTableName extends string | undefined,
	TRunResult,
	TSelection extends ColumnsSelection,
	TSelectMode extends SelectMode = 'single',
	TNullabilityMap extends Record<string, JoinNullability> = TTableName extends string ? Record<TTableName, 'not-null'>
		: {},
	TDynamic extends boolean = false,
	TExcludedMethods extends string = never,
	TResult extends any[] = SelectResult<TSelection, TSelectMode, TNullabilityMap>[],
	TSelectedFields extends ColumnsSelection = BuildSubquerySelection<TSelection, TNullabilityMap>,
> {
	_: {
		readonly hkt: THKT;
		readonly tableName: TTableName;
		readonly runResult: TRunResult;
		readonly selection: TSelection;
		readonly selectMode: TSelectMode;
		readonly nullabilityMap: TNullabilityMap;
		readonly dynamic: TDynamic;
		readonly excludedMethods: TExcludedMethods;
		readonly result: TResult;
		readonly selectedFields: TSelectedFields;
	};
}

export type SQLiteSetOperatorWithResult<TResult extends any[]> = SQLiteSetOperatorInterface<
	any,
	any,
	any,
	any,
	any,
	any,
	any,
	any,
	TResult,
	any
>;

export type SQLiteSelect<
	THKT extends SQLiteSelectHKTBase = SQLiteSelectQueryBuilderHKT,
	TTableName extends string | undefined = string | undefined,
	TRunResult = unknown,
	TSelection extends ColumnsSelection = Record<string, any>,
	TSelectMode extends SelectMode = SelectMode,
	TNullabilityMap extends Record<string, JoinNullability> = Record<string, JoinNullability>,
> = SQLiteSelectKind<THKT, TTableName, TRunResult, TSelection, TSelectMode, TNullabilityMap, true, never>;

export type AnySQLiteSelect = AnySQLiteSelectQueryBuilder;

export type SQLiteSetOperator<
	THKT extends SQLiteSelectHKTBase = SQLiteSelectQueryBuilderHKT,
	TTableName extends string | undefined = string | undefined,
	TRunResult = unknown,
	TSelection extends ColumnsSelection = Record<string, any>,
	TSelectMode extends SelectMode = SelectMode,
	TNullabilityMap extends Record<string, JoinNullability> = Record<string, JoinNullability>,
> = SQLiteSelectKind<
	THKT,
	TTableName,
	TRunResult,
	TSelection,
	TSelectMode,
	TNullabilityMap,
	true,
	SQLiteSetOperatorExcludedMethods
>;

export type SetOperatorRightSelect<
	TValue extends SQLiteSetOperatorWithResult<TResult>,
	TResult extends any[],
> = TValue extends SQLiteSetOperatorInterface<any, any, any, any, any, any, any, any, infer TValueResult, any>
	? ValidateShape<
		TValueResult[number],
		TResult[number],
		TypedQueryBuilder<any, TValueResult>
	>
	: TValue;

export type SetOperatorRestSelect<
	TValue extends readonly SQLiteSetOperatorWithResult<TResult>[],
	TResult extends any[],
> = TValue extends [infer First, ...infer Rest]
	? First extends SQLiteSetOperatorInterface<any, any, any, any, any, any, any, any, infer TValueResult, any>
		? Rest extends AnySQLiteSetOperatorInterface[] ? [
				ValidateShape<TValueResult[number], TResult[number], TypedQueryBuilder<any, TValueResult>>,
				...SetOperatorRestSelect<Rest, TResult>,
			]
		: ValidateShape<TValueResult[number], TResult[number], TypedQueryBuilder<any, TValueResult>[]>
	: never
	: TValue;

export type SQLiteCreateSetOperatorFn = <
	THKT extends SQLiteSelectHKTBase,
	TTableName extends string | undefined,
	TRunResult,
	TSelection extends ColumnsSelection,
	TValue extends SQLiteSetOperatorWithResult<TResult>,
	TRest extends SQLiteSetOperatorWithResult<TResult>[],
	TSelectMode extends SelectMode = 'single',
	TNullabilityMap extends Record<string, JoinNullability> = TTableName extends string ? Record<TTableName, 'not-null'>
		: {},
	TDynamic extends boolean = false,
	TExcludedMethods extends string = never,
	TResult extends any[] = SelectResult<TSelection, TSelectMode, TNullabilityMap>[],
	TSelectedFields extends ColumnsSelection = BuildSubquerySelection<TSelection, TNullabilityMap>,
>(
	leftSelect: SQLiteSetOperatorInterface<
		THKT,
		TTableName,
		TRunResult,
		TSelection,
		TSelectMode,
		TNullabilityMap,
		TDynamic,
		TExcludedMethods,
		TResult,
		TSelectedFields
	>,
	rightSelect: SetOperatorRightSelect<TValue, TResult>,
	...restSelects: SetOperatorRestSelect<TRest, TResult>
) => SQLiteSelectWithout<
	SQLiteSelectBase<
		THKT,
		TTableName,
		TRunResult,
		TSelection,
		TSelectMode,
		TNullabilityMap,
		TDynamic,
		TExcludedMethods,
		TResult,
		TSelectedFields
	>,
	false,
	SQLiteSetOperatorExcludedMethods,
	true
>;

export type GetSQLiteSetOperators = {
	union: SQLiteCreateSetOperatorFn;
	intersect: SQLiteCreateSetOperatorFn;
	except: SQLiteCreateSetOperatorFn;
	unionAll: SQLiteCreateSetOperatorFn;
};
