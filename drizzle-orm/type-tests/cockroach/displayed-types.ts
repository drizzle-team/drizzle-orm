// Fixture of `tests/displayed-types.test.ts`: tests displayed type text
import { alias, cockroachTable, cockroachView, int4, text } from '~/cockroach-core/index.ts';
import { eq } from '~/sql/expressions/index.ts';
import { count } from '~/sql/functions/aggregate.ts';
import { sql } from '~/sql/sql.ts';
import { db } from './db.ts';

const users = cockroachTable('dt_users', {
	id: int4('id').primaryKey(),
	name: text('name').notNull(),
	bio: text('bio'),
});

const posts = cockroachTable('dt_posts', {
	id: int4('id').primaryKey(),
	authorId: int4('author_id'),
	title: text('title').notNull(),
});

// Selection of whole tables
export const singleTable = await db.select().from(users);
export const leftJoined = await db.select().from(users).leftJoin(posts, eq(posts.authorId, users.id));
export const rightJoined = await db.select().from(users).rightJoin(posts, eq(posts.authorId, users.id));
export const innerJoined = await db.select().from(users).innerJoin(posts, eq(posts.authorId, users.id));
export const aliasedTable = await db.select().from(alias(users, 'dt_users_alias'));

// Partial selection
export const partialColumns = await db.select({ id: users.id, bio: users.bio }).from(users);
export const partialJoinedColumns = await db.select({ name: users.name, title: posts.title })
	.from(users)
	.leftJoin(posts, eq(posts.authorId, users.id));
export const partialTables = await db.select({ user: users, post: posts })
	.from(users)
	.leftJoin(posts, eq(posts.authorId, users.id));
export const partialGroups = await db.select({
	sameTable: { id: users.id, name: users.name },
	mixedTables: { name: users.name, title: posts.title },
	sqlOnly: { one: sql<number>`1`, two: sql<number>`2`.as('two') },
}).from(posts).leftJoin(users, eq(posts.authorId, users.id));
export const partialSql = await db.select({
	typed: sql<number>`1`,
	untyped: sql`1`,
	aliased: sql<string>`'a'`.as('aliased'),
	mapped: sql`1`.mapWith(Number),
	aggregate: count(),
}).from(users);
export const partialScalarSubquery = await db.select({
	id: posts.id,
	author: db.select({ name: users.name }).from(users).where(eq(users.id, posts.authorId)).as('author'),
}).from(posts);

// JSON objects
export const jsonObjects = await db.select({
	object: sql.jsonObject({
		id: users.id,
		bio: users.bio,
		upper: sql<string>`upper(${users.name})`.as('upper'),
		mapped: sql`${users.id}`.mapWith(users.id),
		scalar: db.select({ title: posts.title }).from(posts).where(eq(posts.authorId, users.id)).as('scalar'),
		nested: sql.jsonObject({ name: users.name }),
	}),
	aliased: sql.jsonObject({ name: users.name }).as('aliased'),
	table: sql.jsonObject(users),
}).from(users);
export const joinedJsonObjects = await db.select({
	post: sql.jsonObject({ title: posts.title }),
	author: sql.jsonObject({ id: users.id, bio: users.bio }),
}).from(posts).leftJoin(users, eq(posts.authorId, users.id));

// JSON arrays
export const jsonArrays = await db.select({
	ids: sql.jsonArray(users.id),
	bios: sql.jsonArray(users.bio),
	objects: sql.jsonArray(sql.jsonObject({ id: users.id, bio: users.bio })),
	aliased: sql.jsonArray(users.name).as('aliased'),
	inObject: sql.jsonObject({ names: sql.jsonArray(users.name) }),
	scalar: db.select({ titles: sql.jsonArray(posts.title).as('titles') }).from(posts).where(
		eq(posts.authorId, users.id),
	).as('scalar'),
}).from(users);
export const joinedJsonArrays = await db.select({
	id: users.id,
	titles: sql.jsonArray(posts.title),
}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id);

// JSON arrays of joined subqueries are nullable as a whole
const titlesSq = db.select({
	authorId: posts.authorId,
	array: sql.jsonArray(posts.title).as('array'),
}).from(posts).groupBy(posts.authorId).as('titles_sq');
const aggregatedSq = db.select({
	all: sql.jsonArray(titlesSq.array).as('all'),
}).from(users).leftJoin(titlesSq, eq(titlesSq.authorId, users.id)).as('aggregated_sq');

export const joinedJsonArray = await db.select({
	titles: titlesSq.array,
	wrapped: sql.jsonObject({ titles: titlesSq.array }),
}).from(users).leftJoin(titlesSq, eq(titlesSq.authorId, users.id));
export const aggregatedJoinedJsonArray = await db.select({ all: aggregatedSq.all }).from(aggregatedSq);

