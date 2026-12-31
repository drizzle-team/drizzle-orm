// The service drivers' backends, faked over the local cluster: the shared tests run on http and aurora without the
// services, and against them when their env is set (test/helpers/services.ts). Each fake runs the statement on a real
// server connection and answers in the service's own protocol, built from what the server sent:
//   - http (the gateway): the wire frames themselves;
//   - aurora (the RDS Data API): each cell typed as the Data API types it, timestamptz/timetz in UTC without the offset.
import { parseErrorFields } from '../../src/errors.ts';
import { connect, type ConnectConfig, type Connection, createPool, PgError, type Pool } from '../../src/index.ts';
import { parseDataRow, Parser, parseRowDescription } from '../../src/protocol.ts';
import type { Field } from '../../src/types.ts';

// ---- running a statement on the server ----

/** A statement's result as the server sent it: text cells, the fields, the command tag */
interface ServerResult {
	fields: Field[] | null;
	rows: (Buffer | null)[][];
	command: string | null;
	rowCount: number | null;
}

/** The server settings every fake's sessions use: the services answer in UTC */
const SESSION = { options: '-c TimeZone=UTC' };

async function run(c: Connection, sql: string, params: unknown[] = []): Promise<ServerResult> {
	const frames = await c.query(sql, params as never, { mode: 'wire' });
	const out: ServerResult = { fields: null, rows: [], command: null, rowCount: null };
	for (const m of new Parser().push(Buffer.concat(frames.map((f) => Buffer.from(f))))) {
		if (m.type === 'T') {
			out.fields = parseRowDescription(m.body);
			if (out.fields.some((f) => f.format !== 0)) throw new Error('fakes: the server sent binary cells');
		} else if (m.type === 'D') out.rows.push(parseDataRow(m.body).map((b) => (b === null ? null : Buffer.from(b))));
		else if (m.type === 'E') throw new PgError(parseErrorFields(m.body));
		else if (m.type === 'C') {
			const tag = m.body.toString('utf8', 0, m.body.length - 1);
			const n = /(\d+)$/.exec(tag);
			out.command = tag.split(' ')[0] ?? null;
			out.rowCount = n ? Number(n[1]) : null;
		}
	}
	return out;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(typeof body === 'string' ? body : JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...headers },
	});

const errorFrame = (code: string, message: string) => {
	const body = Buffer.from(`SERROR\0VERROR\0C${code}\0M${message}\0\0`);
	const h = Buffer.allocUnsafe(5);
	h[0] = 'E'.charCodeAt(0);
	h.writeInt32BE(body.length + 4, 1);
	return Buffer.concat([h, body]);
};

const ISOLATION: Record<string, string> = {
	'read uncommitted': 'read uncommitted',
	'read committed': 'read committed',
	'repeatable read': 'repeatable read',
	serializable: 'serializable',
	ReadUncommitted: 'read uncommitted',
	ReadCommitted: 'read committed',
	RepeatableRead: 'repeatable read',
	Serializable: 'serializable',
};
const beginSql = (o: { isolation?: string; readOnly?: boolean; deferrable?: boolean }) =>
	[
		'begin',
		o.isolation ? `isolation level ${ISOLATION[o.isolation] ?? o.isolation}` : '',
		o.readOnly === true ? 'read only' : o.readOnly === false ? 'read write' : '',
		o.deferrable === true ? 'deferrable' : o.deferrable === false ? 'not deferrable' : '',
	].filter(Boolean).join(' ');

/** A fake service's fetch that honours `init.signal` as fetch does: an abort rejects the request at once, with the
 *  signal's reason (the statement it sent goes on running on the server, as behind a real service) */
const abortable = (f: typeof fetch): typeof fetch =>
	(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const signal = init?.signal;
		if (!signal) return f(url, init);
		if (signal.aborted) throw signal.reason;
		return await new Promise<Response>((resolve, reject) => {
			const onAbort = () => reject(signal.reason);
			signal.addEventListener('abort', onAbort, { once: true });
			f(url, init).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
		});
	}) as typeof fetch;

// ---- http: the gateway protocol, the body is the wire stream ----

/** The server connections the gateway fake holds at most */
const GATEWAY_CONNECTIONS = 10;

/** The gateway over `server`: POST a statement, a batch or a pipeline. Requests share `GATEWAY_CONNECTIONS` server
 *  connections at a time, as the gateway's pool does: a connection per request in flight made a burst run out of the
 *  server's `max_connections` (53300) */
