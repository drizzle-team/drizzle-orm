// Where the prebuilt query's extra time goes, next to a hand-written prepared one. All variants run in one process,
// interleaved round by round, so they share warm-up and machine noise. Client CPU per call, median of the rounds.
//   (bundled with the plugin) bun dist/gap.js [--rounds=…] [--ms=…] [--only=<variant>]
import { eq, Param, sql } from 'drizzle-orm';
import { db } from '../../precompile/db.ts';
import { users } from '../../precompile/schema.ts';
import * as h from './handlers.ts';

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const ROUNDS = Number(arg('rounds', '15'));
const MS = Number(arg('ms', '200'));
const ONLY = arg('only', '');

// hand-written, with the placeholder bound to the column as the prebuilt one is: isolates the encoding
const handEncoded = db.select().from(users).where(eq(users.id, new Param(sql.placeholder('id'), users.id)))
	.prepare('gap_by_id_enc');

// unnamed: the driver names the statement itself from the second run, as it does for the prebuilt one
const handUnnamed = db.select().from(users).where(eq(users.id, sql.placeholder('id'))).prepare();

// the same call inside an async function that awaits it, as userById is written
async function handWrapped(id: number) {
	return await h.userByIdP.execute({ id });
}

const variants: Array<[string, (i: number) => Promise<unknown>]> = [
	['hand-prepared', (i) => h.userByIdP.execute({ id: 1 + (i % 500) })],
	['hand-prepared, encoded', (i) => handEncoded.execute({ id: 1 + (i % 500) })],
	['hand-prepared, unnamed', (i) => handUnnamed.execute({ id: 1 + (i % 500) })],
	['hand-prepared, async fn', (i) => handWrapped(1 + (i % 500))],
	['prebuilt (plugin)', (i) => h.userById(1 + (i % 500))],
].filter(([name]) => !ONLY || name === ONLY) as never;

for (const [, run] of variants) for (let i = 0; i < 2000; i++) await run(i);

const samples = new Map<string, number[]>(variants.map(([n]) => [n, []]));
for (let r = 0; r < ROUNDS; r++) {
	for (const [name, run] of variants) {
		let n = 0;
		const cpu0 = process.cpuUsage();
		const end = performance.now() + MS;
		while (performance.now() < end) await run(n++);
		const cpu = process.cpuUsage(cpu0);
		samples.get(name)!.push((cpu.user + cpu.system) / n);
	}
}
for (const [name, xs] of samples) {
	xs.sort((a, b) => a - b);
	const q = (p: number) => xs[Math.floor(p * (xs.length - 1))]!.toFixed(2);
	console.log(`${name.padEnd(24)} median ${q(0.5)} µs   (p25 ${q(0.25)}, p75 ${q(0.75)})`);
}
process.exit(0);
