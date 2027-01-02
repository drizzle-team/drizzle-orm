// Runs each prepared query serially on one connection: client CPU and wall time per query, plus a hash of
// the rows so builds can be checked against each other. --label=… --ms=… (per case)
import { postsWithAuthor, userNames, usersPage } from './queries.ts';
import { used } from './register-shim.ts';

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const LABEL = arg('label', 'jit');
const MS = Number(arg('ms', '2000'));

const cases = [
	['users ×1000 (8 cols)', usersPage, 1000],
	['users ×10', usersPage, 10],
	['names ×1000 (2 cols)', userNames, 1000],
	['posts⋈users ×1000 (12 cols, nested)', postsWithAuthor, 1000],
] as const;

for (const [name, q, n] of cases) {
	const params = { n };
	const rows = await q.execute(params);
	const hash = Bun.hash(JSON.stringify(rows)).toString(36);
	for (let i = 0; i < 200; i++) await q.execute(params); // warm
	const walls: number[] = [];
	const cpu0 = process.cpuUsage();
	const end = performance.now() + MS;
	while (performance.now() < end) {
		const t = Bun.nanoseconds();
		await q.execute(params);
		walls.push(Bun.nanoseconds() - t);
	}
	const cpu = process.cpuUsage(cpu0);
	walls.sort((a, b) => a - b);
	console.log(JSON.stringify({
		label: LABEL,
		query: name,
		cpu_us: +((cpu.user + cpu.system) / walls.length).toFixed(1),
		p50_us: +(walls[walls.length >> 1]! / 1000).toFixed(1),
		precompiled: used.count,
		rows: rows.length,
		hash,
	}));
}
process.exit(0);
