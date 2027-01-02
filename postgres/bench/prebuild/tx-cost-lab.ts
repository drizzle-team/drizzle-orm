// What the database itself pays for the "publish" case, three ways:
//   tx     begin; select the author's active flag; insert the post; count the author's posts; commit
//   cte    one statement: with author as (select … and active), post as (insert … select … from author returning id)
//          select post.id, (select count(*) …) + 1 from post
//   call   one CALL of a PL/pgSQL procedure doing the three steps (what procedure() compiles to, written by hand)
// each with unnamed statements (parsed and planned on every call) and named ones (parsed once per connection).
//
// 1. Serial on the local socket: wall time and the backend's own CPU time per call (ps on its pid: parse, plan,
//    protocol, execution and commit, all of it), with synchronous_commit on and off.
// 2. A hot row: the author's post_count is incremented in the same transaction, 16 connections publish for the
//    same author at once, directly and through a proxy adding --delay ms each way. Calls per second.
//   bun --preload ../precompile/preload.ts tx-cost-lab.ts [--n=5000] [--delay=1] [--secs=3]
import { connect } from '../../src/index.ts';

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const N = Number(arg('n', '5000'));
const DELAY = Number(arg('delay', '1'));
const SECS = Number(arg('secs', '3'));
const cfg = { host: '127.0.0.1', port: 54329, user: 'postgres', password: 'postgres', database: 'testdb' };
type Conn = Awaited<ReturnType<typeof connect>>;

// ---- schema and data
const admin = await connect(cfg);
const run = (sql: string) => admin.query(sql);
await run('drop procedure if exists lab_publish, lab_publish_hot, lab_publish_hot_first');
await run('drop table if exists lab_posts, lab_users');
await run('create table lab_users (id int primary key, active bool not null, post_count int not null default 0)');
await run(`create table lab_posts (id serial primary key, author_id int not null references lab_users (id),
	title text not null, views int not null)`);
await run('create index on lab_posts (author_id)');
await run('insert into lab_users (id, active) select i, i % 10 <> 0 from generate_series(1, 1000) i');
await run(
	`insert into lab_posts (author_id, title, views) select 1 + i % 1000, 'seed', 0 from generate_series(1, 100000) i`,
);
await run('analyze lab_users, lab_posts');
await run(
	`create procedure lab_publish(p_author int, p_title text, inout post_id int default null, inout total int default null)
language plpgsql as $$
begin
	perform 1 from lab_users where id = p_author and active;
	if not found then raise exception 'inactive author' using errcode = 'P0001'; end if;
	insert into lab_posts (author_id, title, views) values (p_author, p_title, 0) returning id into post_id;
	select count(*)::int into total from lab_posts where author_id = p_author;
end $$`,
);
await run(
	`create procedure lab_publish_hot(p_author int, p_title text, inout post_id int default null, inout total int default null)
language plpgsql as $$
begin
	perform 1 from lab_users where id = p_author and active;
	if not found then raise exception 'inactive author' using errcode = 'P0001'; end if;
	insert into lab_posts (author_id, title, views) values (p_author, p_title, 0) returning id into post_id;
	update lab_users set post_count = post_count + 1 where id = p_author returning post_count into total;
end $$`,
);
// the same, with the counter update first (it also makes the check): the CTE's order
await run(
	`create procedure lab_publish_hot_first(p_author int, p_title text, inout post_id int default null, inout total int default null)
language plpgsql as $$
begin
	update lab_users set post_count = post_count + 1 where id = p_author and active returning post_count into total;
	if not found then raise exception 'inactive author' using errcode = 'P0001'; end if;
	insert into lab_posts (author_id, title, views) values (p_author, p_title, 0) returning id into post_id;
end $$`,
);

// ---- the three forms
const S = {
	begin: 'begin',
	commit: 'commit',
	check: 'select active from lab_users where id = $1',
	insert: 'insert into lab_posts (author_id, title, views) values ($1, $2, 0) returning id',
	count: 'select count(*)::int from lab_posts where author_id = $1',
	bump: 'update lab_users set post_count = post_count + 1 where id = $1 returning post_count',
	cte: `with author as (select id from lab_users where id = $1 and active),
	post as (insert into lab_posts (author_id, title, views) select id, $2, 0 from author returning id)
	select post.id, (select count(*)::int from lab_posts where author_id = $1) + 1 from post`,
	cteHot:
		`with author as (update lab_users set post_count = post_count + 1 where id = $1 and active returning id, post_count),
	post as (insert into lab_posts (author_id, title, views) select id, $2, 0 from author returning id)
	select post.id, author.post_count from post, author`,
	call: 'call lab_publish($1::int, $2::text, null, null)',
	callHot: 'call lab_publish_hot($1::int, $2::text, null, null)',
	callHotFirst: 'call lab_publish_hot_first($1::int, $2::text, null, null)',
} as const;

type Form = (c: Conn, author: number, named: boolean) => Promise<unknown>;
const q = (c: Conn, key: keyof typeof S, params: unknown[], named: boolean) =>
	c.query(S[key], params, named ? { name: `lab_${key}` } : undefined);

const tx = (hot: boolean): Form => async (c, author, named) => {
	await q(c, 'begin', [], named);
	try {
		const { rows } = await q(c, 'check', [author], named);
		if (!(rows[0] as unknown[] | undefined)?.[0]) throw new Error('inactive author');
		const ins = await q(c, 'insert', [author, 'hello'], named);
		const total = await q(c, hot ? 'bump' : 'count', [author], named);
		await q(c, 'commit', [], named);
		return [ins.rows[0], total.rows[0]];
	} catch (e) {
		await c.query('rollback');
		throw e;
	}
};
const one = (key: 'cte' | 'cteHot' | 'call' | 'callHot' | 'callHotFirst'): Form => async (c, author, named) => {
	const { rows } = await q(c, key, [author, 'hello'], named);
	if (rows.length === 0) throw new Error('inactive author');
	return rows[0];
};
const forms: Record<string, { plain?: Form; hot: Form }> = {
	tx: { plain: tx(false), hot: tx(true) },
	cte: { plain: one('cte'), hot: one('cteHot') },
	call: { plain: one('call'), hot: one('callHot') },
	'call, update first': { hot: one('callHotFirst') },
};

