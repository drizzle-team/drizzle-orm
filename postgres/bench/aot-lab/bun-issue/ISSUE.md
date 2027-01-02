# `bun build --compile --aot`: a hot loop compiles 2× slower or faster depending on unrelated code elsewhere in the program

### What happens

In an AOT executable, the speed of a hot loop depends on code that the loop never touches. The repro below calls one small decoder function through a parameter, once per item. That's the shape of a database driver's row loop: one call site, one decoder per query. As written, the loop runs at about 10 ns per item. Either of two unrelated one-line edits makes the same loop run at about 22 ns:

- **EDIT 1:** delete the call to an unrelated loop that runs *after* the measured one. It shares a small helper, `i32`, with the decoder.
- **EDIT 2:** add a second function passed to the same parameter, in a branch that never runs.

Since EDIT 1 removes code that runs after the measurement, and EDIT 2 adds code that never runs, this is decided at build time.

Bun 1.5.0, macOS arm64 (Apple Silicon). Best of 15 runs × 200 passes over 1000 items, 3 rounds:

| build | `perRow(rowA)` ns per item |
|---|---:|
| `bun repro.ts` (JIT), any variant | 5.7–5.9 |
| AOT, as written | **10.3–12.0** |
| AOT, EDIT 1 | 21.1–21.6 |
| AOT, EDIT 2 | 21.5–21.9 |

`--explain` doesn't show the difference. All three builds report at most one note, the same one: "The compiler can't prove that this element exists" at `out[r] = f(...)`. The EDIT 1 build reports none.

### Repro

```ts
// bun build --compile --aot: the same hot loop compiles 2× slower or faster depending on unrelated code elsewhere.
//   bun repro.ts                                              # JIT
//   bun build --compile --aot repro.ts --outfile r && ./r     # AOT
// As is, perRow(rowA) takes ~10 ns/row under AOT. Each edit below, alone, makes it ~22 ns/row:
//   EDIT 1: delete the line marked EDIT 1 (an unrelated loop, timed after rowA)
//   EDIT 2: uncomment the line marked EDIT 2 (a second callee for perRow, in a branch that never runs)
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
```

### What we checked along the way (each measured on its own, AOT)

These all looked like suspects in the full driver; none explains the 2× swing:

- **`Buffer` vs `Uint8Array`**, both as the declared type and as the value: no difference.
- **`b.readInt32BE(o)` on a `Buffer`:** fast, 0.5 ns per read (JIT 0.7). A fixed-offset loop with byte math matches the JIT too.
- **`number | null` vs `number` values in the row object:** 9.2 vs 8.9 ns.
- **Typed parameters** on the decoder, with the whole module type-checked by the AOT build: no change.

### Why it matters

A database driver decodes every result row by calling the current query's decoder through one call site. That site always sees many decoders, so a real driver is in the slow state of EDIT 2. In our Postgres driver, 1000-row queries use 1.05–1.45× the JIT's client CPU under AOT, even with the row decoders compiled into the executable instead of built with `new Function`.

### Questions

1. Is this an inlining or specialization decision made across the whole program? If so, is there a supported way to keep a hot call like `f(buf, starts[r])` on the fast path when `f` has several possible callees?
2. Could `--explain` say when a function was compiled the slow way because of what other code does? Today the three builds report the same notes, or none.
3. This looks related to #50336 (a type/shape profile recorded on the JIT, read by the AOT build): such a profile would show which callees a call site really sees, and how often.
