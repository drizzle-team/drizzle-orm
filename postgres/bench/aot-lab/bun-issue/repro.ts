// bun build --compile --aot: the same hot loop compiles 2× slower or faster depending on unrelated code elsewhere.
//   bun repro.ts                                              # JIT
//   bun build --compile --aot repro.ts --outfile r && ./r     # AOT
// As is, perRow(rowA) takes ~10 ns/row under AOT. Each edit below, alone, makes it ~22 ns/row:
//   EDIT 1: delete the line marked EDIT 1 (an unrelated loop, timed after rowA)
//   EDIT 2: uncomment the line marked EDIT 2 (a second callee for perRow, in a branch that never runs)
// The decoders are written the way the driver generates them (comma expressions, a callee that never runs):
// the timing depends on that shape, so the lint rules against it stay off here
/* oxlint-disable no-unused-expressions, no-unused-vars */
const ROWS = 1000;
// a database row, reduced: per row, 3 cells of (int32 length = 4, int32 value)
const parts: number[] = [];
const starts = new Int32Array(ROWS);
for (let r = 0; r < ROWS; r++) {
	starts[r] = parts.length;
	for (let c = 0; c < 3; c++) parts.push(0, 0, 0, 4, 0, 0, (r >> 8) & 255, (r + c) & 255);
}
const buf = new Uint8Array(parts);

// big-endian int32 at o
const i32 = (b: Uint8Array, o: number): number => (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;

// two row decoders of the same kind (a driver has one per query); a length of -1 is NULL
function rowA(b: Uint8Array, s: number): unknown {
	let o = s, l = 0;
	l = i32(b, o), o += 4;
	let v0: number | null = null;
	if (l !== -1) v0 = i32(b, o), o += l;
	l = i32(b, o), o += 4;
	let v1: number | null = null;
	if (l !== -1) v1 = i32(b, o), o += l;
	l = i32(b, o), o += 4;
	let v2: number | null = null;
	if (l !== -1) v2 = i32(b, o), o += l;
	return { id: v0, a: v1, b: v2 };
}
function rowB(b: Uint8Array, s: number): unknown {
	let o = s, l = 0;
	l = i32(b, o), o += 4;
	let v0: number | null = null;
	if (l !== -1) v0 = i32(b, o), o += l;
	l = i32(b, o), o += 4;
	let v1: number | null = null;
	if (l !== -1) v1 = i32(b, o), o += l;
	l = i32(b, o), o += 4;
	let v2: number | null = null;
	if (l !== -1) v2 = i32(b, o), o += l;
	return { x: v0, y: v1, z: v2 };
}

const out: unknown[] = new Array(ROWS);
function perRow(f: (b: Uint8Array, s: number) => unknown): number {
	for (let r = 0; r < ROWS; r++) out[r] = f(buf, starts[r]!);
	return out.length;
}

// an unrelated loop over the same cells, summing them
function rowSum(b: Uint8Array, s: number): number {
	let o = s, t = 0;
	for (let c = 0; c < 3; c++) {
		const l = i32(b, o);
		o += 4;
		if (l !== -1) t = (t + i32(b, o)) | 0;
		o += l;
	}
	return t;
}
let sink = 0;
function perRowSum(): number {
	for (let r = 0; r < ROWS; r++) sink = (sink + rowSum(buf, starts[r]!)) | 0;
	return sink;
}

function time(name: string, run: () => number): void {
	let best = Infinity;
	for (let k = 0; k < 15; k++) {
		const t = Bun.nanoseconds();
		for (let i = 0; i < 200; i++) run();
		best = Math.min(best, (Bun.nanoseconds() - t) / (200 * ROWS));
	}
	console.log(`${name.padEnd(16)} ${best.toFixed(1).padStart(6)} ns/row`);
}

console.log(`Bun ${Bun.version}, ${Object.isExtensible(Object.prototype) ? 'JIT' : 'AOT executable'}`);
time('perRow(rowA)', () => perRow(rowA));
time('sum', perRowSum); // EDIT 1
if (process.argv.includes('--never')) {
	// time('perRow(rowB)', () => perRow(rowB)); // EDIT 2
}
