// Minimal Buffer polyfill over Uint8Array, for runtimes that DON'T ship Buffer (Vercel Edge, browsers).
// It implements exactly the surface the driver uses. installBuffer() puts it in `globalThis.Buffer` where Buffer is
// absent or lacks part of that surface, so the core code is unchanged and runtimes with a full Buffer (Node/Bun/Deno/
// CF-nodejs_compat) keep theirs. The entries that run without Node compatibility (http, neon-http, aurora) call it
// when they create a client; @drizzle-team/postgres/buffer-polyfill calls it when imported.
//
// MiniBuffer IS a Uint8Array (so it flows into Web WritableStream writes unchanged and gets index
// access / iteration for free); multi-byte reads/writes go through a lazily-cached DataView.
import { addBrand } from './brand.ts';

const enc = new TextEncoder();
function toBase64(u: Uint8Array): string {
	let s = '';
	for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
	return btoa(s);
}
function fromBase64(s: string): Uint8Array {
	const b = s.replace(/[\s=]+/g, '').replace(/-/g, '+').replace(/_/g, '/');
	const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}
const isLatin1 = (encoding: string): boolean => encoding === 'latin1' || encoding === 'binary' || encoding === 'ascii';
const dec = new TextDecoder('utf-8', { ignoreBOM: true }); // keeps a leading BOM, as Buffer does
const HEX: string[] = [];
for (let i = 0; i < 256; i++) HEX.push(i.toString(16).padStart(2, '0'));

// Overrides Uint8Array's static from() with the Buffer.from surface
// Typed here rather than suppressed on the class: a suppression isn't emitted to the declarations.
const Uint8ArrayBase: Omit<Uint8ArrayConstructor, 'from'> & {
	new(length: number): Uint8Array;
	new(array: ArrayLike<number> | ArrayBuffer): Uint8Array;
	new(buffer: ArrayBufferLike, byteOffset?: number, length?: number): Uint8Array;
} = Uint8Array;

export class MiniBuffer extends Uint8ArrayBase {
	private _dv?: DataView;
	private dv(): DataView {
		return (this._dv ??= new DataView(this.buffer, this.byteOffset, this.byteLength));
	}

	// ---- statics the driver / codegen use ----
	static from(
		value: string | ArrayBuffer | ArrayLike<number> | Uint8Array,
		a?: number | string,
		b?: number,
	): MiniBuffer {
		if (typeof value === 'string') {
			const encoding = (a as string) || 'utf8';
			if (encoding === 'hex') {
				const out = new MiniBuffer(value.length >> 1);
				for (let i = 0; i < out.length; i++) out[i] = parseInt(value.substr(i * 2, 2), 16);
				return out;
			}
			if (encoding === 'base64' || encoding === 'base64url') {
				const u = fromBase64(value);
				return new MiniBuffer(u.buffer as ArrayBuffer, u.byteOffset, u.byteLength);
			}
			if (isLatin1(encoding)) {
				const out = new MiniBuffer(value.length);
				for (let i = 0; i < value.length; i++) out[i] = value.charCodeAt(i) & 0xff;
				return out;
			}
			// TextEncoder always allocates a FRESH, non-shared ArrayBuffer, but `.buffer` is typed
			// ArrayBufferLike (ArrayBuffer | SharedArrayBuffer) and the two stopped being interchangeable
			// once ArrayBuffer gained resize/transfer — so narrow it here rather than widen the constructor.
			const u = enc.encode(value);
			return new MiniBuffer(u.buffer as ArrayBuffer, u.byteOffset, u.byteLength); // utf8
		}
		if (value instanceof ArrayBuffer) return new MiniBuffer(value, (a as number) || 0, b); // VIEW (no copy) — matches Buffer.from(ab, off, len)
		const src = value as Uint8Array;
		const out = new MiniBuffer(src.length);
		out.set(src);
		return out; // copy
	}
	static alloc(size: number): MiniBuffer {
		return new MiniBuffer(size);
	} // Uint8Array zero-fills
	static allocUnsafe(size: number): MiniBuffer {
		return new MiniBuffer(size);
	}
	static concat(list: Uint8Array[], totalLength?: number): MiniBuffer {
		let len = totalLength;
		if (len === undefined) {
			len = 0;
			for (const b of list) len += b.length;
		}
		const out = new MiniBuffer(len);
		let o = 0;
		for (const b of list) {
			if (o + b.length > len) {
				out.set(b.subarray(0, len - o), o);
				break;
			}
			out.set(b, o);
			o += b.length;
		}
		return out;
	}
	static isBuffer(x: unknown): x is MiniBuffer {
		return x instanceof MiniBuffer;
	}
	static compare(a: Uint8Array, b: Uint8Array): number {
		const len = Math.min(a.length, b.length);
		for (let i = 0; i < len; i++) if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
		return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
	}
	static byteLength(str: string, encoding = 'utf8'): number {
		if (encoding === 'hex') return str.length >> 1;
		if (isLatin1(encoding)) return str.length;
		if (encoding === 'base64' || encoding === 'base64url') {
			// Node's estimate from the length, trailing padding off, as Buffer.byteLength gives it
			let n = str.length;
			if (str.charCodeAt(n - 1) === 0x3d) n--;
			if (n > 1 && str.charCodeAt(n - 1) === 0x3d) n--;
			return (n * 3) >>> 2;
		}
		return enc.encode(str).length;
	}

