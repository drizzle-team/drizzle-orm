import { defineRelations } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres';
import { posts, users } from '../../precompile/schema.ts';

export const relations = defineRelations({ users, posts }, (r) => ({
	users: { posts: r.many.posts({ from: r.users.id, to: r.posts.authorId }) },
	posts: { author: r.one.users({ from: r.posts.authorId, to: r.users.id }) },
}));

export const rdb = drizzle({
	connection: { path: '/tmp/postgres_sock/.s.PGSQL.54329', user: 'postgres', database: 'testdb', password: '', max: 1 },
	relations,
});
