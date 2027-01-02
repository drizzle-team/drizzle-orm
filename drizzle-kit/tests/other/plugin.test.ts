import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createPlugin, drizzleOrmOf, updatePrompt } from '../../src/plugin/core';
import { jitiLoader } from '../../src/plugin/load';
import { type Loader, transform } from '../../src/plugin/transform';

const DIR = resolve(import.meta.dirname, 'plugin');
const SRC = resolve(import.meta.dirname, '../../src/plugin');
// the plugin's runtime and evaluator from the sources, as the rewritten and the generated module import them.
// drizzle-orm is the workspace's build, linked from outside node_modules: it loads through jiti on every evaluation
// instead of natively, which makes these tests slower than a build
const alias = {
	'drizzle-kit/plugin/runtime': join(SRC, 'runtime.ts'),
	'drizzle-kit/plugin/evaluate': join(SRC, 'evaluate.ts'),
};

type Call = { sql: string; params: unknown[]; name?: string };
type Harness = {
	original: Record<string, (...a: unknown[]) => Promise<unknown>>;
	prebuilt: Record<string, (...a: unknown[]) => Promise<unknown>>;
	log: Call[];
	stats: { prebuilt: number; fallback: number };
};

let loader: Loader;
let source: string;
let result: Awaited<ReturnType<typeof transform>>;
let harness: Harness;
const out = join(DIR, `__prebuilt_${process.pid}.ts`);

beforeAll(async () => {
	loader = await jitiLoader(DIR, alias);
	source = readFileSync(join(DIR, 'queries.ts'), 'utf8');
	result = await transform(source, join(DIR, 'queries.ts'), loader);
	writeFileSync(out, result.code!);
	// the original and the rewritten module in one load: one drizzle, one db, one log
	const { exports } = await loader.load(
		[
			`import * as original from './queries';`,
			`import * as prebuilt from './${out.slice(DIR.length + 1, -3)}';`,
			`import { log } from './db';`,
			`import { stats } from 'drizzle-kit/plugin/runtime';`,
			`export { original, prebuilt, log, stats };`,
		].join('\n'),
		join(DIR, '__harness.ts'),
	);
	harness = exports as unknown as Harness;
}, 60_000);

afterAll(() => rmSync(out, { force: true }));

test('prebuilds the fixed queries and says why it left the others', () => {
	expect(result.reports.map((r) => [r.line, r.status, r.reason ?? r.sqls!.length])).toStrictEqual([
		[8, 'prebuilt', 1],
		[12, 'prebuilt', 4],
		[21, 'prebuilt', 1],
		[25, 'prebuilt', 1],
		[29, 'prebuilt', 1],
		[33, 'prebuilt', 1],
		[37, 'prebuilt', 1],
		[41, 'prebuilt', 1],
		[45, 'skipped', 'a local value outside a value position: ids'],
		[50, 'skipped', 'a local value outside a value position: col'],
		[57, 'prebuilt', 1],
		[62, 'prebuilt', 2],
		[65, 'prebuilt', 1],
		[67, 'prebuilt', 1],
		[78, 'prebuilt', 1],
		[80, 'prebuilt', 1],
		[86, 'skipped', "a value that can't be read twice, inside an expression: await Promise.resolve(id)"],
		[87, 'prebuilt', 1],
		[96, 'prebuilt', 1],
		[100, 'prebuilt', 1],
		[104, 'prebuilt', 1],
		[108, 'prebuilt', 1],
		[115, 'skipped', 'a sql expression kept in a local or made by a helper: named'],
	]);
	expect(result.reports[1]!.sqls).toStrictEqual([
		'select "id" from "users" where (("users"."name" = $1) and ("users"."age" > $2)) order by "users"."id" asc limit $3',
		'select "id" from "users" where (("users"."name" = $1) and ("users"."age" > $2)) order by "users"."id" desc limit $3',
		'select "id" from "users" where "users"."age" > $1 order by "users"."id" asc limit $2',
		'select "id" from "users" where "users"."age" > $1 order by "users"."id" desc limit $2',
	]);
	// the module's own imports and the schema the queries are made of: a change in either changes the rewrite
	expect(result.dependencies.map((f) => f.slice(DIR.length + 1)).sort()).toStrictEqual(['db.ts', 'schema.ts']);
});

test('keeps every line of the module where it was', () => {
	const lines = source.split('\n');
	const rewritten = result.code!.split('\n');
	expect(rewritten.slice(0, lines.length).filter((l, i) => l === lines[i]).length).toBeGreaterThan(lines.length / 2);
	for (const [i, line] of lines.entries()) {
		// a line outside the rewritten call sites is unchanged
		if (/^(export|import|const|\}|$)/.test(line) && !line.includes('db.')) expect(rewritten[i]).toBe(line);
	}
});

