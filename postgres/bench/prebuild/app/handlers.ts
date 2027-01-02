// App code as people write it: queries built inline, per call. Nothing here knows about prebuilding.
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '../../precompile/db.ts';
import { posts, users } from '../../precompile/schema.ts';
import { DEFAULT_PAGE } from './config.ts';

export async function userById(id: number) {
	return await db.select().from(users).where(eq(users.id, id));
}

export async function activeOlderThan(age: number, limit: number) {
	return await db
		.select({ id: users.id, name: users.name })
		.from(users)
		.where(and(eq(users.active, true), gt(users.age, age)))
		.orderBy(desc(users.id))
		.limit(limit);
}

// an async arrow returning the builder: awaited by the promise machinery, so it can be rewritten too
export const postsWithAuthors = async (n: number) =>
	db.select().from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id).limit(n);

export async function firstPage() {
	return await db.select({ id: users.id }).from(users).orderBy(users.id).limit(DEFAULT_PAGE); // config import: read per call
}

export async function renamePost(id: number, title: string) {
	return await db.update(posts).set({ title }).where(eq(posts.id, id)).returning({ id: posts.id, title: posts.title });
}

export async function addAndRemovePost(authorId: number, title: string) {
	const [row] = await db.insert(posts).values({ authorId, title, views: 0 }).returning();
	return await db.delete(posts).where(eq(posts.id, row!.id)).returning({ title: posts.title });
}

export async function countOlder(age: number) {
	return await db.select({ n: sql<number>`count(*)::int` }).from(users).where(sql`${users.age} > ${age}`);
}

// in a transaction: the root is the callback's tx
export async function byIdInTx(id: number) {
	return await db.transaction(async (tx) =>
		await tx.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, id))
	);
}

// the SQL depends on a local: must be left alone
export async function search(name?: string) {
	return await db.select().from(users).where(name ? eq(users.name, name) : undefined).limit(5);
}

// a value that is a column at run time: the rewrite falls back to the original chain
export async function compareTo(col: typeof users.id | number) {
	return await db.select({ id: users.id }).from(users).where(eq(users.id, col)).orderBy(users.id).limit(3);
}

// the reference: userById as a hand-written prepared query
export const userByIdP = db.select().from(users).where(eq(users.id, sql.placeholder('id'))).prepare('pb_by_id');

// written once at load, with a user placeholder
export const pageP = db.select().from(users).orderBy(users.id).limit(sql.placeholder('n')).prepare('pb_page');
