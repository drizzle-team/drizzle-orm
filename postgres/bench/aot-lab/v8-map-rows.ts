// v8 — rows as Map (different API: for measurement only). The AOT docs suggest a Map for keys known only at
// run time; this isolates what computed-key object stores cost against the same decode.
import { cell, i32, kindsOf } from './cells.ts';
import { run } from './harness.ts';

run({
	name: 'v8 Map rows (API change, reference)',
	normalize: (row) => Object.fromEntries(row as Map<string, unknown>),
	object: (cols) => {
		const k = kindsOf(cols), names = cols.map((c) => c.name), n = cols.length;
		return (b, s) => {
			let o = s + 2;
			const row = new Map<string, unknown>();
			for (let i = 0; i < n; i++) {
				const l = i32(b, o);
				o += 4;
				let v: unknown = null;
				if (l !== -1) {
					v = cell(k[i]!, b, o, l);
					o += l;
				}
				row.set(names[i]!, v);
			}
			return row;
		};
	},
});
