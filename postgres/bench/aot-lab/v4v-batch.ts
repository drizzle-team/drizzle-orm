// v4v — per-ROW call vs per-BATCH call. Identical straight-line narrow5 decode:
//   row    out[r] = m(b, starts[r]) for each row (a call per row — every other variant does this)
//   batch  mAll(b, starts, n, out): the row loop lives INSIDE the mapper (one call per batch)
import { makeData } from './data.ts';

const data = makeData('narrow5');
const bytes: Uint8Array = data.chunk, starts = data.starts, N = data.rows;
const LABEL = process.argv.find((a) => a.startsWith('--label='))?.slice(8) ?? 'jit';
type Sl = Uint8Array & { utf8Slice(s: number, e: number): string };

const i32 = (b: Uint8Array, o: number): number => (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;

function m(b: Uint8Array, s: number): unknown {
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
	const name = l === -1 ? null : (b as Sl).utf8Slice(o, o + l);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const ok = l === -1 ? null : b[o] === 116;
	return { id, a, b: bb, name, ok };
}

function mAll(b: Uint8Array, st: Int32Array, n: number, out: unknown[]): void {
	for (let r = 0; r < n; r++) {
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
		const name = l === -1 ? null : (b as Sl).utf8Slice(o, o + l);
		o += l < 0 ? 0 : l;
		l = i32(b, o);
		o += 4;
		const ok = l === -1 ? null : b[o] === 116;
		out[r] = { id, a, b: bb, name, ok };
	}
}

// batch, but the bytes come from the module-level const instead of a parameter
function mAllConst(st: Int32Array, n: number, out: unknown[]): void {
	for (let r = 0; r < n; r++) {
		let o = st[r]! + 2;
		let l = i32(bytes, o);
		o += 4;
		const id = l === -1 ? null : i32(bytes, o);
		o += l < 0 ? 0 : l;
		l = i32(bytes, o);
		o += 4;
		const a = l === -1 ? null : i32(bytes, o);
		o += l < 0 ? 0 : l;
		l = i32(bytes, o);
		o += 4;
		const bb = l === -1 ? null : i32(bytes, o);
		o += l < 0 ? 0 : l;
		l = i32(bytes, o);
		o += 4;
		const name = l === -1 ? null : (bytes as Sl).utf8Slice(o, o + l);
		o += l < 0 ? 0 : l;
		l = i32(bytes, o);
		o += 4;
		const ok = l === -1 ? null : bytes[o] === 116;
		out[r] = { id, a, b: bb, name, ok };
	}
}

const out: unknown[] = new Array(N);
const passes = {
	batchConst: () => mAllConst(starts, N, out),
	row: () => {
		for (let r = 0; r < N; r++) out[r] = m(bytes, starts[r]!);
	},
	batch: () => mAll(bytes, starts, N, out),
};
for (const [name, pass] of Object.entries(passes)) {
	const wEnd = performance.now() + 500;
	while (performance.now() < wEnd) pass();
	const xs: number[] = [];
	const end = performance.now() + 1500;
	while (performance.now() < end) {
		const t = Bun.nanoseconds();
		pass();
		xs.push((Bun.nanoseconds() - t) / N);
	}
	xs.sort((a, b) => a - b);
	if (JSON.stringify(out) !== JSON.stringify(data.expected)) throw new Error('mismatch ' + name);
	console.log(JSON.stringify({ label: LABEL, call: name, ns_per_row: +xs[xs.length >> 1]!.toFixed(1) }));
}
