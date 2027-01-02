// v2 — dispatch on a per-column kind code with a switch; every decoder called by NAME (the AOT docs'
// advice for "a hot loop with a fixed set of functions"). Rows still built with computed keys.
import { cell, i32, kindsOf } from './cells.ts';
import { run } from './harness.ts';

run({
	name: 'v2 switch by name + computed keys',
	object: (cols) => {
		const k = kindsOf(cols), names = cols.map((c) => c.name), n = cols.length;
		return (b, s) => {
			let o = s + 2;
			const row: Record<string, unknown> = {};
			for (let i = 0; i < n; i++) {
				const l = i32(b, o);
				o += 4;
				let v: unknown = null;
				if (l !== -1) {
					v = cell(k[i]!, b, o, l);
					o += l;
				}
				row[names[i]!] = v;
			}
			return row;
		};
	},
	array: (cols) => {
		const k = kindsOf(cols), n = cols.length;
		return (b, s) => {
			let o = s + 2;
			const row = new Array(n);
			for (let i = 0; i < n; i++) {
				const l = i32(b, o);
				o += 4;
				if (l === -1) row[i] = null;
				else {
					row[i] = cell(k[i]!, b, o, l);
					o += l;
				}
			}
			return row;
		};
	},
});
