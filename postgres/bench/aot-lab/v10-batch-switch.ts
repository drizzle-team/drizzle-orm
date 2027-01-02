// v10 — GENERIC mapper, any columns, no codegen: the row loop inside the mapper (one call per batch), a
// per-column kind code dispatched by a switch with decoders called by name, rows built with computed keys.
import { cell, i32, kindsOf } from './cells.ts';
import { run } from './harness.ts';

run({
	name: 'v10 batch + switch + computed keys',
	objectBatch: (cols) => {
		const k = kindsOf(cols), names = cols.map((c) => c.name), n = cols.length;
		return (b, st, rows, out) => {
			for (let r = 0; r < rows; r++) {
				let o = st[r]! + 2;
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
				out[r] = row;
			}
		};
	},
	arrayBatch: (cols) => {
		const k = kindsOf(cols), n = cols.length;
		return (b, st, rows, out) => {
			for (let r = 0; r < rows; r++) {
				let o = st[r]! + 2;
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
				out[r] = row;
			}
		};
	},
});