export function fakeGateway(server: ConnectConfig): typeof fetch {
	let free = GATEWAY_CONNECTIONS;
	const waiting: (() => void)[] = [];
	const acquire = () => free > 0 ? (free--, Promise.resolve()) : new Promise<void>((r) => waiting.push(r));
	const release = () => {
		const next = waiting.shift();
		if (next) next();
		else free++;
	};
	return abortable(
		(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const request = JSON.parse(init?.body as string) as {
				sql?: string;
				params?: unknown[];
				mode?: 'batch' | 'pipeline';
				types?: string[];
				queries?: { sql: string; params?: unknown[]; types?: string[] }[];
				isolation?: string;
				readOnly?: boolean;
				deferrable?: boolean;
			};
			const statements = request.queries ?? [{ sql: request.sql!, params: request.params, types: request.types }];
			await acquire();
			let conn: Connection;
			try {
				conn = await connect({ ...server, ...SESSION });
			} catch (e) {
				release();
				throw e;
			}
			const parts: Buffer[] = [];
			try {
				if (request.mode === 'batch') await conn.query(beginSql(request));
				let aborted = false;
				for (const s of statements) {
					if (aborted) {
						parts.push(errorFrame('25P02', 'current transaction is aborted'));
						continue;
					}
					try {
						const opts = { mode: 'wire', paramTypes: s.types } as { mode: 'wire' };
						for (const f of await conn.query(s.sql, (s.params ?? []) as never, opts)) parts.push(Buffer.from(f));
					} catch (e) {
						if (!(e instanceof PgError)) throw e;
						parts.push(errorFrame(e.code ?? 'XX000', e.message));
						if (request.mode === 'batch') aborted = true;
					}
				}
				if (request.mode === 'batch') {
					if (aborted) await conn.query('rollback');
					else {
						try {
							await conn.query('commit');
						} catch (e) {
							if (!(e instanceof PgError)) throw e;
							parts.push(errorFrame(e.code ?? 'XX000', e.message));
						}
					}
				}
			} finally {
				await conn.end().finally(release);
			}
			return new Response(new Uint8Array(Buffer.concat(parts)), {
				headers: { 'Content-Type': 'application/vnd.minipg.pgwire' },
			});
		}) as typeof fetch,
	);
}

// ---- aurora: the RDS Data API ----

/** The elements of an array literal, nested as its dimensions are, NULL as null */
function arrayElements(lit: string, delimiter = ','): unknown[] {
	let i = lit.indexOf('{');
	const parse = (): unknown[] => {
		const out: unknown[] = [];
		i++; // past '{'
		while (i < lit.length) {
			const ch = lit[i];
			if (ch === '}') {
				i++;
				return out;
			}
			if (ch === delimiter) {
				i++;
				continue;
			}
			if (ch === '{') out.push(parse());
			else if (ch === '"') {
				let s = '';
				i++;
				while (lit[i] !== '"') {
					if (lit[i] === '\\') i++;
					s += lit[i++];
				}
				i++;
				out.push(s);
			} else {
				let s = '';
				while (lit[i] !== delimiter && lit[i] !== '}') s += lit[i++];
				out.push(s === 'NULL' ? null : s);
			}
		}
		return out;
	};
	return parse();
}

