import type { TypedQueryBuilder } from '~/query-builders/query-builder.ts';
import type { AddAliasToSelection, MapSelectionToAlias } from '~/query-builders/select.types.ts';
import type { ColumnsSelection, SQL } from '~/sql/sql.ts';
import type { Subquery, WithSubquery, WithSubqueryWithoutSelection } from '~/subquery.ts';
import type { QueryBuilder } from './query-builders/query-builder.ts';

export type SubqueryWithSelection<
	TSelection extends ColumnsSelection,
	TAlias extends string,
> =
	& Subquery<TAlias, MapSelectionToAlias<TSelection, TAlias, 'singlestore'>>
	& MapSelectionToAlias<TSelection, TAlias, 'singlestore'>;

export type WithSubqueryWithSelection<
	TSelection extends ColumnsSelection,
	TAlias extends string,
	TAliasedSelection extends ColumnsSelection = MapSelectionToAlias<TSelection, TAlias, 'singlestore'>,
> =
	& WithSubquery<TAlias, TAliasedSelection>
	& TAliasedSelection;

export interface WithBuilder {
	<TAlias extends string>(alias: TAlias): {
		as: {
			<TSelection extends ColumnsSelection>(
				qb: TypedQueryBuilder<TSelection> | ((qb: QueryBuilder) => TypedQueryBuilder<TSelection>),
			): WithSubqueryWithSelection<TSelection, TAlias>;
			(
				qb: TypedQueryBuilder<undefined> | ((qb: QueryBuilder) => TypedQueryBuilder<undefined>),
			): WithSubqueryWithoutSelection<TAlias>;
		};
	};
	<TAlias extends string, TSelection extends ColumnsSelection>(alias: TAlias, selection: TSelection): {
		as: (qb: SQL | ((qb: QueryBuilder) => SQL)) => WithSubqueryWithSelection<
			TSelection,
			TAlias,
			AddAliasToSelection<TSelection, TAlias, 'singlestore'>
		>;
	};
}
