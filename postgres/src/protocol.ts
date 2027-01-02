// PostgreSQL frontend/backend wire protocol v3 — message framing only.
// No I/O here: writers return Buffers; Parser turns socket bytes into messages.
import { addBrand } from './brand.ts';
import type { EncodedParam } from './encode.ts';
import type { Field } from './types.ts';

const PROTOCOL_VERSION = 196608; // 3 << 16

const i16 = (n: number) => {
	const b = Buffer.allocUnsafe(2);
	b.writeUInt16BE(n);
	return b;
}; // protocol int16 counts are non-negative
const i32 = (n: number) => {
	const b = Buffer.allocUnsafe(4);
	b.writeInt32BE(n);
	return b;
};
const cstr = (s: string) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
const guardNul = (s: string, what: string) => {
	if (s.indexOf('\0') !== -1) throw new Error(`${what} contains NUL byte (0x00)`);
};

// type byte + int32 length (length covers itself + payload) + payload
const msg = (type: string, payload: Buffer = Buffer.alloc(0)) =>
	Buffer.concat([Buffer.from(type, 'latin1'), i32(payload.length + 4), payload]);

export const W = {
	startup(params: Record<string, string | undefined>): Buffer {
		const parts: Buffer[] = [i32(PROTOCOL_VERSION)];
		for (const [k, v] of Object.entries(params)) {
			if (v == null) continue;
			guardNul(v, `startup parameter ${k}`);
			parts.push(cstr(k), cstr(v));
		}
		parts.push(Buffer.from([0]));
		const payload = Buffer.concat(parts);
		return Buffer.concat([i32(payload.length + 4), payload]); // startup has no type byte
	},
	password: (s: string) => msg('p', cstr(s)),
	saslInitial(mechanism: string, clientFirst: string): Buffer {
		const cf = Buffer.from(clientFirst, 'utf8');
		return msg('p', Buffer.concat([cstr(mechanism), i32(cf.length), cf]));
	},
	saslResponse: (clientFinal: string) => msg('p', Buffer.from(clientFinal, 'utf8')),

	parse(name: string, sql: string): Buffer {
		guardNul(sql, 'query text');
		return msg('P', Buffer.concat([cstr(name), cstr(sql), i16(0)])); // 0 param-type oids => server infers
	},
	bind(portal: string, statement: string, params: EncodedParam[], resultFormat = 0): Buffer {
		if (params.length > 65535) throw new Error(`too many bind parameters: ${params.length} (max 65535)`);
		const parts: Buffer[] = [cstr(portal), cstr(statement), i16(params.length)];
		for (const p of params) parts.push(i16(p.format));
		parts.push(i16(params.length));
		for (const p of params) {
			if (p.bytes == null) parts.push(i32(-1));
			else parts.push(i32(p.bytes.length), p.bytes);
		}
		parts.push(i16(1), i16(resultFormat)); // one result-format code applied to all columns
		return msg('B', Buffer.concat(parts));
	},
	describe: (kind: 'S' | 'P', name: string) => msg('D', Buffer.concat([Buffer.from(kind, 'latin1'), cstr(name)])),
	execute: (portal: string, maxRows = 0) => msg('E', Buffer.concat([cstr(portal), i32(maxRows)])),
	close: (kind: 'S' | 'P', name: string) => msg('C', Buffer.concat([Buffer.from(kind, 'latin1'), cstr(name)])),
	sync: () => msg('S'),
	flush: () => msg('H'),
	terminate: () => msg('X'),
	copyFail: (reason: string) => msg('f', cstr(reason)),
	sslRequest: () => Buffer.concat([i32(8), i32(80877103)]),
	// Sent on a SEPARATE connection to cancel an in-flight query on the backend
	// identified by (pid, secretKey) from BackendKeyData. No reply; server closes it.
	cancelRequest: (pid: number, secret: number) => Buffer.concat([i32(16), i32(80877102), i32(pid), i32(secret)]),
};

