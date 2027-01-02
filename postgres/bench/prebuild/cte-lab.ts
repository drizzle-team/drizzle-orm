// A parent insert whose returned ids feed a child insert, three ways:
//   tx      an interactive transaction: insert parents returning ids, then insert children
//   values  one statement: with u as (insert … returning id) insert … values ((select id from u), …)
//   select  one statement: with u as (insert … returning id) insert … select id, … from u
// Scenarios: the parent insert returns one row, no row (on conflict do nothing), many rows, or the child fails
// a check. Each cell reports what was written and what the app got back; then each form is timed on the socket
// directly and through a proxy adding --delay ms each way.
//   bun --preload ../precompile/preload.ts cte-lab.ts [--delay=1] [--iters=300]
import { sql } from 'drizzle-orm';
import { check, integer, pgTable, serial, text } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres';

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const DELAY = Number(arg('delay', '1'));
const ITERS = Number(arg('iters', '300'));
const SOCK = '/tmp/postgres_sock/.s.PGSQL.54329';

const users = pgTable('cte_lab_users', {
	id: serial().primaryKey(),
	email: text().notNull().unique(),
});
const posts = pgTable('cte_lab_posts', {
	id: serial().primaryKey(),
	authorId: integer('author_id').notNull().references(() => users.id),
	title: text().notNull(),
	views: integer().notNull(),
}, (t) => [check('cte_lab_views', sql`${t.views} >= 0`)]);

// ---- a proxy with a delay each way, counting client writes (same as fanout-lab.ts)
let writes = 0;
type Side = { up?: { write(b: Uint8Array): number; end(): void }; pending: Uint8Array[] };
const later = (f: () => void) => (DELAY ? setTimeout(f, DELAY) : queueMicrotask(f));
const proxy = Bun.listen<Side>({
	hostname: '127.0.0.1',
	port: 0,
	socket: {
		open(s) {
			s.data = { pending: [] };
			void Bun.connect({
				unix: SOCK,
				socket: {
					data: (_u, b) => {
						const copy = new Uint8Array(b);
						later(() => s.write(copy));
					},
					close: () => s.end(),
				},
			}).then((u) => {
				s.data.up = u;
				for (const b of s.data.pending) u.write(b);
				s.data.pending = [];
			});
		},
		data(s, b) {
			writes++;
			const copy = new Uint8Array(b);
			later(() => (s.data.up ? s.data.up.write(copy) : s.data.pending.push(copy)));
		},
		close(s) {
			s.data.up?.end();
		},
	},
});

const base = { user: 'postgres', database: 'testdb', password: '', max: 1 };
const direct = drizzle({ connection: { path: SOCK, ...base } });
const delayed = drizzle({ connection: { host: '127.0.0.1', port: proxy.port, ...base } });
type Db = typeof direct;

// ---- the three forms. `emails` are the parents to insert; each parent gets one post.
type Input = { emails: string[]; title: string; views: number };

const forms = {
	tx: (db: Db, { emails, title, views }: Input) =>
		db.transaction(async (tx) => {
			const us = await tx.insert(users).values(emails.map((email) => ({ email })))
				.onConflictDoNothing().returning({ id: users.id });
			return await tx.insert(posts).values(us.map((u) => ({ authorId: u.id, title, views })))
				.returning({ id: posts.id });
		}),

	values: (db: Db, { emails, title, views }: Input) => {
		const u = db.$with('u').as(
			db.insert(users).values(emails.map((email) => ({ email })))
				.onConflictDoNothing().returning({ id: users.id }),
		);
		return db.with(u).insert(posts)
			.values({ authorId: sql`(select ${u.id} from ${u})`, title, views })
			.returning({ id: posts.id });
	},

	select: (db: Db, { emails, title, views }: Input) => {
		const u = db.$with('u').as(
			db.insert(users).values(emails.map((email) => ({ email })))
				.onConflictDoNothing().returning({ id: users.id }),
		);
		return db.with(u).insert(posts)
			.select((qb) => qb.select({ authorId: u.id, title: sql`${title}`, views: sql`${views}::int` }).from(u))
			.returning({ id: posts.id });
	},
} as const;
type Form = keyof typeof forms;

