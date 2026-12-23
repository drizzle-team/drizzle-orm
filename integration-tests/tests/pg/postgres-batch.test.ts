import { type BatchMetrics, connect } from '@drizzle-team/postgres';
import { defineRelations, DrizzleQueryError, eq, inArray, sql, TransactionRollbackError } from 'drizzle-orm';
import { relations as oldRels } from 'drizzle-orm/_relations';
import { type AnyPgColumn, integer, pgTable, primaryKey, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { drizzle, type PostgresDatabase, type PostgresQueryResult } from 'drizzle-orm/postgres';
import { Client as ClientNodePostgres } from 'pg';
import { describe, expect, expectTypeOf, test as base } from 'vitest';
import { _push, preparePostgres, recreateDatabases, testDatabase } from './instrumentation';

export const usersTable = pgTable('users', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	verified: integer('verified').notNull().default(0),
	invitedBy: integer('invited_by').references((): AnyPgColumn => usersTable.id),
});
export const usersConfig = oldRels(usersTable, ({ one, many }) => ({
	invitee: one(usersTable, {
		fields: [usersTable.invitedBy],
		references: [usersTable.id],
	}),
	usersToGroups: many(usersToGroupsTable),
	posts: many(postsTable),
}));

export const groupsTable = pgTable('groups', {
	id: serial('id').primaryKey(),
	name: text('name').notNull(),
	description: text('description'),
});
export const groupsConfig = oldRels(groupsTable, ({ many }) => ({
	usersToGroups: many(usersToGroupsTable),
}));

export const usersToGroupsTable = pgTable(
	'users_to_groups',
	{
		id: serial('id'),
		userId: integer('user_id').notNull().references(() => usersTable.id),
		groupId: integer('group_id').notNull().references(() => groupsTable.id),
	},
	(t) => [primaryKey({ columns: [t.userId, t.groupId] })],
);
export const usersToGroupsConfig = oldRels(usersToGroupsTable, ({ one }) => ({
	group: one(groupsTable, {
		fields: [usersToGroupsTable.groupId],
		references: [groupsTable.id],
	}),
	user: one(usersTable, {
		fields: [usersToGroupsTable.userId],
		references: [usersTable.id],
	}),
}));

export const postsTable = pgTable('posts', {
	id: serial('id').primaryKey(),
	content: text('content').notNull(),
	ownerId: integer('owner_id').references(() => usersTable.id),
	createdAt: timestamp('created_at').notNull().defaultNow(),
});
export const postsConfig = oldRels(postsTable, ({ one, many }) => ({
	author: one(usersTable, {
		fields: [postsTable.ownerId],
		references: [usersTable.id],
	}),
	comments: many(commentsTable),
}));

export const commentsTable = pgTable('comments', {
	id: serial('id').primaryKey(),
	content: text('content').notNull(),
	creator: integer('creator').references(() => usersTable.id),
	postId: integer('post_id').references(() => postsTable.id),
	createdAt: timestamp('created_at').notNull().defaultNow(),
});
export const commentsConfig = oldRels(commentsTable, ({ one, many }) => ({
	post: one(postsTable, {
		fields: [commentsTable.postId],
		references: [postsTable.id],
	}),
	author: one(usersTable, {
		fields: [commentsTable.creator],
		references: [usersTable.id],
	}),
	likes: many(commentLikesTable),
}));

export const commentLikesTable = pgTable('comment_likes', {
	id: serial('id').primaryKey(),
	creator: integer('creator').references(() => usersTable.id),
	commentId: integer('comment_id').references(() => commentsTable.id),
	createdAt: timestamp('created_at').notNull().defaultNow(),
});
export const commentLikesConfig = oldRels(commentLikesTable, ({ one }) => ({
	comment: one(commentsTable, {
		fields: [commentLikesTable.commentId],
		references: [commentsTable.id],
	}),
	author: one(usersTable, {
		fields: [commentLikesTable.creator],
		references: [usersTable.id],
	}),
}));

export const schema = {
	usersTable,
	postsTable,
	commentsTable,
	commentLikesTable,
	usersToGroupsTable,
	groupsTable,
	commentLikesConfig,
	commentsConfig,
	postsConfig,
	usersToGroupsConfig,
	groupsConfig,
	usersConfig,
};

export const relations = defineRelations(schema);

const DATABASE = testDatabase('db2');

/** A connection string to the suite's database */
const databaseUrl = (database: string) => {
	const url = new URL(process.env['PG_CONNECTION_STRING']!);
	url.pathname = `/${database}`;
	return url.toString();
};

const test = base.extend<{ db: PostgresDatabase<typeof relations> }>({
	db: [
		// oxlint-disable-next-line no-empty-pattern
		async ({}, use) => {
			await recreateDatabases([DATABASE]);
			const { client, query } = await preparePostgres(DATABASE);
			await _push(query, schema);

			const db = drizzle({ client, relations });
			await use(db);
		},
		{ scope: 'file' },
	],
});

const expectQueryError = (error: unknown, query: string, code: string) => {
	expect(error).toBeInstanceOf(DrizzleQueryError);
	expect((error as DrizzleQueryError).query).toBe(query);
	expect((error as DrizzleQueryError).cause).toMatchObject({ code });
};

type Settled<T> = PromiseFulfilledResult<T> | { status: 'rejected'; reason: DrizzleQueryError };

const orphanPost = { id: 1, content: 'orphan', ownerId: 9999 };

