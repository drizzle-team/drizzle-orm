// Verifies MiniBuffer (the edge/browser Buffer polyfill) is byte-for-byte faithful to native Buffer
// across exactly the surface the driver uses. Run under Node/Bun where BOTH exist, comparing outputs.
import { describe, expect, test } from 'bun:test';
import { isCompatibleBuffer, MiniBuffer } from '../../src/mini-buffer.ts';

const bytesEqual = (a: Uint8Array, b: Uint8Array) => {
	expect([...a]).toEqual([...b]);
};

describe('MiniBuffer.from parity', () => {
	test('utf8 / hex / latin1 strings', () => {
		for (const s of ['café 😀 €', 'plain', '']) bytesEqual(MiniBuffer.from(s), Buffer.from(s));
		bytesEqual(MiniBuffer.from('deadbeef00ff', 'hex'), Buffer.from('deadbeef00ff', 'hex'));
		bytesEqual(MiniBuffer.from('\x00\x7f\xff\xa9', 'latin1'), Buffer.from('\x00\x7f\xff\xa9', 'latin1'));
	});
	test('ArrayBuffer view (no copy) matches Buffer.from(ab, off, len)', () => {
		const ab = new Uint8Array([9, 8, 7, 6, 5, 4]).buffer;
		bytesEqual(MiniBuffer.from(ab, 2, 3), Buffer.from(ab, 2, 3));
		const mb = MiniBuffer.from(ab, 0, 6);
		mb[0] = 42; // view: mutation writes through to ab
		expect(new Uint8Array(ab)[0]).toBe(42);
	});
	test('from Uint8Array copies', () => {
		const src = new Uint8Array([1, 2, 3]);
		const mb = MiniBuffer.from(src);
		mb[0] = 99;
		expect(src[0]).toBe(1); // copy, not view
	});
});

describe('MiniBuffer big-endian reads match Buffer', () => {
	// a native buffer with crafted + patterned bytes, then a MiniBuffer over identical bytes
	const nat = Buffer.alloc(24);
	nat.writeInt32BE(-123456, 0);
	nat.writeUInt32BE(0xdeadbeef, 4);
	nat.writeInt16BE(-4242, 8);
	nat.writeFloatBE(Math.fround(3.14159), 10);
	nat.writeDoubleBE(Math.PI, 14);
	const mb = MiniBuffer.from(nat);
	test.each(
		[['readInt16BE', 8], ['readUInt16BE', 8], ['readInt32BE', 0], ['readUInt32BE', 4], ['readFloatBE', 10], [
			'readDoubleBE',
			14,
		]] as const,
	)(
		'%s @ %i',
		(m, off) => {
			expect((mb as any)[m](off)).toBe((nat as any)[m](off));
		},
	);
	test('readBigInt64BE', () => {
		const n = Buffer.alloc(8);
		n.writeBigInt64BE(9223372036854775807n, 0);
		expect(MiniBuffer.from(n).readBigInt64BE(0)).toBe(n.readBigInt64BE(0));
	});
});

describe('MiniBuffer writes match Buffer', () => {
	test('each write* produces identical bytes and return offset', () => {
		const size = 40;
		const mb = MiniBuffer.alloc(size), nat = Buffer.alloc(size);
		const ops: Array<[string, unknown, number]> = [
			['writeUInt8', 200, 0],
			['writeInt16BE', -1000, 1],
			['writeUInt16BE', 60000, 3],
			['writeInt32BE', -70000, 5],
			['writeUInt32BE', 0xcafebabe, 9],
			['writeFloatBE', Math.fround(2.5), 13],
			// oxlint-disable-next-line no-loss-of-precision -- String(1e-300) is '1e-300', so nothing is lost
			['writeDoubleBE', 1e-300, 17],
			['writeBigInt64BE', -42n, 25],
		];
		for (const [m, v, off] of ops) {
			const rMb = (mb as any)[m](v, off), rNat = (nat as any)[m](v, off);
			expect(rMb).toBe(rNat); // Buffer write* returns the next offset
		}
		bytesEqual(mb, nat);
	});
});

