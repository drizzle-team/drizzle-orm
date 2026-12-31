import { Expect } from 'type-tests/utils.ts';
import { alias, int, mssqlTable, mssqlView, text } from '~/mssql-core/index.ts';
import type { MsSqlSelect } from '~/mssql-core/query-builders/select.types.ts';
import { and, eq } from '~/sql/expressions';
import { sql } from '~/sql/sql.ts';
import type { DrizzleTypeError, Equal } from '~/utils.ts';
import { db } from './db.ts';

const names = mssqlTable('names', {
	id: int('id').identity().primaryKey(),
	name: text('name'),
	authorId: int('author_id'),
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

	const countOfGeneric = async <T extends MsSqlSelect>(qb: T) =>
		db.select({ count: sql<number>`count(1)` }).from(qb.as('generic_sq'));

	const joinGeneric = async <T extends MsSqlSelect>(qb: T) =>
		db.select({ id: names.id }).from(names).leftJoin(qb.as('generic_sq'), sql`true`);

	const countOfDynamic = await countOfGeneric(dynamicSq);
	Expect<Equal<{ count: number }[], typeof countOfDynamic>>;

	const joinOfDynamic = await joinGeneric(dynamicSq);
	Expect<Equal<{ id: number }[], typeof joinOfDynamic>>;

	const scalarDynamic = await db.select({ id: names.id, sub: dynamicSq.as('scalar_sq') }).from(names);
	Expect<Equal<{ id: number; sub: number | null }[], typeof scalarDynamic>>;

	const scalarGeneric = async <T extends MsSqlSelect>(qb: T) =>
		db.select({ id: names.id, sub: qb.as('scalar_sq') }).from(names);

	const scalarOfDynamic = await scalarGeneric(dynamicSq);
	Expect<Equal<{ id: number; sub: number | null }[], typeof scalarOfDynamic>>;
}

// JSON object of a joined subquery or view is `null` as a whole when the join has no match, its fields aren't nullable
{
	const authors = mssqlTable('jo_authors', {
		id: int('id').notNull(),
		name: text('name').notNull(),
	});
	const articles = mssqlTable('jo_articles', {
		id: int('id').notNull(),
		authorId: int('author_id'),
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
	const sqlUsers = mssqlTable('sql_null_users', { id: int('id').primaryKey(), name: text('name').notNull() });
	const sqlPosts = mssqlTable('sql_null_posts', { id: int('id').primaryKey(), authorId: int('author_id') });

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
	const view = mssqlView('sql_null_view').as((qb) =>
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

	// Expressions built in place aren't bound to any source
	const inPlace = await db.select({
		upper: sql<string>`upper(${sqlUsers.name})`,
		aliased: sql<string>`upper(${sqlUsers.name})`.as('aliased'),
	}).from(sqlPosts).leftJoin(sqlUsers, eq(sqlUsers.id, sqlPosts.authorId));

	Expect<Equal<typeof inPlace, { upper: string; aliased: string }[]>>;
}
