// v4x — why is the hand-written static mapper slow under AOT? Same straight-line decode as v4 (narrow5 only);
// the build mode picks how the row is made:
//   V4X=lit      object literal with typed locals (= v4)
//   V4X=unknown  object literal, every local typed unknown
//   V4X=stores   empty {} then static-name stores row.id = …
//   V4X=arr      array literal [id, a, b, name, ok]
// Run as separate builds: --define V4X='"lit"' etc. (run-probes.sh)
import { bool, i32, utf8 } from './cells.ts';
import type { Mapper } from './harness.ts';
import { run } from './harness.ts';

declare const V4X: string;

const lit: Mapper = (b, s) => {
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

const unknownLit: Mapper = (b, s) => {
	let o = s + 2;
	let l = i32(b, o);
	o += 4;
	const id: unknown = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const a: unknown = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const bb: unknown = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const name: unknown = l === -1 ? null : utf8(b, o, l);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const ok: unknown = l === -1 ? null : bool(b, o);
	const row: Record<string, unknown> = { id, a, b: bb, name, ok };
	return row;
};

const stores: Mapper = (b, s) => {
	let o = s + 2;
	const row: Record<string, unknown> = {};
	let l = i32(b, o);
	o += 4;
	row.id = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	row.a = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	row.b = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	row.name = l === -1 ? null : utf8(b, o, l);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	row.ok = l === -1 ? null : bool(b, o);
	return row;
};

const arr: Mapper = (b, s) => {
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
	return [id, a, bb, name, ok];
};

const which = typeof V4X === 'string' ? V4X : 'lit';
const object = which === 'unknown' ? unknownLit : which === 'stores' ? stores : which === 'arr' ? null : lit;
run({
	name: `v4x static ${which}`,
	shapes: ['narrow5'],
	...(object ? { object: () => object } : { array: () => arr }),
});
