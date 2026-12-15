// PostgreSQL ErrorResponse / NoticeResponse field decoding.
// Field bytes: https://www.postgresql.org/docs/current/protocol-error-fields.html
import { addBrand } from './brand.ts';

const FIELD: Record<string, string> = {
	S: 'severityLocal',
	V: 'severity',
	C: 'code',
	M: 'message',
	D: 'detail',
	H: 'hint',
	P: 'position',
	p: 'internalPosition',
	q: 'internalQuery',
	W: 'where',
	s: 'schema',
	t: 'table',
	c: 'column',
	d: 'dataType',
	n: 'constraint',
	F: 'file',
	L: 'line',
	R: 'routine',
};

export interface PgErrorFields {
	severity?: string;
	code?: string; // SQLSTATE
	message?: string;
	detail?: string;
	hint?: string;
	position?: string;
	schema?: string;
	table?: string;
	column?: string;
	constraint?: string;
	[k: string]: string | undefined;
}

export class PgError extends Error {
	code?: string;
	severity?: string;
	detail?: string;
	hint?: string;
	position?: string;
	constraint?: string;
	/** The column the error is about (Postgres' `c` field), when the server names one. */
	column?: string;
	/** The server source line that raised the error (Postgres' `L` field). */
	line?: string;
	/** A cancel request for an earlier query in the pipeline most likely stopped this query. */
	isLateCancel?: boolean;
	/** Set by `batch()`: the position, in the set passed in, of the query that failed. */
	failedQueryIndex?: number;
	[k: string]: unknown;

	constructor(fields: PgErrorFields) {
		super(fields.message ?? 'PostgreSQL error');
		this.name = 'PgError';
		// JavaScriptCore (Bun, Safari) gives every Error its own numeric `line` and `column`, its source position.
		// Postgres uses both names for its own fields, so set them from the server, present or not.
		this.column = fields.column;
		this.line = fields.line;
		Object.assign(this, fields);
	}
}

addBrand(PgError, 'PgError');

/** The fields of a Data API database error. The hosted service sends the server's text as `ERROR: <message>` with
 *  `; SQLState: <code>` appended; an emulator may wrap it as `Database error code: N. Message: …` and leave the
 *  SQLSTATE out. */
export function dataApiErrorFields(text: string): PgErrorFields {
	const fields: PgErrorFields = {};
	let message = text.replace(/^Database error code:\s*-?\d+\.\s*Message:\s*/i, '');
	if (message.startsWith('ERROR:')) {
		fields.severity = 'ERROR';
		message = message.slice(6).trimStart();
	}
	const state = /;\s*SQLState:\s*([0-9A-Z]{5})\s*$/i.exec(message);
	if (state) {
		fields.code = state[1]!.toUpperCase();
		message = message.slice(0, state.index);
	}
	fields.message = message;
	return fields;
}

/** Parse the body of an 'E'/'N' message: a run of (code-byte + cstring), terminated by \0. */
export function parseErrorFields(body: Buffer): PgErrorFields {
	const out: PgErrorFields = {};
	let i = 0;
	while (i < body.length && body[i] !== 0) {
		const code = String.fromCharCode(body[i]!);
		i += 1;
		let end = i;
		while (end < body.length && body[end] !== 0) end += 1;
		out[FIELD[code] ?? code] = body.toString('utf8', i, end);
		i = end + 1;
	}
	return out;
}

const CONNECTION_LOST = Symbol.for('@drizzle-team/postgres/connectionLost');

/** Marks `error` as a failure because the connection was lost: the query may or may not have run. */
export function markConnectionLost<E>(error: E): E {
	if (typeof error === 'object' && error !== null && !(CONNECTION_LOST in error)) {
		try {
			Object.defineProperty(error, CONNECTION_LOST, { value: true });
		} catch { /* a frozen error stays unmarked */ }
	}
	return error;
}

/** Whether a query failed because its connection was lost, as {@link markConnectionLost} marks it. */
export function isConnectionLost(error: unknown): boolean {
	return typeof error === 'object' && error !== null && CONNECTION_LOST in error;
}