// Subqueries
const sq = db.select({
	id: users.id,
	bio: users.bio,
	upper: sql<string>`upper(${users.name})`.as('upper'),
	post: { title: posts.title },
	user: users,
	scalar: db.select({ title: posts.title }).from(posts).where(eq(posts.authorId, users.id)).as('scalar'),
	object: sql.jsonObject({ name: users.name, title: posts.title }).as('object'),
}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).as('sq');

export const fromSubquery = await db.select().from(sq);
export const joinedSubquery = await db.select().from(posts).leftJoin(sq, eq(sq.id, posts.authorId));
export const partialFromSubquery = await db.select({
	id: sq.id,
	upper: sq.upper,
	scalar: sq.scalar,
	object: sq.object,
	wrapped: sql.jsonObject({ object: sq.object, scalar: sq.scalar }),
}).from(sq);
const flatSq = db.select({
	id: users.id,
	bio: users.bio,
	upper: sql<string>`upper(${users.name})`.as('upper'),
}).from(users).as('flat_sq');
export const jsonObjectOfSubquery = await db.select({ object: sql.jsonObject(flatSq) }).from(flatSq);

// JSON objects of joined subqueries are nullable as a whole
const authorSq = db.select({
	id: users.id,
	object: sql.jsonObject({ id: users.id, name: users.name }).as('object'),
}).from(users).as('author_sq');
const nestedSq = db.select({
	object: sql.jsonObject({ title: posts.title, author: authorSq.object }).as('object'),
}).from(posts).leftJoin(authorSq, eq(authorSq.id, posts.authorId)).as('nested_sq');
const reselectedSq = db.select({
	id: posts.id,
	author: authorSq.object,
}).from(posts).leftJoin(authorSq, eq(authorSq.id, posts.authorId)).as('reselected_sq');

export const nestedJoinedJsonObject = await db.select({ post: nestedSq.object }).from(nestedSq);
export const reselectedJoinedJsonObject = await db.select().from(reselectedSq);

// Views
const view = cockroachView('dt_view').as((qb) =>
	qb.select({ id: users.id, bio: users.bio, upper: sql<string>`upper(${users.name})`.as('upper') }).from(users)
);
export const fromView = await db.select().from(view);
export const joinedView = await db.select().from(posts).leftJoin(view, eq(view.id, posts.authorId));
export const jsonObjectOfView = await db.select({ object: sql.jsonObject(view) }).from(view);

// `sql` fields of joined subqueries are nullable with them
const sqlSq = db.select({
	id: users.id,
	upper: sql<string>`upper(${users.name})`.as('upper'),
	group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
}).from(users).as('sql_sq');

export const joinedSqlFields = await db.select({
	upper: sqlSq.upper,
	group: sqlSq.group,
	object: sql.jsonObject({ upper: sqlSq.upper }),
}).from(posts).leftJoin(sqlSq, eq(sqlSq.id, posts.authorId));
export const reselectedSqlFields = await db.select().from(
	db.select({ upper: sqlSq.upper, group: sqlSq.group }).from(posts).leftJoin(sqlSq, eq(sqlSq.id, posts.authorId)).as(
		'reselected_sql_sq',
	),
);
export const joinedViewSqlField = await db.select({ upper: view.upper }).from(posts).leftJoin(
	view,
	eq(view.id, posts.authorId),
);
const aliasedView = alias(view, 'dt_view_alias');
export const joinedAliasedView = await db.select().from(posts).leftJoin(
	aliasedView,
	eq(aliasedView.id, posts.authorId),
);
export const joinedAliasedViewSqlField = await db.select({ upper: aliasedView.upper }).from(posts).leftJoin(
	aliasedView,
	eq(aliasedView.id, posts.authorId),
);

// CTEs
const cte = db.$with('cte').as(
	db.select({ id: users.id, upper: sql<string>`upper(${users.name})`.as('upper') }).from(users),
);
export const fromCte = await db.with(cte).select().from(cte);

// Set operators
export const union = await db.select({ id: users.id, name: users.name }).from(users)
	.union(db.select({ id: posts.id, name: posts.title }).from(posts));

