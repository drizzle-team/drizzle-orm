import { test as brotest } from '@drizzle-team/brocli';
import { integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { afterAll, expect, onTestFinished, test } from 'vitest';
import { check } from '../../src/cli-sdk';
import { check as checkCommand } from '../../src/cli/schema';
import { scanCode } from '../../src/scan';
import { loadParser, parseSource, type Source } from '../../src/scan/ast';
import { advise } from '../../src/scan/indexes';
import { readQueries, type SchemaTables } from '../../src/scan/queries';
import { analyze, type Edit } from '../../src/scan/roundtrips';
import { upgradeFindings } from '../../src/scan/upgrade';
import { stageOut } from './check-fixtures';

// `check` scans the app's code: upgrade steps to v1, round trips, indexes and single-query hints. The analyzers run on
// real parsed code (oxc-parser) and real drizzle tables; the last tests run `check` itself on a folder.

const originalPrefix = process.env.TEST_CONFIG_PATH_PREFIX;
delete process.env.TEST_CONFIG_PATH_PREFIX;
afterAll(() => {
	if (originalPrefix !== undefined) process.env.TEST_CONFIG_PATH_PREFIX = originalPrefix;
});

const root = resolve('tests/tmp/scan-virtual');
const parse = async (files: Record<string, string>): Promise<Source[]> => {
	const p = (await loadParser())!;
	return Object.entries(files).map(([name, text]) => parseSource(p, join(root, name), root, text)!);
};

const users = pgTable('users', {
	id: serial().primaryKey(),
	name: text(),
	tags: text().array(),
	createdAt: timestamp('created_at'),
});
const posts = pgTable('posts', { id: serial().primaryKey(), authorId: integer('author_id'), title: text() });
const schemaOf = (): SchemaTables => ({
	byFile: new Map(),
	byName: new Map([['users', [users]], ['posts', [posts]]]),
	all: [users, posts],
});

test('upgrade: every 0.x pattern is found, with what to write', async () => {
	const sources = await parse({
		'app.ts': [
			"import { getTableColumns, relations, eq } from 'drizzle-orm';",
			"import { createInsertSchema } from 'drizzle-zod';",
			"import { drizzle, withReplicas } from 'drizzle-orm/node-postgres';",
			"import { pgTable, text, index } from 'drizzle-orm/pg-core';",
			"export const t = pgTable('t', { m: text().array().array(), g: text().generatedAlwaysAs('lower(m)') }, (t) => [",
			"\tindex('i').on(t.g).concurrently(),",
			']).enableRLS();',
			'export const r = relations(t, ({ one }) => ({}));',
			"const db = drizzle(process.env.URL!, { schema, mode: 'default', casing: 'snake_case' });",
			'const cols = getTableColumns(t);',
			'const rep = withReplicas(db, [db]);',
			'await db.query.t.findMany({ where: (t, { eq }) => eq(t.g, 1), with: { x: { where: { a: undefined } } } });',
		].join('\n'),
	});
	const found = upgradeFindings(sources, 'postgresql', root).map((f) =>
		`${f.line} ${f.rule} ${f.breaking ? 'breaks' : 'deprecated'}`
	);
	expect(found).toStrictEqual([
		'1 upgrade.get-table-columns deprecated',
		'1 upgrade.relations breaks',
		'2 upgrade.validator-package deprecated',
		'5 upgrade.array-chain breaks',
		'5 upgrade.generated-always-as breaks',
		'6 upgrade.index-concurrently breaks',
		'7 upgrade.enable-rls deprecated',
		'8 upgrade.relations breaks',
		'9 upgrade.drizzle-schema breaks',
		'9 upgrade.drizzle-schema breaks',
		'9 upgrade.casing breaks',
		'10 upgrade.get-table-columns deprecated',
		'11 upgrade.with-replicas breaks',
		'12 upgrade.relational-where breaks',
		'12 upgrade.relational-undefined breaks',
	]);
	const byRule = (rule: string) => upgradeFindings(sources, 'postgresql', root).find((f) => f.rule === rule)!;
	expect(byRule('upgrade.array-chain').instruction).toContain(".array('[][]')");
	expect(byRule('upgrade.generated-always-as').instruction).toBe('.generatedAlwaysAs(sql`lower(m)`)');
	expect(byRule('upgrade.enable-rls').instruction).toMatch(/^pgTable\.withRLS\('t', /);
	// PostgreSQL-only rules stay out of other dialects
	expect(upgradeFindings(sources, 'mysql', root).map((f) => f.rule)).not.toContain('upgrade.index-concurrently');
});

test('upgrade: a plain object in a table config, which 0.x skipped and v1 throws on', async () => {
	const sources = await parse({
		'schema.ts': [
			"import { sql } from 'drizzle-orm';",
			"import { pgSchema, pgTable, text, index } from 'drizzle-orm/pg-core';",
			"const auth = pgSchema('auth');",
			"export const users = auth.table('users', { email: text() }, (t) => [",
			"\tindex('users_email').on(t.email),",
			"\t{ kind: 'check', name: 'email_set', expression: sql`email is not null` },",
			']);',
			"export const notes = pgTable('notes', { body: text() }, () => [{ kind: 'index', columns: [] }]);",
		].join('\n'),
	});
	const found = upgradeFindings(sources, 'postgresql', root).filter((f) => f.rule === 'upgrade.table-config-object');
	expect(found.map((f) => [f.line, f.exact])).toStrictEqual([[6, true], [8, false]]);
	expect(found[0]!.instruction).toMatch(/^check\('email_set', sql`email is not null`\) .*never created/);
});

test('indexes: a table whose config does not build is left out with a note, not a failed scan', async () => {
	const broken = pgTable('broken', { id: serial().primaryKey(), name: text() }, () => [{ kind: 'check' } as never]);
	const sources = await parse({
		'q.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users } from './schema';",
			'export const a = (name: string) => db.select().from(users).where(eq(users.name, name));',
		].join('\n'),
	});
	const { usages } = readQueries(sources, schemaOf());
	const advice = advise(usages, [...schemaOf().all, broken]);
	expect(advice.tables.map((t) => t.table)).toStrictEqual(['users']);
	expect(advice.notes).toStrictEqual([expect.stringMatching(/^table broken: its config did not build/)]);
});

test('upgrade: a JSON.stringify in sql is a candidate only when the project uses postgres-js', async () => {
	const app = "import { sql } from 'drizzle-orm';\nconst q = sql`select ${JSON.stringify(x)}::jsonb`;";
	const without = await parse({ 'a.ts': app });
	expect(upgradeFindings(without, 'postgresql', root)).toStrictEqual([]);
	const withPg = await parse({ 'a.ts': app, 'db.ts': "import { drizzle } from 'drizzle-orm/postgres-js';" });
	const [f] = upgradeFindings(withPg, 'postgresql', root);
	expect(f).toMatchObject({ rule: 'upgrade.postgres-js-json', file: 'a.ts', line: 2, exact: false });
});

test('upgrade: package.json scripts with push --strict and drop', () => {
	const dir = stageOut();
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(
		join(dir, 'package.json'),
		JSON.stringify({ scripts: { push: 'drizzle-kit push --strict', drop: 'drizzle-kit drop' } }, null, 2),
	);
	expect(upgradeFindings([], 'postgresql', dir).map((f) => `${f.line} ${f.rule}`)).toStrictEqual([
		'3 upgrade.push-strict',
		'4 upgrade.kit-drop',
	]);
});

// the files an action's edits make, by name
const applied = (sources: Source[], edits: Edit[]): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const src of sources) {
		let text = src.text;
		for (const e of edits.filter((e) => e.path === src.path).sort((a, b) => b.start - a.start)) {
			text = text.slice(0, e.start) + e.text + text.slice(e.end);
		}
		if (text !== src.text) out[src.file] = text;
	}
	return out;
};

