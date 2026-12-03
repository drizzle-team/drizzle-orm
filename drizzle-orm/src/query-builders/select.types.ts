import type { ChangeColumnTableName, ColumnType, Dialect } from '~/column-builder.ts';
import type { AnyColumn, Column, ColumnBaseConfig, GetColumnData, UpdateColConfig } from '~/column.ts';
import type { ColumnsSelection, JsonArray, JsonArrayItem, JsonObject, JsonObjectSelection, SQL } from '~/sql/sql.ts';
import type { Subquery } from '~/subquery.ts';
import type { Table } from '~/table.ts';
import type { Assume, DrizzleTypeError, Equal, FromSingleKeyObject, IsNever, IsUnion, Not, Simplify } from '~/utils.ts';
import type { View } from '~/view.ts';

export type JoinType = 'inner' | 'left' | 'right' | 'full' | 'cross';

export type JoinNullability = 'nullable' | 'not-null';

export type ApplyNullability<T, TNullability extends JoinNullability> = TNullability extends 'nullable' ? T | null
	: TNullability extends 'null' ? null
	: T;

export type ApplyNullabilityToColumn<TColumn extends Column, TNullability extends JoinNullability> =
	TNullability extends 'not-null' ? TColumn
		: Column<
			Assume<
				UpdateColConfig<TColumn['_'], {
					notNull: TNullability extends 'nullable' ? false : TColumn['_']['notNull'];
				}>,
				ColumnBaseConfig<ColumnType>
			>
		>;

export type ApplyNotNullMapToJoins<TResult, TNullabilityMap extends Record<string, JoinNullability>> =
	& {
		[TTableName in keyof TResult & keyof TNullabilityMap & string]: ApplyNullability<
			TResult[TTableName],
			TNullabilityMap[TTableName]
		>;
	}
	& {};

type ApplyNullabilityToSQL<
	TField extends SQL.Aliased,
	TNullability extends Record<string, JoinNullability>,
> = TField['_']['origin'] extends keyof TNullability
	? ApplyNullability<TField['_']['type'], TNullability[TField['_']['origin']]>
	: TField['_']['type'];

type ApplyNullabilityToSQLField<
	TField extends SQL.Aliased,
	TNullability extends Record<string, JoinNullability>,
> = TField['_']['origin'] extends keyof TNullability ? TNullability[TField['_']['origin']] extends 'not-null' ? TField
	: SQL.Aliased<ApplyNullability<TField['_']['type'], TNullability[TField['_']['origin']]>, TField['_']['origin']>
	: TField;

type SelectionSourceName<TField> = TField extends AnyColumn<{ tableName: infer TTableName extends string }> ? TTableName
	: TField extends SQL.Aliased ? [TField['_']['origin']] extends [string] ? TField['_']['origin'] : never
	: TField extends JsonObject<any, any, infer TOrigin> ? [TOrigin] extends [string] ? TOrigin : never
	: TField extends JsonArray<any, any, infer TOrigin> ? [TOrigin] extends [string] ? TOrigin : never
	: never;

type IsInPlaceJsonField<TField> = TField extends JsonObject<any, any, infer TOrigin>
	? [TOrigin] extends [string] ? false : true
	: TField extends JsonArray<any, any, infer TOrigin> ? [TOrigin] extends [string] ? false : true
	: false;

type SelectNestedPartialResult<
	TField extends Record<string, any>,
	TSource,
	TNullability extends Record<string, JoinNullability>,
> = [TSource] extends [never] ? SelectPartialResult<TField, TNullability>
	: Not<IsUnion<TSource>> extends true ? SelectSourceGroupResult<
			TField,
			Assume<TSource, string>,
			TSource extends keyof TNullability ? TNullability[TSource] : 'nullable',
			TNullability
		>
	: SelectPartialResult<TField, TNullability>;

