// v5 — v2's switch, but nothing reads through a Buffer method: the chunk is viewed as a plain Uint8Array and
// text goes through utf8Manual (ASCII by char codes, TextDecoder for the rest). Tests the AOT docs' "reading
// a property of a Bun/Node object is always a lookup" (utf8Slice).
import { bool, f64, i32, i64num, kindsOf, utf8Manual, uuid } from './cells.ts';
import { run } from './harness.ts';

function cellU8(k: number, b: Uint8Array, o: number, l: number): unknown {
	switch (k) {
		case 1:
			return i32(b, o);
		case 2:
			return i64num(b, o);
		case 3:
			return f64(b, o);
		case 4:
			return utf8Manual(b, o, l);
		case 5:
			return bool(b, o);
		default:
			return uuid(b, o);
	}
}

run({
	name: 'v5 switch, Uint8Array only (no Buffer methods)',
	object: (cols) => {
		const k = kindsOf(cols), names = cols.map((c) => c.name), n = cols.length;
		return (b, s) => {
			let o = s + 2;
			const row: Record<string, unknown> = {};
			for (let i = 0; i < n; i++) {
				const l = i32(b, o);
				o += 4;
				let v: unknown = null;
				if (l !== -1) {
					v = cellU8(k[i]!, b, o, l);
					o += l;
				}
				row[names[i]!] = v;
			}
			return row;
		};
	},
});
