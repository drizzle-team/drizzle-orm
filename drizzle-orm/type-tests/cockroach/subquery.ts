import { Expect } from 'type-tests/utils.ts';
import type { AnyCockroachTable, CockroachTable } from '~/cockroach-core/index.ts';
import { alias, cockroachMaterializedView, cockroachTable, cockroachView, int4, text } from '~/cockroach-core/index.ts';
import type { CockroachSelect } from '~/cockroach-core/query-builders/select.types.ts';
import { and, eq } from '~/sql/expressions/index.ts';
import { sql } from '~/sql/sql.ts';
import type { DrizzleTypeError, Equal } from '~/utils.ts';
import { db } from './db.ts';

const names = cockroachTable('names', {
	id: int4('id').primaryKey().generatedAlwaysAsIdentity(),
	name: text('name'),
	authorId: int4('author_id'),
});

const n1 = db
	.select({
		id: names.id,
		name: names.name,
		authorId: names.authorId,
		count1: sql<number>`count(1)::int`.as('count1'),
	})
	.from(names)
	.groupBy(names.id, names.name, names.authorId)
	.as('n1');

const n2 = db
	.select({
		id: names.id,
		authorId: names.authorId,
		totalCount: sql<number>`count(1)::int`.as('totalCount'),
	})
	.from(names)
	.groupBy(names.id, names.authorId)
	.as('n2');

const result = await db
	.select({
		name: n1.name,
		authorId: n1.authorId,
		count1: n1.count1,
		totalCount: n2.totalCount,
	})
	.from(n1)
	.innerJoin(n2, and(eq(n2.id, n1.id), eq(n2.authorId, n1.authorId)));

Expect<
	Equal<
		{
			name: string | null;
			authorId: number | null;
			count1: number;
			totalCount: number;
		}[],
		typeof result
	>
>;

const names2 = alias(names, 'names2');

const sq1 = db
	.select({
		id: names.id,
		name: names.name,
		id2: names2.id,
	})
	.from(names)
	.leftJoin(names2, eq(names.name, names2.name))
	.as('sq1');

const res = await db.select().from(sq1);

Expect<
	Equal<
		{
			id: number;
			name: string | null;
			id2: number | null;
		}[],
		typeof res
	>
>;

{
	const sq = db.select({ count: sql<number>`count(1)::int` }).from(names).as('sq');
	Expect<typeof sq.count extends DrizzleTypeError<any> ? true : false>;
}

const sqUnion = db.select().from(names).union(db.select().from(names2)).as('sqUnion');

const resUnion = await db.select().from(sqUnion);

Expect<
	Equal<{
		id: number;
		name: string | null;
		authorId: number | null;
	}[], typeof resUnion>
>;

// https://github.com/drizzle-team/drizzle-orm/issues/4069
{
	const dynamicSq = db.select({ id: names.id }).from(names).$dynamic();

	const fromDynamic = await db.select({ count: sql<number>`count(1)` }).from(dynamicSq.as('dynamic_sq'));
	Expect<Equal<{ count: number }[], typeof fromDynamic>>;

	const joinedDynamic = await db.select({ id: names.id }).from(names).leftJoin(
		dynamicSq.as('dynamic_sq'),
		sql`true`,
	);
	Expect<Equal<{ id: number }[], typeof joinedDynamic>>;

	const countOfGeneric = async <T extends CockroachSelect>(qb: T) =>
		db.select({ count: sql<number>`count(1)` }).from(qb.as('generic_sq'));

	const joinGeneric = async <T extends CockroachSelect>(qb: T) =>
		db.select({ id: names.id }).from(names).leftJoin(qb.as('generic_sq'), sql`true`);

	const countOfDynamic = await countOfGeneric(dynamicSq);
	Expect<Equal<{ count: number }[], typeof countOfDynamic>>;

	const joinOfDynamic = await joinGeneric(dynamicSq);
	Expect<Equal<{ id: number }[], typeof joinOfDynamic>>;

	const scalarDynamic = await db.select({ id: names.id, sub: dynamicSq.as('scalar_sq') }).from(names);
	Expect<Equal<{ id: number; sub: number | null }[], typeof scalarDynamic>>;

	const scalarGeneric = async <T extends CockroachSelect>(qb: T) =>
		db.select({ id: names.id, sub: qb.as('scalar_sq') }).from(names);

	const scalarOfDynamic = await scalarGeneric(dynamicSq);
	Expect<Equal<{ id: number; sub: number | null }[], typeof scalarOfDynamic>>;
}