type SelectSourceGroupResult<
	TField extends Record<string, any>,
	TSource extends string,
	TSourceNullability extends JoinNullability,
	TNullability extends Record<string, JoinNullability>,
> = TSourceNullability extends 'not-null' ? SelectPartialResult<TField, TNullability>
	: ApplyNullability<
		SelectPartialResult<
			TField,
			{ [Key in keyof TNullability | TSource]: Key extends TSource ? 'not-null' : TNullability[Key] }
		>,
		TSourceNullability
	>;

export type SelectMode = 'partial' | 'single' | 'multiple';

export type SelectResult<
	TResult,
	TSelectMode extends SelectMode,
	TNullabilityMap extends Record<string, JoinNullability>,
> = TSelectMode extends 'partial' ? SelectPartialResult<TResult, TNullabilityMap>
	: TSelectMode extends 'single' ? SelectResultFields<TResult>
	: ApplyNotNullMapToJoins<SelectResultFields<TResult>, TNullabilityMap>;

type SelectPartialResult<TFields, TNullability extends Record<string, JoinNullability>> = TNullability extends
	TNullability ? {
		[Key in keyof TFields]: SelectPartialResultField<TFields[Key], TNullability>;
	}
	: never;

type SelectPartialResultField<TField, TNullability extends Record<string, JoinNullability>> = TField extends Table
	? TField['_']['name'] extends keyof TNullability ? ApplyNullability<
			SelectResultFields<TField['_']['columns']>,
			TNullability[TField['_']['name']]
		>
	: never
	: TField extends Column
		? TField['_']['tableName'] extends keyof TNullability
			? ApplyNullability<SelectResultField<TField>, TNullability[TField['_']['tableName']]>
		: never
	: TField extends SQL ? SelectResultField<TField>
	: TField extends SQL.Aliased ? ApplyNullabilityToSQL<TField, TNullability>
	: TField extends Subquery ? FromSingleKeyObject<
			TField['_']['selectedFields'],
			SubqueryResultField<TField>,
			'You can only select one column in the subquery'
		>
	: TField extends JsonObject<infer TSelection, any, infer TOrigin> ? [TOrigin] extends [string] ? ApplyNullability<
				SelectResultFields<TSelection>,
				TOrigin extends keyof TNullability ? TNullability[TOrigin] : 'not-null'
			>
		: SelectPartialResult<TSelection, TNullability>
	: TField extends JsonArray<infer TItem, any, infer TOrigin> ? [TOrigin] extends [string] ? ApplyNullability<
				SelectResultField<TField>,
				TOrigin extends keyof TNullability ? TNullability[TOrigin] : 'not-null'
			>
		: SelectPartialResultField<TItem, TNullability>[]
	: TField extends DrizzleTypeError<any> ? TField
	: TField extends Record<string, any>
		? true extends IsInPlaceJsonField<TField[keyof TField]> ? SelectPartialResult<TField, TNullability>
		: SelectNestedPartialResult<TField, SelectionSourceName<TField[keyof TField]>, TNullability>
	: never;

export type MapColumnsToTableAlias<
	TColumns extends Record<string, Column>,
	TAlias extends string,
	TDialect extends Dialect,
> =
	& {
		[Key in keyof TColumns]: ChangeColumnTableName<TColumns[Key], TAlias, TDialect>;
	}
	& {};

/** Handles only what a query's selection can contain - use `AddAliasToSelection` for user-written selections */
export type MapSelectionToAlias<
	TSelection extends ColumnsSelection,
	TAlias extends string,
	TDialect extends Dialect,
