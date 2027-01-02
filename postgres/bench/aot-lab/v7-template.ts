// v7 — every row starts as a copy of a template object that already has all the keys (so no store adds a
// key), then values are written by computed key. Tests whether the cost is the shape change or the lookup.
import { cell, i32, kindsOf } from './cells.ts';
import { run } from './harness.ts';

run({
	name: 'v7 template spread + computed overwrite',
	object: (cols) => {
		const k = kindsOf(cols), names = cols.map((c) => c.name), n = cols.length;
		const tpl: Record<string, unknown> = {};
		for (const nm of names) tpl[nm] = null;
		return (b, s) => {
			let o = s + 2;
			const row = { ...tpl };
			for (let i = 0; i < n; i++) {
				const l = i32(b, o);
				o += 4;
				if (l !== -1) {
					row[names[i]!] = cell(k[i]!, b, o, l);
					o += l;
				}
			}
			return row;
		};
	},
});
