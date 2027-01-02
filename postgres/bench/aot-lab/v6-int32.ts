// v6 — v2 with Bun's `int32` type on the offset/length/kind locals and the int decoder's result: the AOT docs
// say an int32 variable, parameter or return value is kept as a 4-byte integer instead of a double.
import type { int32 } from 'bun';
import { cell, kindsOf } from './cells.ts';
import { run } from './harness.ts';

const len = (b: Uint8Array, o: int32): int32 => (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;

run({
	name: 'v6 switch + int32 locals',
	object: (cols) => {
		const k = kindsOf(cols), names = cols.map((c) => c.name);
		const n: int32 = cols.length | 0;
		return (b, s) => {
			let o: int32 = (s + 2) | 0;
			const row: Record<string, unknown> = {};
			for (let i: int32 = 0; i < n; i = (i + 1) | 0) {
				const l: int32 = len(b, o);
				o = (o + 4) | 0;
				let v: unknown = null;
				if (l !== -1) {
					v = cell(k[i]!, b, o, l);
					o = (o + l) | 0;
				}
				row[names[i]!] = v;
			}
			return row;
		};
	},
});