// Reusable growable write buffer with back-patched int32 message lengths.
// Eliminates the per-message Buffer.allocUnsafe + Buffer.concat on the hot write path.
export class Writer {
	private buf: Buffer;
	private off = 0;
	private msgStart = 0;
	constructor(size = 4096) {
		this.buf = Buffer.allocUnsafe(size);
	}
	reset(): void {
		this.off = 0;
	}
	private ensure(n: number): void {
		const need = this.off + n;
		if (need <= this.buf.length) return;
		let cap = this.buf.length * 2;
		while (cap < need) cap *= 2;
		const nb = Buffer.allocUnsafe(cap);
		this.buf.copy(nb, 0, 0, this.off);
		this.buf = nb;
	}
	byte(n: number): void {
		this.ensure(1);
		this.buf[this.off++] = n;
	}
	int16(n: number): void {
		this.ensure(2);
		this.buf.writeUInt16BE(n, this.off);
		this.off += 2;
	} // protocol int16 counts/formats are non-negative
	int32(n: number): void {
		this.ensure(4);
		this.buf.writeInt32BE(n, this.off);
		this.off += 4;
	}
	cstr(s: string): void {
		const len = Buffer.byteLength(s, 'utf8');
		this.ensure(len + 1);
		this.buf.write(s, this.off, 'utf8');
		this.off += len;
		this.buf[this.off++] = 0;
	}
	bytes(b: Buffer): void {
		this.ensure(b.length);
		b.copy(this.buf, this.off);
		this.off += b.length;
	}
	/** utf8 bytes, NO length prefix — for USER text that may be non-ASCII (array string elements, JSON, COPY strings). */
	str(s: string): void {
		this.ensure(s.length * 3);
		this.off += this.buf.write(s, this.off, 'utf8');
	} // utf8 worst case 3 bytes/UTF-16 unit
	/** latin1 bytes (1/char), NO length prefix — KNOWN-ASCII only (digits, keywords, ISO dates, hex, escapes):
	 *  skips utf8's multi-byte encoding path. WRONG for non-ASCII text — use str() there. */
	asc(s: string): void {
		this.ensure(s.length);
		this.off += this.buf.write(s, this.off, 'latin1');
	}
	patch16(pos: number, n: number): void {
		this.buf.writeUInt16BE(n, pos);
	} // back-patch a reserved int16 slot (offsets survive growth: contents are copied)
	patch32(pos: number, n: number): void {
		this.buf.writeInt32BE(n, pos);
	} // back-patch a reserved int32 slot (e.g. a binary array param's total length)

	// ---- length-prefixed param values (write-through encoding: value -> wire bytes in ONE pass, ----
	// ---- no intermediate strings/Buffers/wrapper objects on the Bind hot path)                  ----
	/** int32 length + raw bytes. */
	lpBytes(b: Buffer): void {
		this.int32(b.length);
		this.bytes(b);
	}
	/** int32 length + utf8 bytes; the length is BACK-PATCHED after buf.write (single pass — no
	 *  Buffer.byteLength pre-walk of the string). */
	lpStr(s: string): void {
		this.ensure(4 + s.length * 3); // utf8 worst case: 3 bytes per UTF-16 code unit
		const n = this.buf.write(s, this.off + 4, 'utf8');
		this.buf.writeInt32BE(n, this.off);
		this.off += 4 + n;
	}
	/** int32 length + latin1 bytes — KNOWN-ASCII text values (number/bigint String() output); skips utf8 encoding. */
	lpAsc(s: string): void {
		this.ensure(4 + s.length);
		const n = this.buf.write(s, this.off + 4, 'latin1');
		this.buf.writeInt32BE(n, this.off);
		this.off += 4 + n;
	}
	/** A SAFE integer as text-format ASCII digits — matches String(v) byte-for-byte, zero string alloc. */
	lpAsciiInt(v: number): void {
		this.ensure(25);
		let n = v;
		const neg = n < 0;
		if (neg) n = -n;
		let d = 1;
		for (let t = n; t >= 10; t = Math.floor(t / 10)) d++;
		const len = d + (neg ? 1 : 0);
		this.buf.writeInt32BE(len, this.off);
		let p = this.off + 4 + len - 1;
		for (let i = 0; i < d; i++) {
			this.buf[p--] = 48 + (n % 10);
			n = Math.floor(n / 10);
		}
		if (neg) this.buf[p] = 45; // '-'
		this.off += 4 + len;
	}
	/** Binary int8/timestamp(tz): int32 len=8 + big-endian int64 as signed-high/unsigned-low 32-bit
	 *  halves — exact for every SAFE integer (incl. negatives), no BigInt allocation. */
	lpI64(v: number): void {
		this.ensure(12);
		this.buf.writeInt32BE(8, this.off);
		this.buf.writeInt32BE(Math.floor(v / 4294967296), this.off + 4); // floor division = signed high word
		this.buf.writeUInt32BE(v >>> 0, this.off + 8); // ToUint32 = v mod 2^32 = low word
		this.off += 12;
	}
	lpI64Big(v: bigint): void {
		this.ensure(12);
		this.buf.writeInt32BE(8, this.off);
		this.buf.writeBigInt64BE(v, this.off + 4);
		this.off += 12;
	}
	/** Binary float8: int32 len=8 + big-endian IEEE double. */
	lpF8(v: number): void {
		this.ensure(12);
		this.buf.writeInt32BE(8, this.off);
		this.buf.writeDoubleBE(v, this.off + 4);
		this.off += 12;
	}
	// type byte + reserved int32 length (back-patched in end() to cover itself + payload)
	start(type: string): void {
		this.byte(type.charCodeAt(0));
		this.msgStart = this.off;
		this.ensure(4);
		this.off += 4;
	}
	end(): void {
		this.buf.writeInt32BE(this.off - this.msgStart, this.msgStart);
	}
	slice(): Buffer {
		return this.buf.subarray(0, this.off);
	}
	mark(): number {
		return this.off;
	} // current length — snapshot before appending a message batch…
	rewind(off: number): void {
		this.off = off;
	} // …and roll back to it if that serialization throws midway
}
addBrand(Writer, 'Writer');

