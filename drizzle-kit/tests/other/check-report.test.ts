import { join, resolve } from 'path';
import { expect, test } from 'vitest';
import { codeJson, type CodeReport, codeText } from '../../src/scan';
import { loadParser, parseSource, type Source } from '../../src/scan/ast';
import { byTemplate, parseLimit, ranked, tripsAt } from '../../src/scan/report';
import { analyze, type Finding } from '../../src/scan/roundtrips';
import { upgradeFindings } from '../../src/scan/upgrade';

// The code scan's text report: a finding a line or three, and what findings share (a kind's fix, a question, a helper
// that blocks them, an upgrade step's instruction) said once.

const root = resolve('tests/tmp/scan-report');
const parse = async (files: Record<string, string>): Promise<Source[]> => {
	const p = (await loadParser())!;
	return Object.entries(files).map(([name, text]) => parseSource(p, join(root, name), root, text)!);
};
const report = (r: Partial<CodeReport>): CodeReport => ({
	root,
	files: 1,
	upgrade: [],
	roundtrips: [],
	queries: [],
	notes: [],
	...r,
});

// two routes that each await the same helper next to a write of their own: the helper blocks both
const routes = () =>
	parse({
		'helpers.ts': [
			"import { eq } from 'drizzle-orm';",
			"import { users } from './schema';",
			'export async function userOf(db: Db, id: number) {',
			'\treturn await db.select().from(users).where(eq(users.id, id));',
			'}',
		].join('\n'),
		'a.ts': [
			"import { posts } from './schema';",
			"import { userOf } from './helpers';",
			'export async function a(id: number) {',
			'\tconst user = await userOf(db, id);',
			'\tawait db.insert(posts).values({ authorId: id });',
			'\treturn user;',
			'}',
		].join('\n'),
		'b.ts': [
			"import { audit } from './schema';",
			"import { userOf } from './helpers';",
			'export async function b(id: number) {',
			'\tconst user = await userOf(db, id);',
			'\tawait db.insert(audit).values({ userId: id });',
			'\treturn user;',
			'}',
		].join('\n'),
	});