// ---- scenarios
let n = 0;
const fresh = (k: number) => Array.from({ length: k }, () => `u${++n}@lab`);
const scenarios: Record<string, { seed?: string[]; input: () => Input }> = {
	'one parent': { input: () => ({ emails: fresh(1), title: 't', views: 0 }) },
	'no parent (conflict)': { seed: ['taken@lab'], input: () => ({ emails: ['taken@lab'], title: 't', views: 0 }) },
	'50 parents': { input: () => ({ emails: fresh(50), title: 't', views: 0 }) },
	'child fails check': { input: () => ({ emails: fresh(1), title: 't', views: -1 }) },
};

const reset = async (seed: string[] = []) => {
	await direct.execute(sql`truncate ${posts}, ${users} restart identity`);
	if (seed.length) await direct.insert(users).values(seed.map((email) => ({ email })));
};
const count = async () => ({ u: await direct.$count(users), p: await direct.$count(posts) });
const short = (e: unknown) => {
	const c = (e as { cause?: { message?: string } }).cause?.message ?? (e as Error).message;
	return c.split('\n')[0]!.slice(0, 60);
};

await direct.execute(sql`drop table if exists ${posts}, ${users}`);
await direct.execute(sql`create table ${users} (id serial primary key, email text not null unique)`);
await direct.execute(sql`create table ${posts} (
	id serial primary key,
	author_id integer not null references ${users} (id),
	title text not null,
	views integer not null constraint cte_lab_views check (views >= 0)
)`);

// ---- outcomes
console.log('== Outcomes: rows written (users / posts) and what the call returned ==\n');
const header = ['scenario', ...Object.keys(forms)];
const table: string[][] = [header];
for (const [name, sc] of Object.entries(scenarios)) {
	const row = [name];
	for (const form of Object.keys(forms) as Form[]) {
		await reset(sc.seed);
		const before = await count();
		let got: string;
		try {
			const r = await forms[form](direct, sc.input());
			got = `ok, ${r.length} returned`;
		} catch (e) {
			got = `error: ${short(e)}`;
		}
		const after = await count();
		row.push(`+${after.u - before.u} users +${after.p - before.p} posts; ${got}`);
	}
	table.push(row);
}
const widths = header.map((_, i) => Math.max(...table.map((r) => r[i]!.length)));
for (const r of table) console.log(r.map((c, i) => c.padEnd(widths[i]!)).join(' | '));

// ---- timings
const median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1]!;
async function time(db: Db, form: Form, input: () => Input) {
	for (let i = 0; i < 20; i++) await forms[form](db, input());
	const ms: number[] = [];
	const w0 = writes;
	for (let i = 0; i < ITERS; i++) {
		const t = performance.now();
		await forms[form](db, input());
		ms.push(performance.now() - t);
	}
	return { ms: median(ms), writes: (writes - w0) / ITERS };
}

console.log(`\n== Median ms per call, ${ITERS} calls (writes = client writes per call through the proxy) ==\n`);
console.log(['scenario', 'form', 'socket', `rtt ${DELAY * 2} ms`, 'writes'].join('\t'));
for (const name of ['one parent', '50 parents']) {
	for (const form of Object.keys(forms) as Form[]) {
		if (form === 'values' && name === '50 parents') continue; // errors: one row per values entry
		await reset();
		const a = await time(direct, form, scenarios[name]!.input);
		const b = await time(delayed, form, scenarios[name]!.input);
		console.log([name, form, a.ms.toFixed(3), b.ms.toFixed(3), b.writes.toFixed(1)].join('\t'));
	}
}

await direct.execute(sql`drop table if exists ${posts}, ${users}`);
proxy.stop(true);
process.exit(0);
