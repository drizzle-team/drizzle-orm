// v4w — does the AOT compiler need to SEE where the bytes object was made? The same straight-line narrow5
// mapper over the same bytes, built twice:
//   --define V4W='"builtin"'  reads the Buffer that Buffer.concat returned ("can't tell what it returns")
//   --define V4W='"own"'      reads `new Uint8Array(buf.buffer, off, len)` made in this file — once per chunk,
//                             as a driver would wrap each socket chunk
// No Buffer method anywhere (text via utf8Manual), so the object's origin is the only difference.
import { makeData } from './data.ts';

declare const V4W: string;
const data = makeData('narrow5');
const OWN = typeof V4W === 'string' && V4W === 'own';
const bytes: Uint8Array = OWN
	? new Uint8Array(data.chunk.buffer, data.chunk.byteOffset, data.chunk.byteLength)
	: data.chunk;
const starts = data.starts, N = data.rows;
const LABEL = process.argv.find((a) => a.startsWith('--label='))?.slice(8) ?? 'jit';

const i32 = (b: Uint8Array, o: number): number => (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;
const td = new TextDecoder();
const text = (b: Uint8Array, o: number, l: number): string => {
	const e = o + l;
	for (let p = o; p < e; p++) if (b[p]! > 127) return td.decode(b.subarray(o, e));
	let s = '';
	for (let p = o; p < e; p++) s += String.fromCharCode(b[p]!);
	return s;
};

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
	const name = l === -1 ? null : text(b, o, l);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const ok = l === -1 ? null : b[o] === 116;
	return { id, a, b: bb, name, ok };
}

const out: unknown[] = new Array(N);
const pass = () => {
	for (let r = 0; r < N; r++) out[r] = m(bytes, starts[r]!);
	return out.length;
};
let cs = 0;
const wEnd = performance.now() + 500;
while (performance.now() < wEnd) cs += pass();
const xs: number[] = [];
const end = performance.now() + 1500;
while (performance.now() < end) {
	const t = Bun.nanoseconds();
	cs += pass();
	xs.push((Bun.nanoseconds() - t) / N);
}
xs.sort((a, b) => a - b);
if (JSON.stringify(out) !== JSON.stringify(data.expected)) throw new Error('mismatch');
console.log(
	JSON.stringify({
		label: LABEL,
		bytes: OWN ? 'own Uint8Array' : 'builtin Buffer',
		ns_per_row: +xs[xs.length >> 1]!.toFixed(1),
	}),
);
if (cs === -1) console.log(cs);
