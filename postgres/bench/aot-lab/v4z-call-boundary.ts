// v4z — is it the CALL into the mapper? One straight-line narrow5 mapper, timed two ways in this file:
//   direct    the loop calls `m` by name (the compiler can see and inline the callee)
//   indirect  the loop calls whatever function a variable holds (one of two mappers: the AOT docs' "many-functions")
// Self-contained timing (not harness.ts) so the call site is under control.
import { bool, i32, utf8 } from './cells.ts';
import { makeData } from './data.ts';

const data = makeData('narrow5');
const chunk = data.chunk, starts = data.starts, N = data.rows;
const MS = 1500;
const LABEL = process.argv.find((a) => a.startsWith('--label='))?.slice(8) ?? 'jit';

function m(b: Buffer, s: number): unknown {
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
}
function m2(b: Buffer, s: number): unknown {
	return [b[s], s];
}

const out: unknown[] = new Array(N);
const direct = () => {
	for (let r = 0; r < N; r++) out[r] = m(chunk, starts[r]!);
	return out.length;
};
let held: (b: Buffer, s: number) => unknown = process.argv.includes('--never') ? m2 : m;
const indirect = () => {
	const f = held;
	for (let r = 0; r < N; r++) out[r] = f(chunk, starts[r]!);
	return out.length;
};

let cs = 0;
for (const [name, fn] of [['direct', direct], ['indirect', indirect]] as const) {
	const wEnd = performance.now() + MS / 3;
	while (performance.now() < wEnd) cs += fn();
	const xs: number[] = [];
	const end = performance.now() + MS;
	while (performance.now() < end) {
		const t = Bun.nanoseconds();
		cs += fn();
		xs.push((Bun.nanoseconds() - t) / N);
	}
	xs.sort((a, b) => a - b);
	console.log(JSON.stringify({ label: LABEL, call: name, ns_per_row: +xs[xs.length >> 1]!.toFixed(1) }));
}
if (JSON.stringify(out[0]) !== JSON.stringify(data.expected[0])) throw new Error('mismatch');
if (cs === -1) held = m2;
