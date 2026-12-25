import type { View } from '~/view.ts';
import { ColumnTableAliasProxyHandler, TableAliasProxyHandler } from './alias.ts';
import { entityKind, is } from './entity.ts';
import { chunkKindOf, chunkKinds, isChunk, JsonArray, JsonObject, SQL, sql } from './sql/sql.ts';
import type { Subquery } from './subquery.ts';
import { TableColumns } from './table.utils.ts';
import { firstFieldOf } from './utils.ts';
import { ViewBaseConfig } from './view-common.ts';

export class SelectionProxyHandler<T extends Subquery | Record<string, unknown> | View>
	implements ProxyHandler<Subquery | Record<string, unknown> | View>
{
	static readonly [entityKind]: string = 'SelectionProxyHandler';
	static [Symbol.hasInstance](value: unknown): boolean {
		return is(value, this);
	}

	private config: {
		/**
		 * Table alias for the columns
		 */
		alias?: string;
		/**
		 * What to do when a field is an instance of `SQL.Aliased` and it's not a selection field (from a subquery)
		 *
		 * `sql` - return the underlying SQL expression
		 *
		 * `alias` - return the field alias
		 */
		sqlAliasedBehavior: 'sql' | 'alias';
		/**
		 * What to do when a field is an instance of `SQL` and it doesn't have an alias declared
		 *
		 * `sql` - return the underlying SQL expression
		 *
		 * `error` - return a DrizzleTypeError on type level and throw an error on runtime
		 */
		sqlBehavior: 'sql' | 'error';

		/**
		 * Whether to replace the original name of the column with the alias
		 * Should be set to `true` for views creation
		 * @default false
		 */
		replaceOriginalName?: boolean;
	};

	constructor(config: SelectionProxyHandler<T>['config']) {
		this.config = { ...config };
	}

	private jsonHandler: SelectionProxyHandler<Record<string, unknown>> | undefined;

	private jsonFieldsHandler(): SelectionProxyHandler<Record<string, unknown>> {
		if (this.config.sqlBehavior === 'sql') return this as SelectionProxyHandler<Record<string, unknown>>;

		return this.jsonHandler ??= new SelectionProxyHandler({ ...this.config, sqlBehavior: 'sql' });
	}

	get(subquery: T, prop: string | symbol, receiver: any): any {
		if (prop === '_') {
			return {
				...subquery['_' as keyof typeof subquery],
				selectedFields: new Proxy(
					(subquery as Subquery)._.selectedFields,
					this as ProxyHandler<Record<string, unknown>>,
				),
			};
		}

		if (prop === ViewBaseConfig) {
			return {
				...subquery[ViewBaseConfig as keyof typeof subquery],
				selectedFields: new Proxy(
					(subquery as View)[ViewBaseConfig].selectedFields,
					this as ProxyHandler<Record<string, unknown>>,
				),
			};
		}

		if (typeof prop === 'symbol') {
			return subquery[prop as keyof typeof subquery];
		}

		const sourceKind = chunkKindOf(subquery);
		const columns = isChunk(subquery, sourceKind, chunkKinds.subquery)
			? subquery._.selectedFields
			: isChunk(subquery, sourceKind, chunkKinds.view)
			? subquery[ViewBaseConfig].selectedFields
			: subquery;
		const value: unknown = columns[prop as keyof typeof columns];

		// value === undefined check must stay for actual selection fields named `getSQL`
		if (value === undefined && prop === 'getSQL') {
			const target = subquery[prop as keyof T];
			if (typeof target !== 'function') return target;

			return target.bind(receiver ?? subquery);
		}

		const valueKind = chunkKindOf(value);
		if (isChunk(value, valueKind, chunkKinds.aliased)) {
			// Never return the underlying SQL expression for a field previously selected in a subquery
			if (this.config.sqlAliasedBehavior === 'sql' && !value.isSelectionField) {
				return value.sql;
			}

			return value.bindToOrigin(this.config.alias);
		}

		if (isChunk(value, valueKind, chunkKinds.sql)) {
			if (this.config.sqlBehavior === 'sql') {
				return value;
			}

			throw new Error(
				`You tried to reference "${prop}" field from a subquery, which is a raw SQL field, but it doesn't have an alias declared. Please add an alias to the field using ".as('alias')" method.`,
			);
		}

		if (isChunk(value, valueKind, chunkKinds.jsonObject)) {
			if (value.alias !== undefined || this.config.sqlBehavior === 'sql') {
				const { alias } = this.config;
				if (alias === undefined) return value;

				return new JsonObject(
					new Proxy(value.selection, this.jsonFieldsHandler()) as typeof value.selection,
					value.alias,
					alias,
				);
			}

			throw new Error(
				`You tried to reference "${prop}" field from a subquery, which is an un-aliased JSON object field. Please add an alias to the field using ".as('alias')" method.`,
			);
		}

		if (isChunk(value, valueKind, chunkKinds.jsonArray)) {
			if (value.alias !== undefined || this.config.sqlBehavior === 'sql') {
				const { alias } = this.config;
				if (alias === undefined) return value;

				return new JsonArray(this.jsonArrayItem(value.item), value.alias, alias);
			}

			throw new Error(
				`You tried to reference "${prop}" field from a subquery, which is an un-aliased JSON array field. Please add an alias to the field using ".as('alias')" method.`,
			);
		}

		if (isChunk(value, valueKind, chunkKinds.column)) {
			if (this.config.alias) {
				return new Proxy(
					value,
					new ColumnTableAliasProxyHandler(
						new Proxy(
							value.table,
							new TableAliasProxyHandler(this.config.alias, this.config.replaceOriginalName ?? false, true),
						),
						true,
					),
				);
			}
			return value;
		}

		// Scalar subqueries selected in a subquery or view are its fields, referenced by their alias
		if (isChunk(value, valueKind, chunkKinds.subquery) && this.config.alias !== undefined) {
			return this.scalarSubqueryField(value);
		}

		// Tables selected as a whole are groups of their columns, which have to be bound to the alias
		if (isChunk(value, valueKind, chunkKinds.table)) {
			return new Proxy(
				value[TableColumns as keyof typeof value] as Record<string, unknown>,
				this as ProxyHandler<Record<string, unknown>>,
			);
		}

		if (typeof value !== 'object' || value === null) {
			return value;
		}

		return new Proxy(value, this);
	}

	private jsonArrayItem<TItem>(item: TItem): TItem {
		const holder = { item };
		return this.jsonFieldsHandler().get(holder, 'item', holder) as TItem;
	}

	/** Field of the source referencing scalar subquery by its alias, decoded as subquery's single field */
	private scalarSubqueryField(subquery: Subquery): unknown {
		const origin = this.config.alias!;
		const { alias } = subquery._;
		const entry = firstFieldOf(subquery._.selectedFields);
		const entryKind = chunkKindOf(entry);

		if (isChunk(entry, entryKind, chunkKinds.jsonObject)) {
			const selection = new Proxy(entry.selection, this.jsonFieldsHandler()) as typeof entry.selection;
			return new JsonObject(selection, alias, origin);
		}
		if (isChunk(entry, entryKind, chunkKinds.jsonArray)) {
			return new JsonArray(this.jsonArrayItem(entry.item), alias, origin);
		}

		const decoder = isChunk(entry, entryKind, chunkKinds.column)
			? entry
			: isChunk(entry, entryKind, chunkKinds.sql)
			? entry.decoder
			: isChunk(entry, entryKind, chunkKinds.aliased)
			? entry.sql.decoder
			: undefined;
		const sqlField = sql`${subquery}`;
		const field = new SQL.Aliased(decoder ? sqlField.mapWith(decoder) : sqlField, alias, origin);
		field.isSelectionField = true;
		return field;
	}
}
