// At what table size does an index do less work per call than reading the table, and how does row width move it?
// Postgres runs in this process (PGlite, WASM), so the process's CPU time per query is the query's whole cost:
// parse, plan, execute, and the client, with no network between. `select 1` measures the part every query pays
// (the floor); what a plan adds is above it.
//
// Two tables hold the same rows, one with an index on the lookup column. The variants are measured in interleaved
// rounds (best of each), so warm-up and drift don't favour one.
//   bun scan-vs-index.ts [--ms=600] [--sizes=10,50,100] [--widths=narrow,wide]
import { PGlite } from '@electric-sql/pglite';

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const MS = Number(arg('ms') ?? 600);
const ROUNDS = 5;
const SIZES = (arg('sizes') ?? '10,25,50,100,200,500,1000,5000,20000').split(',').map(Number);

// rows of different widths: the bytes per row decide the rows per 8kB page, which decide what a scan reads
const WIDTHS: Record<string, { columns: string; values: (i: number) => string }> = {
	// 3 ints: ~40 bytes a row
	narrow: { columns: 'k int, a int', values: (i) => `${i}, ${i * 7}` },
	// 10 columns: ints, short texts, a timestamp, a boolean: ~150 bytes a row
	medium: {
		columns: 'k int, a int, b int, c int, t1 text, t2 text, t3 text, at timestamptz, flag boolean',
		values: (i) =>
			`${i}, ${i * 7}, ${i % 13}, ${
				i % 101
			}, 'name ${i} xxxxxxxxxx', 'user${i}@example.com', 'some short text', now(), ${i % 2 === 0}`,
	},
	// 30 columns of short texts: ~700 bytes a row
	wide: {
		columns: `k int, ${Array.from({ length: 28 }, (_, j) => `c${j} text`).join(', ')}, flag boolean`,
		values: (i) => `${i}, ${Array.from({ length: 28 }, (_, j) => `'value ${j} of row ${i}'`).join(', ')}, true`,
	},
};
const widths = arg('widths')?.split(',') ?? Object.keys(WIDTHS);
const namesOf = (columns: string) => columns.split(', ').map((c) => c.split(' ')[0]).join(', ');

const db = new PGlite();
await db.waitReady;

/** CPU µs per call of each variant: ROUNDS interleaved rounds, the best round of each */
async function measure(variants: Record<string, (i: number) => Promise<unknown>>): Promise<Record<string, number>> {
	const best: Record<string, number> = {};
	for (const run of Object.values(variants)) for (let i = 0; i < 100; i++) await run(i);
	for (let r = 0; r < ROUNDS; r++) {
		for (const [name, run] of Object.entries(variants)) {
			let n = 0;
			const c0 = process.cpuUsage();
			const end = performance.now() + MS / ROUNDS / Object.keys(variants).length * 2;
			while (performance.now() < end) await run(n++);
			const c = process.cpuUsage(c0);
			best[name] = Math.min(best[name] ?? Infinity, (c.user + c.system) / n);
		}
	}
	return best;
}