describe('batch', () => {
	test.beforeEach(async ({ db }) => {
		await db.execute(
			`truncate table users, groups, users_to_groups, posts, comments, comment_likes RESTART IDENTITY CASCADE;`,
		);
	});

	test('$count as a batch item', async ({ db }) => {
		await db.insert(usersTable).values([{ id: 1, name: 'John' }, { id: 2, name: 'Dan' }, { id: 3, name: 'Jane' }]);

		const batchResponse = await db.batch([
			db.$count(usersTable),
			db.$count(usersTable, eq(usersTable.name, 'Dan')),
			db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.id, 1)),
		]);
		expectTypeOf(batchResponse).toEqualTypeOf<[number, number, { id: number }[]]>();
		expect(batchResponse).toEqual([3, 1, [{ id: 1 }]]);

		const pipelineResponse = await db.pipeline([db.$count(usersTable), db.$count(usersTable, eq(usersTable.id, 9))]);
		expect(pipelineResponse).toEqual([{ status: 'fulfilled', value: 3 }, { status: 'fulfilled', value: 0 }]);

		const parallelResponse = await db.parallel([db.$count(usersTable, eq(usersTable.id, 2))]);
		expect(parallelResponse).toEqual([{ status: 'fulfilled', value: 1 }]);

		expect(await db.batch([db.$count(usersTable)])).toEqual([3]);
	});

	test('batch api example', async ({ db }) => {
		const batchResponse = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'John' }).returning({
				id: usersTable.id,
				invitedBy: usersTable.invitedBy,
			}),
			db.insert(usersTable).values({ id: 2, name: 'Dan' }),
			db.select().from(usersTable),
		]);

		expectTypeOf(batchResponse).toEqualTypeOf<[
			{
				id: number;
				invitedBy: number | null;
			}[],
			PostgresQueryResult<never>,
			{
				id: number;
				name: string;
				verified: number;
				invitedBy: number | null;
			}[],
		]>();

		expect(batchResponse.length).eq(3);

		expect(batchResponse[0]).toEqual([{
			id: 1,
			invitedBy: null,
		}]);

		expect(batchResponse[1]).toMatchObject({ rows: [], rowCount: 1 });

		expect(batchResponse[2]).toEqual([
			{ id: 1, name: 'John', verified: 0, invitedBy: null },
			{ id: 2, name: 'Dan', verified: 0, invitedBy: null },
		]);
	});

	// batch api only relational many
	test('insert + findMany', async ({ db }) => {
		const batchResponse = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'John' }).returning({ id: usersTable.id }),
			db.insert(usersTable).values({ id: 2, name: 'Dan' }),
			db.query.usersTable.findMany({}),
		]);

		expectTypeOf(batchResponse).toEqualTypeOf<[
			{
				id: number;
			}[],
			PostgresQueryResult<never>,
			{
				id: number;
				name: string;
				verified: number;
				invitedBy: number | null;
			}[],
		]>();

		expect(batchResponse.length).eq(3);

		expect(batchResponse[0]).toEqual([{
			id: 1,
		}]);

		expect(batchResponse[1]).toMatchObject({ rows: [], rowCount: 1 });

		expect(batchResponse[2]).toEqual([
			{ id: 1, name: 'John', verified: 0, invitedBy: null },
			{ id: 2, name: 'Dan', verified: 0, invitedBy: null },
		]);
	});

	// batch api relational many + one
	test('insert + findMany + findFirst', async ({ db }) => {
		const batchResponse = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'John' }).returning({ id: usersTable.id }),
			db.insert(usersTable).values({ id: 2, name: 'Dan' }),
			db.query.usersTable.findMany({}),
			db.query.usersTable.findFirst({}),
		]);

		expectTypeOf(batchResponse).toEqualTypeOf<[
			{
				id: number;
			}[],
			PostgresQueryResult<never>,
			{
				id: number;
				name: string;
				verified: number;
				invitedBy: number | null;
			}[],
			{
				id: number;
				name: string;
				verified: number;
				invitedBy: number | null;
			} | undefined,
		]>();

		expect(batchResponse.length).eq(4);

		expect(batchResponse[0]).toEqual([{
			id: 1,
		}]);

		expect(batchResponse[1]).toMatchObject({ rows: [], rowCount: 1 });

		expect(batchResponse[2]).toEqual([
			{ id: 1, name: 'John', verified: 0, invitedBy: null },
			{ id: 2, name: 'Dan', verified: 0, invitedBy: null },
		]);

		expect(batchResponse[3]).toEqual(
			{ id: 1, name: 'John', verified: 0, invitedBy: null },
		);
	});

	test('insert + db.execute', async ({ db }) => {
		const batchResponse = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'John' }).returning({ id: usersTable.id }),
			db.execute(sql`insert into users (id, name) values (2, 'Dan')`),
		]);

		expectTypeOf(batchResponse).toEqualTypeOf<[
			{
				id: number;
			}[],
			PostgresQueryResult<Record<string, unknown>>,
		]>();

		expect(batchResponse.length).eq(2);

		expect(batchResponse[0]).toEqual([{
			id: 1,
		}]);

		expect(batchResponse[1]).toMatchObject({ rows: [], rowCount: 1 });
	});

	// batch api combined rqb + raw call
	test('insert + findManyWith + db.all', async ({ db }) => {
		const batchResponse = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'John' }).returning({ id: usersTable.id }),
			db.insert(usersTable).values({ id: 2, name: 'Dan' }),
			db.query.usersTable.findMany({}),
			db.execute<typeof usersTable.$inferSelect>(sql`select * from users`),
		]);

		expectTypeOf(batchResponse).toEqualTypeOf<[
			{
				id: number;
			}[],
			PostgresQueryResult<never>,
			{
				id: number;
				name: string;
				verified: number;
				invitedBy: number | null;
			}[],
			PostgresQueryResult<{
				id: number;
				name: string;
				verified: number;
				invitedBy: number | null;
			}>,
		]>();

		expect(batchResponse.length).eq(4);

		expect(batchResponse[0]).toEqual([{
			id: 1,
		}]);

		expect(batchResponse[1]).toMatchObject({ rows: [], rowCount: 1 });

		expect(batchResponse[2]).toEqual([
			{ id: 1, name: 'John', verified: 0, invitedBy: null },
			{ id: 2, name: 'Dan', verified: 0, invitedBy: null },
		]);

		expect(batchResponse[3]).toMatchObject({
			rows: [
				{ id: 1, name: 'John', verified: 0, invited_by: null },
				{ id: 2, name: 'Dan', verified: 0, invited_by: null },
			],
		});
	});

	// batch api for insert + update + select
	test('insert + update + select + select partial', async ({ db }) => {
		const batchResponse = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'John' }).returning({ id: usersTable.id }),
			db.update(usersTable).set({ name: 'Dan' }).where(eq(usersTable.id, 1)),
			db.query.usersTable.findMany({}),
			db.select().from(usersTable).where(eq(usersTable.id, 1)),
			db.select({ id: usersTable.id, invitedBy: usersTable.invitedBy }).from(usersTable),
		]);

		expectTypeOf(batchResponse).toEqualTypeOf<[
			{
				id: number;
			}[],
			PostgresQueryResult<never>,
			{
				id: number;
				name: string;
				verified: number;
				invitedBy: number | null;
			}[],
			{
				id: number;
				name: string;
				verified: number;
				invitedBy: number | null;
			}[],
			{
				id: number;
				invitedBy: number | null;
			}[],
		]>();

		expect(batchResponse.length).eq(5);

		expect(batchResponse[0]).toEqual([{
			id: 1,
		}]);

		expect(batchResponse[1]).toMatchObject({ rows: [], rowCount: 1 });

		expect(batchResponse[2]).toEqual([
			{ id: 1, name: 'Dan', verified: 0, invitedBy: null },
		]);

		expect(batchResponse[3]).toEqual([
			{ id: 1, name: 'Dan', verified: 0, invitedBy: null },
		]);

		expect(batchResponse[4]).toEqual([
			{ id: 1, invitedBy: null },
		]);
	});

	// batch api for insert + delete + select
	test('insert + delete + select + select partial', async ({ db }) => {
		const batchResponse = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'John' }).returning({ id: usersTable.id }),
			db.insert(usersTable).values({ id: 2, name: 'Dan' }),
			db.delete(usersTable).where(eq(usersTable.id, 1)).returning({
				id: usersTable.id,
				invitedBy: usersTable.invitedBy,
			}),
			db.query.usersTable.findFirst({
				columns: {
					id: true,
					invitedBy: true,
				},
			}),
		]);

		expectTypeOf(batchResponse).toEqualTypeOf<[
			{
				id: number;
			}[],
			PostgresQueryResult<never>,
			{
				id: number;
				invitedBy: number | null;
			}[],
			{
				id: number;
				invitedBy: number | null;
			} | undefined,
		]>();

		expect(batchResponse.length).eq(4);

		expect(batchResponse[0]).toEqual([{
			id: 1,
		}]);

		expect(batchResponse[1]).toMatchObject({ rows: [], rowCount: 1 });

		expect(batchResponse[2]).toEqual([
			{ id: 1, invitedBy: null },
		]);

		expect(batchResponse[3]).toEqual(
			{ id: 2, invitedBy: null },
		);
	});

	test('select raw', async ({ db }) => {
		await db.insert(usersTable).values([{ id: 1, name: 'John' }, { id: 2, name: 'Dan' }]);
		const batchResponse = await db.batch([
			db.execute<{
				id: number;
				name: string;
				verified: number;
				invited_by: number | null;
			}>(sql`select * from users`),
			db.execute<{
				id: number;
				name: string;
				verified: number;
				invited_by: number | null;
			}>(sql`select * from users where id = 1`),
		]);

		expectTypeOf(batchResponse).toEqualTypeOf<[
			PostgresQueryResult<{
				id: number;
				name: string;
				verified: number;
				invited_by: number | null;
			}>,
			PostgresQueryResult<{
				id: number;
				name: string;
				verified: number;
				invited_by: number | null;
			}>,
		]>();

		expect(batchResponse.length).eq(2);

		expect(batchResponse[0]).toMatchObject({
			rows: [
				{ id: 1, name: 'John', verified: 0, invited_by: null },
				{ id: 2, name: 'Dan', verified: 0, invited_by: null },
			],
		});

		expect(batchResponse[1]).toMatchObject({
			rows: [
				{ id: 1, name: 'John', verified: 0, invited_by: null },
			],
		});
	});

	test('rolls the whole set back on error', async ({ db }) => {
		await db.insert(usersTable).values({ id: 1, name: 'Survivor' });

		const failing = db.insert(postsTable).values(orphanPost);
		const error = await db.batch([
			db.insert(usersTable).values({ id: 2, name: 'Doomed' }),
			failing,
			// runs in the already-aborted transaction and fails too - must not be the one reported
			db.select().from(usersTable),
		]).catch((e) => e);
		expectQueryError(error, failing.toSQL().sql, '23503');

		expect(await db.select({ name: usersTable.name }).from(usersTable)).toEqual([{ name: 'Survivor' }]);
	});

	test('rollback covers DDL', async ({ db }) => {
		await db.execute(sql`drop table if exists pg_batch_ddl`);

		const error = await db.batch([
			db.execute(sql`create table pg_batch_ddl (id integer primary key)`),
			db.execute(sql`insert into pg_batch_ddl values (1)`),
			db.execute(sql`insert into pg_batch_ddl values (1) -- dup`),
		]).catch((e) => e);
		expectQueryError(error, 'insert into pg_batch_ddl values (1) -- dup', '23505');

		const present = await db.execute<{ present: boolean }>(
			sql`select to_regclass('public.pg_batch_ddl') is not null as present`,
		);
		expect(present.rows[0]!.present).toBe(false);
	});

	test('honours transaction options', async ({ db }) => {
		await db.insert(usersTable).values({ id: 1, name: 'ReadMe' });

		const res = await db.batch(
			[
				db.select({ name: usersTable.name }).from(usersTable),
				db.execute<{ iso: string; ro: string; def: string }>(
					sql`select current_setting('transaction_isolation') as iso, current_setting('transaction_read_only') as ro, current_setting('transaction_deferrable') as def`,
				),
			],
			{ isolation: 'serializable', readOnly: true, deferrable: true },
		);
		expect(res[0]).toEqual([{ name: 'ReadMe' }]);
		expect(res[1].rows).toEqual([{ iso: 'serializable', ro: 'on', def: 'on' }]);

		const failing = db.insert(usersTable).values({ id: 2, name: 'Nope' });
		const error = await db.batch([failing], { readOnly: true }).catch((e) => e);
		expectQueryError(error, failing.toSQL().sql, '25006');
	});

	test('runs on an exported snapshot', async ({ db }) => {
		await db.insert(usersTable).values({ id: 1, name: 'Before' });

		const exporter = new ClientNodePostgres({ connectionString: databaseUrl(DATABASE) });
		await exporter.connect();
		try {
			await exporter.query('begin isolation level repeatable read');
			const snapshot = (await exporter.query<{ s: string }>('select pg_export_snapshot() as s')).rows[0]!.s;
			// committed after the export: invisible to the snapshot
			await db.insert(usersTable).values({ id: 2, name: 'After' });

			const res = await db.batch([
				db.select({ name: usersTable.name }).from(usersTable).orderBy(usersTable.id),
				db.execute<{ iso: string }>(sql`select current_setting('transaction_isolation') as iso`),
			], { snapshot, isolation: 'repeatable read' });
			expect(res[0]).toEqual([{ name: 'Before' }]);
			expect(res[1].rows).toEqual([{ iso: 'repeatable read' }]);

			// read committed can't import a snapshot - an error that belongs to no query
			const error = await db.batch(
				[db.select().from(usersTable)],
				// @ts-expect-error - `snapshot` needs `isolation: 'repeatable read' | 'serializable'`
				{ snapshot, isolation: 'read committed' },
			).catch((e) => e);
			expect(error).not.toBeInstanceOf(DrizzleQueryError);
			expect(error).toMatchObject({ code: '0A000' });

			await exporter.query('commit');
		} finally {
			await exporter.end();
		}

		expect(await db.select({ name: usersTable.name }).from(usersTable).orderBy(usersTable.id)).toEqual([
			{ name: 'Before' },
			{ name: 'After' },
		]);
	});

	test('an error that belongs to no query (COMMIT) is not remapped', async ({ db }) => {
		await db.execute(sql`drop table if exists pg_batch_deferred`);
		await db.execute(sql`create table pg_batch_deferred (
			id integer primary key,
			ref integer references pg_batch_deferred (id) deferrable initially deferred
		)`);
		try {
			// every statement succeeds; the deferred FK is only checked, and fails, at COMMIT
			const error = await db.batch([
				db.execute(sql`insert into pg_batch_deferred values (1, 9999)`),
				db.execute(sql`select 1`),
			]).catch((e) => e);
			expect(error).not.toBeInstanceOf(DrizzleQueryError);
			expect(error).toMatchObject({ code: '23503' });
		} finally {
			await db.execute(sql`drop table if exists pg_batch_deferred`);
		}
	});
});

