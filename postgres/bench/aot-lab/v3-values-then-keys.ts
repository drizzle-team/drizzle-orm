// v3 — split the two jobs: decode a row's values into a reused scratch array (switch by name), then build
// the object from the scratch in a second tight loop. Separates decode cost from object-building cost.
import { cell, i32, kindsOf } from './cells.ts';
import { run } from './harness.ts';

run({
	name: 'v3 values into scratch, then keys',
	object: (cols) => {
		const k = kindsOf(cols), names = cols.map((c) => c.name), n = cols.length;
		const vals: unknown[] = [];
		for (let i = 0; i < n; i++) vals.push(null);
		return (b, s) => {
			let o = s + 2;
			for (let i = 0; i < n; i++) {
				const l = i32(b, o);
				o += 4;
				if (l === -1) vals[i] = null;
				else {
					vals[i] = cell(k[i]!, b, o, l);
					o += l;
				}
			}
			const row: Record<string, unknown> = {};
			for (let i = 0; i < n; i++) row[names[i]!] = vals[i];
			return row;
		};
	},
});