/** the plan's top node and the pages it touched, for one lookup */
async function plan(sql: string, params: unknown[]): Promise<{ node: string; pages: number }> {
	const r = await db.query<{ 'QUERY PLAN': unknown }>(
		`explain (analyze, buffers, timing off, format json) ${sql}`,
		params,
	);
	const p = (r.rows[0]!['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
	return {
		node: String(p['Node Type']),
		pages: Number(p['Shared Hit Blocks'] ?? 0) + Number(p['Shared Read Blocks'] ?? 0),
	};
}

async function fill(table: string, columns: string, values: (i: number) => string, n: number) {
	await db.exec(`drop table if exists ${table}; create table ${table} (id serial primary key, ${columns});`);
	for (let i = 0; i < n; i += 500) {
		const batch = Array.from({ length: Math.min(500, n - i) }, (_, j) => `(${values(i + j)})`).join(', ');
		await db.exec(`insert into ${table} (${namesOf(columns)}) values ${batch}`);
	}
}

// warm-up: the first queries of a fresh PGlite pay for compiling its code paths
await fill('warm', WIDTHS.narrow!.columns, WIDTHS.narrow!.values, 1000);
await db.exec('create index on warm (k)');
await db.exec('vacuum analyze warm'); // each alone: vacuum can't run in the transaction a multi-statement exec makes
for (let i = 0; i < 3000; i++) await db.query('select * from warm where k = $1', [i % 1000]);

type Row = Record<string, string | number>;
const rows: Row[] = [];
let floor = 0;

for (const w of widths) {
	const { columns, values } = WIDTHS[w]!;
	for (const n of SIZES) {
		await fill('ts', columns, values, n);
		await fill('ti', columns, values, n);
		await db.exec('create index ti_k on ti (k)');
		await db.exec('vacuum analyze ts');
		await db.exec('vacuum analyze ti');
		const pages = Number(
			(await db.query<{ p: number }>(`select relpages as p from pg_class where relname = 'ts'`)).rows[0]!.p,
		);
		// a lookup that finds one row by a column, as `where: { k }` or eq(t.k, v) would
		const key = (i: number) => [(i * 7919) % n];
		const r = await measure({
			floor: () => db.query('select 1'),
			scan: (i) => db.query('select * from ts where k = $1', key(i)),
			planner: (i) => db.query('select * from ti where k = $1', key(i)),
			index: async (i) => {
				// the index even where the planner wouldn't take it: the raw cost of the lookup
				await db.exec('set enable_seqscan = off');
				try {
					return await db.query('select * from ti where k = $1', key(i));
				} finally {
					await db.exec('reset enable_seqscan');
				}
			},
			toggle: async () => {
				// what the two `set`s above cost, to take back out of `index`
				await db.exec('set enable_seqscan = off');
				await db.exec('reset enable_seqscan');
			},
		});
		floor = r.floor!;
		const index = r.index! - r.toggle!;
		const scanPlan = await plan('select * from ts where k = $1', key(1));
		const chosen = await plan('select * from ti where k = $1', key(1));
		await db.exec('set enable_seqscan = off');
		const indexPlan = await plan('select * from ti where k = $1', key(1));
		await db.exec('reset enable_seqscan');
		const row: Row = {
			width: w,
			rows: n,
			pages,
			'scan µs': +(r.scan! - floor).toFixed(1),
			'index µs': +(index - floor).toFixed(1),
			'index/scan': +((index - floor) / (r.scan! - floor)).toFixed(2),
			'pages: scan/index': `${scanPlan.pages}/${indexPlan.pages}`,
			planner: `${chosen.node.replace(' Scan', '')} ${(r.planner! - floor).toFixed(1)}µs`,
		};
		rows.push(row);
		console.error(JSON.stringify(row));
	}
}
console.log(`µs above the floor: select 1 costs ${floor.toFixed(1)}µs of CPU per call`);
console.table(rows);

// the other side: what the index costs each write, per row, inserting 100 rows a statement
const writes: Row[] = [];
for (const w of widths) {
	const { columns, values } = WIDTHS[w]!;
	await db.exec(`drop table if exists ws; create table ws (id serial primary key, ${columns});`);
	await db.exec(`drop table if exists wi; create table wi (id serial primary key, ${columns}); create index on wi (k)`);
	let i = 0;
	const batch = () => Array.from({ length: 100 }, () => `(${values(i++)})`).join(', ');
	const r = await measure({
		plain: () => db.exec(`insert into ws (${namesOf(columns)}) values ${batch()}`),
		indexed: () => db.exec(`insert into wi (${namesOf(columns)}) values ${batch()}`),
	});
	writes.push({
		width: w,
		'insert µs/row': +(r.plain! / 100).toFixed(2),
		'with index µs/row': +(r.indexed! / 100).toFixed(2),
		'index adds': `${(((r.indexed! - r.plain!) / r.plain!) * 100).toFixed(0)}%`,
	});
}
console.table(writes);
process.exit(0);
