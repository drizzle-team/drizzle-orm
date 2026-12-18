import { eq, exists, inArray, sql } from 'drizzle-orm';
import {
	alias,
	getMaterializedViewConfig,
	getViewConfig,
	integer,
	pgMaterializedView,
	pgSchema,
	pgTable,
	pgView,
	QueryBuilder,
} from 'drizzle-orm/pg-core';
import type { PgView } from 'drizzle-orm/pg-core';
import { fromDrizzleSchema } from 'src/dialects/postgres/drizzle';
import { entityKey } from 'src/dialects/utils';
import { expect, test } from 'vitest';

const table = pgTable('t', { id: integer() });
const schema = pgSchema('s');
const view1 = pgView('v1').as((qb) => qb.select().from(table));
const view2 = pgView('v2').as((qb) => qb.select().from(table));
const matView = pgMaterializedView('mv').as((qb) => qb.select().from(table));
const schemaView = schema.view('sv').as((qb) => qb.select().from(table));
const existingView = pgView('ex', { id: integer() }).existing();

const viewName = 'target';
const dependenciesOf = (target: PgView) => {
	const { metadata } = fromDrizzleSchema({
		schemas: [schema],
		tables: [table],
		enums: [],
		sequences: [],
		roles: [],
		policies: [],
		views: [view1, view2, schemaView, existingView, target],
		matViews: [matView],
	}, () => true);

	return metadata.viewDependencies.get(entityKey('public', viewName));
};

test('view dependencies: from view', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(view1));

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: subquery in where', () => {
	const target = pgView(viewName).as((qb) =>
		qb.select().from(table).where(inArray(table.id, qb.select({ id: view2.id }).from(view2)))
	);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view2).name)]);
});

test('view dependencies: subquery in from', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(qb.select().from(view1).as('sq')));

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: cte', () => {
	const target = pgView(viewName).as((qb) => {
		const w = qb.$with('w').as(qb.select().from(view2));
		return qb.with(w).select().from(w);
	});

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view2).name)]);
});

test('view dependencies: views interpolated into raw sql', () => {
	const target = pgView(viewName, { id: integer() }).as(sql`select * from ${view1} join ${matView} on true`);

	expect(dependenciesOf(target)).toStrictEqual([
		entityKey('public', getViewConfig(view1).name),
		entityKey('public', getMaterializedViewConfig(matView).name),
	]);
});

test('view dependencies: materialized view', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(matView));

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getMaterializedViewConfig(matView).name)]);
});

test('view dependencies: view in another schema', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(schemaView));

	expect(dependenciesOf(target)).toStrictEqual([entityKey(schema.schemaName, getViewConfig(schemaView).name)]);
});

test('view dependencies: set operator', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(view1).union(qb.select().from(view2)));

	expect(dependenciesOf(target)).toStrictEqual([
		entityKey('public', getViewConfig(view1).name),
		entityKey('public', getViewConfig(view2).name),
	]);
});

test('view dependencies: exists', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(table).where(exists(qb.select().from(view1))));

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: subquery in select fields', () => {
	const target = pgView(viewName).as((qb) =>
		qb.select({ id: table.id, c: sql<number>`(${qb.select({ id: view1.id }).from(view1)})`.as('c') }).from(table)
	);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: joined subquery', () => {
	const target = pgView(viewName).as((qb) =>
		qb.select({ id: table.id }).from(table).leftJoin(qb.select().from(view1).as('sq'), sql`true`)
	);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: lateral join', () => {
	const target = pgView(viewName).as((qb) =>
		qb.select({ id: table.id }).from(table).leftJoinLateral(qb.select().from(view1).as('sq'), sql`true`)
	);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: query builder instead of callback', () => {
	const target = pgView(viewName).as(new QueryBuilder().select().from(view1));

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

// existing views are kept as dependencies, sort skips them since they are not created
test('view dependencies: existing view in deps', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(existingView));

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(existingView).name)]);
});

// existing parent view is skipped in fromDrizzleSchema, so it has no entry
test('view dependencies: existing parent view', () => {
	const target = pgView(viewName, {}).existing();

	expect(dependenciesOf(target)).toBeUndefined();
});

test('view dependencies: joined view', () => {
	const target = pgView(viewName).as((qb) =>
		qb.select({ id: table.id }).from(table).leftJoin(view1, eq(view1.id, table.id))
	);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: cross joined view', () => {
	const target = pgView(viewName).as((qb) => qb.select({ id: table.id }).from(table).crossJoin(view1));

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

// aliased views are kept in the sql tree, rendered as their alias
test('view dependencies: aliased view', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(alias(view1, 'x')));

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: aliased joined view', () => {
	const aliased = alias(view1, 'x');
	const target = pgView(viewName).as((qb) =>
		qb.select({ id: table.id }).from(table).leftJoin(aliased, eq(aliased.id, table.id))
	);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', getViewConfig(view1).name)]);
});

test('view dependencies: aliased view in another schema', () => {
	const target = pgView(viewName).as((qb) => qb.select().from(alias(schemaView, 'x')));

	expect(dependenciesOf(target)).toStrictEqual([entityKey(schema.schemaName, getViewConfig(schemaView).name)]);
});

test('view dependencies: plain text name in raw sql', () => {
	const target = pgView(viewName, { id: integer() }).as(sql`select * from "v1"`);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', 'v1')]);
});

test('view dependencies: plain text name with a schema in raw sql', () => {
	const target = pgView(viewName, { id: integer() }).as(sql`select * from v2 join "s"."sv" on true`);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', 'v2'), entityKey('s', 'sv')]);
});

test('view dependencies: a CTE in raw sql with the name of a view is not a dependency', () => {
	const target = pgView(viewName, { id: integer() }).as(sql`with v1 as (select id from t) select * from v1, mv`);

	expect(dependenciesOf(target)).toStrictEqual([entityKey('public', 'mv')]);
});

test('view dependencies: raw sql that does not parse gives no dependency', () => {
	const target = pgView(viewName, { id: integer() }).as(sql`select * from v1 where`);

	expect(dependenciesOf(target)).toStrictEqual([]);
});
