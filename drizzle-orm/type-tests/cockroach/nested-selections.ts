import { Expect } from 'type-tests/utils.ts';
import { alias, cockroachTable, cockroachView, int4, text } from '~/cockroach-core/index.ts';
import { eq } from '~/sql/expressions/index.ts';
import { sql } from '~/sql/sql.ts';
import type { Equal } from '~/utils.ts';
import { db } from './db.ts';

const users = cockroachTable('ns_users', {
	id: int4('id').primaryKey(),
	name: text('name').notNull(),
	bio: text('bio'),
});
const posts = cockroachTable('ns_posts', {
	id: int4('id').primaryKey(),
	authorId: int4('author_id'),
	title: text('title').notNull(),
});

type NestedRow = {
	id: number;
	post: { title: string };
	author: { name: string | null; bio: string | null };
	computed: { upper: string };
};

// Plain selects
{
	const left = await db.select({
		post: { id: posts.id, title: posts.title },
		author: { name: users.name, bio: users.bio },
		mixed: { title: posts.title, name: users.name },
		computed: { upper: sql<string>`upper(${posts.title})` },
		aliased: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
		// fields built in place don't affect group's source - the group is nullable as a whole with it
		authorComputed: { name: users.name, upper: sql<string>`upper(${posts.title})` },
		authorAliased: { name: users.name, upper: sql<string>`upper(${posts.title})`.as('ns_author_upper') },
		// fields built in place keep their own nullability within the group
		authorNullable: { name: users.name, upper: sql<string | null>`upper(${users.name})` },
	}).from(posts).leftJoin(users, eq(users.id, posts.authorId));

	Expect<
		Equal<typeof left, {
			post: { id: number; title: string };
			author: { name: string; bio: string | null } | null;
			mixed: { title: string; name: string | null };
			computed: { upper: string };
			aliased: { upper: string };
			authorComputed: { name: string; upper: string } | null;
			authorAliased: { name: string; upper: string } | null;
			authorNullable: { name: string; upper: string | null } | null;
		}[]>
	>;

	const inner = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts).innerJoin(
		users,
		eq(users.id, posts.authorId),
	);

	Expect<Equal<typeof inner, { post: { title: string }; author: { name: string } }[]>>;

	const right = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts).rightJoin(
		users,
		eq(users.id, posts.authorId),
	);

	Expect<Equal<typeof right, { post: { title: string } | null; author: { name: string } }[]>>;

	const full = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts).fullJoin(
		users,
		eq(users.id, posts.authorId),
	);

	Expect<Equal<typeof full, { post: { title: string } | null; author: { name: string } | null }[]>>;
}

const base = db.select({ id: posts.id }).from(posts).as('base');

