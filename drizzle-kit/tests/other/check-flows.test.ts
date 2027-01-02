import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { expect, onTestFinished, test } from 'vitest';
import { scanFlows } from '../../src/scan/flows';
import { stageOut } from './check-fixtures';

const stage = (files: Record<string, string>) => {
	const out = stageOut();
	onTestFinished(() => rmSync(out, { recursive: true, force: true }));
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(out, path)), { recursive: true });
		writeFileSync(join(out, path), text);
	}
	return out;
};

const trips = (t: { n: number; perItem: number }) => (t.perItem ? `${t.n} + ${t.perItem}/item` : `${t.n}`);

test('entry points: the functions nothing in the app calls, named by what calls them, with their middleware first', async () => {
	const root = stage({
		'src/schema.ts': [
			"import { integer, pgTable } from 'drizzle-orm/pg-core';",
			"export const users = pgTable('users', { id: integer() });",
			"export const posts = pgTable('posts', { id: integer(), authorId: integer() });",
		].join('\n'),
		'src/queries.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { posts, users } from './schema';",
			'export const getUser = (db: Db, id: number) => db.select().from(users).where(eq(users.id, id));',
			'export const listPosts = (db: Db) => db.select().from(posts);',
			// called by nothing
			'export const countPosts = (db: Db) => db.$count(posts);',
		].join('\n'),
		// Hono: a router mounted under /posts, a middleware on every route after it
		'src/auth.ts': [
			"import { getUser } from './queries';",
			'export const withAuth = async (c: any, next: any) => {',
			"\tc.set('user', await getUser(c.get('db'), 1));",
			'\tawait next();',
			'};',
		].join('\n'),
		'src/routes/posts.ts': [
			"import { Hono } from 'hono';",
			"import { listPosts } from '../queries';",
			'export const postsRouter = new Hono();',
			"postsRouter.get('/', async (c) => c.json(await listPosts(db)));",
		].join('\n'),
		'src/app.ts': [
			"import { Hono } from 'hono';",
			"import { withAuth } from './auth';",
			"import { postsRouter } from './routes/posts';",
			"import { getUser } from './queries';",
			'const app = new Hono();',
			"app.get('/health', async (c) => c.json(await getUser(db, 0)));",
			"app.use('*', withAuth);",
			"app.route('/posts', postsRouter);",
		].join('\n'),
		// tRPC: a nested router in place, a procedure with a middleware of its own
		'src/trpc.ts': [
			"import { initTRPC } from '@trpc/server';",
			"import { getUser, listPosts } from './queries';",
			'const t = initTRPC.create();',
			'const withMember = t.middleware(async (opts) => {',
			'\tawait getUser(opts.ctx.db, 1);',
			'\treturn opts.next();',
			'});',
			'export const memberProcedure = t.procedure.use(withMember);',
			'export const appRouter = t.router({',
			'\tposts: t.router({',
			'\t\tlist: memberProcedure.query(({ ctx }) => listPosts(ctx.db)),',
			'\t}),',
			'});',
		].join('\n'),
		'src/mcp.ts': [
			"import { listPosts } from './queries';",
			"server.registerTool('posts_list', { title: 'Posts' }, async () => listPosts(db));",
		].join('\n'),
		'src/jobs.ts': [
			"import { Worker } from 'bullmq';",
			"import { getUser, listPosts } from './queries';",
			"new Worker('digest', async (job) => {",
			'\tfor (const id of job.data.ids) await getUser(db, id);',
			'});',
			// handed to a call outside the app, which no pattern knows
			'bot.onMention(async () => listPosts(db));',
		].join('\n'),
		'scripts/seed.ts': [
			"import { listPosts } from '../src/queries';",
			'async function main() {',
			'\tawait listPosts(db);',
			'}',
			'main();',
		].join('\n'),
	});
	const report = await scanFlows({ root });
	const name = (id: string) => report.fns[id]!.name;
	expect(
		report.entries.map((e) =>
			`${e.kind} ${e.method ?? ''} ${e.name} ${trips(e.trips)}${e.before.length ? ` after ${e.before.map(name)}` : ''}${
				e.routes ? ` before ${e.routes}` : ''
			}`.replaceAll(/\s+/g, ' ')
		).sort(),
	).toStrictEqual([
		'http GET /health 1',
		'http GET /posts 2 after withAuth',
		'job digest 0 + 1/item',
		'mcp posts_list 1',
		'middleware withAuth 1 before 1',
		'middleware withMember 1 before 1',
		'other bot.onMention(…) 1',
		'script main 1',
		'trpc query posts.list 2 after withMember',
		'uncalled countPosts 1',
	]);
	// a route's flow runs into the helpers it calls
	const health = report.entries.find((e) => e.name === '/health')!;
	expect(report.fns[health.fn]!.body).toMatchObject([{ t: 'call', fn: expect.any(String) }]);
});