test('round trips: independent reads become one db.pipeline, each statement in place reading its result', async () => {
	const sources = await parse({
		'feed.ts': [
			"import { eq, desc } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			"import { postsOf } from './helpers';",
			'export async function feed(userId: number) {',
			'\tconst user = await db.select().from(users).where(eq(users.id, userId!));',
			'\tconst recent = await db.select().from(posts).orderBy(desc(posts.id)).limit(10) as Post[];',
			'\tconst mine = await postsOf(db, userId);',
			'\treturn { user, recent, mine };',
			'}',
		].join('\n'),
		'helpers.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { posts } from './schema';",
			'export async function postsOf(db: Db, id: number): Promise<Post[]> {',
			'\treturn await db.select().from(posts).where(eq(posts.authorId, id));',
			'}',
		].join('\n'),
	});
	const [f, ...rest] = analyze(sources).filter((x) => x.at.startsWith('feed.ts'));
	expect(rest).toStrictEqual([]);
	expect(f).toMatchObject({ rule: 'roundtrip.sequential', at: 'feed.ts:5', trips: { now: '3', possible: '1' } });
	// no question: reads only. The helper returns its query, for the list; the pipeline goes where the first one was
	expect(f!.question).toBeUndefined();
	const [prep, pipe] = f!.do!;
	expect(prep!.rule).toBe('roundtrip.helper-returns-query');
	expect(pipe!.note).toMatch(/a later query runs even when an earlier one fails/);
	expect(applied(sources, pipe!.edits!)).toStrictEqual({
		'feed.ts': [
			"import { eq, desc } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			"import { postsOf } from './helpers';",
			'export async function feed(userId: number) {',
			'\tconst [p1, p2, p3] = await db.pipeline([',
			'\t\tdb.select().from(users).where(eq(users.id, userId!)),',
			'\t\tdb.select().from(posts).orderBy(desc(posts.id)).limit(10),',
			'\t\tpostsOf(db, userId),',
			'\t]);',
			"\tif (p1.status === 'rejected') throw p1.reason;",
			"\tif (p2.status === 'rejected') throw p2.reason;",
			"\tif (p3.status === 'rejected') throw p3.reason;",
			'\tconst user = p1.value;',
			'\tconst recent = p2.value as Post[];',
			'\tconst mine = p3.value;',
			'\treturn { user, recent, mine };',
			'}',
		].join('\n'),
		'helpers.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { posts } from './schema';",
			'export function postsOf(db: Db, id: number) {',
			'\treturn db.select().from(posts).where(eq(posts.authorId, id));',
			'}',
		].join('\n'),
	});
	// the code to read is what the edits write
	expect(pipe!.code).toMatch(/^const \[p1, p2, p3\] = await db\.pipeline\(\[\n\tdb\.select/);
});