/** A timestamptz/timetz cell as the Data API sends it: in UTC, without the offset */
function utcWithoutOffset(text: string, typname: string): string {
	if (typname === 'timestamptz') return text.replace(/([+-]\d\d(?::?\d\d){0,2})( BC)?$/, (_, _o, bc) => bc ?? '');
	const m = /^(\d\d):(\d\d):(\d\d)(\.\d+)?([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?$/.exec(text);
	if (!m) return text;
	const offset = (m[5] === '-' ? -1 : 1) * (Number(m[6]) * 3600 + Number(m[7] ?? 0) * 60 + Number(m[8] ?? 0));
	const day = 86400;
	const s = (((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) - offset) % day) + day) % day;
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}${m[4] ?? ''}`;
}

const RAW = '\u0000raw:';
/** A Data API field for a cell, typed as the Data API types it */
function dataApiField(text: string | null, typname: string, delimiter: string): Record<string, unknown> {
	if (text === null) return { isNull: true };
	const el = typname.startsWith('_') ? typname.slice(1) : null;
	if (el) {
		const array = (els: unknown[]): Record<string, unknown> => {
			if (els.some(Array.isArray)) return { arrayValues: els.map((e) => (e === null ? null : array(e as unknown[]))) };
			const cells = els as (string | null)[];
			if (el === 'int2' || el === 'int4') return { longValues: cells.map((e) => e && Number(e)) };
			if (el === 'float4' || el === 'float8') return { doubleValues: cells.map((e) => e && Number(e)) };
			if (el === 'bool') return { booleanValues: cells.map((e) => e && e === 't') };
			if (el === 'timestamptz' || el === 'timetz') {
				return { stringValues: cells.map((e) => e && utcWithoutOffset(e, el)) };
			}
			// jsonb elements in jsonb's binary format (a version byte, then the text), bytea elements as their bytes
			// decoded as UTF-8
			if (el === 'jsonb') return { stringValues: cells.map((e) => e && `\u0001${e}`) };
			if (el === 'bytea') {
				return { stringValues: cells.map((e) => e && Buffer.from(e.slice(2), 'hex').toString('utf8')) };
			}
			return { stringValues: cells };
		};
		return { arrayValue: array(arrayElements(text, delimiter)) };
	}
	if (typname === 'int2' || typname === 'int4') return { longValue: `${RAW}${text}` };
	// as the hosted Data API sends them: the value of Postgres' text, a float4 not widened to a double (only the
	// local-data-api emulator widens it)
	if (typname === 'float4' || typname === 'float8') return { doubleValue: Number(text) };
	if (typname === 'bool') return { booleanValue: text === 't' };
	if (typname === 'bytea') return { blobValue: Buffer.from(text.slice(2), 'hex').toString('base64') };
	if (typname === 'timestamptz' || typname === 'timetz') return { stringValue: utcWithoutOffset(text, typname) };
	return { stringValue: text }; // int8, numeric (longReturnType/decimalReturnType STRING), text, json, temporal
}
/** JSON with the RAW-marked strings written as bare numbers */
const dataApiJson = (body: unknown) => JSON.stringify(body).replace(/"\\u0000raw:(-?\d+)"/g, '$1');

interface SqlParameter {
	name: string;
	typeHint?: string;
	value: {
		isNull?: boolean;
		stringValue?: string;
		longValue?: number;
		doubleValue?: number;
		booleanValue?: boolean;
		blobValue?: string;
	};
}
const TYPE_HINT: Record<string, string> = {
	DECIMAL: 'numeric',
	JSON: 'json',
	UUID: 'uuid',
	DATE: 'date',
	TIME: 'time',
	TIMESTAMP: 'timestamp',
};

/** The statement with its `:name` placeholders as `$n`, and the values in that order */
function positional(sql: string, parameters: SqlParameter[] = []): { sql: string; params: unknown[] } {
	const byName = new Map(parameters.map((p) => [p.name, p]));
	const order: string[] = [];
	let out = '';
	for (let i = 0; i < sql.length;) {
		const ch = sql[i]!;
		if (ch === "'" || ch === '"') { // a literal or quoted identifier: copied as is, an E-string's escapes too
			const escapes = ch === "'" && /[Ee]/.test(sql[i - 1] ?? '') && !/[\w$]/.test(sql[i - 2] ?? '');
			let end = i + 1;
			for (; end < sql.length; end++) {
				if (escapes && sql[end] === '\\') end++;
				else if (sql[end] === ch) {
					if (sql[end + 1] === ch) end++;
					else break;
				}
			}
			out += sql.slice(i, end + 1);
			i = end + 1;
		} else if (ch === ':' && sql[i + 1] === ':') {
			out += '::';
			i += 2;
		} else if (ch === ':' && /[A-Za-z_]/.test(sql[i + 1] ?? '')) {
			const name = /^[A-Za-z_]\w*/.exec(sql.slice(i + 1))![0];
			const p = byName.get(name);
			if (!p) {
				out += ch;
				i++;
				continue;
			}
			if (!order.includes(name)) order.push(name);
			const hint = p.typeHint ? TYPE_HINT[p.typeHint] : undefined;
			out += `$${order.indexOf(name) + 1}${hint ? `::${hint}` : ''}`;
			i += 1 + name.length;
		} else {
			out += ch;
			i++;
		}
	}
	const params = order.map((name) => {
		const v = byName.get(name)!.value;
		if (v.isNull) return null;
		if (v.blobValue !== undefined) return Buffer.from(v.blobValue, 'base64');
		return v.stringValue ?? v.longValue ?? v.doubleValue ?? v.booleanValue ?? null;
	});
	return { sql: out, params };
}

/** The RDS Data API over `server`: statements outside a transaction each take a pooled connection, as the service's
 *  do, so session state doesn't carry from one to the next. */
export function fakeDataApi(server: ConnectConfig): typeof fetch & { end(): Promise<void> } {
	let pool: Pool | undefined;
	const pooled = () => (pool ??= createPool({ ...server, ...SESSION, max: 4 }));
	const transactions = new Map<string, Connection>();
	const types = new Map<number, { typname: string; delimiter: string }>();
	const typeOf = async (c: Pick<Connection, 'query'>, oid: number) => {
		if (!types.has(oid)) {
			const r = await c.query('select typname::text, typdelim::text from pg_type where oid = $1', [oid]);
			const [typname, delimiter] = (r.rows[0] as [string, string] | undefined) ?? ['unknown', ','];
			types.set(oid, { typname, delimiter });
		}
		return types.get(oid)!;
	};
	// the hosted service appends the SQLSTATE to the server's text (measured on Aurora PG 17)
	const failure = (e: PgError) =>
		json(400, { message: `ERROR: ${e.message}; SQLState: ${e.code ?? 'XX000'}` }, {
			'x-amzn-errortype': 'DatabaseErrorException',
		});

	const execute = async (c: Connection, body: { sql: string; parameters?: SqlParameter[] }) => {
		const { sql, params } = positional(body.sql, body.parameters);
		const r = await run(c, sql, params);
		if (r.fields === null) return { numberOfRecordsUpdated: r.rowCount ?? 0 };
		const meta = await Promise.all(r.fields.map((f) => typeOf(c, f.dataTypeOid)));
		return {
			columnMetadata: r.fields.map((f, i) => ({ name: f.name, label: f.name, typeName: meta[i]!.typname })),
			records: r.rows.map((row) =>
				row.map((cell, i) =>
					dataApiField(cell === null ? null : cell.toString('utf8'), meta[i]!.typname, meta[i]!.delimiter)
				)
			),
			numberOfRecordsUpdated: 0,
		};
	};

	const handle = async (op: string, body: Record<string, any>): Promise<Response> => {
		if (op === 'BeginTransaction') {
			const c = await connect({ ...server, ...SESSION });
			await c.query('begin');
			const transactionId = Math.random().toString(36).slice(2);
			transactions.set(transactionId, c);
			return json(200, { transactionId });
		}
		if (op === 'CommitTransaction' || op === 'RollbackTransaction') {
			const c = transactions.get(body.transactionId);
			if (!c) return json(400, { message: 'Transaction is not found' }, { 'x-amzn-errortype': 'NotFoundException' });
			transactions.delete(body.transactionId);
			try {
				await c.query(op === 'CommitTransaction' ? 'commit' : 'rollback');
			} finally {
				await c.end();
			}
			return json(200, {
				transactionStatus: op === 'CommitTransaction' ? 'Transaction Committed' : 'Rollback Complete',
			});
		}
		const tx = body.transactionId ? transactions.get(body.transactionId) : undefined;
		const conn = tx ?? (await pooled().acquire());
		try {
			if (op === 'Execute') return new Response(dataApiJson(await execute(conn, body as never)));
			if (op === 'BatchExecute') {
				const updateResults = [];
				for (const set of body.parameterSets as SqlParameter[][]) {
					await execute(conn, { sql: body.sql, parameters: set });
					updateResults.push({ generatedFields: [] });
				}
				return json(200, { updateResults });
			}
			return json(400, { message: `unknown operation ${op}` }, { 'x-amzn-errortype': 'BadRequestException' });
		} catch (e) {
			if (e instanceof PgError) return failure(e);
			throw e;
		} finally {
			if (!tx) {
				// the service's pooled connections carry no session state from one statement to the next
				await conn.query('discard all').catch(() => {});
				pool!.release(conn as never);
			}
		}
	};

	return Object.assign(
		abortable(
			(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const op = String(url).split('/').pop()!;
				return handle(op, JSON.parse(init?.body as string));
			}) as typeof fetch,
		),
		{
			async end() {
				for (const c of transactions.values()) await c.end().catch(() => {});
				transactions.clear();
				await pool?.end();
			},
		},
	);
}
