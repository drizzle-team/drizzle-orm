// v12 — CEILING for batch mode: v4's hand-written per-shape decode, inlined inside the row loop.
import { bool, f64, i32, i64num, utf8, uuid } from './cells.ts';
import type { BatchMapper } from './harness.ts';
import { run } from './harness.ts';

const narrow5: BatchMapper = (b, st, rows, out) => {
	for (let r = 0; r < rows; r++) {
		let o = st[r]! + 2;
		let l = i32(b, o);
		o += 4;
		const id = l === -1 ? null : i32(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const a = l === -1 ? null : i32(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const bb = l === -1 ? null : i32(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const name = l === -1 ? null : utf8(b, o, l);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const ok = l === -1 ? null : bool(b, o);
		out[r] = { id, a, b: bb, name, ok };
	}
};

const wide12: BatchMapper = (b, st, rows, out) => {
	for (let r = 0; r < rows; r++) {
		let o = st[r]! + 2;
		let l = i32(b, o);
		o += 4;
		const id = l === -1 ? null : i32(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const big = l === -1 ? null : i64num(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const ratio = l === -1 ? null : f64(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const name = l === -1 ? null : utf8(b, o, l);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const ok = l === -1 ? null : bool(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const uid = l === -1 ? null : uuid(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const score = l === -1 ? null : i32(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const email = l === -1 ? null : utf8(b, o, l);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const flag = l === -1 ? null : bool(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const parent = l === -1 ? null : i32(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const price = l === -1 ? null : f64(b, o);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const note = l === -1 ? null : utf8(b, o, l);
		out[r] = { id, big, ratio, name, ok, uid, score, email, flag, parent, price, note };
	}
};

run({
	name: 'v12 batch static per-shape (ceiling)',
	objectBatch: (cols) => (cols.length === 5 ? narrow5 : wide12),
});