describe('MiniBuffer misc', () => {
	test('toString utf8/hex/latin1 with ranges', () => {
		const nat = Buffer.from('héllo wörld', 'utf8');
		const mb = MiniBuffer.from(nat);
		expect(mb.toString()).toBe(nat.toString());
		expect(mb.toString('utf8', 1, 5)).toBe(nat.toString('utf8', 1, 5));
		expect(mb.toString('hex')).toBe(nat.toString('hex'));
		expect(mb.toString('latin1')).toBe(nat.toString('latin1'));
	});
	test('utf8 keeps a leading BOM, as Buffer does', () => {
		const mb = MiniBuffer.from('\uFEFFtext');
		expect(mb.toString()).toBe('\uFEFFtext');
		expect(mb.toString('utf8', 0, 6)).toBe('\uFEFFtex');
		expect(mb.utf8Slice(0, mb.length)).toBe('\uFEFFtext');
	});
	test('copy / concat / isBuffer / byteLength / indexOf / subarray', () => {
		const a = MiniBuffer.from([1, 2, 3, 4]);
		const target = MiniBuffer.alloc(4);
		a.copy(target, 1, 0, 3);
		bytesEqual(target, Buffer.from([0, 1, 2, 3]));
		bytesEqual(MiniBuffer.concat([MiniBuffer.from([1, 2]), MiniBuffer.from([3])]), Buffer.from([1, 2, 3]));
		expect(MiniBuffer.isBuffer(a)).toBe(true);
		expect(MiniBuffer.isBuffer(new Uint8Array(2))).toBe(false);
		expect(MiniBuffer.byteLength('café 😀')).toBe(Buffer.byteLength('café 😀'));
		expect(MiniBuffer.from([5, 0, 7]).indexOf(0)).toBe(1); // cstring scan (inherited)
		const sub = MiniBuffer.from([0, 0, 1, 44]).subarray(2); // returns MiniBuffer w/ read methods
		expect(sub).toBeInstanceOf(MiniBuffer);
		expect(sub.readInt16BE(0)).toBe(300);
	});
});

