// Where does an interpreted row mapper spend its time under Bun AOT? Synthetic DataRow bodies in the format the
// driver really gets for `select int4,int4,int4,text,bool` on a prepared statement (int4 BINARY, text/bool TEXT),
// 1000 rows packed in ONE buffer like a socket chunk. Each variant adds one cost on top of the previous one,
// plus an upper bound: a hand-written mapper for this exact shape (what build-time codegen would emit).
//   bun bench/aot-anatomy.bench.ts
//   bun build --compile --aot bench/aot-anatomy.bench.ts --outfile /tmp/an && /tmp/an
import { buildDecoders, type CodegenCol } from '../src/decode.ts';
import { buildMapperFactory } from '../src/mapper.ts';

const N = 1000;
const MS = Number(process.argv.find((a) => a.startsWith('--ms='))?.slice(5) ?? 1500);
const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',');

// ---- build the chunk: N DataRow bodies back to back; starts[] = body start offsets ----
const parts: Buffer[] = [];
const starts = new Int32Array(N);
let at = 0;
for (let g = 1; g <= N; g++) {
	const name = Buffer.from('name_' + g, 'utf8');
	const ok = Buffer.from(g % 2 === 0 ? 't' : 'f');
	const body = Buffer.alloc(2 + 3 * 8 + 4 + name.length + 4 + 1);
	let o = 0;
	body.writeInt16BE(5, o);
	o += 2;
	for (const v of [g, g * 2, g * 3]) {
		body.writeInt32BE(4, o);
		body.writeInt32BE(v, o + 4);
		o += 8;
	}
	body.writeInt32BE(name.length, o);
	name.copy(body, o + 4);
	o += 4 + name.length;
	body.writeInt32BE(1, o);
	ok.copy(body, o + 4);
	starts[g - 1] = at;
	at += body.length;
	parts.push(body);
}
const chunk: Buffer = Buffer.concat(parts);
const u8: Uint8Array = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);

const cols: CodegenCol[] = [
	{ name: 'id', oid: 23, format: 'binary' },
	{ name: 'a', oid: 23, format: 'binary' },
	{ name: 'b', oid: 23, format: 'binary' },
	{ name: 'name', oid: 25 },
	{ name: 'ok', oid: 16 },
];
const names = cols.map((c) => c.name);
const decoders = buildDecoders();
const current = buildMapperFactory('interpreted')(cols, 'object', decoders);
const currentArr = buildMapperFactory('interpreted')(cols, 'array', decoders);

type Sl = Buffer & { utf8Slice(s: number, e: number): string; latin1Slice(s: number, e: number): string };
const td = new TextDecoder();

// ---- variants: each returns a checksum so nothing is dead code ----
type V = () => number;
const variants: Record<string, V> = {};

// 0. walk only: read each cell length and skip it
variants['0 walk lengths (Buffer)'] = () => {
	let x = 0;
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		for (let i = 0; i < 5; i++) {
			const l = (chunk[o]! << 24) | (chunk[o + 1]! << 16) | (chunk[o + 2]! << 8) | chunk[o + 3]!;
			o += 4 + (l < 0 ? 0 : l);
			x += l;
		}
	}
	return x;
};
variants['0 walk lengths (Uint8Array)'] = () => {
	let x = 0;
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		for (let i = 0; i < 5; i++) {
			const l = (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!;
			o += 4 + (l < 0 ? 0 : l);
			x += l;
		}
	}
	return x;
};

// 1. decode ints only (no strings, no rows)
variants['1 +ints inline (Uint8Array)'] = () => {
	let x = 0;
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		for (let i = 0; i < 3; i++) {
			o += 4;
			x += (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!;
			o += 4;
		}
	}
	return x;
};
variants['1 +ints readInt32BE (Buffer)'] = () => {
	let x = 0;
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		for (let i = 0; i < 3; i++) {
			o += 4;
			x += chunk.readInt32BE(o);
			o += 4;
		}
	}
	return x;
};