// ---- 1. serial: wall and backend CPU per call
const cpuMs = (pid: number) => {
	const out = Bun.spawnSync(['ps', '-o', 'time=', '-p', String(pid)]).stdout.toString().trim(); // m:ss.cc
	const [m, s] = out.split(':');
	return (Number(m) * 60 + Number(s)) * 1000;
};
const active = (i: number) => { // an active author: ids divisible by 10 are inactive
	const id = 1 + (i * 7) % 999;
	return id % 10 === 0 ? id + 1 : id;
};

console.log(`== Serial, local socket, ${N} calls each: µs per call ==\n`);
console.log(['form', 'statements', 'wall (sync commit on)', 'wall (sync commit off)', 'backend CPU'].join('\t'));
for (const [name, { plain }] of Object.entries(forms)) {
	if (!plain) continue;
	const f = { plain };
	for (const named of [false, true]) {
		const c = await connect(cfg);
		const [[pid]] = (await c.query('select pg_backend_pid()')).rows as [[number]];
		const walls: number[] = [];
		let cpu = 0;
		for (const sync of ['on', 'off']) {
			await c.query(`set synchronous_commit = ${sync}`);
			for (let i = 0; i < 200; i++) await f.plain(c, active(i), named);
			const c0 = cpuMs(pid);
			const t = performance.now();
			for (let i = 0; i < N; i++) await f.plain(c, active(i), named);
			walls.push(((performance.now() - t) * 1000) / N);
			if (sync === 'off') cpu = ((cpuMs(pid) - c0) * 1000) / N;
		}
		console.log(
			[name, named ? 'named' : 'unnamed', walls[0]!.toFixed(0), walls[1]!.toFixed(0), cpu.toFixed(0)].join('\t'),
		);
		await c.end();
	}
}

// ---- 2. hot row: 16 connections, one author
type Side = { up?: { write(b: Uint8Array): number; end(): void }; pending: Uint8Array[] };
const later = (f: () => void) => (DELAY ? setTimeout(f, DELAY) : queueMicrotask(f));
const proxy = Bun.listen<Side>({
	hostname: '127.0.0.1',
	port: 0,
	socket: {
		open(s) {
			s.data = { pending: [] };
			void Bun.connect({
				hostname: cfg.host,
				port: cfg.port,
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
			const copy = new Uint8Array(b);
			later(() => (s.data.up ? s.data.up.write(copy) : s.data.pending.push(copy)));
		},
		close(s) {
			s.data.up?.end();
		},
	},
});

console.log(`\n== Hot row: 16 connections publish for the same author, ${SECS} s each: calls per second ==\n`);
// Each run gets a fresh author and a vacuumed table: thousands of updates to one row leave a chain of dead
// versions that would slow whichever form ran later. Three runs each, interleaved; the median is shown.
let author = 1;
// multixacts: created when several sessions lock one row at once (a foreign-key check share-locks the parent row);
// the counter is read from the control file, so a checkpoint before each read brings it up to date
const nextMulti = async () => {
	await run('checkpoint');
	const { rows } = await admin.query('select next_multixact_id::text::bigint from pg_control_checkpoint()');
	return Number((rows[0] as unknown[])[0]);
};
const multi: Record<string, number[]> = {};
let name = '';
const hotRun = async (f: Form, port: number) => {
	do author++; while (author % 10 === 0);
	await run('vacuum lab_users');
	const before = port === cfg.port ? await nextMulti() : 0;
	const conns = await Promise.all(Array.from({ length: 16 }, () => connect({ ...cfg, port })));
	for (const c of conns) await c.query('set synchronous_commit = off');
	let calls = 0;
	const end = performance.now() + SECS * 1000;
	await Promise.all(conns.map(async (c) => {
		while (performance.now() < end) {
			await f(c, author, true);
			calls++;
		}
	}));
	await Promise.all(conns.map((c) => c.end()));
	if (port === cfg.port) multi[name] = [...(multi[name] ?? []), (await nextMulti()) - before];
	return calls / SECS;
};
const rates: Record<string, number[][]> = {};
for (let round = 0; round < 3; round++) {
	for (const [form, f] of Object.entries(forms)) {
		name = form;
		rates[name] ??= [[], []];
		rates[name][0]!.push(await hotRun(f.hot, cfg.port));
		rates[name][1]!.push(await hotRun(f.hot, proxy.port));
	}
}
const mid = (xs: number[]) => xs.sort((a, b) => a - b)[1]!.toFixed(0);
console.log(['form', 'local socket', `rtt ${DELAY * 2} ms`, 'multixacts per call (local)'].join('\t'));
for (const [form, [local, far]] of Object.entries(rates)) {
	const perCall = multi[form]!.map((m, i) => m / (local![i]! * SECS));
	console.log([
		form,
		`${mid(local!)} (${local!.map((x) => x.toFixed(0)).join(', ')})`,
		`${mid(far!)} (${far!.map((x) => x.toFixed(0)).join(', ')})`,
		perCall.map((x) => x.toFixed(2)).join(', '),
	].join('\t'));
}

await run('drop procedure if exists lab_publish, lab_publish_hot, lab_publish_hot_first');
await run('drop table if exists lab_posts, lab_users');
await admin.end();
proxy.stop(true);
process.exit(0);
