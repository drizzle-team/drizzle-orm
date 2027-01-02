// Imports a module only a bundler resolves: the build can't evaluate the query, so it leaves it as written.
import { eq } from 'drizzle-orm';
// @ts-expect-error a bundler's virtual module
import { users } from 'virtual:tables';
import { db } from './db';

export async function byId(id: number) {
	return db.select().from(users).where(eq(users.id, id));
}