// https://github.com/drizzle-team/drizzle-orm/issues/4069 - cases from comments
{
	const selectFromGeneric = async <T extends CockroachTable>(table: T) => db.select().from(table);

	const selectFromAnyCockroach = async <T extends AnyCockroachTable>(table: T) => db.select().from(table);

	type NamedTables = typeof names | typeof names2;
	const selectFromUnion = async <T extends NamedTables>(table: T) => db.select({ id: table.id }).from(table);

	const joinGenericTable = async <T extends CockroachTable>(table: T) =>
		db.select({ id: names.id }).from(names).leftJoin(table, sql`true`);

	const crossJoinGenericTable = async <T extends CockroachTable>(table: T) =>
		db.select({ id: names.id }).from(names).crossJoin(table);

	const updateFromGenericTable = async <T extends CockroachTable>(table: T) =>
		db.update(names).set({ name: 'x' }).from(table).returning({ id: names.id });

	const updateJoinGenericTable = async <T extends CockroachTable>(table: T) =>
		db.update(names).set({ name: 'x' }).from(names).leftJoin(table, sql`true`).returning({ id: names.id });

	const fromGeneric = await selectFromGeneric(names);
	Expect<Equal<{ id: number; name: string | null; authorId: number | null }[], typeof fromGeneric>>;

	const fromAnyCockroach = await selectFromAnyCockroach(names);
	Expect<Equal<{ id: number; name: string | null; authorId: number | null }[], typeof fromAnyCockroach>>;

	const fromUnion = await selectFromUnion(names);
	Expect<Equal<{ id: number }[], typeof fromUnion>>;

	const joinedGeneric = await joinGenericTable(names2);
	Expect<Equal<{ id: number }[], typeof joinedGeneric>>;

	const crossJoinedGeneric = await crossJoinGenericTable(names2);
	Expect<Equal<{ id: number }[], typeof crossJoinedGeneric>>;

	const updatedFromGeneric = await updateFromGenericTable(names2);
	Expect<Equal<{ id: number }[], typeof updatedFromGeneric>>;

	const updatedJoinGeneric = await updateJoinGenericTable(names2);
	Expect<Equal<{ id: number }[], typeof updatedJoinGeneric>>;
}

{
	const emptySq = db.select({}).from(names).as('empty_sq');
	Expect<Equal<{}, (typeof emptySq)['_']['selectedFields']>>;

	// @ts-expect-error
	db.select().from(emptySq);
	// @ts-expect-error
	db.select().from(names).leftJoin(emptySq, sql`true`);
	// @ts-expect-error
	db.select().from(names).rightJoin(emptySq, sql`true`);
	// @ts-expect-error
	db.select().from(names).innerJoin(emptySq, sql`true`);
	// @ts-expect-error
	db.select().from(names).fullJoin(emptySq, sql`true`);
	// @ts-expect-error
	db.select().from(names).crossJoin(emptySq);
	// @ts-expect-error
	db.select().from(names).leftJoinLateral(emptySq, sql`true`);
	// @ts-expect-error
	db.select().from(names).innerJoinLateral(emptySq, sql`true`);
	// @ts-expect-error
	db.select().from(names).crossJoinLateral(emptySq);
	// @ts-expect-error
	db.update(names).set({ name: 'x' }).from(emptySq);
	// @ts-expect-error
	db.update(names).set({ name: 'x' }).from(names).leftJoin(emptySq, sql`true`);
	// @ts-expect-error
	db.update(names).set({ name: 'x' }).from(names).rightJoin(emptySq, sql`true`);
	// @ts-expect-error
	db.update(names).set({ name: 'x' }).from(names).innerJoin(emptySq, sql`true`);
	// @ts-expect-error
	db.update(names).set({ name: 'x' }).from(names).fullJoin(emptySq, sql`true`);

	const fullSq = db.select({ id: names.id }).from(names).as('full_sq');
	db.select().from(fullSq);
	db.select().from(names).leftJoin(fullSq, sql`true`);
	db.select().from(names).crossJoinLateral(fullSq);
	db.update(names).set({ name: 'x' }).from(fullSq);
}

