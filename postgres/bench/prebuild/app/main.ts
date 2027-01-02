// --check: runs every handler once and prints the results, to diff a plain build against a prebuilt one.
// --bench: client CPU per call for the handlers that run often. --label=…, --ms=…
import { users } from '../../precompile/schema.ts';
import { stats } from '../runtime.ts';
import * as h from './handlers.ts';
import * as l from './limits.ts';

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const LABEL = arg('label', 'plain');

if (process.argv.includes('--check')) {
	const cases: Array<[string, () => Promise<unknown>]> = [
		['userById(7)', () => h.userById(7)],
		['activeOlderThan(30, 5)', () => h.activeOlderThan(30, 5)],
		['postsWithAuthors(12)', () => h.postsWithAuthors(12)],
		['firstPage()', () => h.firstPage()],
		['renamePost(3)', () => h.renamePost(3, 'renamed 3')],
		['addAndRemovePost(1)', () => h.addAndRemovePost(1, 'temporary')],
		['countOlder(40)', () => h.countOlder(40)],
		['byIdInTx(9)', () => h.byIdInTx(9)],
		['search("…")', () => h.search('nobody')],
		['search()', () => h.search()],
		['compareTo(5)', () => h.compareTo(5)],
		['compareTo(users.id)', () => h.compareTo(users.id)],
		['pageP(3)', () => h.pageP.execute({ n: 3 })],
		['optionalFilter("user 7")', () => l.optionalFilter('user 7')],
		['optionalFilter("")', () => l.optionalFilter('')],
		['optionalFilter()', () => l.optionalFilter()],
		['optionalFilters(name)', () => l.optionalFilters({ name: 'user 1%' })],
		['optionalFilters(minAge)', () => l.optionalFilters({ minAge: 60 })],
		['optionalFilters(both)', () => l.optionalFilters({ name: 'user 1%', minAge: 60 })],
		['optionalFilters(minAge 0)', () => l.optionalFilters({ minAge: 0 })],
		['optionalFilters({})', () => l.optionalFilters({})],
		['nestedFilter(exact)', () => l.nestedFilter('user 12', true)],
		['nestedFilter(pattern)', () => l.nestedFilter('user 12%', false)],
		['nestedFilter()', () => l.nestedFilter(undefined, true)],
		['sorted(asc)', () => l.sorted('asc')],
		['sorted(desc)', () => l.sorted('desc')],
		['withExtra()', () => l.withExtra()],
		['byTwoIds(4, 2)', () => l.byTwoIds(4, 2)],
		['byIdsAny([9, 3, 5])', () => l.byIdsAny([9, 3, 5])],
		['byIdsAny([])', () => l.byIdsAny([])],
		['firstUser(11) .then', () => l.firstUser(11)],
		['lockUser(12) .for', () => l.lockUser(12)],
		// the seeded title: the check leaves the data as it found it, so runs of different builds compare
		['upsertPost(5)', () => l.upsertPost(5, 'post number 5')],
		['raw(70) db.execute', () => l.raw(70).then((r) => (r as { rows: unknown }).rows)],
		['countActive() $count', () => l.countActive()],
		['userWithPosts(3)', () => l.userWithPosts(3)],
		['userWithPosts(999999)', () => l.userWithPosts(999999)],
		// an object where `{ id }` expects a value is a filter, another query: it must take the fallback
		['userWithPosts({ gt: 5 })', () => l.userWithPosts({ gt: 5 } as never)],
		['viewedAuthors(50, 40)', () => l.viewedAuthors(50, 40)],
		['activeAuthors() consts', () => l.activeAuthors()],
		['place(1) custom type', () => l.place(1)],
		['place(2) custom type', () => l.place(2)],
		['since() Date', () => l.since().then((r) => r.length)],
	];
	const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `${x}n` : x)) ?? 'undefined';
	for (const [name, run] of cases) {
		const result = await run();
		const rows = Array.isArray(result) ? result : [result];
		if (process.argv.includes('--full')) {
			console.log(`${name}\n${rows.map(json).join('\n')}`);
			continue;
		}
		console.log(`${name.padEnd(24)} ${Bun.hash(json(rows)).toString(36).padStart(13)}  ${json(rows).slice(0, 70)}`);
	}
	console.log(`runs: ${stats.prebuilt} prebuilt, ${stats.fallback} fell back`);
}

if (process.argv.includes('--bench')) {
	const MS = Number(arg('ms', '1500'));
	const cases: Array<[string, (i: number) => Promise<unknown>]> = [
		['userById', (i) => h.userById(1 + (i % 500))],
		['userById, hand-prepared', (i) => h.userByIdP.execute({ id: 1 + (i % 500) })],
		['activeOlderThan ×5', (i) => h.activeOlderThan(20 + (i % 40), 5)],
		['postsWithAuthors ×10', () => h.postsWithAuthors(10)],
		['countOlder', (i) => h.countOlder(i % 80)],
		['renamePost', (i) => h.renamePost(3, `renamed ${i % 2}`)],
		// cycles through the 3 filtered versions (the unfiltered one returns every row); each returns at most 1 row
		[
			'optionalFilters, 3 versions',
			(i) =>
				l.optionalFilters({
					name: i % 3 !== 1 ? `user ${1 + (i % 500)}` : undefined,
					minAge: i % 3 !== 0 ? 2000 : undefined,
				}),
		],
		['sorted, 2 versions ×10', (i) => l.sorted(i & 1 ? 'asc' : 'desc')],
		['byTwoIds, inArray literal', (i) => l.byTwoIds(1 + (i % 500), 2 + (i % 400))],
		['byIdsAny ×3, = any', (i) => l.byIdsAny([1 + (i % 500), 2 + (i % 400), 3 + (i % 300)])],
		['firstUser, .then', (i) => l.firstUser(1 + (i % 500))],
		['raw, db.execute', (i) => l.raw(2000 + i)],
		['countActive, $count (late)', () => l.countActive()],
		['userWithPosts, findFirst (late)', (i) => l.userWithPosts(1 + (i % 500))],
		['viewedAuthors, findMany ×3', (i) => l.viewedAuthors(50 + (i % 10), 40)],
		['place, custom type (late)', (i) => l.place(1 + (i & 1))],
	];
	for (const [name, run] of cases) {
		for (let i = 0; i < 300; i++) await run(i);
		let best = Infinity;
		for (let r = 0; r < 3; r++) {
			let n = 0;
			const cpu0 = process.cpuUsage();
			const end = performance.now() + MS / 3;
			while (performance.now() < end) await run(n++);
			const cpu = process.cpuUsage(cpu0);
			best = Math.min(best, (cpu.user + cpu.system) / n);
		}
		console.log(JSON.stringify({ label: LABEL, query: name, cpu_us: +best.toFixed(2) }));
	}
	await h.renamePost(3, 'renamed 3');
}
process.exit(0);
