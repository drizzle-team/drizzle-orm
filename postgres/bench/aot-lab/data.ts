// Synthetic DataRow bodies in Postgres wire format, packed back to back in ONE buffer the way a socket
// chunk carries them. No driver code: everything here is written from the protocol.
//   body = int16 ncols, then per cell: int32 len (-1 = NULL) + len bytes
// Cell kinds (format as a prepared statement gets them back):
//   int4  — binary, 4 bytes BE            int8 — binary, 8 bytes BE -> JS number
//   f64   — binary, 8 bytes IEEE BE        text — utf8 text
//   bool  — text 't' / 'f'                 uuid — binary, 16 bytes -> 'xxxxxxxx-xxxx-…'
export type Kind = 'int4' | 'int8' | 'f64' | 'text' | 'bool' | 'uuid';
export interface Col {
	name: string;
	kind: Kind;
}
export interface Data {
	shape: string;
	cols: Col[];
	chunk: Buffer;
	starts: Int32Array;
	rows: number;
	expected: Record<string, unknown>[];
}

export const SHAPES: Record<string, Col[]> = {
	narrow5: [
		{ name: 'id', kind: 'int4' },
		{ name: 'a', kind: 'int4' },
		{ name: 'b', kind: 'int4' },
		{ name: 'name', kind: 'text' },
		{ name: 'ok', kind: 'bool' },
	],
	wide12: [
		{ name: 'id', kind: 'int4' },
		{ name: 'big', kind: 'int8' },
		{ name: 'ratio', kind: 'f64' },
		{ name: 'name', kind: 'text' },
		{ name: 'ok', kind: 'bool' },
		{ name: 'uid', kind: 'uuid' },
		{ name: 'score', kind: 'int4' },
		{ name: 'email', kind: 'text' },
		{ name: 'flag', kind: 'bool' },
		{ name: 'parent', kind: 'int4' }, // NULL on odd rows
		{ name: 'price', kind: 'f64' },
		{ name: 'note', kind: 'text' }, // NULL on rows % 3, non-ASCII otherwise
	],
};

const valueOf = (col: Col, g: number): unknown => {
	if (col.name === 'parent' && g % 2 === 1) return null;
	if (col.name === 'note' && g % 3 === 0) return null;
	switch (col.kind) {
		case 'int4':
			return col.name === 'id' ? g : (g * 7919) % 2147483647 - 1000;
		case 'int8':
			return g * 1000003 * 4096;
		case 'f64':
			return g / 3;
		case 'text':
			return col.name === 'note' ? `zażółć ${g} ✓` : col.name === 'email' ? `user${g}@example.com` : 'name_' + g;
		case 'bool':
			return g % 2 === 0;
		case 'uuid': {
			const h = (g * 2654435761 >>> 0).toString(16).padStart(8, '0');
			return `${h}-${h.slice(0, 4)}-4${h.slice(1, 4)}-8${h.slice(5, 8)}-${h}${h.slice(0, 4)}`;
		}
	}
};

function encodeCell(col: Col, v: unknown): Buffer {
	if (v === null) return Buffer.from([0xff, 0xff, 0xff, 0xff]);
	let payload: Buffer;
	switch (col.kind) {
		case 'int4':
			payload = Buffer.alloc(4);
			payload.writeInt32BE(v as number);
			break;
		case 'int8':
			payload = Buffer.alloc(8);
			payload.writeBigInt64BE(BigInt(v as number));
			break;
		case 'f64':
			payload = Buffer.alloc(8);
			payload.writeDoubleBE(v as number);
			break;
		case 'text':
			payload = Buffer.from(v as string, 'utf8');
			break;
		case 'bool':
			payload = Buffer.from(v ? 't' : 'f');
			break;
		case 'uuid':
			payload = Buffer.from((v as string).replaceAll('-', ''), 'hex');
			break;
	}
	const len = Buffer.alloc(4);
	len.writeInt32BE(payload.length);
	return Buffer.concat([len, payload]);
}

export function makeData(shape: string, rows = 1000): Data {
	const cols = SHAPES[shape]!;
	const parts: Buffer[] = [];
	const starts = new Int32Array(rows);
	const expected: Record<string, unknown>[] = [];
	let at = 7; // pretend the chunk starts with another message's tail
	parts.push(Buffer.alloc(7, 0x5a));
	for (let r = 0; r < rows; r++) {
		const g = r + 1;
		const row: Record<string, unknown> = {};
		const cells: Buffer[] = [Buffer.from([cols.length >> 8, cols.length & 0xff])];
		for (const c of cols) {
			const v = valueOf(c, g);
			row[c.name] = v;
			cells.push(encodeCell(c, v));
		}
		const body = Buffer.concat(cells);
		starts[r] = at;
		at += body.length;
		parts.push(body);
		expected.push(row);
	}
	return { shape, cols, chunk: Buffer.concat(parts), starts, rows, expected };
}