> = IsNever<TSelection> extends true ? any
	:
		& {
			[Key in keyof TSelection]: TSelection[Key] extends Column
				? ChangeColumnTableName<TSelection[Key], TAlias, TDialect>
				: TSelection[Key] extends SQL.Aliased ? SQL.Aliased<TSelection[Key]['_']['type'], TAlias>
				: TSelection[Key] extends
					JsonObject<infer TObjectSelection extends JsonObjectSelection, infer TObjectAlias, any>
					? JsonObject<AddAliasToJsonSelection<TObjectSelection, TAlias, TDialect>, TObjectAlias, TAlias>
				: TSelection[Key] extends JsonArray<infer TItem extends JsonArrayItem, infer TArrayAlias, any>
					? JsonArray<AddAliasToJsonField<TItem, TAlias, TDialect>, TArrayAlias, TAlias>
				: TSelection[Key] extends ColumnsSelection ? MapSelectionToAlias<TSelection[Key], TAlias, TDialect>
				: TSelection[Key];
		}
		& {};

type AddAliasToJsonSelection<
	TSelection extends JsonObjectSelection,
	TAlias extends string,
	TDialect extends Dialect,
> = {
	[Key in keyof TSelection]: AddAliasToJsonField<TSelection[Key], TAlias, TDialect>;
};

type AddAliasToJsonField<TField, TAlias extends string, TDialect extends Dialect> = TField extends Column
	? ChangeColumnTableName<TField, TAlias, TDialect>
	: TField extends SQL.Aliased ? SQL.Aliased<TField['_']['type'], TAlias>
	: TField extends Subquery ? SQL.Aliased<SubqueryResultField<TField>>
	: TField extends JsonObject<infer TObjectSelection extends JsonObjectSelection, infer TObjectAlias, any>
		? JsonObject<AddAliasToJsonSelection<TObjectSelection, TAlias, TDialect>, TObjectAlias, TAlias>
	: TField extends JsonArray<infer TItem extends JsonArrayItem, infer TArrayAlias, any>
		? JsonArray<AddAliasToJsonField<TItem, TAlias, TDialect>, TArrayAlias, TAlias>
	: TField;

export type AddAliasToSelection<
	TSelection extends ColumnsSelection,
	TAlias extends string,
	TDialect extends Dialect,
> = Simplify<
	IsNever<TSelection> extends true ? any
		: {
			[Key in keyof TSelection]: TSelection[Key] extends Column
				? ChangeColumnTableName<TSelection[Key], TAlias, TDialect>
				: TSelection[Key] extends Table ? AddAliasToSelection<TSelection[Key]['_']['columns'], TAlias, TDialect>
				: TSelection[Key] extends SQL ? TSelection[Key]
				: TSelection[Key] extends SQL.Aliased ? SQL.Aliased<TSelection[Key]['_']['type'], TAlias>
				: TSelection[Key] extends Subquery ? FromSingleKeyObject<
						TSelection[Key]['_']['selectedFields'],
						SQL.Aliased<SubqueryResultField<TSelection[Key]>>,
						'You can only select one column in the subquery'
					>
				: TSelection[Key] extends
					JsonObject<infer TObjectSelection extends JsonObjectSelection, infer TObjectAlias, any>
					? JsonObject<AddAliasToJsonSelection<TObjectSelection, TAlias, TDialect>, TObjectAlias, TAlias>
				: TSelection[Key] extends JsonArray<infer TItem extends JsonArrayItem, infer TArrayAlias, any>
					? JsonArray<AddAliasToJsonField<TItem, TAlias, TDialect>, TArrayAlias, TAlias>
				: TSelection[Key] extends DrizzleTypeError<any> ? TSelection[Key]
				: TSelection[Key] extends ColumnsSelection ? AddAliasToSelection<TSelection[Key], TAlias, TDialect>
				: never;
		}
>;

export type AppendToResult<
	TTableName extends string | undefined,
	TResult,
	TJoinedName extends string | undefined,
	TSelectedFields extends ColumnsSelection,
	TOldSelectMode extends SelectMode,