	// ---- big-endian reads ----
	readInt16BE(o = 0): number {
		return this.dv().getInt16(o, false);
	}
	readUInt16BE(o = 0): number {
		return this.dv().getUint16(o, false);
	}
	readInt32BE(o = 0): number {
		return this.dv().getInt32(o, false);
	}
	readUInt32BE(o = 0): number {
		return this.dv().getUint32(o, false);
	}
	readFloatBE(o = 0): number {
		return this.dv().getFloat32(o, false);
	}
	readDoubleBE(o = 0): number {
		return this.dv().getFloat64(o, false);
	}
	readBigInt64BE(o = 0): bigint {
		return this.dv().getBigInt64(o, false);
	}
	readBigUInt64BE(o = 0): bigint {
		return this.dv().getBigUint64(o, false);
	}
	readUInt8(o = 0): number {
		return this.dv().getUint8(o);
	}
	readInt8(o = 0): number {
		return this.dv().getInt8(o);
	}
	// ---- little-endian reads (geometry's WKB is little-endian) ----
	readUInt32LE(o = 0): number {
		return this.dv().getUint32(o, true);
	}
	readDoubleLE(o = 0): number {
		return this.dv().getFloat64(o, true);
	}

	// ---- big-endian writes (return the offset just past the written bytes, like Buffer) ----
	writeUInt8(v: number, o = 0): number {
		this[o] = v & 0xff;
		return o + 1;
	}
	writeInt16BE(v: number, o = 0): number {
		this.dv().setInt16(o, v, false);
		return o + 2;
	}
	writeUInt16BE(v: number, o = 0): number {
		this.dv().setUint16(o, v, false);
		return o + 2;
	}
	writeInt32BE(v: number, o = 0): number {
		this.dv().setInt32(o, v, false);
		return o + 4;
	}
	writeUInt32BE(v: number, o = 0): number {
		this.dv().setUint32(o, v, false);
		return o + 4;
	}
	writeFloatBE(v: number, o = 0): number {
		this.dv().setFloat32(o, v, false);
		return o + 4;
	}
	writeDoubleBE(v: number, o = 0): number {
		this.dv().setFloat64(o, v, false);
		return o + 8;
	}
	writeBigInt64BE(v: bigint, o = 0): number {
		this.dv().setBigInt64(o, v, false);
		return o + 8;
	}
	writeUInt32LE(v: number, o = 0): number {
		this.dv().setUint32(o, v, true);
		return o + 4;
	}
	writeDoubleLE(v: number, o = 0): number {
		this.dv().setFloat64(o, v, true);
		return o + 8;
	}
	writeBigUInt64BE(v: bigint, o = 0): number {
		this.dv().setBigUint64(o, v, false);
		return o + 8;
	}

	/** Buffer.prototype.write(string, offset?, length?, encoding?): the bytes written, no partial character. */
	write(str: string, a?: number | string, b?: number | string, c?: string): number {
		const offset = typeof a === 'number' ? a : 0;
		const length = typeof b === 'number' ? b : this.length - offset;
		const encoding = (typeof a === 'string' ? a : typeof b === 'string' ? b : c) || 'utf8';
		const room = Math.max(0, Math.min(length, this.length - offset));
		if (encoding === 'utf8' || encoding === 'utf-8') {
			return enc.encodeInto(str, this.subarray(offset, offset + room) as Uint8Array<ArrayBuffer>).written;
		}
		const bytes = isLatin1(encoding) || encoding === 'hex' || encoding === 'base64' || encoding === 'base64url'
			? MiniBuffer.from(str, encoding)
			: MiniBuffer.from(str);
		const n = Math.min(room, bytes.length);
		this.set(bytes.subarray(0, n), offset);
		return n;
	}