export function writeParse(w: Writer, name: string, sql: string, paramOids?: readonly number[]): void {
	guardNul(sql, 'query text');
	w.start('P');
	w.cstr(name);
	w.cstr(sql);
	if (paramOids && paramOids.length) {
		w.int16(paramOids.length);
		for (const o of paramOids) w.int32(o);
	} // caller-declared types: pins them server-side (no inference)
	else w.int16(0); // 0 param-type oids => server infers
	w.end();
}
export function writeDescribe(w: Writer, kind: 'S' | 'P', name: string): void {
	w.start('D');
	w.byte(kind.charCodeAt(0));
	w.cstr(name);
	w.end();
}
export function writeBind(
	w: Writer,
	portal: string,
	statement: string,
	params: EncodedParam[],
	resultFormat: number | number[] = 0,
): void {
	if (params.length > 65535) throw new Error(`too many bind parameters: ${params.length} (max 65535)`);
	w.start('B');
	w.cstr(portal);
	w.cstr(statement);
	w.int16(params.length);
	for (const p of params) w.int16(p.format);
	w.int16(params.length);
	for (const p of params) {
		if (p.bytes == null) w.int32(-1);
		else {
			w.int32(p.bytes.length);
			w.bytes(p.bytes);
		}
	}
	// result-format codes: one code applied to all columns, or one PER column (the ORM binary flow)
	if (Array.isArray(resultFormat)) {
		w.int16(resultFormat.length);
		for (const f of resultFormat) w.int16(f);
	} else {
		w.int16(1);
		w.int16(resultFormat);
	}
	w.end();
}
/** One param value written straight into the Bind message being built in `w` (int32 length +
 *  payload, or int32 -1 for NULL). Returns the format code actually used (0 text / 1 binary) —
 *  per-value, so a binary encoder can fall back to text when the JS value doesn't match. */
export type ParamsEncoder = (w: Writer, v: unknown, i: number) => number;

/** Bind with WRITE-THROUGH param encoding: values serialize directly into the Writer via `enc`
 *  (no EncodedParam array / per-value Buffers). Format codes are reserved up front and
 *  back-patched as each value reports the format it chose. */
export function writeBindWith(
	w: Writer,
	portal: string,
	statement: string,
	params: readonly unknown[],
	enc: ParamsEncoder,
	resultFormat: number | number[] = 0,
): void {
	if (params.length > 65535) throw new Error(`too many bind parameters: ${params.length} (max 65535)`);
	w.start('B');
	w.cstr(portal);
	w.cstr(statement);
	w.int16(params.length);
	const fmtPos = w.mark();
	for (let i = 0; i < params.length; i++) w.int16(0); // reserved format-code slots
	w.int16(params.length);
	for (let i = 0; i < params.length; i++) {
		const f = enc(w, params[i], i);
		if (f !== 0) w.patch16(fmtPos + i * 2, f);
	}
	if (Array.isArray(resultFormat)) {
		w.int16(resultFormat.length);
		for (const f of resultFormat) w.int16(f);
	} else {
		w.int16(1);
		w.int16(resultFormat);
	}
	w.end();
}