test('the rewrite sends the SQL and params the original code sends', async () => {
	const calls: Array<[string, unknown[]]> = [
		['byId', [7]],
		// eq() binds undefined as a parameter: the same query
		['byId', [undefined]],
		['search', ['ann', 30, 'asc']],
		['search', ['ann', 30, 'desc']],
		['search', [undefined, 30, 'asc']],
		['search', [undefined, 30, 'desc']],
		['adults', []],
		['add', ['ann', 31]],
		['rename', [7, 'bob']],
		['withPosts', [7]],
		['pair', [1, 2]],
		['anyOf', [[1, 2, 3]]],
		['many', [[1, 2, 3]]],
		['sorted', [true]],
		// a value that reading again could change: read once, before the statement
		['byRawId', ['7']],
		// and one that is read only where the condition it sits in holds
		['named', ['  ann ']],
		['named', [undefined]],
		['older', [30]],
		['all', []],
		// a sql`` field with an alias: its substitution is a value
		['aliased', [3]],
		// drizzle expressions in a substitution, with values of their own: part of the query
		['nested', [30, 'ann']],
		// and in a set() field and on eq()'s right side
		['bump', [7, 2]],
	];
	const before = { ...harness.stats };
	for (const [fn, args] of calls) {
		harness.log.length = 0;
		await harness.original[fn]!(...args);
		const [expected] = harness.log.splice(0);
		await harness.prebuilt[fn]!(...args);
		const [actual] = harness.log.splice(0);
		expect({ fn, sql: actual!.sql, params: actual!.params }).toStrictEqual({
			fn,
			sql: expected!.sql,
			params: expected!.params,
		});
		// a prebuilt query runs as a named statement, parsed once per connection (a prepared one under its own name)
		if (fn === 'all') expect(actual!.name).toBe('everyone');
		else if (fn !== 'many' && fn !== 'sorted') expect(actual!.name).toMatch(/^pb_[0-9a-f]{16}$/);
	}
	expect(harness.stats.prebuilt - before.prebuilt).toBe(19);
	expect(harness.stats.fallback - before.fallback).toBe(0);
	// each call read parse(raw) once, as the code as written does
	expect([harness.original['parsed'], harness.prebuilt['parsed']]).toStrictEqual([1, 1]);
});

test('the queries of a Promise.all list run as written: the same statements, in the same order', async () => {
	const runs: Array<[string, unknown[]]> = [['both', [7, '8']], ['settled', [7]]];
	for (const [fn, args] of runs) {
		const sent = [];
		for (const m of [harness.original, harness.prebuilt]) {
			harness.log.length = 0;
			(m['order'] as unknown as string[]).length = 0;
			const result = await m[fn]!(...args);
			sent.push({
				result,
				order: [...(m['order'] as unknown as string[])],
				log: harness.log.map((l) => [l.sql, l.params]),
			});
		}
		expect(sent[1]).toStrictEqual(sent[0]);
	}
	// the value read once is read in its element's place: after the element before it, not before the whole statement
	harness.log.length = 0;
	(harness.prebuilt['order'] as unknown as string[]).length = 0;
	await harness.prebuilt['both']!(7, '8');
	expect(harness.prebuilt['order']).toStrictEqual(['between', 'second']);
	expect(harness.log.map((l) => l.name)).toStrictEqual([expect.stringMatching(/^pb_/), expect.stringMatching(/^pb_/)]);
	// an element that throws while the list is made: Promise.all never runs, and no query is sent, prebuilt or not
	for (const m of [harness.original, harness.prebuilt]) {
		harness.log.length = 0;
		await expect(m['thrown']!(7)).rejects.toThrow('boom');
		expect(harness.log).toStrictEqual([]);
	}
});

test('a value drizzle would reject runs the query as written, which fails as it always did', async () => {
	const before = harness.stats.fallback;
	const fail = (m: Record<string, (...a: unknown[]) => Promise<unknown>>) =>
		m['rename']!(7, undefined).catch((e: Error) => e) as Promise<Error & { drizzlePrebuilt?: unknown }>;
	const [original, prebuilt] = [await fail(harness.original), await fail(harness.prebuilt)];
	expect(harness.stats.fallback - before).toBe(1);
	expect(prebuilt.message).toBe('No values to set');
	expect(prebuilt.message).toBe(original.message);
	expect(prebuilt.drizzlePrebuilt).toBeUndefined();
	// thrown from the function it was written in: the same frames, drizzle's and then the caller's, none in between
	const frames = (e: Error) => {
		const names = e.stack!.split('\n').slice(1).map((l) => l.trim().split(' ')[1]);
		return names.slice(0, names.findIndex((n) => n?.endsWith('rename')) + 1);
	};
	expect(frames(prebuilt)).toStrictEqual(['mapUpdateSet', 'PgUpdateBuilder.set', 'Object.rename']);
	expect(frames(prebuilt)).toStrictEqual(frames(original));
});

