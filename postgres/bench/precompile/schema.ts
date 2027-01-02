import { boolean, doublePrecision, integer, pgTable, serial, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const users = pgTable('pc_users', {
	id: serial().primaryKey(),
	name: text().notNull(),
	email: text().notNull(),
	age: integer(),
	active: boolean().notNull(),
	score: doublePrecision(),
	createdAt: timestamp('created_at').notNull(),
	token: uuid().notNull(),
});

export const posts = pgTable('pc_posts', {
	id: serial().primaryKey(),
	authorId: integer('author_id').notNull(),
	title: text().notNull(),
	views: integer().notNull(),
});
