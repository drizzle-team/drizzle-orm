// Query sequences that cost more round trips than they need, one pattern per function, for `advise.ts`.
// Not run by main.ts: the advisor reads the code, it doesn't execute it.
import { desc, eq, sql } from 'drizzle-orm';
import { db } from '../../precompile/db.ts';
import { posts, users } from '../../precompile/schema.ts';
import { userById } from './handlers.ts';

// 1. independent reads awaited one after another: 3 round trips, 1 needed
export async function dashboard(userId: number) {
	const user = await db.select().from(users).where(eq(users.id, userId));
	const recent = await db.select().from(posts).orderBy(desc(posts.id)).limit(10);
	const total = await db.$count(posts);
	return { user, recent, total };
}

// 2. the second insert needs the first one's id: 2 round trips, 1 statement could do both
export async function createUserWithPost(name: string, title: string) {
	const [u] = await db.insert(users).values({
		name,
		email: `${name}@example.com`,
		active: true,
		createdAt: new Date(),
		token: crypto.randomUUID(),
	}).returning({ id: users.id });
	await db.insert(posts).values({ authorId: u!.id, title, views: 0 });
	return u;
}

// 3. a transaction of independent writes: begin, 2 updates, commit
export async function moveViews(from: number, to: number, n: number) {
	await db.transaction(async (tx) => {
		await tx.update(posts).set({ views: sql`${posts.views} - ${n}` }).where(eq(posts.id, from));
		await tx.update(posts).set({ views: sql`${posts.views} + ${n}` }).where(eq(posts.id, to));
	});
}

// 4. read, check, write: inside a transaction it holds the row's lock across round trips
export async function renameIfExists(id: number, title: string) {
	return await db.transaction(async (tx) => {
		const [p] = await tx.select().from(posts).where(eq(posts.id, id));
		if (!p) return false;
		await tx.update(posts).set({ title }).where(eq(posts.id, id));
		return true;
	});
}

// 5. the same check-then-act without a transaction: another writer can come between the two
export async function upsertTitle(id: number, title: string) {
	const [p] = await db.select({ id: posts.id }).from(posts).where(eq(posts.id, id));
	if (p) await db.update(posts).set({ title }).where(eq(posts.id, id));
	else await db.insert(posts).values({ id, authorId: 1, title, views: 0 });
}

// 6. an insert per item
export async function addPosts(authorId: number, titles: string[]) {
	for (const title of titles) {
		await db.insert(posts).values({ authorId, title, views: 0 });
	}
}

// 7. N+1: a query per item of a list
export async function authorsOf(postIds: number[]) {
	const out = [];
	for (const id of postIds) {
		const [p] = await db.select().from(posts).where(eq(posts.id, id));
		if (p) out.push(...await db.select().from(users).where(eq(users.id, p.authorId)));
	}
	return out;
}

// 8. through a helper, here and in another module: each call is a round trip
async function postCount(authorId: number) {
	return await db.$count(posts, eq(posts.authorId, authorId));
}
export async function compare(a: number, b: number) {
	const left = await postCount(a);
	const right = await postCount(b);
	const owner = await userById(a);
	return { left, right, owner };
}

// 9. a write, then a read of the same table: in order, so not Promise.all over the pool
export async function bumpAndRead(id: number) {
	await db.update(posts).set({ views: sql`${posts.views} + 1` }).where(eq(posts.id, id));
	return await db.select().from(posts).where(eq(posts.id, id));
}

// 10. a builder that is never awaited: drizzle's builders are lazy, so this insert never runs
export async function forgetful(authorId: number) {
	db.insert(posts).values({ authorId, title: 'lost', views: 0 });
	return await db.select().from(posts).where(eq(posts.authorId, authorId));
}

// 12. a transaction of independent and dependent queries with a check between: a candidate for one SQL function
export async function publish(authorId: number, title: string) {
	return await db.transaction(async (tx) => {
		const [author] = await tx.select({ active: users.active }).from(users).where(eq(users.id, authorId));
		if (!author?.active) throw new Error('inactive author');
		const [post] = await tx.insert(posts).values({ authorId, title, views: 0 }).returning({ id: posts.id });
		const total = await tx.$count(posts, eq(posts.authorId, authorId));
		return { post, total };
	});
}

// 13. only values pass between the queries: one statement of data-modifying CTEs
export async function signUp(name: string, title: string) {
	return await db.transaction(async (tx) => {
		const [u] = await tx.insert(users).values({
			name,
			email: `${name}@example.com`,
			active: true,
			createdAt: new Date(),
			token: crypto.randomUUID(),
		}).returning({ id: users.id });
		const [p] = await tx.insert(posts).values({ authorId: u!.id, title, views: 0 }).returning({ id: posts.id });
		await tx.update(posts).set({ views: 1 }).where(eq(posts.id, p!.id));
	});
}

// 14. a transaction that waits on another service between its queries: the locks wait too
export async function charge(userId: number) {
	await db.transaction(async (tx) => {
		const [u] = await tx.select().from(users).where(eq(users.id, userId));
		const receipt = await fetch(`https://payments.example/charge?u=${u!.id}`);
		await tx.update(users).set({ token: await receipt.text() }).where(eq(users.id, userId));
		await tx.insert(posts).values({ authorId: userId, title: 'receipt', views: 0 });
	});
}

// 15. writes, then a relational read back: one select, but drizzle takes it in no part of a CTE
export async function postAndFeed(authorId: number, title: string) {
	return await db.transaction(async (tx) => {
		const [p] = await tx.insert(posts).values({ authorId, title, views: 0 }).returning({ id: posts.id });
		await tx.update(users).set({ token: `post-${p!.id}` }).where(eq(users.id, authorId));
		const feed = await tx.query.users.findFirst({ where: { id: authorId }, with: { posts: true } });
		return { p, feed };
	});
}

// 16. a check, an insert, then a counter on the parent row the insert references
export async function publishCounted(authorId: number, title: string) {
	return await db.transaction(async (tx) => {
		const [author] = await tx.select({ active: users.active }).from(users).where(eq(users.id, authorId));
		if (!author?.active) throw new Error('inactive author');
		const [post] = await tx.insert(posts).values({ authorId, title, views: 0 }).returning({ id: posts.id });
		await tx.update(users).set({ score: sql`${users.score} + 1` }).where(eq(users.id, authorId));
		return post;
	});
}

// 17. the same without the check: independent, so one db.batch, with the counter first
export async function likeAndCount(authorId: number, title: string) {
	await db.transaction(async (tx) => {
		await tx.insert(posts).values({ authorId, title, views: 0 });
		await tx.update(users).set({ score: sql`${users.score} + 1` }).where(eq(users.id, authorId));
	});
}

// 11. already one round trip: nothing to say
export async function fine(id: number) {
	return await Promise.all([db.select().from(users).where(eq(users.id, id)), db.$count(posts)]);
}