test("round trips: a helper that awaits several queries, or one whose call isn't awaited, stays out of the edits", async () => {
	const sources = await parse({
		'feed.ts': [
			"import { users } from './schema';",
			"import { countOf, lastOf } from './helpers';",
			'export async function feed() {',
			'\tconst user = await db.select().from(users);',
			'\tconst total = await countOf(db);',
			'\treturn { user, total };',
			'}',
			'export async function last() {',
			'\tconst user = await db.select().from(users);',
			'\tconst post = await lastOf(db);',
			'\treturn { user, post };',
			'}',
			// fired and forgotten: a query it returned would never run
			'export function warm() {',
			'\tlastOf(db);',
			'}',
		].join('\n'),
		'helpers.ts': [
			"import { posts } from './schema';",
			'export async function countOf(db: Db) {',
			'\tconst a = await db.$count(posts);',
			'\tconst b = await db.select().from(posts);',
			'\treturn a + b.length;',
			'}',
			'export async function lastOf(db: Db) {',
			'\treturn await db.select().from(posts).limit(1);',
			'}',
		].join('\n'),
	});
	const found = analyze(sources).filter((x) => x.at.startsWith('feed.ts'));
	expect(found.map((f) => `${f.at} ${f.trips.now}→${f.trips.possible}`)).toStrictEqual([
		'feed.ts:4 3→2',
		'feed.ts:9 2→1',
	]);
	const [many, unsafe] = found;
	expect(many!.do!.flatMap((a) => a.edits ?? [])).toStrictEqual([]);
	expect(many!.why).toMatch(/can't go into db\.pipeline as written: .* \(countOf\)/);
	expect(many!.do!.at(-1)!.code).toContain('<the query of feed.ts:5>');
	expect(unsafe!.do!.flatMap((a) => a.edits ?? [])).toStrictEqual([]);
});

test('round trips: the list holds the queries that can go out together, not those that wait for another', async () => {
	const [src] = await parse({
		'page.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			'export async function page(id: number) {',
			'\tconst [user] = await db.select().from(users).where(eq(users.id, id));',
			'\tconst mine = await db.select().from(posts).where(eq(posts.authorId, user!.id));',
			'\tconst latest = await db.select().from(posts).limit(5);',
			'\treturn { user, mine, latest };',
			'}',
			// the later query reads what a statement between them sets: it can't move above it
			'export async function since(id: number) {',
			'\tconst [user] = await db.select().from(users).where(eq(users.id, id));',
			'\tconst from = Date.now() - 1000;',
			'\tconst latest = await db.select().from(posts).where(gt(posts.id, from));',
			'\treturn { user, latest };',
			'}',
		].join('\n'),
	});
	const [f, moved] = analyze([src!]);
	expect(f).toMatchObject({ rule: 'roundtrip.sequential', trips: { now: '3', possible: '2' } });
	expect(f!.why).toMatch(/^2 of these/);
	expect(f!.do![0]!.code).toBe(
		[
			'const [p1, p2] = await db.pipeline([',
			'\tdb.select().from(users).where(eq(users.id, id)),',
			'\tdb.select().from(posts).limit(5),',
			']);',
			"if (p1.status === 'rejected') throw p1.reason;",
			"if (p2.status === 'rejected') throw p2.reason;",
			'const [user] = p1.value;',
			'const latest = p2.value;',
		].join('\n'),
	);
	expect(applied([src!], f!.do![0]!.edits!)['page.ts']!.split('\n').slice(3, 12)).toStrictEqual([
		'\tconst [p1, p2] = await db.pipeline([',
		'\t\tdb.select().from(users).where(eq(users.id, id)),',
		'\t\tdb.select().from(posts).limit(5),',
		'\t]);',
		"\tif (p1.status === 'rejected') throw p1.reason;",
		"\tif (p2.status === 'rejected') throw p2.reason;",
		'\tconst [user] = p1.value;',
		'\tconst mine = await db.select().from(posts).where(eq(posts.authorId, user!.id));',
		'\tconst latest = p2.value;',
	]);
	expect(moved!.at).toBe('page.ts:10');
	expect(moved!.do![0]!.edits).toBeUndefined();
	expect(moved!.manual).toBe('page.ts:12 reads what page.ts:11 sets, above which it would move');
});

test('round trips: a write does not move above a return; two pipelines of one file get names of their own', async () => {
	const [src] = await parse({
		'archive.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			'export async function archive(id: number, force: boolean) {',
			'\tconst [user] = await db.select().from(users).where(eq(users.id, id));',
			'\tif (!force) return null;',
			'\tawait db.delete(posts).where(eq(posts.authorId, id));',
			'\treturn user;',
			'}',
			'export async function a(id: number) {',
			'\tconst x = await db.select().from(users);',
			'\tconst y = await db.select().from(posts);',
			'\treturn { x, y };',
			'}',
			'export async function b(id: number) {',
			'\tconst x = await db.select().from(users);',
			'\tconst y = await db.select().from(posts);',
			'\treturn { x, y };',
			'}',
		].join('\n'),
	});
	const [archive, a, b] = analyze([src!]);
	expect(archive!.manual).toBe('archive.ts:6 writes, and archive.ts:5 before it may leave or wait on other work');
	expect(archive!.question!.answers[0]!.do.some((d) => d.edits)).toBe(false);
	expect([a!.do![0]!.code.slice(0, 14), b!.do![0]!.code.slice(0, 14)]).toStrictEqual([
		'const [q1, q2]',
		'const [r1, r2]',
	]);
});

test("round trips: a .then's callback runs on the query's result; a write to a joined table stays before the join", async () => {
	const [src] = await parse({
		'load.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			'export async function load(id: number) {',
			'\tconst user = await db.select().from(users).where(eq(users.id, id)).then((rows) => rows[0]);',
			'\tconst mine = await db.select().from(posts).where(eq(posts.authorId, id));',
			'\treturn { user, mine };',
			'}',
			'export async function clear(id: number) {',
			'\tconst [user] = await db.select().from(users).where(eq(users.id, id));',
			'\tawait db.delete(posts).where(eq(posts.authorId, user!.id));',
			'\tconst rows = await db.select().from(users).leftJoin(posts, eq(posts.authorId, users.id));',
			'\treturn { user, rows };',
			'}',
		].join('\n'),
	});
	const found = analyze([src!]);
	// the read that joins posts waits for the delete of posts, which waits for the user: each waits for the one before
	expect(found.map((f) => f.at)).toStrictEqual(['load.ts:4']);
	expect(applied([src!], found[0]!.do![0]!.edits!)['load.ts']!.split('\n').slice(3, 11)).toStrictEqual([
		'\tconst [p1, p2] = await db.pipeline([',
		'\t\tdb.select().from(users).where(eq(users.id, id)),',
		'\t\tdb.select().from(posts).where(eq(posts.authorId, id)),',
		'\t]);',
		"\tif (p1.status === 'rejected') throw p1.reason;",
		"\tif (p2.status === 'rejected') throw p2.reason;",
		'\tconst user = ((rows) => rows[0])(p1.value);',
		'\tconst mine = p2.value;',
	]);
});

test('round trips: independent writes ask what a failure should do, and say what each answer changes', async () => {
	const [src] = await parse({
		'save.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			'export async function save(id: number, name: string, title: string) {',
			'\tawait db.update(users).set({ name }).where(eq(users.id, id));',
			'\tawait db.update(posts).set({ title }).where(eq(posts.id, id));',
			'}',
		].join('\n'),
	});
	const [f] = analyze([src!]);
	expect(f!.rule).toBe('roundtrip.sequential');
	expect(f!.do).toBeUndefined();
	const answers = f!.question!.answers;
	expect(answers.map((a) => [a.answer, a.do.map((d) => d.code.split('(')[0])])).toStrictEqual([
		['the others still run', ['const [p1, p2] = await db.pipeline']],
		['all or none', ['const [r1, r2] = await db.batch']],
		['stop at the first failure, as now', []],
	]);
	expect(answers[1]!.because).toMatch(/a failure undoes the ones before it, which today stay/);
	// statements with no result go; the second takes its line with it
	expect(applied([src!], answers[0]!.do[0]!.edits!)['save.ts']!.split('\n').slice(2)).toStrictEqual([
		'export async function save(id: number, name: string, title: string) {',
		'\tconst [p1, p2] = await db.pipeline([',
		'\t\tdb.update(users).set({ name }).where(eq(users.id, id)),',
		'\t\tdb.update(posts).set({ title }).where(eq(posts.id, id)),',
		'\t]);',
		"\tif (p1.status === 'rejected') throw p1.reason;",
		"\tif (p2.status === 'rejected') throw p2.reason;",
		'}',
	]);
});

test('round trips: a loop that inserts in chunks becomes one db.bulkInsert, asking what a failure should do', async () => {
	const [src] = await parse({
		'load.ts': [
			"import { drizzle } from 'drizzle-orm/node-postgres';",
			"import { posts } from './schema';",
			'export async function load(rows: Array<{ title: string }>, size = 500) {',
			'\tlet total = 0;',
			'\tfor (let i = 0; i < rows.length; i += size) {',
			'\t\tconst batch = rows.slice(i, i + size);',
			'\t\tconst inserted = await db.insert(posts).values(batch.map((r) => ({ title: r.title }))).returning();',
			'\t\ttotal += inserted.length;',
			'\t}',
			'\treturn total;',
			'}',
			'export async function inTx(chunks: Array<Array<{ title: string }>>) {',
			'\tawait db.transaction(async (tx) => {',
			'\t\tfor (const chunk of chunks) await tx.insert(posts).values(chunk.map((r) => ({ title: r.title })));',
			'\t});',
			'}',
		].join('\n'),
	});
	const found = analyze([src!]);
	expect(found.map((f) => f.at).sort()).toStrictEqual(['load.ts:1', 'load.ts:14', 'load.ts:5']);
	// the advice is for drizzle's own driver: the db made with another one is told to switch
	expect(found.find((f) => f.at === 'load.ts:1')).toMatchObject({
		rule: 'roundtrip.driver',
		do: [{ code: "import { drizzle } from 'drizzle-orm/postgres';" }],
	});
	const load = found.find((f) => f.at === 'load.ts:5');
	const tx = found.find((f) => f.at === 'load.ts:14');
	expect(load).toMatchObject({
		rule: 'roundtrip.loop-chunked-insert',
		at: 'load.ts:5',
		trips: { now: '1 per chunk', possible: '1' },
	});
	const [none, asNow] = load!.question!.answers;
	expect(none!.do[0]!.code).toBe('await db.bulkInsert(posts, rows.map((r) => ({ title: r.title })));');
	expect(asNow!.do[0]!.code).toBe(
		'await db.bulkInsert(posts, rows.map((r) => ({ title: r.title })), { atomic: false });',
	);
	expect(none!.do[0]!.note).toMatch(/pass chunk: size to keep size rows a statement/);
	expect(none!.do[0]!.note).toMatch(/inserted\.length becomes the result's rowCount/);
	expect(none!.do[0]!.note).toMatch(
		/comes with the drizzle-orm\/postgres driver; this app makes its db with drizzle-orm\/node-postgres$/,
	);
	// in a transaction the loop is all or none already: no question
	expect(tx).toMatchObject({ rule: 'roundtrip.loop-chunked-insert', at: 'load.ts:14' });
	expect(tx!.question).toBeUndefined();
	expect(tx!.do![0]!.code).toBe('await tx.bulkInsert(posts, chunks.flat().map((r) => ({ title: r.title })));');

	// `.values(batch)` of a slice; with drizzle-orm/postgres's db there's nothing to say about the driver
	const [own] = await parse({
		'own.ts': [
			"import { drizzle } from 'drizzle-orm/postgres';",
			"import { posts } from './schema';",
			'export async function load(rows: Array<{ title: string }>) {',
			'\tfor (let i = 0; i < rows.length; i += 1000) {',
			'\t\tconst batch = rows.slice(i, i + 1000);',
			'\t\tawait db.insert(posts).values(batch);',
			'\t}',
			'}',
		].join('\n'),
	});
	const [f] = analyze([own!]);
	expect(f!.question!.answers[0]!.do[0]).toMatchObject({
		code: 'await db.bulkInsert(posts, rows);',
		note: expect.not.stringMatching(/comes with/),
	});
});

test("round trips: a helper's write and a later helper's read of its table stay in order", async () => {
	const sources = await parse({
		'users.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users } from './schema';",
			"import { rename, byId } from './helpers';",
			'export async function update(db: Db, id: number, name: string) {',
			'\tawait rename(db, id, name);',
			'\treturn await byId(db, id);',
			'}',
		].join('\n'),
		'helpers.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users } from './schema';",
			'export const rename = (db: Db, id: number, name: string) => db.update(users).set({ name }).where(eq(users.id, id));',
			'export const byId = (db: Db, id: number) => db.select().from(users).where(eq(users.id, id));',
		].join('\n'),
	});
	const [f] = analyze(sources).filter((x) => x.at.startsWith('users.ts'));
	expect(f!.rule).toBe('roundtrip.sequential');
	// the read must see the write: sent at once, it might not. db.batch keeps the order in one transaction, or
	// db.pipeline, in order, outside one
	const [still, allOrNone] = f!.question!.answers;
	expect(still!.because).toMatch(/db\.pipeline sends them at once, in this order/);
	expect(still!.do.map((a) => a.code).join('\n')).not.toMatch(/Promise\.all/);
	expect(allOrNone!.do.at(-1)!.code).toMatch(/db\.batch\(\[/);
});

test('round trips: upserts in chunks become one db.bulkInsert with the same conflict option', async () => {
	const [src] = await parse({
		'sync.ts': [
			"import { drizzle } from 'drizzle-orm/postgres';",
			"import { sql } from 'drizzle-orm';",
			"import { posts } from './schema';",
			'export async function sync(rows: Array<{ id: number; title: string }>) {',
			'\tfor (let i = 0; i < rows.length; i += 100) {',
			'\t\tawait db.insert(posts).values(rows.slice(i, i + 100)).onConflictDoUpdate({',
			'\t\t\ttarget: posts.id,',
			'\t\t\tset: { title: sql`excluded.title` },',
			'\t\t});',
			'\t}',
			'}',
			'export async function seen(rows: Array<{ id: number; title: string }>) {',
			'\tfor (let i = 0; i < rows.length; i += 100) {',
			'\t\tawait db.insert(posts).values(rows.slice(i, i + 100)).onConflictDoNothing();',
			'\t}',
			'}',
			// a transaction of one statement per chunk: begin, the insert, commit, one after another
			'export async function inTxs(rows: Array<{ id: number; title: string }>) {',
			'\tfor (let i = 0; i < rows.length; i += 100) {',
			'\t\tconst chunk = rows.slice(i, i + 100);',
			'\t\tawait db.transaction(async (tx) => {',
			'\t\t\tawait tx.insert(posts).values(chunk).onConflictDoNothing({ target: posts.id });',
			'\t\t});',
			'\t\tdone += chunk.length;',
			'\t\tbatches++;',
			'\t}',
			'}',
		].join('\n'),
	});
	const found = analyze([src!]);
	expect(found.map((f) => `${f.rule} ${f.at}`).sort()).toStrictEqual([
		'roundtrip.loop-chunked-insert sync.ts:13',
		'roundtrip.loop-chunked-insert sync.ts:18',
		'roundtrip.loop-chunked-insert sync.ts:5',
	]);
	const code = (at: string) => found.find((f) => f.at === at)!.question!.answers.map((a) => a.do[0]!.code);
	expect(code('sync.ts:5')).toStrictEqual([
		'await db.bulkInsert(posts, rows, { onConflictDoUpdate: { target: posts.id, set: { title: sql`excluded.title` } } });',
		'await db.bulkInsert(posts, rows, { onConflictDoUpdate: { target: posts.id, set: { title: sql`excluded.title` } }, atomic: false });',
	]);
	const note = found.find((f) => f.at === 'sync.ts:5')!.question!.answers[0]!.do[0]!.note;
	expect(note).toMatch(/only when a call has more rows than one chunk \(100\)/);
	expect(note).toMatch(/rows with the same posts\.id are sent once, the last of them/);
	expect(code('sync.ts:13')[0]).toBe('await db.bulkInsert(posts, rows, { onConflictDoNothing: true });');
	const txs = found.find((f) => f.at === 'sync.ts:18')!;
	expect(txs.trips).toStrictEqual({ now: '3 per chunk', possible: '1' });
	expect(txs.question!.answers[0]!.do[0]!.note).toMatch(
		/the loop also runs done \+= chunk\.length; batches\+\+: carry/,
	);
	expect(txs.question!.answers[0]!.do[0]!.code).toBe(
		'await db.bulkInsert(posts, rows, { onConflictDoNothing: { target: posts.id } });',
	);
});

test('round trips: an if that returns is not in sequence with what follows it', async () => {
	const [src] = await parse({
		'apps.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			'export async function byChannel(id: number, channel?: string) {',
			'\tif (channel) {',
			'\t\tconst rows = await db.select().from(users).where(eq(users.name, channel));',
			'\t\treturn rows;',
			'\t}',
			'\treturn await db.select().from(users).where(eq(users.id, id));',
			'}',
			// the insert runs only when the select found nothing: it waits for the select, even past the if
			'export async function getOrCreate(name: string) {',
			'\tconst [found] = await db.select().from(users).where(eq(users.name, name));',
			'\tif (found) {',
			'\t\tconst [row] = await db.update(users).set({ name }).where(eq(users.id, found.id)).returning();',
			'\t\treturn row;',
			'\t}',
			'\treturn await db.insert(users).values({ name }).returning();',
			'}',
		].join('\n'),
	});
	// the get-or-create is a race, and no sequence: the insert needs the select. So is the update in the if, whose
	// path leaves the insert out
	expect(analyze([src!]).map((f) => `${f.rule} ${f.at} → ${f.steps[1]!.split('  ')[0]}`).sort()).toStrictEqual([
		'roundtrip.check-then-act apps.ts:11 → apps.ts:12',
		'roundtrip.check-then-act apps.ts:11 → apps.ts:16',
	]);
});

test('round trips: a read the same for every item that runs under an if says when it runs', async () => {
	const [src] = await parse({
		'apps.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			'async function notify(db: any, owner: number, source: string) {',
			"\tif (source === 'slack') {",
			'\t\tconst [app] = await db.select().from(users).where(eq(users.id, owner));',
			'\t\treturn app;',
			'\t}',
			'}',
			'export async function run(items: Array<{ id: number; matched: boolean }>, owner: number) {',
			'\tfor (const item of items) {',
			"\t\tawait db.update(posts).set({ title: 'x' }).where(eq(posts.id, item.id));",
			"\t\tif (item.matched) await notify(db, owner, 'slack');",
			'\t}',
			'}',
		].join('\n'),
	});
	const same = analyze([src!]).find((f) => f.rule === 'roundtrip.loop-invariant')!;
	// the whole call is the same every item: the if around it decides, the one inside moves with it
	expect(same.why).toContain('apps.ts:12 only when item.matched.');
});

test('round trips: an N+1 with a limit of its own per item becomes a lateral join, not = any(keys)', async () => {
	const [src] = await parse({
		'apps.ts': [
			"import { desc, eq } from 'drizzle-orm';",
			"import { posts } from './schema';",
			'export async function latest(authors: number[]) {',
			'\tconst out = [];',
			'\tfor (const a of authors) {',
			'\t\tout.push(await db.select().from(posts).where(eq(posts.authorId, a)).orderBy(desc(posts.id)).limit(5));',
			'\t}',
			'\treturn out;',
			'}',
		].join('\n'),
	});
	const f = analyze([src!]).find((f) => f.rule === 'roundtrip.n-plus-one')!;
	expect(f.do![0]!.code).toContain('innerJoinLateral(each');
	expect(f.do![0]!.code).not.toContain('any(${sql.param(keys)})`)');
});

test('round trips: a read the same for every item is not hoisted when a cache keeps it', async () => {
	const [src] = await parse({
		'apps.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			'const nameCache = new Map<number, unknown>();',
			'async function cachedUser(db: any, id: number) {',
			'\tconst hit = nameCache.get(id);',
			'\tif (hit) return hit;',
			'\tconst [row] = await db.select().from(users).where(eq(users.id, id));',
			'\tnameCache.set(id, row);',
			'\treturn row;',
			'}',
			'async function plainUser(db: any, id: number) {',
			'\treturn db.select().from(users).where(eq(users.id, id));',
			'}',
			'export async function run(ids: number[], owner: number) {',
			'\tfor (const id of ids) {',
			'\t\tawait cachedUser(db, owner);',
			'\t\tawait plainUser(db, owner);',
			"\t\tawait db.update(posts).set({ title: 'x' }).where(eq(posts.id, id));",
			'\t}',
			'}',
		].join('\n'),
	});
	const same = analyze([src!]).find((f) => f.rule === 'roundtrip.loop-invariant')!;
	expect(same.steps.map((s) => s.split('  ')[1])).toStrictEqual(['plainUser(db, owner)']);
});

test('round trips: check-then-act by its shape: a set made to match a list, and a write computed in JS', async () => {
	const [src] = await parse({
		'apps.ts': [
			"import { and, eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			// the author's posts made to match a list of titles: read, insert the missing, delete the rest
			'export async function sync(authorId: number, titles: string[]) {',
			'\tconst current = await db.select().from(posts).where(eq(posts.authorId, authorId));',
			'\tconst have = new Set(current.map((p) => p.title));',
			'\tconst add = titles.filter((t) => !have.has(t));',
			'\tconst drop = current.filter((p) => !titles.includes(p.title!)).map((p) => p.id);',
			'\tif (add.length) await db.insert(posts).values(add.map((title) => ({ authorId, title })));',
			'\tif (drop.length) await db.delete(posts).where(eq(posts.id, drop[0]!));',
			'}',
			// the write's value is computed in JS from the row read: the read stays, its check moves into the where
			'export async function resume(id: number) {',
			'\tconst [user] = await db.select().from(users).where(eq(users.id, id));',
			"\tif (!user || user.name === 'paused') throw new Error('no');",
			'\tconst params = { name: user.name };',
			'\tconst next = `${params.name}-resumed`;',
			'\tawait db.update(users).set({ name: next }).where(eq(users.id, id));',
			'}',
		].join('\n'),
	});
	const fs = analyze([src!]).filter((f) => f.rule === 'roundtrip.check-then-act');
	expect(fs.map((f) => `${f.at} ${f.steps.length} ${f.trips.now} → ${f.trips.possible}`)).toStrictEqual([
		'apps.ts:4 3 3 → 1',
		'apps.ts:12 2 2 → 2',
	]);
	expect(fs[0]!.do![0]!.code).toContain('onConflictDoNothing()');
	expect(fs[0]!.do![0]!.code).toContain('<> all(');
	expect(fs[1]!.why).toContain('(next)');
});

test('round trips: a transaction is a begin and a commit more; its loops stay on its tx; writes ask about failure', async () => {
	const [src] = await parse({
		'apps.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			// two independent writes in a transaction: one db.batch in its place, where today it is begin, 2, commit
			'export async function both(id: number) {',
			'\tawait db.transaction(async (tx) => {',
			"\t\tawait tx.update(users).set({ name: 'x' }).where(eq(users.id, id));",
			"\t\tawait tx.update(posts).set({ title: 'x' }).where(eq(posts.authorId, id));",
			'\t});',
			'}',
			// a loop inside a transaction: one statement on tx, not a db.pipeline outside it
			'export async function revert(ids: number[]) {',
			'\tawait db.transaction(async (tx) => {',
			'\t\tfor (const id of ids) {',
			"\t\t\tawait tx.update(posts).set({ title: 'draft' }).where(eq(posts.id, id));",
			'\t\t}',
			'\t});',
			'}',
			// writes that a helper blocks from the list still ask what a failure should do
			'async function issue(db: any, userId: number) {',
			"\tconst [row] = await db.insert(posts).values({ authorId: userId, title: 'token' }).returning();",
			"\tif (!row) throw new Error('none');",
			'\treturn row;',
			'}',
			'export async function rotate(id: number, userId: number) {',
			"\tawait db.update(users).set({ name: 'revoked' }).where(eq(users.id, id));",
			'\treturn issue(db, userId);',
			'}',
		].join('\n'),
	});
	const fs = analyze([src!]);
	const batch = fs.find((f) => f.rule === 'roundtrip.transaction-as-batch')!;
	expect(`${batch.trips.now} → ${batch.trips.possible}`).toBe('4 → 1');
	const loop = fs.find((f) => f.rule === 'roundtrip.loop-update')!;
	expect(loop.do!.map((d) => d.code)).toStrictEqual([
		'await tx.bulkUpdate(<table>, rows, { by: <table>.<key> });',
	]);
	const rotate = fs.find((f) => f.rule === 'roundtrip.sequential' && f.at === 'apps.ts:22')!;
	expect(rotate.do).toBeUndefined();
	expect(rotate.question!.answers.map((a) => a.answer)).toStrictEqual([
		'the others still run',
		'all or none',
		'stop at the first failure, as now',
	]);
});