describe('pipeline', () => {
	test.beforeEach(async ({ db }) => {
		await db.execute(
			`truncate table users, groups, users_to_groups, posts, comments, comment_likes RESTART IDENTITY CASCADE;`,
		);
	});

	test('api example', async ({ db }) => {
		await db.insert(usersTable).values([{ id: 1, name: 'John' }, { id: 2, name: 'Dan' }]);

		const response = await db.pipeline([
			db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).orderBy(usersTable.id),
			db.insert(usersTable).values({ id: 3, name: 'Jane' }).returning({ id: usersTable.id }),
			db.update(usersTable).set({ verified: 1 }).where(eq(usersTable.id, 1)),
			db.query.usersTable.findFirst({ columns: { id: true, name: true }, where: { id: 2 } }),
			db.execute<{ one: number }>(sql`select 1 as one`),
		]);

		expectTypeOf(response).toEqualTypeOf<[
			Settled<{ id: number; name: string }[]>,
			Settled<{ id: number }[]>,
			Settled<PostgresQueryResult<never>>,
			Settled<{ id: number; name: string } | undefined>,
			Settled<PostgresQueryResult<{ one: number }>>,
		]>();

		expect(response.length).eq(5);
		expect(response[0]).toEqual({
			status: 'fulfilled',
			value: [{ id: 1, name: 'John' }, { id: 2, name: 'Dan' }],
		});
		expect(response[1]).toEqual({ status: 'fulfilled', value: [{ id: 3 }] });
		expect(response[2]).toMatchObject({ status: 'fulfilled', value: { rows: [], rowCount: 1 } });
		expect(response[3]).toEqual({ status: 'fulfilled', value: { id: 2, name: 'Dan' } });
		expect(response[4]).toMatchObject({ status: 'fulfilled', value: { rows: [{ one: 1 }] } });

		expect(
			await db.select({ id: usersTable.id, verified: usersTable.verified }).from(usersTable).orderBy(usersTable.id),
		).toEqual([
			{ id: 1, verified: 1 },
			{ id: 2, verified: 0 },
			{ id: 3, verified: 0 },
		]);
	});

	test('never rejects: every query runs, failures come back as rejected entries', async ({ db }) => {
		const failing = db.insert(postsTable).values(orphanPost);
		const response = await db.pipeline([
			db.insert(usersTable).values({ id: 1, name: 'Survivor' }),
			failing,
			db.insert(usersTable).values({ id: 2, name: 'After' }).returning({ id: usersTable.id }),
			db.execute(sql`select 1/0`),
		]);

		expect(response.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'rejected']);
		if (response[1].status === 'rejected') expectTypeOf(response[1].reason).toEqualTypeOf<DrizzleQueryError>();
		expectQueryError(response[1].status === 'rejected' && response[1].reason, failing.toSQL().sql, '23503');
		expect(response[2]).toEqual({ status: 'fulfilled', value: [{ id: 2 }] });
		expectQueryError(response[3].status === 'rejected' && response[3].reason, 'select 1/0', '22012');

		// no transaction: nothing is rolled back
		expect(await db.select({ name: usersTable.name }).from(usersTable).orderBy(usersTable.id)).toEqual([
			{ name: 'Survivor' },
			{ name: 'After' },
		]);
	});

	test('settles exactly like parallel', async ({ db }) => {
		const set = () =>
			[
				db.select({ id: usersTable.id }).from(usersTable).orderBy(usersTable.id),
				db.insert(postsTable).values(orphanPost),
				db.execute<{ one: number }>(sql`select 1 as one`),
				db.execute(sql`select 1/0`),
			] as const;
		await db.insert(usersTable).values({ id: 1, name: 'John' });

		const piped = await db.pipeline(set());
		const fanned = await db.parallel(set());
		expectTypeOf(piped).toEqualTypeOf(fanned);

		// same statuses and values; errors compared by what they name
		const strip = (response: typeof piped) =>
			response.map((r) =>
				r.status === 'fulfilled'
					? r
					: { status: r.status, query: r.reason.query, code: (r.reason.cause as { code?: string }).code }
			);
		expect(strip(piped)).toMatchObject(strip(fanned) as any);
		expect(strip(fanned)).toMatchObject(strip(piped) as any);
		expect(piped.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'rejected']);
		for (const r of [...piped, ...fanned]) {
			if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(DrizzleQueryError);
		}
	});
});