// Nested selections - groups are nullable as a whole only when projected from an outer-joined source
export const nestedPlain = await db.select({
	post: { title: posts.title },
	author: { name: users.name, bio: users.bio },
	mixed: { title: posts.title, name: users.name },
	computed: { upper: sql<string>`upper(${posts.title})` },
	authorComputed: { name: users.name, upper: sql<string>`upper(${posts.title})` },
	authorNullable: { name: users.name, upper: sql<string | null>`upper(${users.name})` },
}).from(posts).leftJoin(users, eq(users.id, posts.authorId));
const nestSq = db.select({
	id: posts.id,
	post: { title: posts.title },
	author: { name: users.name, bio: users.bio },
	computed: { upper: sql<string>`upper(${posts.title})`.as('nest_upper') },
}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('nest_sq');
export const nestedFromSubquery = await db.select().from(nestSq);
export const nestedJoinedSubquery = await db.select().from(users).leftJoin(nestSq, eq(nestSq.id, users.id));
export const nestedSubqueryGroups = await db.select({ author: nestSq.author, computed: nestSq.computed }).from(users)
	.leftJoin(
		nestSq,
		eq(nestSq.id, users.id),
	);
const nestReselected = db.select({ id: users.id, author: nestSq.author, computed: nestSq.computed }).from(users)
	.leftJoin(
		nestSq,
		eq(nestSq.id, users.id),
	).as('nest_reselected');
export const nestedReselected = await db.select().from(nestReselected);
const nestView = cockroachView('dt_nest_view').as((qb) =>
	qb.select({
		id: posts.id,
		post: { title: posts.title },
		author: { name: users.name, bio: users.bio },
		computed: { upper: sql<string>`upper(${posts.title})`.as('nest_upper') },
	}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
);
export const nestedFromView = await db.select().from(nestView);
export const nestedJoinedView = await db.select().from(users).leftJoin(nestView, eq(nestView.id, users.id));
export const nestedViewGroups = await db.select({ author: nestView.author, computed: nestView.computed }).from(users)
	.leftJoin(
		nestView,
		eq(nestView.id, users.id),
	);

// JSON fields in nested selections - in-place ones keep the group present, ones from an outer-joined source are nullable with it
export const nestedJsonPlain = await db.select({
	post: { title: posts.title, meta: sql.jsonObject({ id: posts.id }) },
	author: { name: users.name, profile: sql.jsonObject({ bio: users.bio }) },
}).from(posts).leftJoin(users, eq(users.id, posts.authorId));
const nestJsonSq = db.select({
	id: posts.id,
	post: {
		title: posts.title,
		meta: sql.jsonObject({ id: posts.id }).as('nest_meta'),
		tags: sql.jsonArray(posts.title).as('nest_tags'),
	},
}).from(posts).as('nest_json_sq');
export const nestedJsonFromSubquery = await db.select().from(nestJsonSq);
export const nestedJsonSubqueryGroups = await db.select({
	post: nestJsonSq.post,
	meta: nestJsonSq.post.meta,
	tags: nestJsonSq.post.tags,
}).from(users).leftJoin(nestJsonSq, eq(nestJsonSq.id, users.id));
const nestJsonView = cockroachView('dt_nest_json_view').as((qb) =>
	qb.select({
		id: posts.id,
		post: {
			title: posts.title,
			meta: sql.jsonObject({ id: posts.id }).as('nest_meta'),
			tags: sql.jsonArray(posts.title).as('nest_tags'),
		},
	}).from(posts)
);
export const nestedJsonViewGroups = await db.select({
	post: nestJsonView.post,
	meta: nestJsonView.post.meta,
	tags: nestJsonView.post.tags,
}).from(users).leftJoin(nestJsonView, eq(nestJsonView.id, users.id));

// Deeply nested selections - a joined subquery selected as a whole nests its groups in a group keyed by its alias
const deepBase = db.select({ baseId: sql<number>`${posts.id}`.as('base_id') }).from(posts).as('deep_base');
const deepSq = db.select({
	id: posts.id,
	post: { title: posts.title },
	author: { name: users.name, bio: users.bio },
}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('deep_sq');
const deepOuter = db.select().from(deepBase).leftJoin(deepSq, eq(deepSq.id, deepBase.baseId)).as('deep_outer');
export const deepFromOuter = await db.select().from(deepOuter);
export const deepOuterGroups = await db.select({
	post: deepOuter.deep_sq.post,
	author: deepOuter.deep_sq.author,
	mixed: { title: posts.title, sqTitle: deepOuter.deep_sq.post.title },
}).from(posts).leftJoin(deepOuter, eq(deepOuter.deep_base.baseId, posts.id));
const deepTop = db.select({ topId: sql<number>`${posts.id}`.as('top_id') }).from(posts).as('deep_top');
const deepOuter2 = db.select().from(deepTop).leftJoin(deepOuter, eq(deepOuter.deep_base.baseId, deepTop.topId)).as(
	'deep_outer2',
);
export const deepFromReselected = await db.select().from(deepOuter2);