test('round trips: an if that returns or throws on some of its ways comes before what follows it', async () => {
	const [src] = await parse({
		'apps.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			// the read after the if runs only when the if didn't return: not the same call as the one inside it
			'export async function resolve(code: string | undefined, id: number) {',
			'\tif (code) {',
			'\t\tconst [user] = await db.select().from(users).where(eq(users.name, code));',
			'\t\tif (user) return user;',
			'\t}',
			'\tconst [post] = await db.select().from(posts).where(eq(posts.id, id));',
			'\treturn post;',
			'}',
			// the write runs only when the check inside the if didn't throw
			'export async function rename(id: number, name: string, demote: boolean) {',
			'\tif (demote) {',
			'\t\tconst [user] = await db.select().from(users).where(eq(users.id, id));',
			"\t\tif (!user) throw new Error('none');",
			'\t}',
			'\tawait db.update(posts).set({ title: name }).where(eq(posts.authorId, id));',
			'}',
		].join('\n'),
	});
	expect(analyze([src!]).filter((f) => f.rule === 'roundtrip.sequential')).toStrictEqual([]);
});

test('round trips: a loop that claims as it goes is sequential; the reads it makes the same for every item run once', async () => {
	const [src] = await parse({
		'match.ts': [
			"import { and, eq, notInArray } from 'drizzle-orm';",
			"import { users, posts } from './schema';",
			// reads posts, which the loop writes: whether an item may see the earlier items' writes is asked
			'const calibration = (db: Db, teamId: number) => db.select().from(posts).where(eq(posts.authorId, teamId));',
			'const settings = (db: Db, teamId: number) => db.select().from(users).where(eq(users.id, teamId));',
			'async function findMatch(db: Db, params: { teamId: number; id: number; exclude: Set<number> }) {',
			'\tconst { teamId, id, exclude } = params;',
			'\tconst [cal, conf] = await Promise.all([calibration(db, teamId), settings(db, teamId)]);',
			'\tconst [row] = await db.select().from(users).where(and(eq(users.id, id), notInArray(users.id, [...exclude])));',
			'\treturn row && { row, cal, conf };',
			'}',
			'export async function matchAll(db: Db, teamId: number, ids: number[]) {',
			'\tconst claimed = new Set<number>();',
			'\tfor (const id of ids) {',
			'\t\tconst match = await findMatch(db, { teamId, id, exclude: claimed });',
			'\t\tif (!match) continue;',
			'\t\tclaimed.add(match.row.id);',
			"\t\tawait db.insert(posts).values({ authorId: teamId, title: 'match' });",
			'\t}',
			'}',
		].join('\n'),
	});
	const fs = analyze([src!]).filter((f) => f.rule.startsWith('roundtrip.loop'));
	expect(fs.map((f) => `${f.rule} ${f.at} ${f.trips.now} → ${f.trips.possible}`).sort()).toStrictEqual([
		'roundtrip.loop-invariant match.ts:13 2 per item → 2',
		'roundtrip.loop-sequential match.ts:13 3 per item → 4',
	]);
	const same = fs.find((f) => f.rule === 'roundtrip.loop-invariant')!;
	expect(same.steps.map((s) => s.replace(/  .*?\(in/, ' (in'))).toStrictEqual([
		'match.ts:7 (in findMatch)  [reads posts, which the loop writes]',
		'match.ts:7 (in findMatch)',
	]);
	expect(same.do![0]!.code).toBe(
		'// before the loop at match.ts:13: the same for every item\nconst settingsRows = await settings(db, teamId);',
	);
	expect(same.question!.answers[0]!.do[0]!.code).toBe(
		'// before the loop at match.ts:13: the same for every item\nconst calibrationRows = await calibration(db, teamId);',
	);
});

test('round trips: a dependent insert becomes one statement with a CTE', async () => {
	const [src] = await parse({
		'signup.ts': [
			"import { users, posts } from './schema';",
			'export async function signUp(name: string, title: string) {',
			// over lines, as most code writes a builder: the CTE's text starts at the insert, not at `db`
			'\tconst [u] = await db',
			'\t\t.insert(users)',
			'\t\t.values({ name })',
			'\t\t.returning({ id: users.id });',
			'\tawait db.insert(posts).values({ authorId: u!.id, title });',
			'}',
		].join('\n'),
	});
	const [f] = analyze([src!]);
	expect(f!.rule).toBe('roundtrip.dependent');
	expect(f!.question!.answers[0]!.do[0]!.code).toBe(
		"const q1 = db.$with('q1').as(db.insert(users).values({ name }).returning({ id: users.id }));\n"
			+ 'const result = await db.with(q1).insert(posts).values({ authorId: sql`(select ${q1.id} from ${q1})`, title });',
	);
});

test('indexes: a condition per branch, from a constant and through an alias', async () => {
	const sources = await parse({
		'q.ts': [
			"import { and, eq, gt, ilike } from 'drizzle-orm';",
			"import { alias } from 'drizzle-orm/pg-core';",
			"import { users, posts } from './schema';",
			'const recent = gt(users.createdAt, new Date(0));',
			"const author = alias(users, 'author');",
			'export const a = (name?: string, exact?: boolean) =>',
			'\tdb.select().from(users).where(name ? (exact ? eq(users.name, name) : ilike(users.name, name)) : undefined);',
			'export const b = () => db.select().from(users).where(recent);',
			'export const c = () => db.select().from(posts).innerJoin(author, eq(author.id, posts.authorId));',
		].join('\n'),
	});
	const { usages } = readQueries(sources, schemaOf());
	const read = usages.map(({ site, usage }) =>
		`${site.line}: ${
			usage.occs.map((o) => `${o.via} eq=${[...o.eq.keys()]} range=${o.range} like=${o.patterns}`).join(' | ')
		}`
	);
	expect(read).toStrictEqual([
		'7: from eq=name range= like=',
		'7: from eq= range= like=name',
		'7: from eq= range= like=',
		'8: from eq= range=created_at like=',
		'9: from eq=author_id range= like= | join eq=id range= like=',
	]);
	const advice = advise(usages, schemaOf().all);
	// advised whatever the table's size, with a note on what it costs while the table is small
	const actions = advice.tables.flatMap((t) => t.do.map((d) => d.drizzle));
	expect(actions).toStrictEqual(["index('users_name_idx').on(t.name)", "index('posts_author_id_idx').on(t.authorId)"]);
	expect(advice.tables[0]!.size).toMatch(/^rows here are ~\d+ bytes .* Add it anyway/);
});

test('queries: inArray over an array column, and sql.raw with a variable', async () => {
	const sources = await parse({
		'q.ts': [
			"import { inArray, sql } from 'drizzle-orm';",
			"import { users } from './schema';",
			"export const a = () => db.select().from(users).where(inArray(users.tags, [['a', 'b']]));",
			'export const b = (col: string) => db.execute(sql`select ${sql.raw(col)} from users`);',
			"export const c = () => sql.raw('now()');",
			// text that can only be a number's digits: nothing to inject
			"export const d = (hours = 24) => sql`now() - interval '${sql.raw(String(hours + 1))} hours'`;",
			'export const e = (n: number) => { const twice = n * 2; return sql.raw(`${twice} rows, ${n.toFixed(0)}`); };',
			// a string plus a number is a string
			'export const f = (s: string) => sql.raw(String(s + 1));',
		].join('\n'),
	});
	const { hints } = readQueries(sources, schemaOf());
	expect(hints.map((h) => `${h.line} ${h.rule}`)).toStrictEqual([
		'4 security.raw-with-variable',
		'8 security.raw-with-variable',
		'3 query.in-array-on-array-column',
	]);
	// without a schema the array column can't be known, sql.raw still is
	expect(readQueries(sources, undefined).hints.map((h) => h.rule)).toStrictEqual([
		'security.raw-with-variable',
		'security.raw-with-variable',
	]);
});

test('queries: count() and sum() of integers returned with no stated mode', async () => {
	const sources = await parse({
		'q.ts': [
			"import { count, countDistinct, gt, sql, sum } from 'drizzle-orm';",
			"import { posts } from './schema';",
			'export const a = () => db.select({ n: count(), d: countDistinct(posts.authorId).as("d") }).from(posts);',
			'export const b = () => db.select({ n: count.num(), s: sum.big(posts.authorId) }).from(posts);',
			'export const c = () => db.select({ id: posts.authorId }).from(posts).having(gt(count(), 1));',
			'export const d = () => db.select({ s: sum(posts.authorId), t: sum(posts.title), x: sum(sql`1`) }).from(posts);',
		].join('\n'),
	});
	const found = (schema?: SchemaTables) => readQueries(sources, schema).hints.map((h) => `${h.line} ${h.found}`).sort();
	expect(found(schemaOf())).toStrictEqual([
		'3 count()',
		'3 countDistinct(posts.authorId)',
		'6 sum(posts.authorId)',
	]);
	// a sum's column type needs the schema; a count's mode doesn't
	expect(found(undefined)).toStrictEqual(['3 count()', '3 countDistinct(posts.authorId)']);
});

test('check scans the folder it is given and keeps status ok', async () => {
	const out = stageOut();
	onTestFinished(() => rmSync(out, { recursive: true, force: true }));
	const app = join(out, 'app');
	mkdirSync(app);
	writeFileSync(join(app, 'a.ts'), "import { getTableColumns } from 'drizzle-orm';\n");
	writeFileSync(
		join(app, 'schema.ts'),
		"import { pgTable, integer } from 'drizzle-orm/pg-core';\nexport const users = pgTable('users', { id: integer() });\n",
	);
	const result = await check({ dialect: 'postgresql', out: join(out, 'drizzle'), code: app });
	expect(result.status).toBe('ok');
	const code = (result as { code: Awaited<ReturnType<typeof scanCode>> }).code;
	expect(code.files).toBe(2);
	expect(code.upgrade.map((f) => `${f.file}:${f.line} ${f.rule}`)).toStrictEqual(['a.ts:1 upgrade.get-table-columns']);
	expect(code.notes).toStrictEqual(['No schema in the config: indexes and array columns were not checked']);

	// the SDK scans only a folder it is given; skipCode turns the scan off
	expect('code' in (await check({ dialect: 'postgresql', out: join(out, 'drizzle') }))).toBe(false);
	expect('code' in (await check({ dialect: 'postgresql', out: join(out, 'drizzle'), code: app, skipCode: true }))).toBe(
		false,
	);
});

test('the scan follows tsconfig paths and the workspace packages the code imports, and reports only its folder', async () => {
	const out = stageOut();
	onTestFinished(() => rmSync(out, { recursive: true, force: true }));
	const files: Record<string, string> = {
		'package.json': JSON.stringify({ name: 'mono', workspaces: ['packages/*', 'apps/*'] }),
		'packages/tsconfig/package.json': JSON.stringify({ name: '@mono/tsconfig' }),
		// `paths` relative to the tsconfig that has them: here, with no baseUrl
		'packages/tsconfig/base.json': '{ "compilerOptions": { "strict": true } }',
		'packages/db/package.json': JSON.stringify({
			name: '@mono/db',
			// the build's output, read from src/ while it isn't built
			exports: { './queries': { types: './dist/queries/index.d.ts', import: './dist/queries/index.js' } },
		}),
		'packages/db/src/queries/index.ts': "export * from './users';\nexport { listPosts as posts } from './posts';\n",
		'packages/db/src/queries/users.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users } from '../schema';",
			'export const getUser = (db: Db, id: number) => db.select().from(users).where(eq(users.id, id));',
		].join('\n'),
		'packages/db/src/queries/posts.ts': [
			"import { posts } from '../schema';",
			'export async function listPosts(db: Db) {',
			'\treturn db.select().from(posts).limit(10);',
			'}',
			// findings of the package's own: not the app's to report, even when the app calls them
			'export async function both(db: Db) {',
			'\tconst a = await db.select().from(posts);',
			'\tconst b = await db.$count(posts);',
			'\treturn { a, b };',
			'}',
			'export async function move(db: Db, id: number) {',
			'\treturn db.transaction(async (tx) => {',
			'\t\tconst [p] = await tx.select().from(posts).limit(1);',
			"\t\tif (!p) throw new Error('none');",
			"\t\tawait tx.update(posts).set({ title: 'x' });",
			'\t\tawait tx.delete(posts);',
			'\t});',
			'}',
			'export const page = (db: Db, cursor: number) => db.select().from(posts).offset(cursor);',
		].join('\n'),
		'packages/db/src/schema.ts': 'export const users = {};\nexport const posts = {};\n',
		'apps/api/tsconfig.json': [
			'{',
			'\t// comments and trailing commas, as tsconfig.json is written',
			'\t"extends": "@mono/tsconfig/base.json",',
			'\t"compilerOptions": { "paths": { "@/*": ["./src/*"], "~/lib": ["./src/lib/index.ts"], }, },',
			'}',
		].join('\n'),
		'apps/api/src/lib/index.ts': "export { total } from '@/lib/count';\n",
		'apps/api/src/lib/count.ts': [
			"import { posts } from '@mono/db/queries';",
			'export async function total(db: Db) {',
			'\treturn (await posts(db)).length;',
			'}',
		].join('\n'),
		'apps/api/src/routes/feed.ts': [
			"import { getUser, move } from '@mono/db/queries';",
			"import * as q from '@mono/db/queries';",
			"import { total } from '~/lib';",
			'export async function feed(db: Db, id: number) {',
			'\tconst user = await getUser(db, id);',
			'\tconst recent = await q.posts(db);',
			'\tconst count = await total(db);',
			'\treturn { user, recent, count };',
			'}',
			'export async function archive(db: Db, id: number) {',
			'\tawait move(db, id);',
			'}',
			// a page at a time, each from the cursor the last one gave: no finding
			'export async function all(db: Db) {',
			'\tlet cursor = 0;',
			'\tdo {',
			'\t\tconst rows = await q.page(db, cursor);',
			'\t\tcursor = rows.length ? cursor + rows.length : 0;',
			'\t} while (cursor);',
			'}',
		].join('\n'),
	};
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(out, name, '..'), { recursive: true });
		writeFileSync(join(out, name), text);
	}
	const report = await scanCode({ root: join(out, 'apps/api'), dialect: 'postgresql' });
	expect(report.files).toBe(3);
	expect(report.roundtrips.map((f) => `${f.rule} ${f.at} ${f.trips.now}→${f.trips.possible}`)).toStrictEqual([
		'roundtrip.sequential src/routes/feed.ts:5 3→1',
	]);
	// total awaits a query and counts its rows: it can't go into the list as a call
	expect(report.roundtrips[0]!.why).toMatch(/src\/routes\/feed\.ts:7 can't go into db\.pipeline as written/);
	expect(report.roundtrips[0]!.do!.at(-1)!.code).toBe(
		[
			'const [p1, p2, p3] = await db.pipeline([',
			'\tgetUser(db, id),',
			'\tq.posts(db),',
			'\t<the query of src/routes/feed.ts:7>,',
			']);',
			"if (p1.status === 'rejected') throw p1.reason;",
			"if (p2.status === 'rejected') throw p2.reason;",
			"if (p3.status === 'rejected') throw p3.reason;",
		].join('\n'),
	);
	expect(report.notes).toContain(
		'4 file(s) outside the folder were read for what the code imports from them; their own findings are not reported: '
			+ 'scan their folder for those',
	);
});

test('check takes --code and --skip-code', async () => {
	const res = await brotest(checkCommand, '--dialect=postgresql --out=test --code=src --skip-code');
	if (res.type !== 'handler') throw new Error(res.type);
	expect(res.options).toStrictEqual({
		dialect: 'postgresql',
		out: 'test',
		ignoreConflicts: undefined,
		output: 'text',
		code: 'src',
		skipCode: true,
	});
});
