// The same queries prepared once vs built on every call (as most app code writes them): client CPU per query.
// The gap between the two rows of a pair is what drizzle spends building the query each time.
//   bun --preload ./preload.ts inline.ts [--ms=…] [--label=…]
import { eq, sql } from 'drizzle-orm';
import { db } from './db.ts';
import { used } from './register-shim.ts';
import { posts, users } from './schema.ts';

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const LABEL = arg('label', 'jit');
const MS = Number(arg('ms', '1500'));

const byIdP = db.select().from(users).where(eq(users.id, sql.placeholder('id'))).prepare('in_by_id');
const pageP = db.select().from(users).orderBy(users.id).limit(sql.placeholder('n')).prepare('in_page');
const joinP = db.select().from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id)
	.limit(sql.placeholder('n')).prepare('in_join');

const cases: Array<[string, (i: number) => Promise<unknown[]>]> = [
	['by id, prepared', (i) => byIdP.execute({ id: i })],
	['by id, built per call', (i) => db.select().from(users).where(eq(users.id, i))],
	['users ×10, prepared', () => pageP.execute({ n: 10 })],
	['users ×10, built per call', () => db.select().from(users).orderBy(users.id).limit(10)],
	['posts⋈users ×10, prepared', () => joinP.execute({ n: 10 })],
	[
		'posts⋈users ×10, built per call',
		() => db.select().from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id).limit(10),
	],
];

for (const [name, run] of cases) {
	for (let i = 0; i < 300; i++) await run(1 + (i % 500)); // warm
	let best = Infinity;
	for (let r = 0; r < 3; r++) {
		let n = 0;
		const cpu0 = process.cpuUsage();
		const end = performance.now() + MS / 3;
		while (performance.now() < end) await run(1 + (n++ % 500));
		const cpu = process.cpuUsage(cpu0);
		best = Math.min(best, (cpu.user + cpu.system) / n);
	}
	console.log(JSON.stringify({ label: LABEL, query: name, cpu_us: +best.toFixed(2), precompiled: used.count }));
}
process.exit(0);