// JSON object of a joined subquery or view is `null` as a whole when the join has no match, its fields aren't nullable
{
	const authors = cockroachTable('jo_authors', {
		id: int4('id').notNull(),
		name: text('name').notNull(),
	});
	const articles = cockroachTable('jo_articles', {
		id: int4('id').notNull(),
		authorId: int4('author_id'),
		title: text('title').notNull(),
	});

	const author = db.select({
		id: authors.id,
		object: sql.jsonObject({ id: authors.id, name: authors.name }).as('object'),
	}).from(authors).as('author');

	// Nested into JSON object of another subquery
	const nested = db.select({
		object: sql.jsonObject({ title: articles.title, author: author.object }).as('object'),
	}).from(articles).leftJoin(author, eq(author.id, articles.authorId)).as('nested');

	const nestedRes = await db.select({ article: nested.object }).from(nested);
	Expect<Equal<typeof nestedRes, { article: { title: string; author: { id: number; name: string } | null } }[]>>;

	// Selected by another subquery
	const reselected = db.select({
		id: articles.id,
		author: author.object,
	}).from(articles).leftJoin(author, eq(author.id, articles.authorId)).as('reselected');

	const reselectedRes = await db.select().from(reselected);
	Expect<Equal<typeof reselectedRes, { id: number; author: { id: number; name: string } | null }[]>>;

	const wrappedRes = await db.select({ wrapped: sql.jsonObject({ author: reselected.author }) }).from(reselected);
	Expect<Equal<typeof wrappedRes, { wrapped: { author: { id: number; name: string } | null } }[]>>;

	// Inner join can't produce `null`
	const inner = db.select({
		object: sql.jsonObject({ title: articles.title, author: author.object }).as('object'),
	}).from(articles).innerJoin(author, eq(author.id, articles.authorId)).as('inner_sq');

	const innerRes = await db.select({ article: inner.object }).from(inner);
	Expect<Equal<typeof innerRes, { article: { title: string; author: { id: number; name: string } } }[]>>;
}