> = TOldSelectMode extends 'partial' ? TResult
	: TOldSelectMode extends 'single' ?
			& (TTableName extends string ? Record<TTableName, TResult> : TResult)
			& (TJoinedName extends string ? Record<TJoinedName, TSelectedFields> : TSelectedFields)
	: TResult & (TJoinedName extends string ? Record<TJoinedName, TSelectedFields> : TSelectedFields);

export type BuildSubquerySelection<
	TSelection extends ColumnsSelection,
	TNullability extends Record<string, JoinNullability>,
> = TSelection extends never ? any
	:
		& {
			[Key in keyof TSelection]: TSelection[Key] extends SQL
				? DrizzleTypeError<'You cannot reference this field without assigning it an alias first - use `.as(<alias>)`'>
				: TSelection[Key] extends SQL.Aliased ? ApplyNullabilityToSQLField<TSelection[Key], TNullability>
				: TSelection[Key] extends Table ? BuildSubquerySelection<TSelection[Key]['_']['columns'], TNullability>
				: TSelection[Key] extends Column
					? ApplyNullabilityToColumn<TSelection[Key], TNullability[TSelection[Key]['_']['tableName']]>
				: TSelection[Key] extends Subquery ? FromSingleKeyObject<
						TSelection[Key]['_']['selectedFields'],
						SQL.Aliased<SubqueryResultField<TSelection[Key]>>,
						'You can only select one column in the subquery'
					>
				: TSelection[Key] extends JsonObject<any, infer TObjectAlias, any>
					? [TObjectAlias] extends [string] ? BuildJsonObjectSubqueryField<TSelection[Key], TNullability>
					: DrizzleTypeError<'You cannot reference this field without assigning it an alias first - use `.as(<alias>)`'>
				: TSelection[Key] extends JsonArray<any, infer TArrayAlias, any>
					? [TArrayAlias] extends [string] ? BuildJsonArraySubqueryField<TSelection[Key], TNullability>
					: DrizzleTypeError<'You cannot reference this field without assigning it an alias first - use `.as(<alias>)`'>
				: TSelection[Key] extends ColumnsSelection ? BuildSubquerySelection<TSelection[Key], TNullability>
				: never;
		}
		& {};

type BuildJsonObjectSubquerySelection<
	TSelection extends JsonObjectSelection,
	TNullability extends Record<string, JoinNullability>,
> = {
	[Key in keyof TSelection]: TSelection[Key] extends Column
		? ApplyNullabilityToColumn<TSelection[Key], TNullability[TSelection[Key]['_']['tableName']]>
		: TSelection[Key] extends JsonObject ? BuildJsonObjectSubqueryField<TSelection[Key], TNullability>
		: TSelection[Key] extends JsonArray ? BuildJsonArraySubqueryField<TSelection[Key], TNullability>
		: TSelection[Key] extends SQL.Aliased ? ApplyNullabilityToSQLField<TSelection[Key], TNullability>
		: TSelection[Key];
};

type BuildJsonObjectSubqueryField<
	TObject extends JsonObject,
	TNullability extends Record<string, JoinNullability>,
> = TObject extends JsonObject<infer TObjectSelection, infer TObjectAlias, infer TObjectOrigin>
	? TObjectOrigin extends keyof TNullability
		? TNullability[TObjectOrigin] extends 'not-null'
			? JsonObject<BuildJsonObjectSubquerySelection<TObjectSelection, TNullability>, TObjectAlias, TObjectOrigin>
		: SQL.Aliased<ApplyNullability<SelectResultFields<TObjectSelection>, TNullability[TObjectOrigin]>>
	: JsonObject<BuildJsonObjectSubquerySelection<TObjectSelection, TNullability>, TObjectAlias, TObjectOrigin>
	: never;

/** JSON array selected from a joined subquery or view is `null` as a whole when the join has no match */
type BuildJsonArraySubqueryField<
	TArray extends JsonArray,
	TNullability extends Record<string, JoinNullability>,