// Subqueries
{
	const sq = db.select({
		id: posts.id,
		post: { title: posts.title },
		author: { name: users.name, bio: users.bio },
		computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
	}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

	// Groups nested inside the subquery keep nullability per field when it's selected
	const fromSubquery = await db.select().from(sq);

	Expect<Equal<typeof fromSubquery, NestedRow[]>>;

	const groupsFromSubquery = await db.select({ post: sq.post, author: sq.author, computed: sq.computed }).from(sq);

	Expect<
		Equal<typeof groupsFromSubquery, {
			post: { title: string };
			// TODO: infer as { name: string; bio: string | null } | null - identical to regular select
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		}[]>
	>;

	const joinedSubquery = await db.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.id} + 1`));

	Expect<Equal<typeof joinedSubquery, { base: { id: number }; sq: NestedRow | null }[]>>;

	const innerJoinedSubquery = await db.select().from(base).innerJoin(sq, eq(sq.id, sql`${base.id} + 1`));

	Expect<Equal<typeof innerJoinedSubquery, { base: { id: number }; sq: NestedRow }[]>>;

	// Groups projected from the outer-joined subquery are nullable with it
	const groupsSubquery = await db.select({
		id: posts.id,
		post: sq.post,
		author: sq.author,
		computed: sq.computed,
		mixed: { title: posts.title, name: sq.author.name },
		withSql: { title: sq.post.title, label: sql<string>`'label'` },
	}).from(posts).leftJoin(sq, eq(sq.id, sql`${posts.id} + 1`));

	Expect<
		Equal<typeof groupsSubquery, {
			id: number;
			post: { title: string } | null;
			// TODO: infer as { name: string; bio: string | null } | null by storing full selection paths
			author: { name: string | null; bio: string | null } | null;
			computed: { upper: string } | null;
			mixed: { title: string; name: string | null };
			withSql: { title: string; label: string } | null;
		}[]>
	>;

	const innerGroupsSubquery = await db.select({ author: sq.author, computed: sq.computed }).from(posts).innerJoin(
		sq,
		eq(sq.id, sql`${posts.id} + 1`),
	);

	Expect<
		Equal<typeof innerGroupsSubquery, {
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		}[]>
	>;

	// Groups reselected by another subquery keep nullability per field
	const reselected = db.select({ id: posts.id, author: sq.author, computed: sq.computed }).from(posts).leftJoin(
		sq,
		eq(sq.id, sql`${posts.id} + 1`),
	).as('reselected');

	const fromReselected = await db.select().from(reselected);

	Expect<
		Equal<typeof fromReselected, {
			id: number;
			author: { name: string | null; bio: string | null };
			computed: { upper: string | null };
		}[]>
	>;

	const reselectedGroups = await db.select({ author: reselected.author, computed: reselected.computed }).from(posts)
		.leftJoin(reselected, eq(reselected.id, posts.id));

	Expect<
		Equal<typeof reselectedGroups, {
			author: { name: string | null; bio: string | null } | null;
			computed: { upper: string | null } | null;
		}[]>
	>;
}

// CTEs
{
	const cte = db.$with('cte').as(
		db.select({
			id: posts.id,
			post: { title: posts.title },
			author: { name: users.name, bio: users.bio },
			computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId)),
	);

	// Groups nested inside the cte keep nullability per field when it's selected
	const fromCte = await db.with(cte).select().from(cte);

	Expect<Equal<typeof fromCte, NestedRow[]>>;

	const groupsFromCte = await db.with(cte).select({ post: cte.post, author: cte.author, computed: cte.computed }).from(
		cte,
	);

	Expect<
		Equal<typeof groupsFromCte, {
			post: { title: string };
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		}[]>
	>;

	const joinedCte = await db.with(cte).select().from(base).leftJoin(cte, eq(cte.id, sql`${base.id} + 1`));

	Expect<Equal<typeof joinedCte, { base: { id: number }; cte: NestedRow | null }[]>>;

	const innerJoinedCte = await db.with(cte).select().from(base).innerJoin(cte, eq(cte.id, sql`${base.id} + 1`));

	Expect<Equal<typeof innerJoinedCte, { base: { id: number }; cte: NestedRow }[]>>;

	// Groups projected from the outer-joined cte are nullable with it
	const groupsCte = await db.with(cte).select({
		id: posts.id,
		post: cte.post,
		author: cte.author,
		computed: cte.computed,
		mixed: { title: posts.title, name: cte.author.name },
		withSql: { title: cte.post.title, label: sql<string>`'label'` },
	}).from(posts).leftJoin(cte, eq(cte.id, sql`${posts.id} + 1`));

	Expect<
		Equal<typeof groupsCte, {
			id: number;
			post: { title: string } | null;
			author: { name: string | null; bio: string | null } | null;
			computed: { upper: string } | null;
			mixed: { title: string; name: string | null };
			withSql: { title: string; label: string } | null;
		}[]>
	>;

	const innerGroupsCte = await db.with(cte).select({ author: cte.author, computed: cte.computed }).from(posts)
		.innerJoin(
			cte,
			eq(cte.id, sql`${posts.id} + 1`),
		);

	Expect<
		Equal<typeof innerGroupsCte, {
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		}[]>
	>;
}

// Views
{
	const view = cockroachView('ns_view').as((qb) =>
		qb.select({
			id: posts.id,
			post: { title: posts.title },
			author: { name: users.name, bio: users.bio },
			computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
	);

	// Groups nested inside the view keep nullability per field when it's selected
	const fromView = await db.select().from(view);

	Expect<Equal<typeof fromView, NestedRow[]>>;

	const groupsFromView = await db.select({ post: view.post, author: view.author, computed: view.computed }).from(view);

	Expect<
		Equal<typeof groupsFromView, {
			post: { title: string };
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		}[]>
	>;

	const joinedView = await db.select().from(base).leftJoin(view, eq(view.id, sql`${base.id} + 1`));

	Expect<Equal<typeof joinedView, { base: { id: number }; ns_view: NestedRow | null }[]>>;

	const innerJoinedView = await db.select().from(base).innerJoin(view, eq(view.id, sql`${base.id} + 1`));

	Expect<Equal<typeof innerJoinedView, { base: { id: number }; ns_view: NestedRow }[]>>;

	// Groups projected from the outer-joined view are nullable with it
	const groupsView = await db.select({
		id: posts.id,
		post: view.post,
		author: view.author,
		computed: view.computed,
		mixed: { title: posts.title, name: view.author.name },
		withSql: { title: view.post.title, label: sql<string>`'label'` },
	}).from(posts).leftJoin(view, eq(view.id, sql`${posts.id} + 1`));

	Expect<
		Equal<typeof groupsView, {
			id: number;
			post: { title: string } | null;
			author: { name: string | null; bio: string | null } | null;
			computed: { upper: string } | null;
			mixed: { title: string; name: string | null };
			withSql: { title: string; label: string } | null;
		}[]>
	>;

	const innerGroupsView = await db.select({ author: view.author, computed: view.computed }).from(posts).innerJoin(
		view,
		eq(view.id, sql`${posts.id} + 1`),
	);

	Expect<
		Equal<typeof innerGroupsView, {
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		}[]>
	>;

	const aliasedView = alias(view, 'nv');

	// Groups nested inside the aliased view keep nullability per field when it's selected
	const fromAliasedView = await db.select().from(aliasedView);

	Expect<Equal<typeof fromAliasedView, NestedRow[]>>;

	const groupsFromAliasedView = await db.select({
		post: aliasedView.post,
		author: aliasedView.author,
		computed: aliasedView.computed,
	}).from(aliasedView);

	Expect<
		Equal<typeof groupsFromAliasedView, {
			post: { title: string };
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		}[]>
	>;

	const joinedAliasedView = await db.select().from(base).leftJoin(aliasedView, eq(aliasedView.id, sql`${base.id} + 1`));

	Expect<Equal<typeof joinedAliasedView, { base: { id: number }; nv: NestedRow | null }[]>>;

	const innerJoinedAliasedView = await db.select().from(base).innerJoin(
		aliasedView,
		eq(aliasedView.id, sql`${base.id} + 1`),
	);

	Expect<Equal<typeof innerJoinedAliasedView, { base: { id: number }; nv: NestedRow }[]>>;

	// Groups projected from the outer-joined aliased view are nullable with it
	const groupsAliasedView = await db.select({
		id: posts.id,
		post: aliasedView.post,
		author: aliasedView.author,
		computed: aliasedView.computed,
		mixed: { title: posts.title, name: aliasedView.author.name },
		withSql: { title: aliasedView.post.title, label: sql<string>`'label'` },
	}).from(posts).leftJoin(aliasedView, eq(aliasedView.id, sql`${posts.id} + 1`));

	Expect<
		Equal<typeof groupsAliasedView, {
			id: number;
			post: { title: string } | null;
			author: { name: string | null; bio: string | null } | null;
			computed: { upper: string } | null;
			mixed: { title: string; name: string | null };
			withSql: { title: string; label: string } | null;
		}[]>
	>;

	const innerGroupsAliasedView = await db.select({ author: aliasedView.author, computed: aliasedView.computed }).from(
		posts,
	).innerJoin(
		aliasedView,
		eq(aliasedView.id, sql`${posts.id} + 1`),
	);

	Expect<
		Equal<typeof innerGroupsAliasedView, {
			author: { name: string | null; bio: string | null };
			computed: { upper: string };
		}[]>
	>;
}

// JSON fields in nested selections
type NestedJsonRow = {
	id: number;
	post: { title: string; meta: { id: number; title: string }; tags: string[] };
	author: { name: string | null; profile: { name: string | null; bio: string | null } };
};

// Plain selects
{
	const plain = await db.select({ post: { title: posts.title, meta: sql.jsonObject({ id: posts.id }) } }).from(posts);

	Expect<Equal<typeof plain, { post: { title: string; meta: { id: number } } }[]>>;

	// In-place JSON fields return objects of `null`s on a join miss - their groups are never `null` as a whole, fields are nullable with their sources
	const left = await db.select({
		author: {
			name: users.name,
			profile: sql.jsonObject({ name: users.name, bio: users.bio }),
			ids: sql.jsonArray(users.id),
		},
		onlyJson: { profile: sql.jsonObject({ name: users.name }) },
	}).from(posts).leftJoin(users, eq(users.id, posts.authorId));

	Expect<
		Equal<typeof left, {
			author: {
				name: string | null;
				profile: { name: string | null; bio: string | null };
				ids: (number | null)[];
			};
			onlyJson: { profile: { name: string | null } };
		}[]>
	>;
}

// Subqueries
{
	const jsonSq = db.select({
		id: posts.id,
		post: {
			title: posts.title,
			meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta'),
			tags: sql.jsonArray(posts.title).as('ns_tags'),
		},
		author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
	}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('json_sq');

	const fromSubquery = await db.select().from(jsonSq);

	Expect<Equal<typeof fromSubquery, NestedJsonRow[]>>;

	const joinedSubquery = await db.select().from(base).leftJoin(jsonSq, eq(jsonSq.id, sql`${base.id} + 1`));

	Expect<Equal<typeof joinedSubquery, { base: { id: number }; json_sq: NestedJsonRow | null }[]>>;

	// Groups with JSON fields projected from the outer-joined subquery are nullable with it, as are the JSON fields
	const joinedGroupsSubquery = await db.select({
		post: jsonSq.post,
		author: jsonSq.author,
		meta: jsonSq.post.meta,
		tags: jsonSq.post.tags,
		profile: jsonSq.author.profile,
		mixed: { title: posts.title, meta: jsonSq.post.meta },
		withJson: { title: jsonSq.post.title, extra: sql.jsonObject({ id: posts.id }) },
	}).from(posts).leftJoin(jsonSq, eq(jsonSq.id, sql`${posts.id} + 1`));

	Expect<
		Equal<typeof joinedGroupsSubquery, {
			post: { title: string; meta: { id: number; title: string }; tags: string[] } | null;
			author: { name: string | null; profile: { name: string | null; bio: string | null } } | null;
			meta: { id: number; title: string } | null;
			tags: string[] | null;
			profile: { name: string | null; bio: string | null } | null;
			mixed: { title: string; meta: { id: number; title: string } | null };
			withJson: { title: string | null; extra: { id: number } };
		}[]>
	>;

	const innerGroupsSubquery = await db.select({ post: jsonSq.post, meta: jsonSq.post.meta }).from(posts).innerJoin(
		jsonSq,
		eq(jsonSq.id, sql`${posts.id} + 1`),
	);

	Expect<
		Equal<typeof innerGroupsSubquery, {
			post: { title: string; meta: { id: number; title: string }; tags: string[] };
			meta: { id: number; title: string };
		}[]>
	>;
}

// CTEs
{
	const jsonCte = db.$with('json_cte').as(
		db.select({
			id: posts.id,
			post: {
				title: posts.title,
				meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta'),
				tags: sql.jsonArray(posts.title).as('ns_tags'),
			},
			author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId)),
	);

	const fromCte = await db.with(jsonCte).select().from(jsonCte);

	Expect<Equal<typeof fromCte, NestedJsonRow[]>>;

	// Groups with JSON fields projected from the outer-joined cte are nullable with it, as are the JSON fields
	const joinedGroupsCte = await db.with(jsonCte).select({
		post: jsonCte.post,
		author: jsonCte.author,
		meta: jsonCte.post.meta,
		tags: jsonCte.post.tags,
		profile: jsonCte.author.profile,
		mixed: { title: posts.title, meta: jsonCte.post.meta },
		withJson: { title: jsonCte.post.title, extra: sql.jsonObject({ id: posts.id }) },
	}).from(posts).leftJoin(jsonCte, eq(jsonCte.id, sql`${posts.id} + 1`));

	Expect<
		Equal<typeof joinedGroupsCte, {
			post: { title: string; meta: { id: number; title: string }; tags: string[] } | null;
			author: { name: string | null; profile: { name: string | null; bio: string | null } } | null;
			meta: { id: number; title: string } | null;
			tags: string[] | null;
			profile: { name: string | null; bio: string | null } | null;
			mixed: { title: string; meta: { id: number; title: string } | null };
			withJson: { title: string | null; extra: { id: number } };
		}[]>
	>;

	const innerGroupsCte = await db.with(jsonCte).select({ post: jsonCte.post, meta: jsonCte.post.meta }).from(posts)
		.innerJoin(
			jsonCte,
			eq(jsonCte.id, sql`${posts.id} + 1`),
		);

	Expect<
		Equal<typeof innerGroupsCte, {
			post: { title: string; meta: { id: number; title: string }; tags: string[] };
			meta: { id: number; title: string };
		}[]>
	>;
}

// Views
{
	const jsonView = cockroachView('ns_json_view').as((qb) =>
		qb.select({
			id: posts.id,
			post: {
				title: posts.title,
				meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta'),
				tags: sql.jsonArray(posts.title).as('ns_tags'),
			},
			author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
		}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
	);

	const fromView = await db.select().from(jsonView);

	Expect<Equal<typeof fromView, NestedJsonRow[]>>;

	// Groups with JSON fields projected from the outer-joined view are nullable with it, as are the JSON fields
	const joinedGroupsView = await db.select({
		post: jsonView.post,
		author: jsonView.author,
		meta: jsonView.post.meta,
		tags: jsonView.post.tags,
		profile: jsonView.author.profile,
		mixed: { title: posts.title, meta: jsonView.post.meta },
		withJson: { title: jsonView.post.title, extra: sql.jsonObject({ id: posts.id }) },
	}).from(posts).leftJoin(jsonView, eq(jsonView.id, sql`${posts.id} + 1`));

	Expect<
		Equal<typeof joinedGroupsView, {
			post: { title: string; meta: { id: number; title: string }; tags: string[] } | null;
			author: { name: string | null; profile: { name: string | null; bio: string | null } } | null;
			meta: { id: number; title: string } | null;
			tags: string[] | null;
			profile: { name: string | null; bio: string | null } | null;
			mixed: { title: string; meta: { id: number; title: string } | null };
			withJson: { title: string | null; extra: { id: number } };
		}[]>
	>;

	const innerGroupsView = await db.select({ post: jsonView.post, meta: jsonView.post.meta }).from(posts).innerJoin(
		jsonView,
		eq(jsonView.id, sql`${posts.id} + 1`),
	);

	Expect<
		Equal<typeof innerGroupsView, {
			post: { title: string; meta: { id: number; title: string }; tags: string[] };
			meta: { id: number; title: string };
		}[]>
	>;

	const aliasedJsonView = alias(jsonView, 'njv');

	const fromAliasedView = await db.select().from(aliasedJsonView);

	Expect<Equal<typeof fromAliasedView, NestedJsonRow[]>>;

	// Groups with JSON fields projected from the outer-joined aliased view are nullable with it, as are the JSON fields
	const joinedGroupsAliasedView = await db.select({
		post: aliasedJsonView.post,
		author: aliasedJsonView.author,
		meta: aliasedJsonView.post.meta,
		tags: aliasedJsonView.post.tags,
		profile: aliasedJsonView.author.profile,
		mixed: { title: posts.title, meta: aliasedJsonView.post.meta },
		withJson: { title: aliasedJsonView.post.title, extra: sql.jsonObject({ id: posts.id }) },
	}).from(posts).leftJoin(aliasedJsonView, eq(aliasedJsonView.id, sql`${posts.id} + 1`));

	Expect<
		Equal<typeof joinedGroupsAliasedView, {
			post: { title: string; meta: { id: number; title: string }; tags: string[] } | null;
			author: { name: string | null; profile: { name: string | null; bio: string | null } } | null;
			meta: { id: number; title: string } | null;
			tags: string[] | null;
			profile: { name: string | null; bio: string | null } | null;
			mixed: { title: string; meta: { id: number; title: string } | null };
			withJson: { title: string | null; extra: { id: number } };
		}[]>
	>;

	const innerGroupsAliasedView = await db.select({ post: aliasedJsonView.post, meta: aliasedJsonView.post.meta }).from(
		posts,
	).innerJoin(
		aliasedJsonView,
		eq(aliasedJsonView.id, sql`${posts.id} + 1`),
	);

	Expect<
		Equal<typeof innerGroupsAliasedView, {
			post: { title: string; meta: { id: number; title: string }; tags: string[] };
			meta: { id: number; title: string };
		}[]>
	>;
}

// Deeply nested selections - selecting a joined subquery as a whole nests its groups in a group keyed by its alias,
// inference and aliasing support any depth, explicit selections are one level deep

type DeepRow = {
	id: number | null;
	post: { title: string | null };
	author: { name: string | null; bio: string | null };
	computed: { upper: string | null };
};
type DeepOuterRow = { base: { baseId: number }; sq: DeepRow };
type DeepGroups = {
	post: { title: string | null } | null;
	author: { name: string | null; bio: string | null } | null;
	title: string | null;
	mixed: { title: string; sqTitle: string | null };
};

const deepBase = db.select({ baseId: sql<number>`${posts.id}`.as('base_id') }).from(posts).as('base');
const deepSq = db.select({
	id: posts.id,
	post: { title: posts.title },
	author: { name: users.name, bio: users.bio },
	computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

// Subqueries
{
	const outer = db.select().from(deepBase).leftJoin(deepSq, eq(deepSq.id, sql`${deepBase.baseId} + 1`)).as('outer');

	// Fields at any depth are bound to the outermost subquery
	Expect<Equal<typeof outer.sq.post.title['_']['tableName'], 'outer'>>;
	Expect<Equal<typeof outer.sq.computed.upper['_']['origin'], 'outer'>>;
	Expect<Equal<typeof outer.base.baseId['_']['origin'], 'outer'>>;

	const fromOuter = await db.select().from(outer);

	Expect<Equal<typeof fromOuter, DeepOuterRow[]>>;

	// JSON objects of deeply nested sources keep their nesting
	const outerJson = await db.select({ object: sql.jsonObject(outer), array: sql.jsonArray(sql.jsonObject(outer)) })
		.from(
			outer,
		);

	Expect<Equal<typeof outerJson, { object: DeepOuterRow; array: DeepOuterRow[] }[]>>;

	const joinedOuter = await db.select().from(posts).leftJoin(outer, eq(outer.base.baseId, posts.id));

	Expect<Equal<typeof joinedOuter, { ns_posts: typeof posts.$inferSelect; outer: DeepOuterRow | null }[]>>;

	// @ts-expect-error - explicit selections are one level deep
	db.select({ sq: outer.sq }).from(outer);

	// Groups and fields projected from the outer-joined subquery
	const groupsOuter = await db.select({
		post: outer.sq.post,
		author: outer.sq.author,
		title: outer.sq.post.title,
		mixed: { title: posts.title, sqTitle: outer.sq.post.title },
	}).from(posts).leftJoin(outer, sql`true`);

	Expect<Equal<typeof groupsOuter, DeepGroups[]>>;

	const innerGroupsOuter = await db.select({ post: outer.sq.post, author: outer.sq.author }).from(posts).innerJoin(
		outer,
		sql`true`,
	);

	Expect<
		Equal<typeof innerGroupsOuter, {
			post: { title: string | null };
			author: { name: string | null; bio: string | null };
		}[]>
	>;

	// One more level
	const top = db.select({ topId: sql<number>`${posts.id}`.as('top_id') }).from(posts).as('top');
	const outer2 = db.select().from(top).leftJoin(outer, eq(outer.base.baseId, sql`${top.topId} + 1`)).as('outer2');

	Expect<Equal<typeof outer2.outer.sq.post.title['_']['tableName'], 'outer2'>>;
	Expect<Equal<typeof outer2.outer.sq.computed.upper['_']['origin'], 'outer2'>>;
	Expect<Equal<typeof outer2.outer.base.baseId['_']['origin'], 'outer2'>>;

	const fromOuter2 = await db.select().from(outer2);

	Expect<
		Equal<typeof fromOuter2, { top: { topId: number }; outer: { base: { baseId: number | null }; sq: DeepRow } }[]>
	>;

	const outer2Json = await db.select({ object: sql.jsonObject(outer2) }).from(posts).leftJoin(outer2, sql`true`);

	Expect<
		Equal<typeof outer2Json, {
			object: { top: { topId: number | null }; outer: { base: { baseId: number | null }; sq: DeepRow } };
		}[]>
	>;

	// Groups and fields projected from the outer-joined reselecting subquery
	const groupsOuter2 = await db.select({
		post: outer2.outer.sq.post,
		author: outer2.outer.sq.author,
		title: outer2.outer.sq.post.title,
		mixed: { title: posts.title, sqTitle: outer2.outer.sq.post.title },
	}).from(posts).leftJoin(outer2, sql`true`);

	Expect<Equal<typeof groupsOuter2, DeepGroups[]>>;

	const innerGroupsOuter2 = await db.select({ post: outer2.outer.sq.post, author: outer2.outer.sq.author }).from(posts)
		.innerJoin(
			outer2,
			sql`true`,
		);

	Expect<
		Equal<typeof innerGroupsOuter2, {
			post: { title: string | null };
			author: { name: string | null; bio: string | null };
		}[]>
	>;
}

// CTEs
{
	const deepCte = db.$with('deep_cte').as(
		db.select().from(deepBase).leftJoin(deepSq, eq(deepSq.id, sql`${deepBase.baseId} + 1`)),
	);

	Expect<Equal<typeof deepCte.sq.author.name['_']['tableName'], 'deep_cte'>>;
	Expect<Equal<typeof deepCte.sq.computed.upper['_']['origin'], 'deep_cte'>>;

	const fromCte = await db.with(deepCte).select().from(deepCte);

	Expect<Equal<typeof fromCte, DeepOuterRow[]>>;

	// Groups and fields projected from the outer-joined cte
	const groupsCte = await db.with(deepCte).select({
		post: deepCte.sq.post,
		author: deepCte.sq.author,
		title: deepCte.sq.post.title,
		mixed: { title: posts.title, sqTitle: deepCte.sq.post.title },
	}).from(posts).leftJoin(deepCte, sql`true`);

	Expect<Equal<typeof groupsCte, DeepGroups[]>>;

	const innerGroupsCte = await db.with(deepCte).select({ post: deepCte.sq.post, author: deepCte.sq.author }).from(posts)
		.innerJoin(
			deepCte,
			sql`true`,
		);

	Expect<
		Equal<typeof innerGroupsCte, {
			post: { title: string | null };
			author: { name: string | null; bio: string | null };
		}[]>
	>;
}

// Views
{
	const deepView = cockroachView('ns_deep_view').as((qb) =>
		qb.select().from(deepBase).leftJoin(deepSq, eq(deepSq.id, sql`${deepBase.baseId} + 1`))
	);
	const aliasedDeepView = alias(deepView, 'ndv');

	Expect<Equal<typeof deepView.sq.post.title['_']['tableName'], 'ns_deep_view'>>;
	Expect<Equal<typeof aliasedDeepView.sq.post.title['_']['tableName'], 'ndv'>>;
	Expect<Equal<typeof aliasedDeepView.sq.computed.upper['_']['origin'], 'ndv'>>;

	const fromView = await db.select().from(deepView);

	Expect<Equal<typeof fromView, DeepOuterRow[]>>;

	const viewJson = await db.select({ object: sql.jsonObject(aliasedDeepView) }).from(aliasedDeepView);

	Expect<Equal<typeof viewJson, { object: DeepOuterRow }[]>>;

	const joinedAliasedView = await db.select().from(posts).leftJoin(aliasedDeepView, sql`true`);

	Expect<Equal<typeof joinedAliasedView, { ns_posts: typeof posts.$inferSelect; ndv: DeepOuterRow | null }[]>>;

	// Groups and fields projected from the outer-joined view
	const groupsView = await db.select({
		post: deepView.sq.post,
		author: deepView.sq.author,
		title: deepView.sq.post.title,
		mixed: { title: posts.title, sqTitle: deepView.sq.post.title },
	}).from(posts).leftJoin(deepView, sql`true`);

	Expect<Equal<typeof groupsView, DeepGroups[]>>;

	const innerGroupsView = await db.select({ post: deepView.sq.post, author: deepView.sq.author }).from(posts).innerJoin(
		deepView,
		sql`true`,
	);

	Expect<
		Equal<typeof innerGroupsView, {
			post: { title: string | null };
			author: { name: string | null; bio: string | null };
		}[]>
	>;

	// Groups and fields projected from the outer-joined aliased view
	const groupsAliasedView = await db.select({
		post: aliasedDeepView.sq.post,
		author: aliasedDeepView.sq.author,
		title: aliasedDeepView.sq.post.title,
		mixed: { title: posts.title, sqTitle: aliasedDeepView.sq.post.title },
	}).from(posts).leftJoin(aliasedDeepView, sql`true`);

	Expect<Equal<typeof groupsAliasedView, DeepGroups[]>>;

	const innerGroupsAliasedView = await db.select({ post: aliasedDeepView.sq.post, author: aliasedDeepView.sq.author })
		.from(posts).innerJoin(
			aliasedDeepView,
			sql`true`,
		);

	Expect<
		Equal<typeof innerGroupsAliasedView, {
			post: { title: string | null };
			author: { name: string | null; bio: string | null };
		}[]>
	>;
}
