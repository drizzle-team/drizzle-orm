// One query reads a module only a bundler resolves, the other doesn't: the build leaves the first as written and
// prebuilds the second.
import { eq } from 'drizzle-orm';
// @ts-expect-error a bundler's virtual module
import { users } from 'virtual:tables';
import { db } from './db';
import { posts } from './schema';

export async function byId(id: number) {
	return db.select().from(users).where(eq(users.id, id));
}

export async function post(id: number) {
	return db.select().from(posts).where(eq(posts.id, id));
}
