// Cell decoders from first principles: byte math on a Uint8Array, no Buffer read methods. Text uses
// Buffer's utf8Slice (the fastest UTF-8 -> string in Bun under the JIT); variants that avoid Buffer
// entirely use utf8Manual. Kind codes for switch dispatch: see KIND.
import type { Col } from './data.ts';

export const KIND = { int4: 1, int8: 2, f64: 3, text: 4, bool: 5, uuid: 6 } as const;
export const kindsOf = (cols: Col[]): Int32Array => Int32Array.from(cols.map((c) => KIND[c.kind]));

export type Sliceable = Buffer & { utf8Slice(s: number, e: number): string };

export const i32 = (b: Uint8Array, o: number): number =>
	(b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;
export const i64num = (b: Uint8Array, o: number): number => i32(b, o) * 4294967296 + (i32(b, o + 4) >>> 0);

// f64: copy the 8 bytes reversed into a scratch typed array, read it as a double (no DataView per cell)
const F = new Float64Array(1);
const FB = new Uint8Array(F.buffer);
export const f64 = (b: Uint8Array, o: number): number => {
	FB[0] = b[o + 7]!;
	FB[1] = b[o + 6]!;
	FB[2] = b[o + 5]!;
	FB[3] = b[o + 4]!;
	FB[4] = b[o + 3]!;
	FB[5] = b[o + 2]!;
	FB[6] = b[o + 1]!;
	FB[7] = b[o]!;
	return F[0]!;
};

export const utf8 = (b: Buffer, o: number, l: number): string => (b as Sliceable).utf8Slice(o, o + l);

// UTF-8 without Buffer: ASCII fast path by char codes, TextDecoder for the rest
const td = new TextDecoder();
export const utf8Manual = (b: Uint8Array, o: number, l: number): string => {
	const e = o + l;
	for (let p = o; p < e; p++) if (b[p]! > 127) return td.decode(b.subarray(o, e));
	let s = '';
	for (let p = o; p < e; p++) s += String.fromCharCode(b[p]!);
	return s;
};

export const bool = (b: Uint8Array, o: number): boolean => b[o] === 116;

const HEX: string[] = [];
for (let i = 0; i < 256; i++) HEX.push((i < 16 ? '0' : '') + i.toString(16));
export const uuid = (b: Uint8Array, o: number): string =>
	HEX[b[o]!]! + HEX[b[o + 1]!]! + HEX[b[o + 2]!]! + HEX[b[o + 3]!]! + '-' + HEX[b[o + 4]!]! + HEX[b[o + 5]!]! + '-'
	+ HEX[b[o + 6]!]! + HEX[b[o + 7]!]! + '-' + HEX[b[o + 8]!]! + HEX[b[o + 9]!]! + '-' + HEX[b[o + 10]!]!
	+ HEX[b[o + 11]!]! + HEX[b[o + 12]!]! + HEX[b[o + 13]!]! + HEX[b[o + 14]!]! + HEX[b[o + 15]!]!;

/** One cell by kind, every decoder called by name (the AOT docs' advice for a fixed set of functions). */
export function cell(k: number, b: Buffer, o: number, l: number): unknown {
	switch (k) {
		case 1:
			return i32(b, o);
		case 2:
			return i64num(b, o);
		case 3:
			return f64(b, o);
		case 4:
			return utf8(b, o, l);
		case 5:
			return bool(b, o);
		default:
			return uuid(b, o);
	}
}
