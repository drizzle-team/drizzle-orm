// Three independent queries: one after another, db.pipeline (one connection, one round trip, run in turn on the
// server), db.batch (the same in a transaction), or db.parallel (a connection each, run at once on the server).
// A TCP proxy in front of the test cluster delays every chunk by --delay ms each way, so a round trip costs
// what a network's does. --work sets the server time of each query (generate_series rows counted).
//   bun --preload ../precompile/preload.ts fanout-lab.ts [--delay=1] [--load=1,16]
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres';

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const DELAY = Number(arg('delay', '1'));
const LOADS = arg('load', '1,16').split(',').map(Number);
const SOCK = '/tmp/postgres_sock/.s.PGSQL.54329';

// ---- the proxy: a delay each way, order kept, client writes and connections counted
let writes = 0, conns = 0;
type Side = { up?: { write(b: Uint8Array): number; end(): void }; pending: Uint8Array[] };
const later = (f: () => void) => (DELAY ? setTimeout(f, DELAY) : queueMicrotask(f));
const proxy = Bun.listen<Side>({
	hostname: '127.0.0.1',
	port: 0,
	socket: {
		open(s) {
			conns++;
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

const db = drizzle({
	connection: { host: '127.0.0.1', port: proxy.port, user: 'postgres', database: 'testdb', password: '', max: 16 },
});
const q = (rows: number) => db.execute(sql`select count(*) from generate_series(1, ${rows}::int)`);

const ways = {
	sequential: async (rows: number) => {
		await q(rows);
		await q(rows);
		await q(rows);
	},
	pipeline: (rows: number) => db.pipeline([q(rows), q(rows), q(rows)]),
	batch: (rows: number) => db.batch([q(rows), q(rows), q(rows)]),
	parallel: (rows: number) => db.parallel([q(rows), q(rows), q(rows)]),
} as const;

/** server time of one query, measured on the socket directly through the same pool (no fan-out, no delay
 *  matters: it's the difference from an empty query) */
async function serverMs(rows: number) {
	const t = performance.now();
	for (let i = 0; i < 20; i++) await q(rows);
	const t0 = performance.now();
	for (let i = 0; i < 20; i++) await q(1);
	return ((t0 - t) - (performance.now() - t0)) / 20;
}

await Promise.all(Array.from({ length: 16 }, () => q(1))); // open the pool
const WORK = [1, 20_000, 100_000, 400_000];
console.log(`one-way delay ${DELAY} ms (round trip ${DELAY * 2} ms), pool max 16\n`);
for (const load of LOADS) {
	console.log(
		`${load} request(s) at once, each running 3 queries; ms per request (median), client writes and connections`,
	);
	console.log(['server ms/query'.padEnd(16), ...Object.keys(ways).map((w) => w.padStart(22))].join(''));
	for (const rows of WORK) {
		const ms = Math.max(0, await serverMs(rows));
		const cells: string[] = [];
		for (const [, run] of Object.entries(ways)) {
			const times: number[] = [];
			const w0 = writes, c0 = conns;
			const ROUNDS = 15;
			for (let r = 0; r < ROUNDS; r++) {
				await Promise.all(Array.from({ length: load }, async () => {
					const t = performance.now();
					await run(rows);
					times.push(performance.now() - t);
				}));
			}
			times.sort((a, b) => a - b);
			const perReq = (writes - w0) / (ROUNDS * load);
			cells.push(`${times[times.length >> 1]!.toFixed(1)} ms ${perReq.toFixed(1)}w +${conns - c0}c`.padStart(22));
		}
		console.log([`${ms.toFixed(2)}`.padEnd(16), ...cells].join(''));
	}
	console.log('');
}
process.exit(0);
