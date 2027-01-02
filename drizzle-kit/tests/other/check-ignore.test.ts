import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { beforeEach, expect, test } from 'vitest';
import { codeText, scanCode } from '../../src/scan';

// `// drizzle-ignore <kind>#<hash> -- <why>` leaves a round-trip finding until its code changes. The scan runs on real
// files, changed between runs the way an app's code is.

const dir = resolve('tests/tmp/scan-ignore');
beforeEach(() => {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
});

const helper = [
	"import { eq } from 'drizzle-orm';",
	"import { users } from './schema';",
	'export async function userOf(db: Db, id: number) {',
	'\treturn await db.select().from(users).where(eq(users.id, id));',
	'}',
].join('\n');
const route = (lines: { before?: string[]; write?: string } = {}) =>
	[
		"import { posts } from './schema';",
		"import { userOf } from './helpers';",
		'export async function a(id: number) {',
		...(lines.before ?? []),
		'\tconst user = await userOf(db, id);',
		`\t${lines.write ?? 'await db.insert(posts).values({ authorId: id });'}`,
		'\treturn user;',
		'}',
	].join('\n');

const scan = async (files: Record<string, string>) => {
	for (const [name, text] of Object.entries({ 'helpers.ts': helper, ...files })) writeFileSync(join(dir, name), text);
	return scanCode({ root: dir, dialect: 'postgresql' });
};

test('the hash stays when the code moves or is reformatted, and changes with a query', async () => {
	const [first] = (await scan({ 'a.ts': route() })).roundtrips;
	expect(first).toMatchObject({ rule: 'roundtrip.sequential', at: 'a.ts:4' });
	expect(first!.hash).toMatch(/^[0-9a-f]{6}$/);
	const moved = await scan({ 'a.ts': route({ before: ['\t// a comment', '\tconst x = 1;'] }) });
	expect(moved.roundtrips[0]).toMatchObject({ at: 'a.ts:6', hash: first!.hash });
	const reformatted = await scan({
		'a.ts': route({ write: 'await db\n\t\t.insert(posts)\n\t\t.values({ authorId: id })  ;' }),
	});
	expect(reformatted.roundtrips[0]!.hash).toBe(first!.hash);
	const changed = await scan({
		'a.ts': route({ write: 'await db.insert(posts).values({ authorId: id, title: "x" });' }),
	});
	expect(changed.roundtrips[0]!.hash).not.toBe(first!.hash);
});

test('a comment with the hash leaves the finding; once the code changes it is back, and the comment is flagged', async () => {
	const { hash } = (await scan({ 'a.ts': route() })).roundtrips[0]!;
	const comment = `\t// drizzle-ignore sequential#${hash} -- the insert must follow the read`;
	const left = await scan({ 'a.ts': route({ before: [comment] }) });
	expect(left.roundtrips).toStrictEqual([]);
	expect(left.ignored).toStrictEqual([
		{ at: 'a.ts:5', rule: 'roundtrip.sequential', hash, reason: 'the insert must follow the read' },
	]);
	expect(codeText(left)).toMatch(/1 more left by a drizzle-ignore comment/);

	const back = await scan({
		'a.ts': route({ before: [comment], write: 'await db.insert(posts).values({ authorId: id, title: "x" });' }),
	});
	expect(back.roundtrips).toHaveLength(1);
	expect(back.roundtrips[0]!.ignoredAs).toBe(hash);
	const now = back.roundtrips[0]!.hash!;
	expect(back.ignoreProblems).toStrictEqual([{ at: 'a.ts:4', text: comment.trim(), problem: 'changed', hash: now }]);
	const text = codeText(back);
	expect(text).toMatch(new RegExp(`left as #${hash}, and the code changed since: look again`));
	expect(text).toMatch(new RegExp(`if it stays, make it #${now}`));
});

test("a comment at the end of the finding's line works too", async () => {
	const { hash } = (await scan({ 'a.ts': route() })).roundtrips[0]!;
	const trailing = route().replace(
		'const user = await userOf(db, id);',
		`const user = await userOf(db, id); /* drizzle-ignore sequential#${hash} -- reads first */`,
	);
	const left = await scan({ 'a.ts': trailing });
	expect(left.roundtrips).toStrictEqual([]);
	expect(left.ignored![0]!.reason).toBe('reads first');
});

test('comments that no longer hold: no finding there, no hash, no reason', async () => {
	const { hash } = (await scan({ 'a.ts': route() })).roundtrips[0]!;
	const r = await scan({
		'a.ts': route({ before: [`\t// drizzle-ignore sequential -- no hash`] }),
		'b.ts': [`// drizzle-ignore loop#${hash} -- nothing here`, 'export const b = 1;'].join('\n'),
		'c.ts': route({ before: [`\t// drizzle-ignore sequential#${hash}`] }),
	});
	// the comments without a hash or a reason leave nothing
	expect(r.roundtrips.map((f) => f.at).sort()).toStrictEqual(['a.ts:5', 'c.ts:5']);
	expect(r.ignoreProblems!.map((p) => `${p.at} ${p.problem}${p.hash ? ` #${p.hash}` : ''}`).sort()).toStrictEqual([
		`a.ts:4 no-hash #${hash}`,
		'b.ts:1 unused',
		`c.ts:4 no-reason #${hash}`,
	]);
	expect(codeText(r)).toMatch(/drizzle-ignore comments to fix:/);
});
