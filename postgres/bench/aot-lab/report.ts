// Table from run.sh's results.jsonl: best ns/row per (variant, shape, mode, runtime).
type R = { label: string; variant: string; shape: string; mode: string; ns_per_row: number };
const rs: R[] = (await Bun.file(process.argv[2]!).text()).trim().split('\n').map((l) => JSON.parse(l));
const best = (v: string, shape: string, mode: string, label: string) => {
	const xs = rs.filter((r) => r.variant === v && r.shape === shape && r.mode === mode && r.label === label).map((r) =>
		r.ns_per_row
	);
	return xs.length ? Math.min(...xs) : NaN;
};
const variants = [...new Set(rs.map((r) => r.variant))];
const ceil = variants.find((v) => v.startsWith('v4'));
for (const shape of ['narrow5', 'wide12']) {
	for (const mode of ['object', 'array']) {
		const present = variants.filter((v) => !Number.isNaN(best(v, shape, mode, 'jit')));
		if (!present.length) continue;
		const base = ceil ? best(ceil, shape, mode, 'jit') : NaN;
		console.log(`\n### ${shape} · ${mode} rows — ns/row (× vs v4 ceiling under JIT)\n`);
		console.log('| variant | JIT | AOT | AOT/JIT |');
		console.log('|---|---:|---:|---:|');
		for (const v of present) {
			const j = best(v, shape, mode, 'jit'), a = best(v, shape, mode, 'aot');
			const x = (n: number) => (Number.isNaN(base) ? '' : ` (${(n / base).toFixed(2)}×)`);
			console.log(`| ${v} | ${j}${x(j)} | ${a}${x(a)} | ${(a / j).toFixed(2)} |`);
		}
	}
}