/** Bind with PRE-ENCODED parameters (rawParams()): format codes + value bytes written VERBATIM.
 *  `formats` uses Bind's own convention — 0 entries = all text, 1 = one code for every parameter,
 *  else one per parameter. No validation beyond length framing: the caller supplied the bytes and
 *  owns their correctness, exactly as with mode:'wire' on the way back. */
export function writeBindRaw(
	w: Writer,
	portal: string,
	statement: string,
	formats: readonly number[],
	values: readonly (Uint8Array | null)[],
	resultFormat: number | number[] = 0,
): void {
	if (values.length > 65535) throw new Error(`too many bind parameters: ${values.length} (max 65535)`);
	w.start('B');
	w.cstr(portal);
	w.cstr(statement);
	w.int16(formats.length);
	for (const f of formats) w.int16(f);
	w.int16(values.length);
	for (const v of values) {
		if (v == null) w.int32(-1);
		else {
			w.int32(v.byteLength);
			w.bytes(Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength));
		}
	}
	if (Array.isArray(resultFormat)) {
		w.int16(resultFormat.length);
		for (const f of resultFormat) w.int16(f);
	} else {
		w.int16(1);
		w.int16(resultFormat);
	}
	w.end();
}

export function writeExecute(w: Writer, portal: string, maxRows = 0): void {
	w.start('E');
	w.cstr(portal);
	w.int32(maxRows);
	w.end();
}
export function writeClose(w: Writer, kind: 'S' | 'P', name: string): void {
	w.start('C');
	w.byte(kind.charCodeAt(0));
	w.cstr(name);
	w.end();
}
export function writeSync(w: Writer): void {
	w.start('S');
	w.end();
}
/** Simple-protocol Query ('Q') — used for COPY FROM STDIN, where simple protocol has the
 *  cleanest state machine (no Sync bookkeeping; errors always drain to ReadyForQuery). */
export function writeQuery(w: Writer, sql: string): void {
	guardNul(sql, 'query text');
	w.start('Q');
	w.cstr(sql);
	w.end();
}

export interface RawMessage {
	type: string;
	body: Buffer;
}

// made on first use, as Buffer may be installed only by a client
let noBytes: Buffer | undefined;
const NO_BYTES = () => (noBytes ??= Buffer.alloc(0));

/** One complete message, in place: its type byte and where its body sits in `buf`. `buf` is the chunk
 *  that carried it (or the one buffer a cut message was joined into), so `start - 5` is the frame start. */
export type MessageSink = (type: number, buf: Buffer, start: number, end: number) => void;

/** Incremental parser: feed socket chunks, get complete messages. */
export class Parser {
	// A header cut short: fewer than 5 bytes, so the message length is not known yet.
	private buf: Buffer = NO_BYTES();
	// A message cut short: its pieces so far, as views into the chunks that carried them. They are joined
	// once, when the last piece arrives. Joining on every chunk instead copies the message again each
	// time, so a message spread over n chunks would cost n² (a 64 MB row: about a second).
	private parts: Buffer[] | null = null;
	private have = 0;
	private total = 0;

	/** Calls `sink` for each complete message, in order. Nothing is made per message: no object and no
	 *  view, which is most of what parsing a small row costs. The caller makes a view when it needs one. */
	feed(chunk: Buffer, sink: MessageSink): void {
		let buf = chunk;
		if (this.parts !== null) {
			const need = this.total - this.have;
			if (chunk.length < need) {
				this.parts.push(chunk);
				this.have += chunk.length;
				return;
			}
			this.parts.push(chunk.length === need ? chunk : chunk.subarray(0, need));
			// its own buffer, header included
			const whole = Buffer.concat(this.parts, this.total);
			this.parts = null;
			sink(whole[0]!, whole, 5, whole.length);
			buf = chunk.subarray(need); // the rest of the chunk is parsed in place
		} else if (this.buf.length !== 0) {
			buf = Buffer.concat([this.buf, chunk]);
			this.buf = NO_BYTES();
		}
		const n = buf.length;
		let off = 0;
		while (n - off >= 5) {
			const len = buf.readInt32BE(off + 1);
			if (len < 4) throw new Error(`invalid backend message length: ${len}`); // guard: avoid non-advancing offset / infinite loop
			const total = len + 1;
			const left = n - off;
			if (left < total) {
				this.parts = [buf.subarray(off)];
				this.have = left;
				this.total = total;
				return;
			}
			// the position is saved first: a sink that throws must not see this message again
			const start = off + 5;
			off += total;
			sink(buf[start - 5]!, buf, start, off);
		}
		if (off !== n) this.buf = buf.subarray(off);
	}