// https://github.com/drizzle-team/drizzle-orm/issues/1421
// `sql` fields of joined subqueries are nullable with them
{
	const sqlUsers = cockroachTable('sql_null_users', { id: int4('id').primaryKey(), name: text('name').notNull() });
	const sqlPosts = cockroachTable('sql_null_posts', { id: int4('id').primaryKey(), authorId: int4('author_id') });

	const sq = db.select({
		id: sqlUsers.id,
		upper: sql<string>`upper(${sqlUsers.name})`.as('upper'),
		group: { upper: sql<string>`upper(${sqlUsers.name})`.as('group_upper') },
	}).from(sqlUsers).as('sq');

	const left = await db.select({
		upper: sq.upper,
		group: sq.group,
		groupField: sq.group.upper,
		mixed: { upper: sq.upper, id: sqlPosts.id },
		object: sql.jsonObject({ upper: sq.upper }),
	}).from(sqlPosts).leftJoin(sq, eq(sq.id, sqlPosts.authorId));

	Expect<
		Equal<typeof left, {
			upper: string | null;
			group: { upper: string } | null;
			groupField: string | null;
			mixed: { upper: string | null; id: number };
			object: { upper: string | null };
		}[]>
	>;

	const inner = await db.select({ upper: sq.upper, group: sq.group }).from(sqlPosts).innerJoin(
		sq,
		eq(sq.id, sqlPosts.authorId),
	);

	Expect<Equal<typeof inner, { upper: string; group: { upper: string } }[]>>;

	const right = await db.select({ upper: sq.upper, id: sqlPosts.id }).from(sqlPosts).rightJoin(
		sq,
		eq(sq.id, sqlPosts.authorId),
	);

	Expect<Equal<typeof right, { upper: string; id: number | null }[]>>;

	// Nullability is kept by subqueries reselecting the fields, which are nullable with them too
	const reselected = db.select({ upper: sq.upper, group: sq.group }).from(sqlPosts).leftJoin(
		sq,
		eq(sq.id, sqlPosts.authorId),
	).as('reselected');

	const fromReselected = await db.select().from(reselected);

	Expect<Equal<typeof fromReselected, { upper: string | null; group: { upper: string | null } }[]>>;

	const joinedReselected = await db.select({ id: sqlUsers.id, upper: reselected.upper }).from(sqlUsers).leftJoin(
		reselected,
		eq(reselected.upper, sqlUsers.name),
	);

	Expect<Equal<typeof joinedReselected, { id: number; upper: string | null }[]>>;

	// CTEs
	const cte = db.$with('cte').as(
		db.select({ id: sqlUsers.id, upper: sql<string>`upper(${sqlUsers.name})`.as('upper') }).from(sqlUsers),
	);

	const fromCte = await db.with(cte).select({ upper: cte.upper }).from(sqlPosts).leftJoin(
		cte,
		eq(cte.id, sqlPosts.authorId),
	);

	Expect<Equal<typeof fromCte, { upper: string | null }[]>>;

	// https://github.com/drizzle-team/drizzle-orm/issues/6703
	// Fields of aliased views are bound to the alias, not to the original view
	const view = cockroachView('sql_null_view').as((qb) =>
		qb.select({
			id: sqlUsers.id,
			upper: sql<string>`upper(${sqlUsers.name})`.as('upper'),
			group: { upper: sql<string>`upper(${sqlUsers.name})`.as('group_upper') },
		}).from(sqlUsers)
	);
	const aliasedView = alias(view, 'aliased_view');

	const leftAliasedView = await db.select({ upper: aliasedView.upper, group: aliasedView.group }).from(sqlPosts)
		.leftJoin(aliasedView, eq(aliasedView.id, sqlPosts.authorId));

	Expect<Equal<typeof leftAliasedView, { upper: string | null; group: { upper: string } | null }[]>>;

	const innerAliasedView = await db.select({ upper: aliasedView.upper, group: aliasedView.group }).from(sqlPosts)
		.leftJoin(view, eq(view.id, sqlPosts.authorId))
		.innerJoin(aliasedView, eq(aliasedView.id, sqlPosts.authorId));

	Expect<Equal<typeof innerAliasedView, { upper: string; group: { upper: string } }[]>>;

	const matView = cockroachMaterializedView('sql_null_mat_view').as((qb) =>
		qb.select({
			id: sqlUsers.id,
			upper: sql<string>`upper(${sqlUsers.name})`.as('upper'),
			group: { upper: sql<string>`upper(${sqlUsers.name})`.as('group_upper') },
		}).from(sqlUsers)
	);
	const aliasedMatView = alias(matView, 'aliased_mat_view');

	const leftAliasedMatView = await db.select({ upper: aliasedMatView.upper, group: aliasedMatView.group }).from(
		sqlPosts,
	).leftJoin(aliasedMatView, eq(aliasedMatView.id, sqlPosts.authorId));

	Expect<Equal<typeof leftAliasedMatView, { upper: string | null; group: { upper: string } | null }[]>>;

	// Expressions built in place aren't bound to any source
	const inPlace = await db.select({
		upper: sql<string>`upper(${sqlUsers.name})`,
		aliased: sql<string>`upper(${sqlUsers.name})`.as('aliased'),
	}).from(sqlPosts).leftJoin(sqlUsers, eq(sqlUsers.id, sqlPosts.authorId));

	Expect<Equal<typeof inPlace, { upper: string; aliased: string }[]>>;
}
