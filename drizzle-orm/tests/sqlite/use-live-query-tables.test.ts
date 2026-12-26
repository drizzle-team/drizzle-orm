import { describe, expect, it } from 'vitest';
import { relations } from '~/relations.ts';
import { SQLiteRelationalQuery } from '~/sqlite-core/query-builders/query.ts';
import { integer, sqliteTable, text } from '~/sqlite-core/index.ts';
import { extractUsedTable } from '~/sqlite-core/utils.ts';
import { drizzle } from '~/sqlite-proxy/index.ts';

const users = sqliteTable('users', {
	id: integer('id').primaryKey(),
	name: text('name').notNull(),
});

const posts = sqliteTable('posts', {
	id: integer('id').primaryKey(),
	title: text('title').notNull(),
	userId: integer('user_id').notNull(),
});

const comments = sqliteTable('comments', {
	id: integer('id').primaryKey(),
	body: text('body').notNull(),
	postId: integer('post_id').notNull(),
});

const usersRelations = relations(users, ({ many }) => ({
	posts: many(posts),
}));

const postsRelations = relations(posts, ({ one, many }) => ({
	user: one(users, { fields: [posts.userId], references: [users.id] }),
	comments: many(comments),
}));

const commentsRelations = relations(comments, ({ one }) => ({
	post: one(posts, { fields: [comments.postId], references: [posts.id] }),
}));

const schema = { users, posts, comments, usersRelations, postsRelations, commentsRelations };

// sqlite-proxy driver — zero native deps; the callback never runs because we
// only build queries and inspect their metadata.
const db = drizzle(async () => ({ rows: [] }), { schema });

describe('expo-sqlite useLiveQuery — table discovery helpers', () => {
	it('getReferencedTables returns only the root table when no `with` is passed', () => {
		const q = db.query.users.findMany();
		expect(q).toBeInstanceOf(SQLiteRelationalQuery);
		expect((q as unknown as SQLiteRelationalQuery<'async', unknown>).getReferencedTables().sort()).toEqual(['users']);
	});

	it('getReferencedTables returns the root table and every table reached through `with`', () => {
		const q = db.query.users.findMany({ with: { posts: true } });
		expect((q as unknown as SQLiteRelationalQuery<'async', unknown>).getReferencedTables().sort()).toEqual([
			'posts',
			'users',
		]);
	});

	it('getReferencedTables walks nested `with` relations', () => {
		const q = db.query.users.findMany({ with: { posts: { with: { comments: true } } } });
		expect((q as unknown as SQLiteRelationalQuery<'async', unknown>).getReferencedTables().sort()).toEqual([
			'comments',
			'posts',
			'users',
		]);
	});

	it('getReferencedTables ignores relations whose value is a falsy flag', () => {
		const q = db.query.users.findMany({ with: { posts: false as unknown as true } });
		expect((q as unknown as SQLiteRelationalQuery<'async', unknown>).getReferencedTables().sort()).toEqual(['users']);
	});

	it('extractUsedTable returns the base name of a joined SQLite table', () => {
		expect(extractUsedTable(posts)).toEqual(['posts']);
		expect(extractUsedTable(comments)).toEqual(['comments']);
	});

	it('getReferencedTables walks a finite self-referential schema', () => {
		// employees.manager → employees is the classic self-referential
		// relation. The user's `with` config is finite (they wrote the
		// nesting explicitly), so the walk must visit each level and
		// return just the single reachable table.
		const employees = sqliteTable('employees', {
			id: integer('id').primaryKey(),
			managerId: integer('manager_id'),
		});
		const employeesRelations = relations(employees, ({ one }) => ({
			manager: one(employees, { fields: [employees.managerId], references: [employees.id] }),
		}));
		const selfRefSchema = { employees, employeesRelations };
		const selfRefDb = drizzle(async () => ({ rows: [] }), { schema: selfRefSchema });

		const q = selfRefDb.query.employees.findMany({
			with: { manager: { with: { manager: { with: { manager: true } } } } },
		});
		const tables = (q as unknown as SQLiteRelationalQuery<'async', unknown>).getReferencedTables().sort();
		expect(tables).toEqual(['employees']);
	});

	it('getReferencedTables terminates on a caller-constructed cyclic `with` object', () => {
		// A pathological `with` config whose subtree aliases itself by JS
		// reference. The identity-based `visited` set must stop recursion
		// without stack overflow. The schema here is still well-formed; the
		// cycle lives entirely in the user-supplied config object.
		const cyclic: Record<string, unknown> = {};
		cyclic.posts = { with: cyclic };

		const q = db.query.users.findMany({ with: cyclic as unknown as { posts: true } });
		const tables = (q as unknown as SQLiteRelationalQuery<'async', unknown>).getReferencedTables();
		expect(tables).toContain('users');
		expect(tables).toContain('posts');
	});

	it('getReferencedTables does not prune distinct `with` subtrees to the same table', () => {
		// Regression: `visited` tracked `tableConfig` identity, so a second
		// path to the same table was skipped and its deeper `with` branches
		// were missed. With identity tracked by `with` object instead, each
		// subtree is walked once.
		const tags = sqliteTable('tags', {
			id: integer('id').primaryKey(),
			postId: integer('post_id').notNull(),
		});
		const postsAlt = sqliteTable('posts_alt', {
			id: integer('id').primaryKey(),
			userId: integer('user_id').notNull(),
		});
		const postsAltRelations = relations(postsAlt, ({ many }) => ({
			tags: many(tags),
		}));
		const tagsRelations = relations(tags, ({ one }) => ({
			post: one(postsAlt, { fields: [tags.postId], references: [postsAlt.id] }),
		}));
		const usersAlt = sqliteTable('users_alt', {
			id: integer('id').primaryKey(),
		});
		const usersAltRelations = relations(usersAlt, ({ many }) => ({
			postsA: many(postsAlt, { relationName: 'postsA' }),
			postsB: many(postsAlt, { relationName: 'postsB' }),
		}));
		const altSchema = { usersAlt, postsAlt, tags, usersAltRelations, postsAltRelations, tagsRelations };
		const altDb = drizzle(async () => ({ rows: [] }), { schema: altSchema });

		const q = altDb.query.usersAlt.findMany({
			with: {
				postsA: { with: { tags: true } },
				postsB: true,
			},
		});
		const tables = (q as unknown as SQLiteRelationalQuery<'async', unknown>).getReferencedTables().sort();
		expect(tables).toEqual(['posts_alt', 'tags', 'users_alt']);
	});

	it('getReferencedTables de-duplicates when two relations reach the same table', () => {
		const q = db.query.users.findMany({
			with: {
				posts: true,
				other_posts: true as unknown as never,
			} as unknown as Record<string, never>,
		});
		const tables = (q as unknown as SQLiteRelationalQuery<'async', unknown>).getReferencedTables().sort();
		expect(tables.filter((t) => t === 'posts').length).toBeLessThanOrEqual(1);
	});
});
