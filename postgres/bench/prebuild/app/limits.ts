// Every query shape the prototype doesn't prebuild yet, one per function. `inspect.ts app/limits.ts` prints why.
import { and, asc, count, desc, eq, getTableColumns, gt, ilike, inArray, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../../precompile/db.ts';
import { posts, users } from '../../precompile/schema.ts';
import { places, tokens } from './limits-schema.ts';
import { rdb } from './relations.ts';

// ---- the SQL changes with a value ----

// 1. optional filter
export async function optionalFilter(name?: string) {
	return await db.select().from(users).where(name ? eq(users.name, name) : undefined);
}

// 2. several optional filters
export async function optionalFilters(f: { name?: string; minAge?: number }) {
	return await db.select().from(users).where(
		and(f.name ? ilike(users.name, f.name) : undefined, f.minAge !== undefined ? gt(users.age, f.minAge) : undefined),
	);
}

// 2b. a condition inside another one's branch: 3 versions, not 4
export async function nestedFilter(name?: string, exact?: boolean) {
	return await db.select({ id: users.id }).from(users)
		.where(name ? (exact ? eq(users.name, name) : ilike(users.name, name)) : undefined).orderBy(users.id).limit(3);
}

// 3. sort direction from the request
export async function sorted(dir: 'asc' | 'desc') {
	return await db.select().from(users).orderBy(dir === 'asc' ? asc(users.id) : desc(users.id)).limit(10);
}

// 4. a list of ids: `in ($1, $2, …)` has one parameter per element (the lint rule's case)
export async function byIds(ids: number[]) {
	return await db.select().from(users).where(inArray(users.id, ids));
}

// 4b. a list written out: a fixed length, each element a value
export async function byTwoIds(a: number, b: number) {
	return await db.select({ id: users.id }).from(users).where(inArray(users.id, [a, b])).orderBy(users.id);
}

// 4c. what the lint rule suggests instead of 4: the whole list as one array parameter
export async function byIdsAny(ids: number[]) {
	return await db.select({ id: users.id }).from(users).where(sql`${users.id} = any(${sql.param(ids)})`)
		.orderBy(users.id);
}

// 5. many rows at once: one `(…)` per row
export async function insertMany(rows: Array<{ authorId: number; title: string; views: number }>) {
	return await db.insert(posts).values(rows).returning({ id: posts.id });
}

// 6. built up step by step
export async function dynamic(name?: string, page?: number) {
	let q = db.select().from(users).$dynamic();
	if (name) q = q.where(eq(users.name, name));
	if (page) q = q.limit(10).offset(page * 10);
	return await q;
}

// ---- builder methods and entry points the prototype doesn't know ----

// 7. .then() on the builder instead of await
export function firstUser(id: number) {
	return db.select().from(users).where(eq(users.id, id)).then((rows) => rows[0]);
}

// 8. row lock
export async function lockUser(id: number) {
	return await db.select().from(users).where(eq(users.id, id)).for('update');
}

// 9. upsert
export async function upsertPost(id: number, title: string) {
	return await db.insert(posts).values({ id, authorId: 1, title, views: 0 })
		.onConflictDoUpdate({ target: posts.id, set: { title } }).returning({ id: posts.id });
}

// 10. raw SQL through db.execute
export async function raw(age: number) {
	return await db.execute(sql`select count(*) from pc_users where age > ${age}`);
}

// 11. $count helper
export async function countActive() {
	return await db.$count(users, eq(users.active, true));
}

// 12. relational query
export async function userWithPosts(id: number) {
	return await rdb.query.users.findFirst({ where: { id }, with: { posts: { limit: 3 } } });
}

// 12b. relational, many rows, filters on a relation and a nested one, a callback orderBy
export async function viewedAuthors(minViews: number, minAge: number) {
	return await rdb.query.users.findMany({
		columns: { id: true, name: true },
		where: { age: { gte: minAge }, posts: { views: { gt: minViews } } },
		with: {
			posts: { columns: { title: true }, where: { views: { gt: minViews } }, orderBy: (p, { asc }) => asc(p.id) },
		},
		orderBy: (u, { asc }) => asc(u.id),
		limit: 3,
	});
}

// ---- query parts that live outside the chain ----

// 13. spread of a table's columns plus a computed one
export async function withExtra() {
	return await db.select({ ...getTableColumns(users), postCount: sql<number>`0` }).from(users).limit(1);
}

// 14. a condition or alias declared at module level
const isActive = eq(users.active, true);
const author = alias(users, 'author');
const PAGE = 2;
export async function activeAuthors() {
	return await db.select({ id: posts.id, author: author.name }).from(posts)
		.innerJoin(author, eq(author.id, posts.authorId)).innerJoin(users, eq(users.id, posts.authorId)).where(isActive)
		.orderBy(posts.id).limit(PAGE);
}

// 15. a subquery with a per-call value
export async function authorsWithViews(minViews: number) {
	return await db.select().from(users).where(
		inArray(users.id, db.select({ id: posts.authorId }).from(posts).where(gt(posts.views, minViews))),
	);
}

// 16. a CTE
export async function cte(minViews: number) {
	const popular = db.$with('popular').as(db.select().from(posts).where(gt(posts.views, minViews)));
	return await db.with(popular).select({ n: count() }).from(popular);
}

// 17. a query helper shared by several call sites
function paginate<T extends { limit(n: number): unknown }>(q: T, size: number) {
	return q.limit(size);
}
export async function paged(size: number) {
	return await paginate(db.select().from(users).$dynamic(), size);
}

// ---- tables and values the build can't write down ----

// 18. a custom column type: its decoder is a JS function in the row shape
export async function place(id: number) {
	return await db.select().from(places).where(eq(places.id, id));
}

// 19. a column default computed in JS
export async function newToken() {
	return await db.insert(tokens).values({}).returning();
}

// 20. a Date literal (a fixed value that isn't a string or number)
export async function since() {
	return await db.select().from(users).where(gt(users.createdAt, new Date('2024-01-01')));
}

// 21. text from a variable, as SQL
export async function orderByRaw(column: string) {
	return await db.select().from(users).orderBy(sql.raw(column));
}