	/** The same, as a list of messages with a view per body. For callers that keep the messages. */
	push(chunk: Buffer): RawMessage[] {
		const out: RawMessage[] = [];
		this.feed(chunk, (type, buf, start, end) => {
			out.push({ type: String.fromCharCode(type), body: buf.subarray(start, end) });
		});
		return out;
	}
}
addBrand(Parser, 'Parser');

/** Decode a RowDescription ('T') body into field descriptors. */
export function parseRowDescription(body: Buffer): Field[] {
	const n = body.readInt16BE(0);
	const fields: Field[] = [];
	let off = 2;
	for (let i = 0; i < n; i++) {
		let end = off;
		while (body[end] !== 0) end += 1;
		const name = body.toString('utf8', off, end);
		off = end + 1;
		fields.push({
			name,
			tableOid: body.readInt32BE(off),
			columnId: body.readInt16BE(off + 4),
			dataTypeOid: body.readInt32BE(off + 6),
			dataTypeSize: body.readInt16BE(off + 10),
			typeModifier: body.readInt32BE(off + 12),
			format: body.readInt16BE(off + 16),
		});
		off += 18;
	}
	return fields;
}

// CommandComplete tags ("SELECT 50", "INSERT 0 5", "BEGIN") are ASCII: the command is the bytes up
// to the first space, the row count the trailing digits. Common commands resolve to constant
// strings, so the per-query parse allocates nothing (was toString + split + regex + parseInt).
const KNOWN_COMMANDS = 'SELECT INSERT UPDATE DELETE MERGE BEGIN COMMIT ROLLBACK COPY FETCH MOVE SET'.split(' ');
const COMMANDS: string[][] = []; // by length
for (const c of KNOWN_COMMANDS) (COMMANDS[c.length] ??= []).push(c);
const HAS_LATIN1_SLICE = typeof Buffer !== 'undefined'
	&& typeof (Buffer.prototype as { latin1Slice?: unknown }).latin1Slice === 'function';

function commandName(b: Buffer, n: number): string {
	const known = COMMANDS[n];
	if (known) {
		next: for (const c of known) {
			for (let i = 0; i < n; i++) if (b[i] !== c.charCodeAt(i)) continue next;
			return c;
		}
	}
	return HAS_LATIN1_SLICE
		? (b as Buffer & { latin1Slice(s: number, e: number): string }).latin1Slice(0, n)
		: b.toString('latin1', 0, n);
}

/** Decode a CommandComplete ('C') body into `command` and `rowCount` (null when the tag has no count). */
export function parseCommandComplete(
	body: Buffer,
	into: { command?: string | null; rowCount?: number | null },
): void {
	let z = body.indexOf(0);
	if (z < 0) z = body.length;
	let sp = body.indexOf(32);
	if (sp < 0 || sp > z) sp = z;
	into.command = commandName(body, sp);
	let k = z - 1, n = 0, mul = 1;
	for (; k > sp; k--) {
		const ch = body[k]!;
		if (ch < 48 || ch > 57) break;
		n += (ch - 48) * mul;
		mul *= 10;
	}
	into.rowCount = k === z - 1 ? null : n;
}

/** Decode a ParameterDescription ('t') body into param-type OIDs. */
export function parseParameterDescription(body: Buffer): number[] {
	const n = body.readUInt16BE(0); // unsigned: Bind allows up to 65535 params, signed goes negative past 32767
	const oids: number[] = new Array(n);
	for (let i = 0; i < n; i++) oids[i] = body.readInt32BE(2 + i * 4);
	return oids;
}

/** Decode a DataRow ('D') body into raw (Buffer|null) field values. */
export function parseDataRow(body: Buffer): (Buffer | null)[] {
	const n = body.readInt16BE(0);
	const cells: (Buffer | null)[] = new Array(n);
	let off = 2;
	for (let i = 0; i < n; i++) {
		const len = body.readInt32BE(off);
		off += 4;
		if (len === -1) cells[i] = null;
		else {
			cells[i] = body.subarray(off, off + len);
			off += len;
		}
	}
	return cells;
}