describe('parallel', () => {
	test.beforeEach(async ({ db }) => {
		await db.execute(
			`truncate table users, groups, users_to_groups, posts, comments, comment_likes RESTART IDENTITY CASCADE;`,
		);
	});

	test('api example', async ({ db }) => {
		await db.insert(usersTable).values([{ id: 1, name: 'John' }, { id: 2, name: 'Dan' }]);

		const response = await db.parallel([
			db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable).where(inArray(usersTable.id, [1, 2]))
				.orderBy(usersTable.id),
			db.insert(usersTable).values({ id: 3, name: 'Jane' }).returning({ id: usersTable.id }),
			db.update(usersTable).set({ verified: 1 }).where(eq(usersTable.id, 1)),
			db.query.usersTable.findFirst({ columns: { id: true, name: true }, where: { id: 2 } }),
			db.execute<{ one: number }>(sql`select 1 as one`),
		]);

		expectTypeOf(response).toEqualTypeOf<[
			Settled<{ id: number; name: string }[]>,
			Settled<{ id: number }[]>,
			Settled<PostgresQueryResult<never>>,
			Settled<{ id: number; name: string } | undefined>,
			Settled<PostgresQueryResult<{ one: number }>>,
		]>();

		expect(response.length).eq(5);
		expect(response[0]).toEqual({
			status: 'fulfilled',
			value: [{ id: 1, name: 'John' }, { id: 2, name: 'Dan' }],
		});
		expect(response[1]).toEqual({ status: 'fulfilled', value: [{ id: 3 }] });
		expect(response[2]).toMatchObject({ status: 'fulfilled', value: { rows: [], rowCount: 1 } });
		expect(response[3]).toEqual({ status: 'fulfilled', value: { id: 2, name: 'Dan' } });
		expect(response[4]).toMatchObject({ status: 'fulfilled', value: { rows: [{ one: 1 }] } });

		expect(
			await db.select({ id: usersTable.id, verified: usersTable.verified }).from(usersTable).orderBy(usersTable.id),
		).toEqual([
			{ id: 1, verified: 1 },
			{ id: 2, verified: 0 },
			{ id: 3, verified: 0 },
		]);
	});

	test('never rejects: failures come back as rejected entries, the rest still commit', async ({ db }) => {
		const failing = db.insert(postsTable).values(orphanPost);
		const response = await db.parallel([
			failing,
			db.execute(sql`select pg_sleep(0.2)`),
			db.insert(usersTable).values({ id: 1, name: 'Survivor' }).returning({ id: usersTable.id }),
			db.execute(sql`select 1/0`),
		]);

		expect(response.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'rejected']);
		if (response[0].status === 'rejected') expectTypeOf(response[0].reason).toEqualTypeOf<DrizzleQueryError>();
		expectQueryError(response[0].status === 'rejected' && response[0].reason, failing.toSQL().sql, '23503');
		expect(response[2]).toEqual({ status: 'fulfilled', value: [{ id: 1 }] });
		expectQueryError(response[3].status === 'rejected' && response[3].reason, 'select 1/0', '22012');

		expect(await db.select({ name: usersTable.name }).from(usersTable)).toEqual([{ name: 'Survivor' }]);
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/6709
describe('in a transaction', () => {
	test.beforeEach(async ({ db }) => {
		await db.execute(
			`truncate table users, groups, users_to_groups, posts, comments, comment_likes RESTART IDENTITY CASCADE;`,
		);
	});

	const names = (db: PostgresDatabase<typeof relations>) =>
		db.select({ name: usersTable.name }).from(usersTable).orderBy(usersTable.id);

	test('tx.batch runs on the transaction: sees its rows, commits and rolls back with it', async ({ db }) => {
		await db.transaction(async (tx) => {
			await tx.insert(usersTable).values({ id: 1, name: 'John' });
			const response = await tx.batch([
				tx.insert(usersTable).values({ id: 2, name: 'Jane' }).returning({ id: usersTable.id }),
				tx.select({ name: usersTable.name }).from(usersTable).orderBy(usersTable.id),
				tx.$count(usersTable),
			]);
			expectTypeOf(response).toEqualTypeOf<[{ id: number }[], { name: string }[], number]>();
			expect(response).toEqual([[{ id: 2 }], [{ name: 'John' }, { name: 'Jane' }], 2]);
		});
		expect(await names(db)).toEqual([{ name: 'John' }, { name: 'Jane' }]);

		const error = await db.transaction(async (tx) => {
			await tx.batch([tx.insert(usersTable).values({ id: 3, name: 'Doomed' })]);
			tx.rollback();
		}).catch((e) => e);
		expect(error).toBeInstanceOf(TransactionRollbackError);
		expect(await names(db)).toEqual([{ name: 'John' }, { name: 'Jane' }]);
	});

	test('tx.batch rolls back only its own statements on error, and the transaction goes on', async ({ db }) => {
		await db.transaction(async (tx) => {
			await tx.insert(usersTable).values({ id: 1, name: 'Before' });

			const failing = tx.insert(postsTable).values(orphanPost);
			const error = await tx.batch([
				tx.insert(usersTable).values({ id: 2, name: 'Doomed' }),
				failing,
				// runs in the aborted savepoint and fails too - must not be the one reported
				tx.select().from(usersTable),
			]).catch((e) => e);
			expectQueryError(error, failing.toSQL().sql, '23503');

			await tx.insert(usersTable).values({ id: 3, name: 'After' });
		});
		expect(await names(db)).toEqual([{ name: 'Before' }, { name: 'After' }]);
	});

	test('tx.batch in a nested transaction', async ({ db }) => {
		await db.transaction(async (tx) => {
			await tx.insert(usersTable).values({ id: 1, name: 'Outer' });
			await tx.transaction(async (nested) => {
				const [, selected] = await nested.batch([
					nested.insert(usersTable).values({ id: 2, name: 'Nested' }),
					nested.select({ name: usersTable.name }).from(usersTable).orderBy(usersTable.id),
				]);
				expect(selected).toEqual([{ name: 'Outer' }, { name: 'Nested' }]);
				nested.rollback();
			}).catch((e) => {
				if (!(e instanceof TransactionRollbackError)) throw e;
			});
		});
		expect(await names(db)).toEqual([{ name: 'Outer' }]);
	});

	test("there is no pipeline or parallel in a transaction: db's inside its callback take other connections", async ({ db }) => {
		await db.transaction(async (tx) => {
			expectTypeOf(tx).not.toHaveProperty('pipeline');
			expectTypeOf(tx).not.toHaveProperty('parallel');
			expect('pipeline' in tx).toBe(false);
			expect('parallel' in tx).toBe(false);

			// db's would run on connections of their own, which the pool rejects inside its transaction
			const parallel = await db.parallel([db.select().from(usersTable), db.execute(sql`select 1`)]);
			for (const r of parallel) {
				expect(r.status === 'rejected' && String(r.reason.cause)).toContain('INSIDE its own transaction() callback');
			}
			const error = await db.pipeline([db.select().from(usersTable)]).catch((e) => e);
			expect(String(error)).toContain('INSIDE its own transaction() callback');
		});
	});

	test('db.batch inside a transaction callback takes another connection, which the pool rejects', async ({ db }) => {
		const error = await db.transaction(async () => {
			await db.batch([db.select().from(usersTable)]);
		}).catch((e) => e);
		expect(String(error)).toContain('INSIDE its own transaction() callback');
	});
});

describe('on a single connection', () => {
	test.beforeEach(async ({ db }) => {
		await db.execute(
			`truncate table users, groups, users_to_groups, posts, comments, comment_likes RESTART IDENTITY CASCADE;`,
		);
	});

	const onConnection = async (run: (db: PostgresDatabase<typeof relations>) => Promise<void>) => {
		const client = await connect(databaseUrl(DATABASE));
		try {
			await run(drizzle({ client, relations }));
		} finally {
			await client.end();
		}
	};

	test('batch and pipeline run on the connection; parallel needs a pool', async () => {
		await onConnection(async (db) => {
			const [inserted, selected] = await db.batch([
				db.insert(usersTable).values({ id: 1, name: 'John' }).returning({ id: usersTable.id }),
				db.select({ name: usersTable.name }).from(usersTable),
			]);
			expect([inserted, selected]).toEqual([[{ id: 1 }], [{ name: 'John' }]]);

			const failing = db.insert(postsTable).values(orphanPost);
			expectQueryError(
				await db.batch([db.insert(usersTable).values({ id: 2, name: 'Doomed' }), failing]).catch((e) => e),
				failing.toSQL().sql,
				'23503',
			);

			const settled = await db.pipeline([db.insert(usersTable).values({ id: 3, name: 'Jane' }), failing]);
			expect(settled.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
			expect(await db.select({ name: usersTable.name }).from(usersTable).orderBy(usersTable.id)).toEqual([
				{ name: 'John' },
				{ name: 'Jane' },
			]);

			await expect(db.parallel([db.select().from(usersTable)])).rejects.toThrow(
				'`parallel` method is only supported on connection pools!',
			);
		});
	});

	test("inside db.transaction, db's batch runs on the transaction in a savepoint, and pipeline is rejected", async () => {
		await onConnection(async (db) => {
			await db.transaction(async () => {
				// the transaction holds the only connection, so db's queries run in it
				await db.insert(usersTable).values({ id: 1, name: 'Before' });
				const error = await db.batch([
					db.insert(usersTable).values({ id: 2, name: 'Doomed' }),
					db.insert(postsTable).values(orphanPost),
				]).catch((e) => e);
				expect(error).toBeInstanceOf(DrizzleQueryError);
				await db.insert(usersTable).values({ id: 3, name: 'After' });

				const pipelined = await db.pipeline([db.select().from(usersTable)]).catch((e) => e);
				expect(String(pipelined)).toContain('pipeline is not available in transactions');
			});
			expect(await db.select({ name: usersTable.name }).from(usersTable).orderBy(usersTable.id)).toEqual([
				{ name: 'Before' },
				{ name: 'After' },
			]);
		});
	});
});

describe('prepared statements', () => {
	test.beforeEach(async ({ db }) => {
		await db.execute(
			`truncate table users, groups, users_to_groups, posts, comments, comment_likes RESTART IDENTITY CASCADE;`,
		);
	});

	/** The named statements the batch's own connection holds, read inside the same batch */
	const preparedNames = (db: PostgresDatabase<typeof relations>, prefix: string) =>
		db.execute<{ name: string }>(
			sql`select name from pg_prepared_statements where name like ${prefix + '%'} order by name`,
		);

	test('batch takes bound and unbound prepared queries next to builders, and runs them by name', async ({ db }) => {
		const insertUser = db.insert(usersTable)
			.values({ id: sql.placeholder('id'), name: sql.placeholder('name') })
			.returning({ id: usersTable.id, name: usersTable.name })
			.prepare('pbt_insert_user');
		const getUser = db.select({ id: usersTable.id, name: usersTable.name }).from(usersTable)
			.where(eq(usersTable.id, sql.placeholder('id')))
			.prepare('pbt_get_user');
		const countUsers = db.select({ n: sql<number>`count(*)::int` }).from(usersTable).prepare('pbt_count_users');

		const response = await db.batch([
			insertUser.bind({ id: 1, name: 'John' }),
			insertUser.bind({ id: 2, name: 'Dan' }),
			db.update(usersTable).set({ verified: 1 }).where(eq(usersTable.id, 2)),
			getUser.bind({ id: 2 }),
			countUsers,
			preparedNames(db, 'pbt_'),
		]);

		expectTypeOf(response).toEqualTypeOf<[
			{ id: number; name: string }[],
			{ id: number; name: string }[],
			PostgresQueryResult<never>,
			{ id: number; name: string }[],
			{ n: number }[],
			PostgresQueryResult<{ name: string }>,
		]>();

		expect(response[0]).toEqual([{ id: 1, name: 'John' }]);
		expect(response[1]).toEqual([{ id: 2, name: 'Dan' }]);
		expect(response[2]).toMatchObject({ rowCount: 1 });
		expect(response[3]).toEqual([{ id: 2, name: 'Dan' }]);
		expect(response[4]).toEqual([{ n: 2 }]);
		// the prepared items went out under their names; the builders and db.execute stayed unnamed
		expect(response[5].rows).toEqual([
			{ name: 'pbt_count_users' },
			{ name: 'pbt_get_user' },
			{ name: 'pbt_insert_user' },
		]);
	});

	test('batch metrics: a repeated batch reuses its prepared statements, all in one round trip', async ({ db }) => {
		const insertUser = db.insert(usersTable)
			.values({ id: sql.placeholder('id'), name: sql.placeholder('name') })
			.prepare('pbt_reuse_insert');
		const getUser = db.select({ name: usersTable.name }).from(usersTable)
			.where(eq(usersTable.id, sql.placeholder('id')))
			.prepare('pbt_reuse_get');
		const run = (id: number) =>
			db.batch([insertUser.bind({ id, name: `user ${id}` }), getUser.bind({ id })], { metrics: true });

		const first = await run(1);
		expectTypeOf(first.metrics).toEqualTypeOf<BatchMetrics>();
		expect([...first]).toMatchObject([{ rowCount: 1 }, [{ name: 'user 1' }]]);
		expect(first.metrics).toMatchObject({ statements: 4, roundTrips: 1, parsed: 2, reused: 0, unnamed: 0 });
		expect(first.metrics.queries.map((m) => m.statementName)).toEqual(['pbt_reuse_insert', 'pbt_reuse_get']);

		// the same connection already holds both statements: no Parse, just Bind and Execute
		const again = await run(2);
		expect([...again]).toMatchObject([{ rowCount: 1 }, [{ name: 'user 2' }]]);
		expect(again.metrics).toMatchObject({ statements: 4, roundTrips: 1, parsed: 0, reused: 2, unnamed: 0 });

		// builders stay unnamed, and the batch is still one round trip
		const builders = await db.batch([db.select().from(usersTable), db.select().from(usersTable)], { metrics: true });
		expect(builders.metrics).toMatchObject({ statements: 4, roundTrips: 1, parsed: 0, reused: 0, unnamed: 2 });

		// without metrics the response is the plain tuple
		const plain = await db.batch([db.select().from(usersTable)]);
		expect('metrics' in plain).toBe(false);
	});

	test('a prepared query without a name runs under its generated one', async ({ db }) => {
		await db.insert(usersTable).values({ id: 1, name: 'John' });
		const getUser = db.select({ name: usersTable.name }).from(usersTable)
			.where(eq(usersTable.id, sql.placeholder('id')))
			.prepare();
		const generated = db.execute<{ n: number }>(
			// other tests prepare the same text under explicit `pbt_` names; the generated name is the other one
			sql`select count(*)::int as n from pg_prepared_statements where statement = ${getUser.getQuery().sql} and name not like 'pbt\_%'`,
		);

		const [user, statements] = await db.batch([getUser.bind({ id: 1 }), generated]);
		expect(user).toEqual([{ name: 'John' }]);
		expect(statements.rows).toEqual([{ n: 1 }]);
	});

	test('relational queries can be prepared and bound too', async ({ db }) => {
		await db.insert(usersTable).values([{ id: 1, name: 'John' }, { id: 2, name: 'Dan' }]);
		const findUser = db.query.usersTable.findFirst({
			columns: { id: true, name: true },
			where: { id: sql.placeholder('id') },
		}).prepare('pbt_find_user');

		const response = await db.batch([findUser.bind({ id: 2 }), findUser.bind({ id: 3 })]);
		expectTypeOf(response).toEqualTypeOf<[
			{ id: number; name: string } | undefined,
			{ id: number; name: string } | undefined,
		]>();
		expect(response).toEqual([{ id: 2, name: 'Dan' }, undefined]);
	});

	test('a missing placeholder value rejects the batch before anything runs', async ({ db }) => {
		const insertUser = db.insert(usersTable)
			.values({ id: sql.placeholder('id'), name: sql.placeholder('name') })
			.prepare('pbt_insert_missing');

		const unbound = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'Doomed' }),
			insertUser,
		]).catch((e) => e);
		expect(unbound).toBeInstanceOf(Error);
		expect((unbound as Error).message).toBe('No value for placeholder "id" was provided');

		const partial = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'Doomed' }),
			insertUser.bind({ id: 2 }),
		]).catch((e) => e);
		expect((partial as Error).message).toBe('No value for placeholder "name" was provided');

		// a builder with a placeholder has no values to fill it from either
		const builder = await db.batch([
			db.select().from(usersTable).where(eq(usersTable.id, sql.placeholder('id'))),
		]).catch((e) => e);
		expect((builder as Error).message).toBe('No value for placeholder "id" was provided');

		expect(await db.select().from(usersTable)).toEqual([]);
	});

	test('a failing bound item is reported with its own query and rolls the batch back', async ({ db }) => {
		const insertPost = db.insert(postsTable)
			.values({ id: sql.placeholder('id'), content: sql.placeholder('content'), ownerId: sql.placeholder('owner') })
			.prepare('pbt_insert_post');

		const error = await db.batch([
			db.insert(usersTable).values({ id: 1, name: 'Doomed' }),
			insertPost.bind({ id: 1, content: 'orphan', owner: 9999 }),
		]).catch((e) => e);
		expectQueryError(error, insertPost.getQuery().sql, '23503');

		expect(await db.select().from(usersTable)).toEqual([]);
	});

	test('pipeline and parallel take bound prepared queries', async ({ db }) => {
		await db.insert(usersTable).values([{ id: 1, name: 'John' }, { id: 2, name: 'Dan' }]);
		const getUser = db.select({ name: usersTable.name }).from(usersTable)
			.where(eq(usersTable.id, sql.placeholder('id')))
			.prepare('pbt_get_user_settled');

		const piped = await db.pipeline([getUser.bind({ id: 1 }), getUser.bind({ id: 2 }), preparedNames(db, 'pbt_')]);
		expectTypeOf(piped).toEqualTypeOf<[
			Settled<{ name: string }[]>,
			Settled<{ name: string }[]>,
			Settled<PostgresQueryResult<{ name: string }>>,
		]>();
		expect(piped[0]).toEqual({ status: 'fulfilled', value: [{ name: 'John' }] });
		expect(piped[1]).toEqual({ status: 'fulfilled', value: [{ name: 'Dan' }] });
		expect(piped[2].status === 'fulfilled' && piped[2].value.rows).toContainEqual({ name: 'pbt_get_user_settled' });

		const fanned = await db.parallel([getUser.bind({ id: 2 }), getUser.bind({ id: 1 })]);
		expect(fanned).toEqual([
			{ status: 'fulfilled', value: [{ name: 'Dan' }] },
			{ status: 'fulfilled', value: [{ name: 'John' }] },
		]);
	});
});
