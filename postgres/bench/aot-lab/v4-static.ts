// v4 — the CEILING: a mapper written by hand for each exact shape, static keys and straight-line decode. This
// is what a build-time generator would emit for a query whose columns are known when the app is compiled.
import { bool, f64, i32, i64num, utf8, uuid } from './cells.ts';
import type { Col } from './data.ts';
import type { Mapper } from './harness.ts';
import { run } from './harness.ts';

const narrow5Obj: Mapper = (b, s) => {
	let o = s + 2;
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
	return { id, a, b: bb, name, ok };
};

const wide12Obj: Mapper = (b, s) => {
	let o = s + 2;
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
	return { id, big, ratio, name, ok, uid, score, email, flag, parent, price, note };
};

const narrow5Arr: Mapper = (b, s) => {
	const r = narrow5Obj(b, s) as { id: unknown; a: unknown; b: unknown; name: unknown; ok: unknown };
	return [r.id, r.a, r.b, r.name, r.ok];
};

const pick = (cols: Col[], m: Record<string, Mapper>): Mapper => m[cols.length === 5 ? 'narrow5' : 'wide12']!;

run({
	name: 'v4 static per-shape (ceiling)',
	object: (cols) => pick(cols, { narrow5: narrow5Obj, wide12: wide12Obj }),
	array: (cols) => pick(cols, { narrow5: narrow5Arr, wide12: (b, s) => Object.values(wide12Obj(b, s) as object) }),
});