test('round trips: a line or two a finding; the helper, the question and the kind said once', async () => {
	const fs = analyze(await routes());
	expect(fs.map((f) => `${f.rule} ${f.at}`)).toStrictEqual([
		'roundtrip.sequential a.ts:4',
		'roundtrip.sequential b.ts:4',
	]);
	const text = codeText(report({ roundtrips: fs }));
	const lines = text.split('\n');
	expect(lines.filter((l) => l.startsWith('  a.ts:4') || l.startsWith('  b.ts:4'))).toStrictEqual([
		'  a.ts:4  sequential  2 → 1',
		'  b.ts:4  sequential  2 → 1',
	]);
	// both name the helper by its id, and the question by its label
	expect(lines.filter((l) => l.includes('helpers H1 · ? failure'))).toHaveLength(2);
	expect(lines.filter((l) => /^ {4}H\d/.test(l))).toStrictEqual(['    H1  helpers.ts:3  userOf  2 finding(s)']);
	expect(text.match(/What should happen when one fails\?/g)).toHaveLength(1);
	expect(text.match(/^ {4}sequential: /gm)).toHaveLength(1);
	// no code in the overview: that is --explain's
	expect(text).not.toMatch(/db\.pipeline\(\[\n/);
});

test('round trips: --limit shows the ones that save the most, and says how many it left out', async () => {
	const fs = analyze(await routes());
	const text = codeText(report({ roundtrips: fs }), { limit: 1 });
	expect(text).toMatch(/The 1 that save the most; --limit=all lists all 2/);
	expect(text).toMatch(/… 1 more: --limit=all/);
	expect(codeText(report({ roundtrips: fs }), { limit: Infinity })).not.toMatch(/more: --limit=all/);
	const json = codeJson(report({ roundtrips: fs }), 1);
	expect(json.roundtrips).toHaveLength(1);
	expect(json.roundtripsTotal).toBe(2);
	expect(Object.keys(json.kinds!)).toStrictEqual(['roundtrip.sequential']);
	expect(codeJson(report({ roundtrips: fs }), Infinity).roundtripsTotal).toBeUndefined();
});

test('round trips: --explain gives a place whole, and a helper the findings it blocks', async () => {
	const fs = analyze(await routes());
	const one = codeText(report({ roundtrips: fs }), { explain: 'a.ts:4' });
	expect(one).toMatch(/^Round trips at a\.ts:4: 1$/m);
	expect(one).toMatch(/\[roundtrip\.sequential\]/);
	expect(one).toMatch(/db\.pipeline\(\[/);
	expect(codeText(report({ roundtrips: fs }), { explain: 'helpers.ts:3' })).toMatch(
		/^Round trips at helpers\.ts:3: 2$/m,
	);
	expect(codeText(report({ roundtrips: fs }), { explain: 'nowhere.ts:1' })).toBe('Nothing found at nowhere.ts:1.');
});

test('ranking: the wrong driver and queries that never run first, then by round trips saved at 10 items', () => {
	const f = (rule: string, now: string, possible: string, at = 'x.ts:1'): Finding => ({
		rule,
		at,
		steps: [],
		trips: { now, possible },
		why: '',
	});
	expect(tripsAt('4 + 1 per item')).toBe(14);
	expect(tripsAt('3 per chunk')).toBe(30);
	expect(tripsAt('—')).toBe(0);
	const order = ranked([
		f('roundtrip.sequential', '3', '2', 'a.ts:1'),
		f('roundtrip.loop', '1 per item', '1', 'b.ts:1'),
		f('roundtrip.never-runs', '0', '0', 'c.ts:1'),
		f('roundtrip.driver', '—', '—', 'd.ts:1'),
	]).map((x) => x.at);
	expect(order).toStrictEqual(['d.ts:1', 'c.ts:1', 'b.ts:1', 'a.ts:1']);
	expect(parseLimit(undefined)).toBe(50);
	expect(parseLimit('all')).toBe(Infinity);
	expect(() => parseLimit('0')).toThrow(/positive whole number or all/);
});

test('upgrade: steps that differ only in a table name are one instruction, then their places', async () => {
	const sources = await parse({
		'schema.ts': [
			"import { relations } from 'drizzle-orm';",
			"import { pgTable, serial, integer } from 'drizzle-orm/pg-core';",
			'export const users = pgTable("users", { id: serial().primaryKey() });',
			'export const posts = pgTable("posts", { id: serial().primaryKey(), authorId: integer() });',
			'export const usersRelations = relations(users, ({ many }) => ({ posts: many(posts) }));',
			'export const postsRelations = relations(posts, ({ one }) => ({ author: one(users, { fields: [posts.authorId], references: [users.id] }) }));',
		].join('\n'),
	});
	const upgrade = upgradeFindings(sources, 'postgresql', root).filter((f) => f.rule === 'upgrade.relations');
	expect(upgrade.length).toBe(3); // the import, and each relations() call
	const text = codeText(report({ upgrade, upgradeNotes: [] }));
	expect(text).toMatch(/change\(s\) to make/);
	expect(text.match(/write: move into defineRelations\(schema, \(r\) => \(\{ <…>: \{ … \} \}\)\)/g)).toHaveLength(1);
	expect(text).toMatch(/\[upgrade\.relations\] {2}2 place\(s\)/);
});

test('byTemplate: a shared text with one differing word; unrelated texts stay apart', () => {
	const [g, other] = byTemplate(
		['move users into it, as before', 'move posts into it, as before', 'something else entirely'],
		(s) => s,
	);
	expect(g).toMatchObject({ prefix: 'move ', suffix: ' into it, as before' });
	expect(g!.items).toHaveLength(2);
	expect(other!.items).toStrictEqual(['something else entirely']);
});