test('the source map takes the copied code back to where it was written', () => {
	const map = new SourceMap(result.map as never);
	const code = result.code!;
	// [line, column] of `needle`, 0-based, searched from `from`
	const pos = (text: string, needle: string, from = 0): [number, number] => {
		const i = text.indexOf(needle, from);
		expect(i).toBeGreaterThanOrEqual(0);
		return [text.slice(0, i).split('\n').length - 1, i - text.lastIndexOf('\n', i - 1) - 1];
	};
	const original = (at: [number, number]) => {
		const e = map.findEntry(at[0], at[1]) as { originalLine: number; originalColumn: number };
		return [e.originalLine, e.originalColumn];
	};
	const search = code.indexOf('export async function search');
	// a value the prebuilt call reads: where it was written, on the chain's fourth line
	expect(original(pos(code, 'minAge', code.indexOf('__drizzle_run(', search)))).toStrictEqual(pos(source, 'minAge)'));
	// a test that picks the version
	expect(original(pos(code, "dir === 'asc'", search))).toStrictEqual(pos(source, "dir === 'asc'"));
	// the prebuilt call: the chain's start
	expect(original(pos(code, '__drizzle_run(', search))).toStrictEqual(pos(source, 'db\n\t\t.select({ id'));
	// the chain as written, after the prebuilt calls: where it was written
	const written = code.indexOf(') || db', search);
	expect(original(pos(code, '.orderBy(', written))).toStrictEqual(pos(source, '.orderBy('));
	expect(map.payload.sourcesContent).toStrictEqual([source]);
});

test('an error through a prebuilt query says which query it was', async () => {
	const e = await harness.prebuilt['rename']!(7, 'reject me').catch((e: Error) => e) as Error & {
		drizzlePrebuilt?: { statement: string };
	};
	const site = 'tests/other/plugin/queries.ts:29:8';
	expect(e.drizzlePrebuilt).toStrictEqual({ site, ran: 'prebuilt', statement: expect.stringMatching(/^pb_/) });
	expect(e.stack!.split('\n').at(-1)).toBe(
		`    [drizzle] the query at ${site} ran prebuilt by the drizzle bundler plugin: its SQL, params and row mapping were made at build time (statement ${
			e.drizzlePrebuilt!.statement
		})`,
	);
});

test('a module whose imports the build cannot load is left as written', async () => {
	const file = join(DIR, 'unloadable.ts');
	const r = await transform(readFileSync(file, 'utf8'), file, loader);
	expect(r.code).toBeUndefined();
	expect(r.reports).toHaveLength(1);
	expect(r.reports[0]).toMatchObject({ line: 8, status: 'skipped' });
	expect(r.reports[0]!.reason).toMatch(/^loading the module's imports/);
}, 60_000);

test('an import that fails to load leaves only the queries that read it', async () => {
	const file = join(DIR, 'partly-loadable.ts');
	const r = await transform(readFileSync(file, 'utf8'), file, loader);
	expect(r.reports.map((x) => [x.line, x.status])).toStrictEqual([[10, 'skipped'], [14, 'prebuilt']]);
	expect(r.reports[0]!.reason).toMatch(/^loading the module's imports: .*virtual:tables/);
	expect(r.reports[1]!.sqls).toStrictEqual([
		expect.stringMatching(/^select .* from "posts" where "posts"."id" = \$1$/),
	]);
	expect(r.code).toContain('__drizzle_run(db');
}, 60_000);

test('a drizzle-orm without prebuilt queries leaves its modules as written and says to update, once', async () => {
	expect(drizzleOrmOf(join(DIR, 'queries.ts'))).toMatchObject({ prebuilt: true });

	const app = realpathSync(mkdtempSync(join(tmpdir(), 'drizzle-old-orm-')));
	try {
		const orm = join(app, 'node_modules', 'drizzle-orm');
		mkdirSync(orm, { recursive: true });
		writeFileSync(
			join(orm, 'package.json'),
			JSON.stringify({ name: 'drizzle-orm', version: '0.45.1', main: 'index.js' }),
		);
		writeFileSync(join(orm, 'index.js'), '');
		const lines: string[] = [];
		const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
		try {
			const plugin = createPlugin({}, app);
			const code = `import { db } from './db';\nexport const all = async () => await db.select().from(users);\n`;
			expect(await plugin.transform(code, join(app, 'a.ts'))).toBeUndefined();
			expect(await plugin.transform(code, join(app, 'b.ts'))).toBeUndefined();
			plugin.done();
		} finally {
			spy.mockRestore();
		}
		expect(lines).toStrictEqual([`[drizzle] ${updatePrompt({ dir: orm, version: '0.45.1', prebuilt: false })}`]);
		expect(lines[0]).toMatch(
			/^\[drizzle\] drizzle-orm 0\.45\.1 \(.+\) can't run prebuilt queries.*npm i drizzle-orm@rc/,
		);
	} finally {
		rmSync(app, { recursive: true, force: true });
	}
});

test('a module without queries is not parsed or loaded', async () => {
	const r = await transform('export const x = [1, 2].map((n) => n + 1);', join(DIR, 'none.ts'), loader);
	expect(r).toStrictEqual({ reports: [], dependencies: [] });
});