// 2. string decode choices for the text cell
const textAt = (r: number) => {
	const o = starts[r]! + 2 + 24;
	return [o + 4, (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!] as const;
};
const textPos = Array.from({ length: N }, (_, r) => textAt(r));
variants['2 text: Buffer.utf8Slice'] = () => {
	let x = 0;
	for (let r = 0; r < N; r++) {
		const [o, l] = textPos[r]!;
		x += (chunk as Sl).utf8Slice(o, o + l).length;
	}
	return x;
};
variants['2 text: Buffer.latin1Slice'] = () => {
	let x = 0;
	for (let r = 0; r < N; r++) {
		const [o, l] = textPos[r]!;
		x += (chunk as Sl).latin1Slice(o, o + l).length;
	}
	return x;
};
variants['2 text: TextDecoder(subarray)'] = () => {
	let x = 0;
	for (let r = 0; r < N; r++) {
		const [o, l] = textPos[r]!;
		x += td.decode(u8.subarray(o, o + l)).length;
	}
	return x;
};
variants['2 text: fromCharCode loop (ascii)'] = () => {
	let x = 0;
	for (let r = 0; r < N; r++) {
		const [o, l] = textPos[r]!;
		let s = '';
		for (let p = o; p < o + l; p++) s += String.fromCharCode(u8[p]!);
		x += s.length;
	}
	return x;
};

// 3. full decode into a reused scratch array — no row allocation; decoders called indirectly vs by name
const scratch: unknown[] = [null, null, null, null, null];
const decInt = (b: Uint8Array, o: number): number => (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;
const decText = (b: Buffer, o: number, l: number): string => (b as Sl).utf8Slice(o, o + l);
const decBool = (b: Uint8Array, o: number): boolean => b[o] === 116;
type Cell = (b: Buffer, o: number, l: number) => unknown;
const dArr: Cell[] = [decInt, decInt, decInt, decText, decBool];
variants['3 decode→scratch, indirect d[i]()'] = () => {
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		for (let i = 0; i < 5; i++) {
			const l = (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!;
			o += 4;
			if (l === -1) scratch[i] = null;
			else {
				scratch[i] = dArr[i]!(chunk, o, l);
				o += l;
			}
		}
	}
	return scratch.length;
};
const kinds = new Int32Array([1, 1, 1, 2, 3]);
variants['3 decode→scratch, switch by name'] = () => {
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		for (let i = 0; i < 5; i++) {
			const l = (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!;
			o += 4;
			if (l === -1) {
				scratch[i] = null;
				continue;
			}
			switch (kinds[i]) {
				case 1:
					scratch[i] = decInt(u8, o);
					break;
				case 2:
					scratch[i] = decText(chunk, o, l);
					break;
				default:
					scratch[i] = decBool(u8, o);
			}
			o += l;
		}
	}
	return scratch.length;
};

// 4. rows: array per row / object per row with computed keys / Map per row
const sink: unknown[] = new Array(N);
variants['4 array rows (switch)'] = () => {
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		const row = new Array(5);
		for (let i = 0; i < 5; i++) {
			const l = (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!;
			o += 4;
			if (l === -1) {
				row[i] = null;
				continue;
			}
			switch (kinds[i]) {
				case 1:
					row[i] = decInt(u8, o);
					break;
				case 2:
					row[i] = decText(chunk, o, l);
					break;
				default:
					row[i] = decBool(u8, o);
			}
			o += l;
		}
		sink[r] = row;
	}
	return sink.length;
};
variants['4 object rows, computed keys (switch)'] = () => {
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		const row: Record<string, unknown> = {};
		for (let i = 0; i < 5; i++) {
			const l = (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!;
			o += 4;
			let v: unknown = null;
			if (l !== -1) {
				switch (kinds[i]) {
					case 1:
						v = decInt(u8, o);
						break;
					case 2:
						v = decText(chunk, o, l);
						break;
					default:
						v = decBool(u8, o);
				}
				o += l;
			}
			row[names[i]!] = v;
		}
		sink[r] = row;
	}
	return sink.length;
};
variants['4 object rows, values first then keys'] = () => {
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		for (let i = 0; i < 5; i++) {
			const l = (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!;
			o += 4;
			if (l === -1) {
				scratch[i] = null;
				continue;
			}
			switch (kinds[i]) {
				case 1:
					scratch[i] = decInt(u8, o);
					break;
				case 2:
					scratch[i] = decText(chunk, o, l);
					break;
				default:
					scratch[i] = decBool(u8, o);
			}
			o += l;
		}
		const row: Record<string, unknown> = {};
		for (let i = 0; i < 5; i++) row[names[i]!] = scratch[i];
		sink[r] = row;
	}
	return sink.length;
};

// 5. upper bound: hand-written for THIS shape — static keys, direct decode (= build-time generated mapper)
class Row5 {
	constructor(
		public id: number,
		public a: number,
		public b: number,
		public name: string | null,
		public ok: boolean | null,
	) {}
}
const staticCell = (o: number) => (u8[o]! << 24) | (u8[o + 1]! << 16) | (u8[o + 2]! << 8) | u8[o + 3]!;
variants['5 static literal (hand-written shape)'] = () => {
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		const id = staticCell(o + 4);
		o += 8;
		const a = staticCell(o + 4);
		o += 8;
		const b = staticCell(o + 4);
		o += 8;
		const ln = staticCell(o);
		o += 4;
		const name = ln === -1 ? null : (chunk as Sl).utf8Slice(o, o + ln);
		o += ln < 0 ? 0 : ln;
		const lb = staticCell(o);
		o += 4;
		const ok = lb === -1 ? null : u8[o] === 116;
		sink[r] = { id, a, b, name, ok };
	}
	return sink.length;
};
variants['5 static class instance'] = () => {
	for (let r = 0; r < N; r++) {
		let o = starts[r]! + 2;
		const id = staticCell(o + 4);
		o += 8;
		const a = staticCell(o + 4);
		o += 8;
		const b = staticCell(o + 4);
		o += 8;
		const ln = staticCell(o);
		o += 4;
		const name = ln === -1 ? null : (chunk as Sl).utf8Slice(o, o + ln);
		o += ln < 0 ? 0 : ln;
		const lb = staticCell(o);
		o += 4;
		sink[r] = new Row5(id, a, b, name, lb === -1 ? null : u8[o] === 116);
	}
	return sink.length;
};

// 6. the driver's current interpreted mappers, same chunk
variants['6 driver interpreted (object)'] = () => {
	for (let r = 0; r < N; r++) sink[r] = current(chunk, starts[r]!);
	return sink.length;
};
variants['6 driver interpreted (array)'] = () => {
	for (let r = 0; r < N; r++) sink[r] = currentArr(chunk, starts[r]!);
	return sink.length;
};

// correctness: object variants agree with the driver
const objOf = (v: V) => {
	v();
	return JSON.stringify(sink);
};
const ref = objOf(variants['6 driver interpreted (object)']!);
for (
	const k of [
		'4 object rows, computed keys (switch)',
		'4 object rows, values first then keys',
		'5 static literal (hand-written shape)',
	]
) {
	if (objOf(variants[k]!) !== ref) throw new Error('mismatch: ' + k);
}

const label = process.argv.find((a) => a.startsWith('--label='))?.slice(8) ?? 'run';
let cs = 0;
for (const [name, v] of Object.entries(variants)) {
	if (ONLY && !ONLY.some((p) => name.startsWith(p))) continue;
	const wEnd = performance.now() + MS / 3;
	while (performance.now() < wEnd) cs += v();
	const samples: number[] = [];
	const end = performance.now() + MS;
	while (performance.now() < end) {
		const t = Bun.nanoseconds();
		cs += v();
		samples.push((Bun.nanoseconds() - t) / N);
	}
	samples.sort((a, b) => a - b);
	console.log(JSON.stringify({ label, variant: name, ns_per_row: +samples[samples.length >> 1]!.toFixed(1) }));
}
if (cs === -1) console.log(cs);
process.exit(0);