// The rest of the surface http, neon-http and aurora use, against native Buffer
describe('MiniBuffer: the surface the HTTP entries use', () => {
	const bytes = [0, 1, 0x7f, 0x80, 0xfe, 0xff, 0xde, 0xad, 0xbe, 0xef, 0x41];
	test('base64 both ways, url-safe, unpadded, with whitespace', () => {
		for (const n of [0, 1, 2, 3, 4, 5, 11]) {
			const src = bytes.slice(0, n);
			expect(MiniBuffer.from(src).toString('base64')).toBe(Buffer.from(src).toString('base64'));
			expect(MiniBuffer.from(src).toString('base64url')).toBe(Buffer.from(src).toString('base64url'));
		}
		for (const s of ['3q2+7w==', '3q2+7w', '3q2-7w', ' 3q2+\n7w== ', '']) {
			bytesEqual(MiniBuffer.from(s, 'base64'), Buffer.from(s, 'base64'));
			expect(MiniBuffer.byteLength(s, 'base64')).toBe(Buffer.byteLength(s, 'base64'));
		}
		const big = new Uint8Array(100_000).map((_, i) => i * 7);
		expect(MiniBuffer.from(big).toString('base64')).toBe(Buffer.from(big).toString('base64'));
	});
	test('write: encodings, offset, length, truncation without a partial character', () => {
		const cases: [string, number?, number?, string?][] = [
			['café 😀'],
			['café 😀', 3],
			['café 😀', 0, 6], // the 'é' or the emoji doesn't fit whole
			['café 😀', 9],
			['zz\xe9', 1, undefined, 'latin1'],
			['deadbeef', 2, undefined, 'hex'],
			['3q2+7w==', 0, 3, 'base64'],
		];
		for (const [s, o, l, e] of cases) {
			const m = MiniBuffer.alloc(10);
			const b = Buffer.alloc(10);
			const args = (l === undefined ? (e === undefined ? [o] : [o, e]) : [o, l, e].filter((x) => x !== undefined)) as [
				number,
			];
			expect((m.write as (s: string, ...a: unknown[]) => number)(s, ...(o === undefined ? [] : args)))
				.toBe((b.write as (s: string, ...a: unknown[]) => number)(s, ...(o === undefined ? [] : args)));
			bytesEqual(m, b);
		}
		const m = MiniBuffer.alloc(4);
		const b = Buffer.alloc(4);
		expect(m.write('abc', 'latin1')).toBe(b.write('abc', 'latin1'));
		bytesEqual(m, b);
	});
	test('indexOf / includes: a byte, bytes, a string, offsets', () => {
		const m = MiniBuffer.from('"fields":[1],"rows":[["a"]],"rows"');
		const b = Buffer.from('"fields":[1],"rows":[["a"]],"rows"');
		for (const needle of ['"rows":', '"fields":', 'nope', '', '"', 0x5b]) {
			for (const from of [0, 1, 13, 14, -6, -100, 100]) {
				const asBytes = typeof needle === 'string' ? Buffer.from(needle) : needle;
				expect(m.indexOf(needle, from)).toBe(b.indexOf(needle, from));
				expect(m.indexOf(asBytes as Uint8Array, from)).toBe(b.indexOf(asBytes, from));
				expect(m.includes(needle, from)).toBe(b.includes(needle, from));
			}
		}
	});
	test('compare / equals / slicers / 8-bit, little-endian and unsigned 64-bit reads and writes', () => {
		const m = MiniBuffer.from(bytes);
		const b = Buffer.from(bytes);
		const other = Buffer.from([0x7f, 0x80, 0x00]);
		for (const r of [[0, 3, 2, 5], [0, 2, 2, 4], [1, 3, 0, 11], [0, 0, 0, 0]] as const) {
			expect(m.compare(other, ...r)).toBe(b.compare(other, ...r));
		}
		expect(m.equals(Buffer.from(bytes))).toBe(true);
		expect(m.equals(other)).toBe(false);
		expect(m.utf8Slice(6, 11)).toBe((b as unknown as { utf8Slice(s: number, e: number): string }).utf8Slice(6, 11));
		expect(m.latin1Slice(2, 6)).toBe((b as unknown as { latin1Slice(s: number, e: number): string }).latin1Slice(2, 6));
		for (let o = 0; o < 3; o++) {
			expect(m.readUInt8(o + 3)).toBe(b.readUInt8(o + 3));
			expect(m.readInt8(o + 3)).toBe(b.readInt8(o + 3));
			expect(m.readUInt32LE(o)).toBe(b.readUInt32LE(o));
			expect(m.readBigUInt64BE(o)).toBe(b.readBigUInt64BE(o));
		}
		expect(MiniBuffer.from(bytes).readDoubleLE(1)).toBe(Buffer.from(bytes).readDoubleLE(1));
		const mw = MiniBuffer.alloc(24);
		const bw = Buffer.alloc(24);
		expect(mw.writeBigUInt64BE(2n ** 64n - 2n, 0)).toBe(bw.writeBigUInt64BE(2n ** 64n - 2n, 0));
		expect(mw.writeUInt32LE(0xdeadbeef, 8)).toBe(bw.writeUInt32LE(0xdeadbeef, 8));
		expect(mw.writeDoubleLE(-1.5e300, 12)).toBe(bw.writeDoubleLE(-1.5e300, 12));
		bytesEqual(mw, bw);
	});
});

describe('isCompatibleBuffer: which globals the polyfill replaces', () => {
	test('a full Buffer is kept; none, Uint8Array, and a partial shim are replaced', () => {
		expect(isCompatibleBuffer(Buffer)).toBe(true);
		expect(isCompatibleBuffer(MiniBuffer)).toBe(true);
		expect(isCompatibleBuffer(undefined)).toBe(false);
		expect(isCompatibleBuffer(Uint8Array)).toBe(false);
		// `from` and `alloc`, none of the reads, writes or encodings
		const Shim = Object.assign(function Shim() {}, {
			from: (a: ArrayLike<number>) => Uint8Array.from(a),
			alloc: (n: number) => new Uint8Array(n),
		});
		expect(isCompatibleBuffer(Shim)).toBe(false);
		// one method short of the surface is enough
		class AlmostBuffer extends MiniBuffer {}
		Object.defineProperty(AlmostBuffer.prototype, 'readBigUInt64BE', { value: undefined });
		expect(isCompatibleBuffer(AlmostBuffer)).toBe(false);
	});
});
