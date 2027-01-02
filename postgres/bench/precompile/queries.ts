// App code as users write it: prepared queries with placeholders. Nothing here knows about precompiling.
import { eq, sql } from 'drizzle-orm';
import { db } from './db.ts';
import { posts, users } from './schema.ts';

export const usersPage = db.select().from(users).orderBy(users.id).limit(sql.placeholder('n')).prepare('pc_users_page');

export const userNames = db
	.select({ id: users.id, name: users.name })
	.from(users)
	.orderBy(users.id)
	.limit(sql.placeholder('n'))
	.prepare('pc_user_names');

export const postsWithAuthor = db
	.select()
	.from(posts)
	.leftJoin(users, eq(users.id, posts.authorId))
	.orderBy(posts.id)
	.limit(sql.placeholder('n'))
	.prepare('pc_posts_authors');