	// ---- misc ----
	copy(target: Uint8Array, targetStart = 0, sourceStart = 0, sourceEnd = this.length): number {
		const slice = this.subarray(sourceStart, sourceEnd);
		target.set(slice, targetStart);
		return slice.length;
	}
	override subarray(begin?: number, end?: number): MiniBuffer {
		return super.subarray(begin, end) as MiniBuffer;
	} // species keeps read methods
	// Node's internal slicers: the decoders pick them once, at load, if `Buffer.prototype` has them. With them here too,
	// that pick holds whether the polyfill went in before the decoders loaded or after.
	utf8Slice(start = 0, end = this.length): string {
		return dec.decode(this.subarray(start, end));
	}
	latin1Slice(start = 0, end = this.length): string {
		return this.toString('latin1', start, end);
	}
	/** Buffer.prototype.indexOf: a byte, or a sequence given as bytes or a string. Uint8Array's own compares one
	 *  element, so a sequence is never found. */
	override indexOf(value: number | string | Uint8Array, byteOffset = 0, encoding?: string): number {
		if (typeof value === 'number') return super.indexOf(value & 0xff, byteOffset);
		const needle = typeof value === 'string' ? MiniBuffer.from(value, encoding) : value;
		let i = byteOffset < 0 ? Math.max(0, this.length + byteOffset) : byteOffset;
		if (needle.length === 0) return Math.min(i, this.length);
		const first = needle[0]!;
		for (const last = this.length - needle.length; i <= last; i++) {
			i = super.indexOf(first, i);
			if (i === -1 || i > last) return -1;
			let j = 1;
			while (j < needle.length && this[i + j] === needle[j]) j++;
			if (j === needle.length) return i;
		}
		return -1;
	}
	override includes(value: number | string | Uint8Array, byteOffset = 0, encoding?: string): boolean {
		return this.indexOf(value, byteOffset, encoding) !== -1;
	}
	/** Buffer.prototype.compare: this[sourceStart, sourceEnd) against target[targetStart, targetEnd). */
	compare(
		target: Uint8Array,
		targetStart = 0,
		targetEnd = target.length,
		sourceStart = 0,
		sourceEnd = this.length,
	): number {
		return MiniBuffer.compare(this.subarray(sourceStart, sourceEnd), target.subarray(targetStart, targetEnd));
	}
	equals(other: Uint8Array): boolean {
		return MiniBuffer.compare(this, other) === 0;
	}
	// Buffer.prototype.toString(encoding?, start?, end?)
	override toString(encoding?: string, start = 0, end = this.length): string {
		const sub = this.subarray(start, end);
		if (encoding === 'hex') {
			let s = '';
			for (let i = 0; i < sub.length; i++) s += HEX[sub[i]!];
			return s;
		}
		if (isLatin1(encoding ?? '')) {
			let s = '';
			for (let i = 0; i < sub.length; i++) s += String.fromCharCode(sub[i]!);
			return s;
		}
		if (encoding === 'base64') return toBase64(sub);
		if (encoding === 'base64url') return toBase64(sub).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
		return dec.decode(sub); // utf8 (default)
	}
}

addBrand(MiniBuffer, 'MiniBuffer');

// Node's fast slicers are optional: the decoders check for them, and use toString without them.
const OPTIONAL = new Set(['constructor', 'dv', 'utf8Slice', 'latin1Slice']);
const STATICS = Object.getOwnPropertyNames(MiniBuffer).filter((k) =>
	typeof (MiniBuffer as unknown as Record<string, unknown>)[k] === 'function'
);
const METHODS = Object.getOwnPropertyNames(MiniBuffer.prototype).filter((k) => !OPTIONAL.has(k));

/** Whether `B` has the Buffer surface the driver uses: every method MiniBuffer implements, on the class and on
 *  its instances, and slices that keep them (as Buffer's subarray does). */
export function isCompatibleBuffer(B: unknown): boolean {
	if (typeof B !== 'function') return false;
	const statics = B as unknown as Record<string, unknown>;
	if (!STATICS.every((k) => typeof statics[k] === 'function')) return false;
	const proto = (B as { prototype?: Record<string, unknown> }).prototype;
	if (!proto || !METHODS.every((k) => typeof proto[k] === 'function')) return false;
	try {
		const b = (statics['alloc'] as (n: number) => Record<string, unknown> & { subarray(s: number): unknown })(2);
		return typeof (b.subarray(1) as Record<string, unknown>)['readUInt8'] === 'function';
	} catch {
		return false;
	}
}

/** Installs MiniBuffer as `globalThis.Buffer` where Buffer is missing or lacks what the driver uses */
export function installBuffer(): void {
	const g = globalThis as { Buffer?: unknown };
	if (!isCompatibleBuffer(g.Buffer)) g.Buffer = MiniBuffer;
}
