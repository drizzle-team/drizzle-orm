import { defineRelations } from 'drizzle-orm';
import { boolean, integer, pgTable, serial, text } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
	id: serial().primaryKey(),
	name: text().notNull(),
	age: integer(),
	active: boolean().notNull().default(true),
});

export const posts = pgTable('posts', {
	id: serial().primaryKey(),
	authorId: integer('author_id').notNull(),
	title: text().notNull(),
});

export const relations = defineRelations({ users, posts }, (r) => ({
	users: { posts: r.many.posts() },
	posts: { author: r.one.users({ from: r.posts.authorId, to: r.users.id }) },
}));
