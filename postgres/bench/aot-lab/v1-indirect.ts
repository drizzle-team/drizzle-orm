// v1 — the classic interpreted mapper: a decoder function per column in an array, called indirectly
// (d[i](b, o, l)), rows built with computed keys. This is the shape of the driver's interpreted engine.
import { bool, f64, i32, i64num, utf8, uuid } from './cells.ts';
import type { Col } from './data.ts';
import { run } from './harness.ts';

type Dec = (b: Buffer, o: number, l: number) => unknown;
const DEC: Record<Col['kind'], Dec> = {
	int4: (b, o) => i32(b, o),
	int8: (b, o) => i64num(b, o),
	f64: (b, o) => f64(b, o),
	text: (b, o, l) => utf8(b, o, l),
	bool: (b, o) => bool(b, o),
	uuid: (b, o) => uuid(b, o),
};

run({
	name: 'v1 indirect d[i]() + computed keys',
	object: (cols) => {
		const d = cols.map((c) => DEC[c.kind]), names = cols.map((c) => c.name), n = cols.length;
		return (b, s) => {
			let o = s + 2;
			const row: Record<string, unknown> = {};
			for (let i = 0; i < n; i++) {
				const l = i32(b, o);
				o += 4;
				let v: unknown = null;
				if (l !== -1) {
					v = d[i]!(b, o, l);
					o += l;
				}
				row[names[i]!] = v;
			}
			return row;
		};
	},
	array: (cols) => {
		const d = cols.map((c) => DEC[c.kind]), n = cols.length;
		return (b, s) => {
			let o = s + 2;
			const row = new Array(n);
			for (let i = 0; i < n; i++) {
				const l = i32(b, o);
				o += 4;
				if (l === -1) row[i] = null;
				else {
					row[i] = d[i]!(b, o, l);
					o += l;
				}
			}
			return row;
		};
	},
});