> = TArray extends JsonArray<infer TItem, infer TArrayAlias, infer TArrayOrigin>
	? TArrayOrigin extends keyof TNullability
		? TNullability[TArrayOrigin] extends 'not-null'
			? JsonArray<BuildJsonArraySubqueryItem<TItem, TNullability>, TArrayAlias, TArrayOrigin>
		: SQL.Aliased<ApplyNullability<SelectResultField<TItem>[], TNullability[TArrayOrigin]>>
	: JsonArray<BuildJsonArraySubqueryItem<TItem, TNullability>, TArrayAlias, TArrayOrigin>
	: never;

type BuildJsonArraySubqueryItem<
	TItem,
	TNullability extends Record<string, JoinNullability>,
> = TItem extends Column ? ApplyNullabilityToColumn<TItem, TNullability[TItem['_']['tableName']]>
	: TItem extends JsonObject ? BuildJsonObjectSubqueryField<TItem, TNullability>
	: TItem extends JsonArray ? BuildJsonArraySubqueryField<TItem, TNullability>
	: TItem extends SQL.Aliased ? ApplyNullabilityToSQLField<TItem, TNullability>
	: TItem;

type SetJoinsNullability<TNullabilityMap extends Record<string, JoinNullability>, TValue extends JoinNullability> = {
	[Key in keyof TNullabilityMap]: TValue;
};

export type AppendToNullabilityMap<
	TJoinsNotNull extends Record<string, JoinNullability>,
	TJoinedName extends string | undefined,
	TJoinType extends JoinType,
> = TJoinedName extends string ? 'left' extends TJoinType ? TJoinsNotNull & { [name in TJoinedName]: 'nullable' }
	: 'right' extends TJoinType ? SetJoinsNullability<TJoinsNotNull, 'nullable'> & { [name in TJoinedName]: 'not-null' }
	: 'inner' extends TJoinType ? TJoinsNotNull & { [name in TJoinedName]: 'not-null' }
	: 'cross' extends TJoinType ? TJoinsNotNull & { [name in TJoinedName]: 'not-null' }
	: 'full' extends TJoinType ? SetJoinsNullability<TJoinsNotNull, 'nullable'> & { [name in TJoinedName]: 'nullable' }
	: never
	: TJoinsNotNull;

export type TableLike = Table | Subquery | View | SQL;

export type GetSelectTableName<TTable extends TableLike> = TTable extends Table ? TTable['_']['name']
	: TTable extends Subquery ? TTable['_']['alias']
	: TTable extends View ? TTable['_']['name']
	: TTable extends SQL ? undefined
	: never;

export type GetSelectTableSelection<TTable extends TableLike> = TTable extends Table ? TTable['_']['columns']
	: TTable extends Subquery | View ? TTable['_']['selectedFields']
	: TTable extends SQL ? {}
	: never;

export type SubqueryResultField<TSubquery extends Subquery> = TSubquery['_']['selectedFields'] extends
	{ [key: string]: infer TValue } ? SelectResultField<TValue> | null
	: null;

export type SelectResultField<T, TDeep extends boolean = true> = T extends DrizzleTypeError<any> ? T
	: T extends Table ? Equal<TDeep, true> extends true ? SelectResultField<T['_']['columns'], false> : never
	: T extends Column<any> ? GetColumnData<T>
	: T extends SQL | SQL.Aliased ? T['_']['type']
	: T extends Subquery ? SubqueryResultField<T>
	: T extends JsonObject ? SelectResultFields<T['selection'], TDeep>
	: T extends JsonArray ? SelectResultField<T['item'], TDeep>[]
	: T extends Record<string, any> ? SelectResultFields<T, true>
	: never;

export type SelectResultFields<TSelectedFields, TDeep extends boolean = true> = Simplify<
	{
		[Key in keyof TSelectedFields]: SelectResultField<TSelectedFields[Key], TDeep>;
	}
>;

export type SetOperator = 'union' | 'intersect' | 'except';
