// v11 — v10's batch shape with v1's dispatch: a decoder function per column, called indirectly (d[i]()).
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
	name: 'v11 batch + indirect d[i]() + computed keys',
	objectBatch: (cols) => {
		const d = cols.map((c) => DEC[c.kind]), names = cols.map((c) => c.name), n = cols.length;
		return (b, st, rows, out) => {
			for (let r = 0; r < rows; r++) {
				let o = st[r]! + 2;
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
				out[r] = row;
			}
		};
	},
});