test('round trips: an if that returns and the code after it are two paths, and what nothing awaits is off the path', async () => {
	const root = stage({
		'src/schema.ts': [
			"import { integer, pgTable, text } from 'drizzle-orm/pg-core';",
			"export const users = pgTable('users', { id: integer(), token: text() });",
			"export const keys = pgTable('keys', { id: integer(), hash: text(), usedAt: integer() });",
		].join('\n'),
		'src/auth.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { keys, users } from './schema';",
			'const byToken = (db: Db, t: string) => db.select().from(users).where(eq(users.token, t));',
			'const byId = (db: Db, id: number) => db.select().from(users).where(eq(users.id, id));',
			'const touch = (db: Db, id: number) => db.update(keys).set({ usedAt: 1 }).where(eq(keys.id, id));',
			'export const withAuth = async (c: any, next: any) => {',
			"\tconst token = c.req.header('Authorization');",
			"\tif (!token) throw new Error('no token');",
			"\tif (token.startsWith('jwt_')) {",
			'\t\tconst [user] = await byToken(c.db, token);',
			"\t\tc.set('user', user);",
			'\t\treturn next();',
			'\t}',
			'\tconst [key] = await c.db.select().from(keys).where(eq(keys.hash, token));',
			"\tif (!key) throw new Error('no key');",
			'\tconst [user] = await byId(c.db, key.id);',
			'\ttouch(c.db, key.id);',
			"\tc.set('user', user);",
			'\treturn next();',
			'};',
		].join('\n'),
		'src/app.ts': [
			"import { Hono } from 'hono';",
			"import { withAuth } from './auth';",
			'const app = new Hono();',
			"app.use('*', withAuth);",
			"app.get('/me', async (c) => c.json(c.get('user')));",
		].join('\n'),
	});
	const report = await scanFlows({ root });
	const mw = report.entries.find((e) => e.kind === 'middleware')!;
	// the jwt way is 1, the key way 2 (its update goes out with nothing waiting for it): 2, not 1 + 2 + 1
	expect(trips(mw.trips)).toBe('2');
	expect(report.fns[mw.fn]!.body).toMatchObject([{
		t: 'if',
		test: "token.startsWith('jwt_')",
		then: [{ t: 'call' }],
		else: [{ t: 'query' }, { t: 'call' }, { t: 'background', code: 'touch(c.db, key.id)' }],
	}]);
});

test('round trips: a query behind a cache runs on a miss, so a hit makes none', async () => {
	const root = stage({
		'src/schema.ts': [
			"import { integer, pgTable, text } from 'drizzle-orm/pg-core';",
			"export const users = pgTable('users', { id: integer(), token: text() });",
			"export const teams = pgTable('teams', { id: integer(), name: text() });",
		].join('\n'),
		'src/auth.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { teams, users } from './schema';",
			'declare const userCache: { get(k: string): Promise<any>; set(k: string, v: any): Promise<void> };',
			'declare const teamCache: { get(k: string): Promise<any>; set(k: string, v: any): Promise<void> };',
			'export const withAuth = async (c: any, next: any) => {',
			"\tconst id = c.req.header('x-user');",
			'\tlet user = await userCache.get(id);',
			'\tif (!user) {',
			'\t\t[user] = await c.db.select().from(users).where(eq(users.id, id));',
			'\t\tawait userCache.set(id, user);',
			'\t}',
			'\tconst cached = await teamCache.get(user.teamId);',
			"\tif (cached) { c.set('team', cached); return next(); }",
			'\tconst [team] = await c.db.select().from(teams).where(eq(teams.id, user.teamId));',
			"\tc.set('team', team);",
			'\treturn next();',
			'};',
		].join('\n'),
		'src/app.ts': [
			"import { Hono } from 'hono';",
			"import { withAuth } from './auth';",
			'const app = new Hono();',
			"app.use('*', withAuth);",
			"app.get('/me', async (c) => c.json(c.get('user')));",
		].join('\n'),
	});
	const report = await scanFlows({ root });
	const mw = report.entries.find((e) => e.kind === 'middleware')!;
	expect(trips(mw.trips)).toBe('2');
	expect(mw.hit).toStrictEqual({ n: 0, perItem: 0 });
	expect(report.fns[mw.fn]!.body).toMatchObject([
		{ t: 'if', test: '!user', cache: { name: 'userCache', key: 'id', miss: 'then' }, then: [{ t: 'query' }], else: [] },
		{
			t: 'if',
			test: 'cached',
			cache: { name: 'teamCache', key: 'user.teamId', miss: 'else' },
			then: [],
			else: [{ t: 'query' }],
		},
	]);
});
