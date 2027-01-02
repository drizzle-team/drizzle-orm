// Bun runtime-mode matrix for the driver: the SAME script run under
//   - bun (JIT, default)              bun bench/runtime-modes.bench.ts --driver=jit
//   - bun with the JSC JIT off        BUN_JSC_useJIT=0 bun bench/runtime-modes.bench.ts ...
//   - bun build --compile --aot       ./rm-aot --driver=jit
// crossed with the driver's own codegen switch (decode+encode 'jit' vs 'interpreted').
//
// Hand-rolled timing loop on purpose: mitata generates its loops with new Function, which would put the
// harness itself on the dynamic-code path under AOT. One connection, serial queries, prepared statements,
// unix socket (cluster from `bun run test:setup`). Reports wall latency AND client CPU per query
// (process.cpuUsage) — the CPU number strips server/IPC wait, so it is the driver's own cost.
// Prints one JSON line per workload to stdout.
import { connect } from '../src/index.ts';

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const DRIVER = arg('driver', 'jit') as 'jit' | 'interpreted';
const LABEL = arg('label', 'bun-jit');
const WARM_MS = Number(arg('warm', '1500'));
const MEASURE_MS = Number(arg('measure', '3000'));
const ONLY = arg('only', '');

const db = await connect({
	path: '/tmp/postgres_sock/.s.PGSQL.54329',
	user: 'postgres',
	database: 'testdb',
	password: '',
	decode: DRIVER,
	encode: DRIVER,
});

const narrow = (n: number) =>
	`select g::int4 as id, (g*2)::int4 as a, (g*3)::int4 as b, ('name_'||g) as name, (g%2=0) as ok from generate_series(1, ${n}) g`;
const WIDE = `select g::int4 as id, (g::int8 * 1000003) as big, (g::numeric / 7) as amount, (g::float8 / 3) as ratio,
	 ('name_'||g) as name, (g%2=0) as ok, (timestamptz '2024-01-01' + g * interval '1 minute') as created_at,
	 jsonb_build_object('k', g, 's', 'v'||g, 'arr', jsonb_build_array(g, g+1)) as data,
	 md5(g::text)::uuid as uid
	 from generate_series(1, 1000) g`;
const PARAM = 'select $1::int4 as a, $2::text as b, $3::int8 as c, $4::bool as d, $5::float8 as e';

// db.query() returns a LazyQuery: a thenable that sends the query when awaited
type W = { name: string; run: () => PromiseLike<unknown> };
const E: never[] = [];
let i = 0;
const workloads: W[] = [
	{ name: 'param-1row', run: () => db.query(PARAM, [i++, 'hello', 42n, true, 1.5], { name: 'p', mode: 'object' }) },
	{
		name: 'pipeline-50x-param',
		run: () =>
			Promise.all(
				Array.from({ length: 50 }, (_, k) =>
					db.query(PARAM, [k, 'x' + k, BigInt(k), k % 2 === 0, k / 3], { name: 'p', mode: 'object' })),
			),
	},
	{ name: 'narrow-100-array', run: () => db.query(narrow(100), E, { name: 'n100' }) },
	{ name: 'narrow-100-object', run: () => db.query(narrow(100), E, { name: 'n100', mode: 'object' }) },
	{ name: 'narrow-1000-array', run: () => db.query(narrow(1000), E, { name: 'n1000' }) },
	{ name: 'narrow-1000-object', run: () => db.query(narrow(1000), E, { name: 'n1000', mode: 'object' }) },
	{ name: 'wide-1000-object', run: () => db.query(WIDE, E, { name: 'w1000', mode: 'object' }) },
];

let sink = 0;
const cpuUs = () => {
	const u = process.cpuUsage();
	return u.user + u.system;
};

for (const w of workloads) {
	if (ONLY && !ONLY.split(',').includes(w.name)) continue;
	// warm (also prepares the statement and lets the driver build its mappers/encoders)
	const wEnd = performance.now() + WARM_MS;
	while (performance.now() < wEnd) sink ^= ((await w.run()) as { rows?: unknown[] }).rows?.length ?? 1;
	Bun.gc(true);

	const samples: number[] = [];
	const c0 = cpuUs();
	const t0 = performance.now();
	const end = t0 + MEASURE_MS;
	while (true) {
		const s = Bun.nanoseconds();
		const r = (await w.run()) as { rows?: unknown[] };
		samples.push(Bun.nanoseconds() - s);
		sink ^= r.rows?.length ?? 1;
		if (performance.now() >= end) break;
	}
	const wall = performance.now() - t0;
	const cpu = cpuUs() - c0;
	samples.sort((a, b) => a - b);
	const q = (p: number) => samples[Math.min(samples.length - 1, Math.floor(p * samples.length))]! / 1000;
	console.log(
		JSON.stringify({
			runtime: LABEL,
			driver: DRIVER,
			workload: w.name,
			n: samples.length,
			p50_us: +q(0.5).toFixed(1),
			p90_us: +q(0.9).toFixed(1),
			ops_s: Math.round(samples.length / (wall / 1000)),
			cpu_us_per_op: +(cpu / samples.length).toFixed(1),
		}),
	);
}

await db.end();
if (sink === 0.5) console.log(sink);
process.exit(0);
