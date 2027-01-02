// @drizzle-team/postgres/aurora — OFFLINE unit tests (no live cluster), with an injected fetch: the shared stateless
// tests (test/common/unit/stateless.ts) with the Data API's typed answers, and the entry's own:
//   - SigV4 signer vs AWS's documented signing vector (src/sigv4.ts)
//   - bind() -> Data API SqlParameters
//   - Field -> JS decode with full wire parity (via the shared compiled mapper)
//   - request shaping, transactions (Begin/Commit/Rollback + transactionId), error -> PgError
// Live end-to-end runs in test/integration/aurora.test.ts.
import { describe, expect, test } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { type AuroraClient, type AuroraConfig, bind, client, rollbackError, toParameters } from '../../src/aurora.ts';
import { Shape } from '../../src/shape.ts';
import { signRequest, signV4 } from '../../src/sigv4.ts';
import { runStatelessUnitTests } from '../common/unit/stateless.ts';
import { bunRunner } from '../helpers/bun-runner.ts';

// The Data API names a column's type as pg_type does ('_int8' for int8[]); with longReturnType STRING, every value
// these tests send arrives as a stringValue
const TYPE_NAME: Record<number, string> = {
	16: 'bool',
	20: 'int8',
	23: 'int4',
	1016: '_int8',
	1184: 'timestamptz',
	1185: '_timestamptz',
	1700: 'numeric',
};
runStatelessUnitTests({
	entry: '@drizzle-team/postgres/aurora',
	client: async (fetch, o = {}) =>
		client({
			resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:c',
			secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:s',
			database: 'db0',
			credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET' },
			maxRetries: 0,
			fetch,
			...o,
		}),
	rows: (columns, rows) =>
		Response.json({
			columnMetadata: columns.map((c) => ({ name: c.name, typeName: TYPE_NAME[c.oid] })),
			records: rows.map((r) => r.map((v) => (v === null ? { isNull: true } : { stringValue: v }))),
		}),
	// as the hosted service words it: the server's text, then its SQLSTATE
	pgError: (code, message) =>
		Response.json({ message: `ERROR: ${message}; SQLState: ${code}` }, {
			status: 400,
			headers: { 'x-amzn-errortype': 'DatabaseErrorException' },
		}),
	transaction: (db, sqls, options) =>
		(db as AuroraClient).begin(options, async (tx) => {
			for (const sql of sqls) await tx.query(sql);
		}),
}, {
	runner: bunRunner,
	// its batch(sql, paramSets) is BatchExecute: one statement over many parameter sets, which takes no lazy queries or
	// statements in object form
	skipTests: [
		"transaction control > a lazy query's timeout, signal or authToken rejects its batch before any request: the batch's settings apply",
		"transaction control > a statement whose params aren't an array rejects its batch before any request",
	],
});

describe('SigV4 signer (src/sigv4.ts)', () => {
	test('matches AWS documented vector: GET iam ListUsers 20150830', async () => {
		const r = await signV4({
			method: 'GET',
			path: '/',
			query: 'Action=ListUsers&Version=2010-05-08',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
				Host: 'iam.amazonaws.com',
				'X-Amz-Date': '20150830T123600Z',
			},
			body: '',
			service: 'iam',
			region: 'us-east-1',
			amzDate: '20150830T123600Z',
			credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
		});
		// canonical hash is AWS-documented; signature cross-verified against Node's reference crypto
		expect(r.canonicalHash).toBe('f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59');
		expect(r.signature).toBe('33f5dad2191de0cb4b7ab912f876876c2c4f72e2991a458f9499233c7b992438');
		expect(r.signedHeaders).toBe('content-type;host;x-amz-date');
	});
});

// The signing key is kept between requests (src/sigv4.ts signingKey). Each case is checked against a
// signature computed here from scratch with node:crypto, so a key kept under the wrong inputs shows.
describe('SigV4 signer: kept signing keys', () => {
	const sha = (s: string) => createHash('sha256').update(s).digest('hex');
	const mac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest();
	const url = 'https://rds-data.us-east-1.amazonaws.com/Execute';
	const reference = (i: { body: string; region: string; amzDate: string; secret: string; token?: string }) => {
		const date = i.amzDate.slice(0, 8);
		const headers: Record<string, string> = {
			'content-type': 'application/json',
			host: 'rds-data.us-east-1.amazonaws.com',
			'x-amz-content-sha256': sha(i.body),
			'x-amz-date': i.amzDate,
		};
		if (i.token) headers['x-amz-security-token'] = i.token;
		const names = Object.keys(headers).sort();
		const canonical = [
			'POST',
			'/Execute',
			'',
			names.map((n) => `${n}:${headers[n]}\n`).join(''),
			names.join(';'),
			sha(i.body),
		]
			.join('\n');
		const scope = `${date}/${i.region}/rds-data/aws4_request`;
		const key = mac(mac(mac(mac('AWS4' + i.secret, date), i.region), 'rds-data'), 'aws4_request');
		const signature = mac(key, ['AWS4-HMAC-SHA256', i.amzDate, scope, sha(canonical)].join('\n')).toString('hex');
		return `AWS4-HMAC-SHA256 Credential=AKID/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
	};
	const sign = (i: { body: string; region: string; amzDate: string; secret: string; token?: string }) =>
		signRequest({
			method: 'POST',
			url,
			body: i.body,
			service: 'rds-data',
			region: i.region,
			amzDate: i.amzDate,
			credentials: { accessKeyId: 'AKID', secretAccessKey: i.secret, sessionToken: i.token },
			headers: { 'Content-Type': 'application/json' },
		});

	test('same day, different bodies and times', async () => {
		for (
			const [body, amzDate] of [
				['{"sql":"select 1"}', '20261113T101500Z'],
				['{"sql":"select 2"}', '20261113T235959Z'],
				['', '20261113T000000Z'],
			]
		) {
			const i = { body: body!, region: 'us-east-1', amzDate: amzDate!, secret: 's3cret' };
			const h = await sign(i);
			expect(h['Authorization']).toBe(reference(i));
			expect(h['X-Amz-Content-Sha256']).toBe(sha(body!));
		}
	});

	test('a new day, region or secret is never signed with a kept key', async () => {
		const base = { body: '{"sql":"select 1"}', region: 'us-east-1', amzDate: '20261113T101500Z', secret: 's3cret' };
		const variants = [
			base,
			{ ...base, amzDate: '20261114T000000Z' },
			{ ...base, region: 'eu-west-1' },
			{ ...base, secret: 'other' },
			{ ...base, secret: 's3cret', token: 'tok' },
			base,
		];
		for (const v of variants) expect((await sign(v))['Authorization']).toBe(reference(v));
	});

	test('more distinct keys than are kept, concurrently', async () => {
		const cases = Array.from({ length: 30 }, (_, k) => ({
			body: `{"n":${k}}`,
			region: 'us-east-1',
			amzDate: `202611${String(1 + (k % 15)).padStart(2, '0')}T101500Z`,
			secret: `secret-${k % 3}`,
		}));
		const got = await Promise.all(cases.map(sign));
		for (let k = 0; k < cases.length; k++) expect(got[k]!['Authorization']).toBe(reference(cases[k]!));
	});
});

describe('bind() -> Data API parameters', () => {
	test('positional, named, precision-safe, and raw inference', () => {
		const p = toParameters([
			bind.bigint(10),
			bind(100, 'text'),
			bind.uuid('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'uid'),
			bind.json({ k: 1 }),
			bind.bigint(9223372036854775807n),
			42,
			true,
			Buffer.from('deadbeef', 'hex'),
			null,
		]);
		expect(p[0]).toEqual({ name: 'p1', value: { longValue: 10 } });
		expect(p[1]).toEqual({ name: 'p2', value: { stringValue: '100' } });
		expect(p[2]).toEqual({
			name: 'uid',
			typeHint: 'UUID',
			value: { stringValue: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11' },
		});
		expect(p[3]).toEqual({ name: 'p4', typeHint: 'JSON', value: { stringValue: '{"k":1}' } });
		expect(p[4]).toEqual({ name: 'p5', value: { stringValue: '9223372036854775807' } }); // > 2^53 -> string
		expect(p[5]).toEqual({ name: 'p6', value: { longValue: 42 } });
		expect(p[6]).toEqual({ name: 'p7', value: { booleanValue: true } });
		expect(p[7]!.value).toEqual({ blobValue: Buffer.from('deadbeef', 'hex').toString('base64') });
		expect(p[8]).toEqual({ name: 'p9', value: { isNull: true } });
	});
});

// A mock fetch that records the last request and returns a scripted Data API response.
// `raw` sends the body verbatim — JSON.stringify can't produce a number past 2^53 exactly, the Data API can.
function mockFetch(
	script: (
		op: string,
		body: any,
	) => { status?: number; headers?: Record<string, string>; json?: unknown; raw?: string },
) {
	const calls: Array<{ op: string; body: any; headers: Record<string, string> }> = [];
	const fetchImpl = (async (url: string, init: RequestInit) => {
		const op = url.split('/').pop()!;
		const body = JSON.parse(init.body as string);
		calls.push({ op, body, headers: init.headers as Record<string, string> });
		const s = script(op, body);
		return new Response(s.raw ?? JSON.stringify(s.json), { status: s.status ?? 200, headers: s.headers });
	}) as unknown as typeof fetch;
	return { fetchImpl, calls };
}

const CFG = (fetchImpl: typeof fetch): AuroraConfig => ({
	resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:my-cluster',
	secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:sec-abc',
	database: 'db0',
	credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET' },
	fetch: fetchImpl,
});

describe('query: request shaping + Field decode parity', () => {
	test('signs, targets /Execute, sends parameters + resultSetOptions, decodes every type like the wire driver', async () => {
		const { fetchImpl, calls } = mockFetch(() => ({
			json: {
				columnMetadata: [
					{ name: 'id', typeName: 'int8' },
					{ name: 'cnt', typeName: 'int4' },
					{ name: 'nm', typeName: 'text' },
					{ name: 'ok', typeName: 'bool' },
					{ name: 'score', typeName: 'numeric' },
					{ name: 'ratio', typeName: 'float8' },
					{ name: 'doc', typeName: 'jsonb' },
					{ name: 'ts', typeName: 'timestamptz' },
					{ name: 'blob', typeName: 'bytea' },
					{ name: 'nil', typeName: 'text' },
				],
				records: [[
					{ stringValue: '9223372036854775807' },
					{ longValue: 42 },
					{ stringValue: 'Jane' },
					{ booleanValue: true },
					{ stringValue: '10.50' },
					{ doubleValue: 1.5 },
					{ stringValue: '{"k": 1}' },
					{ stringValue: '2024-01-15 10:30:45.123456+00' },
					{ blobValue: Buffer.from('deadbeef', 'hex').toString('base64') },
					{ isNull: true },
				]],
			},
		}));
		const db = client(CFG(fetchImpl));
		const r = await db.query('select * from t where id = :p1', [bind.bigint(1)], { mode: 'object' });

		// request shape
		const req = calls[0]!;
		expect(req.op).toBe('Execute');
		expect(req.headers.Authorization).toContain('AWS4-HMAC-SHA256');
		expect(req.headers.Authorization).toContain('/rds-data/aws4_request');
		expect(req.body.resourceArn).toContain(':cluster:my-cluster');
		expect(req.body.parameters).toEqual([{ name: 'p1', value: { longValue: 1 } }]);
		expect(req.body.resultSetOptions).toEqual({ longReturnType: 'STRING', decimalReturnType: 'STRING' });

		// decode parity (identical to @drizzle-team/postgres/node)
		const row = r.rows[0] as Record<string, unknown>;
		expect(row.id).toBe(9223372036854775807n);
		expect(row.cnt).toBe(42);
		expect(row.nm).toBe('Jane');
		expect(row.ok).toBe(true);
		expect(row.score).toBe('10.50');
		expect(row.ratio).toBe(1.5);
		expect(row.doc).toEqual({ k: 1 });
		expect(row.ts).toBeInstanceOf(Date);
		expect(Buffer.isBuffer(row.blob) && (row.blob as Buffer).toString('hex')).toBe('deadbeef');
		expect(row.nil).toBeNull();
		expect(r.columns).toEqual(['id', 'cnt', 'nm', 'ok', 'score', 'ratio', 'doc', 'ts', 'blob', 'nil']);
		expect(r.command).toBe('SELECT');
	});

	test('DML with no result set -> rows:[], rowCount from numberOfRecordsUpdated, command inferred', async () => {
		const { fetchImpl } = mockFetch(() => ({ json: { numberOfRecordsUpdated: 3, generatedFields: [] } }));
		const db = client(CFG(fetchImpl));
		const r = await db.query('update t set x = 1 where y > :p1', [bind.int(0)]);
		expect(r.rows).toEqual([]);
		expect(r.rowCount).toBe(3);
		expect(r.command).toBe('UPDATE');
	});
});

describe('transactions: transactionId flow', () => {
	test('begin -> Execute(with transactionId) -> Commit', async () => {
		const { fetchImpl, calls } = mockFetch((op) => {
			if (op === 'BeginTransaction') return { json: { transactionId: 'TX-123' } };
			if (op === 'CommitTransaction') return { json: { transactionStatus: 'Transaction Committed' } };
			return { json: { columnMetadata: [{ name: 'v', typeName: 'int4' }], records: [[{ longValue: 7 }]] } };
		});
		const db = client(CFG(fetchImpl));
		const out = await db.transaction(async (tx) => (await tx.query('select 7 as v', [], { mode: 'object' })).rows[0]);
		expect(out).toEqual({ v: 7 });
		expect(calls.map((c) => c.op)).toEqual(['BeginTransaction', 'Execute', 'CommitTransaction']);
		expect(calls[1]!.body.transactionId).toBe('TX-123');
		expect(calls[2]!.body.transactionId).toBe('TX-123');
	});

	test('error inside the callback triggers Rollback and rethrows', async () => {
		const { fetchImpl, calls } = mockFetch((op) => {
			if (op === 'BeginTransaction') return { json: { transactionId: 'TX-9' } };
			return { json: { transactionStatus: 'Rollback Complete' } };
		});
		const db = client(CFG(fetchImpl));
		await expect(db.transaction(async () => {
			throw new Error('boom');
		})).rejects.toThrow('boom');
		expect(calls.map((c) => c.op)).toEqual(['BeginTransaction', 'RollbackTransaction']);
	});

	test('a failed Rollback goes with the error that ended the transaction, as on the wire entries', async () => {
		const { fetchImpl } = mockFetch((op) => {
			if (op === 'BeginTransaction') return { json: { transactionId: 'TX-9' } };
			return { status: 400, json: { message: 'Transaction TX-9 is not found' } };
		});
		const db = client(CFG(fetchImpl));
		const e = await db.transaction(async () => {
			throw new Error('boom');
		}).catch((err: unknown) => err);
		expect((e as Error).message).toBe('boom');
		expect(String((rollbackError(e) as Error).message)).toContain('is not found');
	});

	test('a failed ROLLBACK TO SAVEPOINT goes with the error too', async () => {
		const { fetchImpl } = mockFetch((op, body) => {
			if (op === 'BeginTransaction') return { json: { transactionId: 'TX-1' } };
			if (op === 'Execute' && body.sql.startsWith('rollback to')) {
				return { status: 400, json: { message: 'ERROR: savepoint lost' } };
			}
			return { json: { columnMetadata: [], records: [] } };
		});
		const db = client(CFG(fetchImpl));
		const e = await db.transaction(async (tx) =>
			tx.transaction(async () => {
				throw new Error('inner');
			})
		).catch((err: unknown) => err);
		expect((e as Error).message).toBe('inner');
		expect(String((rollbackError(e) as Error).message)).toContain('savepoint lost');
	});

	test('a nested transaction takes no settings: given any, it rejects before its savepoint', async () => {
		const { fetchImpl, calls } = mockFetch((op) => {
			if (op === 'BeginTransaction') return { json: { transactionId: 'TX-2' } };
			if (op === 'CommitTransaction') return { json: { transactionStatus: 'Transaction Committed' } };
			return { json: { columnMetadata: [], records: [] } };
		});
		const db = client(CFG(fetchImpl));
		await db.transaction(async (tx) => {
			const e = await tx.transaction({ isolation: 'serializable' }, async () => 1).catch((err: unknown) => err);
			expect((e as Error).message).toMatch(/nested transaction runs in a savepoint/);
			const s = await tx.transaction('read only', async () => 1).catch((err: unknown) => err);
			expect((s as Error).message).toMatch(/nested transaction runs in a savepoint/);
			// settings left undefined set nothing
			expect(await tx.transaction({ isolation: undefined }, async () => 2)).toBe(2);
		});
		expect(calls.filter((c) => c.op === 'Execute').map((c) => c.body.sql)).toEqual([
			'savepoint postgres_sp_1',
			'release savepoint postgres_sp_1',
		]);
	});
});

describe('errors', () => {
	test('retries a DatabaseResumingException then succeeds', async () => {
		let n = 0;
		const { fetchImpl, calls } = mockFetch(() => {
			if (n++ === 0) {
				return {
					status: 400,
					headers: { 'x-amzn-errortype': 'DatabaseResumingException' },
					json: { message: 'resuming' },
				};
			}
			return { json: { columnMetadata: [{ name: 'v', typeName: 'int4' }], records: [[{ longValue: 1 }]] } };
		});
		const db = client({ ...CFG(fetchImpl), maxRetries: 3 });
		const r = await db.query('select 1 as v', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({ v: 1 });
		expect(calls.length).toBe(2); // one resume + one success
	});
});

describe('missing config', () => {
	test('throws without resourceArn/secretArn', () => {
		expect(() => createSync({ resourceArn: '', secretArn: '' } as AuroraConfig)).toThrow(/resourceArn and secretArn/);
	});
});
function createSync(c: AuroraConfig) {
	return new (require('../../src/aurora.ts').AuroraClient)(c);
}

describe('transaction-control SQL guard', () => {
	const stub = (async () => {
		throw new Error('reached-fetch');
	}) as unknown as typeof fetch;

	test('query()/batch() reject textual tx-control; savepoint & rollback-to pass (threaded-tx legit)', async () => {
		const db = client(CFG(stub));
		for (const sql of ['begin', 'COMMIT', 'rollback', 'end', 'abort', 'start transaction']) {
			const err = await db.query(sql).then(() => null, (e: unknown) => e as Error);
			expect(err?.message).toMatch(/bypasses the Data API's transaction threading/);
		}
		for (const sql of ['savepoint sp1', 'rollback to savepoint sp1', 'select 1', 'select commitfee from t']) {
			const err = await db.query(sql).then(() => null, (e: unknown) => e as Error);
			expect(err?.message).toBe('reached-fetch'); // passed the guard
		}
		const berr = await db.batch('commit', [[]]).then(() => null, (e: unknown) => e as Error);
		expect(berr?.message).toMatch(/bypasses the Data API's transaction threading/);
	});

	test('batch() rejects a param set that is not an array before any request', async () => {
		const db = client(CFG(stub));
		const err = await db.batch('select :p1', [[1], { p1: 2 } as never]).then(() => null, (e: unknown) => e as Error);
		expect(err?.message).toMatch(/params must be an array/);
	});
});

// A one-shot result-set response with the given columns/records.
const rs = (columnMetadata: { name: string; typeName: string }[], records: unknown[][]) =>
	mockFetch(() => ({ json: { columnMetadata, records } }));

describe('aurora: output shapes', () => {
	test('a shape picks the decode targets, overriding the Data API typeName', async () => {
		// Reported as text/int8; the shape asks for int4 and a JS number/string instead.
		const { fetchImpl } = rs(
			[{ name: 'n', typeName: 'text' }, { name: 'big', typeName: 'int8' }, { name: 'when', typeName: 'timestamptz' }],
			[[{ stringValue: '42' }, { stringValue: '9007199254740993' }, { stringValue: '2024-01-15 10:30:45+00' }]],
		);
		const db = client(CFG(fetchImpl));
		const r = await db.query('select …', [], { shape: { n: 'int4', big: 'int8:string', when: 'timestamptz:string' } });
		expect(r.rows[0]).toEqual({ n: 42, big: '9007199254740993', when: '2024-01-15 10:30:45+00' });
		expect(r.columns).toEqual(['n', 'big', 'when']); // shape keys are the OUTPUT keys
	});

	test("a shape implies mode:'object', and mode:'array' still wins when asked", async () => {
		const cols = [{ name: 'a', typeName: 'int4' }, { name: 'b', typeName: 'text' }];
		const recs = [[{ longValue: 1 }, { stringValue: 'x' }]];
		const obj = await (client(CFG(rs(cols, recs).fetchImpl))).query('select …', [], {
			shape: { a: 'int4', b: 'text' },
		});
		expect(obj.rows[0]).toEqual({ a: 1, b: 'x' });
		const arr = await (client(CFG(rs(cols, recs).fetchImpl))).query('select …', [], {
			shape: { a: 'int4', b: 'text' },
			mode: 'array',
		});
		expect(arr.rows[0]).toEqual([1, 'x']);
	});

	test("'unknown' defers a column to the reported typeName, like the other transports", async () => {
		const { fetchImpl } = rs(
			[{ name: 'count', typeName: 'int8' }, { name: 'doc', typeName: 'jsonb' }],
			[[{ stringValue: '2' }, { stringValue: '{"k":1}' }]],
		);
		const db = client(CFG(fetchImpl));
		const r = await db.query('select …', [], { shape: { count: 'unknown', doc: 'unknown' } });
		expect(r.rows[0]).toEqual({ count: 2n, doc: { k: 1 } });
	});

	test('a shape can name a type the Data API metadata cannot (enum reported as its own typname)', async () => {
		const { fetchImpl } = rs([{ name: 'mood', typeName: 'mood_enum' }], [[{ stringValue: 'happy' }]]);
		const db = client(CFG(fetchImpl));
		const r = await db.query('select …', [], { shape: { mood: 'text' } });
		expect(r.rows[0]).toEqual({ mood: 'happy' });
	});

	test('a Shape() mapper object is accepted, and its binary format request is downgraded to text', async () => {
		const { fetchImpl } = rs([{ name: 'id', typeName: 'int4' }, { name: 'nm', typeName: 'text' }], [[{ longValue: 7 }, {
			stringValue: 'a',
		}]]);
		const db = client(CFG(fetchImpl));
		const s = Shape({ id: 'int4', nm: 'text' }); // int4 is in BINARY_FAST -> $cols asks for binary
		expect(s.$cols.some((c) => c.format === 'binary')).toBe(true); // …and the Data API only ever sends text
		const r = await db.query('select …', [], { shape: s });
		expect(r.rows[0]).toEqual({ id: 7, nm: 'a' });
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/6712
	test('a shape with the wrong column count throws instead of decoding the wrong column', async () => {
		const { fetchImpl } = rs([{ name: 'a', typeName: 'int4' }, { name: 'b', typeName: 'text' }], [[{ longValue: 1 }, {
			stringValue: 'x',
		}]]);
		const db = client(CFG(fetchImpl));
		const err = await db.query('select …', [], { shape: { a: 'int4' } }).catch((e) => e) as Error;
		expect(err.message).toContain('shape declares 1 column(s)');
		expect(err.message).toContain('returned 2');
	});
});

describe('aurora: array columns decode like every other entry', () => {
	test("pg_type's '_elem' array typenames are recognised and decoded to JS arrays", async () => {
		const { fetchImpl } = rs(
			[{ name: 'ints', typeName: '_int4' }, { name: 'bigs', typeName: '_int8' }, { name: 'tags', typeName: '_text' }, {
				name: 'stamps',
				typeName: '_timestamptz',
			}],
			[[{ stringValue: '{1,2,3}' }, { stringValue: '{1,9007199254740993}' }, { stringValue: '{a,b}' }, {
				stringValue: '{"2024-01-15 10:30:45+00"}',
			}]],
		);
		const db = client(CFG(fetchImpl));
		const r = await db.query('select …', [], { mode: 'object' }) as { rows: Record<string, unknown>[] };
		expect(r.rows[0]!.ints).toEqual([1, 2, 3]);
		expect(r.rows[0]!.bigs).toEqual([1n, 9007199254740993n]); // int8[] elements follow the scalar rule
		expect(r.rows[0]!.tags).toEqual(['a', 'b']);
		expect((r.rows[0]!.stamps as Date[])[0]).toBeInstanceOf(Date);
	});

	test('an array type with no known element still arrives as its raw literal (never a wrong guess)', async () => {
		const { fetchImpl } = rs([{ name: 'moods', typeName: '_mood_enum' }], [[{ stringValue: '{happy,sad}' }]]);
		const db = client(CFG(fetchImpl));
		const r = await db.query('select …', [], { mode: 'object' }) as { rows: Record<string, unknown>[] };
		expect(r.rows[0]!.moods).toBe('{happy,sad}');
		// …and a shape is the way out
		const typed = await (client(
			CFG(rs([{ name: 'moods', typeName: '_mood_enum' }], [[{ stringValue: '{happy,sad}' }]]).fetchImpl),
		))
			.query('select …', [], { shape: { moods: 'text[]' } });
		expect(typed.rows[0]).toEqual({ moods: ['happy', 'sad'] });
	});

	test("temporal:'string' reaches temporal[] elements too", async () => {
		const { fetchImpl } = rs([{ name: 'stamps', typeName: '_timestamptz' }], [[{
			stringValue: '{"2024-01-15 10:30:45+00"}',
		}]]);
		const db = client({ ...CFG(fetchImpl), temporal: 'string' });
		const r = await db.query('select …', [], { mode: 'object' }) as { rows: Record<string, unknown>[] };
		expect(r.rows[0]!.stamps).toEqual(['2024-01-15 10:30:45+00']);
	});
});

// Regression tests for postgres-aurora-report.md. Wire payloads are the ones koxudaxi/local-data-api sends.
describe('aurora: arrayValue results decode (report #1)', () => {
	test('1-D, multi-dimensional, empty, and every element list type', async () => {
		const { fetchImpl } = rs(
			[
				{ name: 't', typeName: '_text' },
				{ name: 'i', typeName: '_int4' },
				{ name: 'm', typeName: '_int4' },
				{ name: 'z', typeName: '_int4' },
				{ name: 'b', typeName: '_bool' },
				{ name: 'f', typeName: '_float8' },
				{ name: 'n', typeName: '_numeric' },
				{ name: 'j', typeName: '_jsonb' },
				{ name: 'tm', typeName: '_text' },
			],
			[[
				{ arrayValue: { stringValues: ['a', 'b'] } },
				{ arrayValue: { longValues: [1, 2] } },
				{ arrayValue: { arrayValues: [{ longValues: [1, 2] }, { longValues: [3, 4] }] } },
				{ arrayValue: { arrayValues: [] } },
				{ arrayValue: { booleanValues: [true, false] } },
				{ arrayValue: { doubleValues: [1.5, 0.1] } },
				{ arrayValue: { stringValues: ['1.50'] } },
				// jsonb[] elements come in jsonb's binary format: a version byte, then the text
				{ arrayValue: { stringValues: ['\x01{"a": 1}'] } },
				{ arrayValue: { arrayValues: [{ stringValues: ['a'] }, { stringValues: ['b'] }] } },
			]],
		);
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({
			t: ['a', 'b'],
			i: [1, 2],
			m: [[1, 2], [3, 4]],
			z: [],
			b: [true, false],
			f: [1.5, 0.1],
			n: ['1.50'],
			j: [{ a: 1 }],
			tm: [['a'], ['b']],
		});
	});

	test('string elements are quoted: quotes, backslashes, commas, braces, whitespace and the text NULL survive', async () => {
		const tricky = ['x"y', 'back\\slash', 'a,b', '{c}', ' sp ', 'NULL', ''];
		const { fetchImpl } = rs([{ name: 't', typeName: '_text' }], [[{ arrayValue: { stringValues: tricky } }]]);
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({ t: tricky });
	});

	test("mode:'buffer' gets the PG array literal, quoted only where array_out would", async () => {
		const { fetchImpl } = rs([{ name: 't', typeName: '_text' }], [[{
			arrayValue: { stringValues: ['a', 'b"', 'null', 'c d', 'caf\u00e9\u00a0'] },
		}]]);
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'buffer' });
		expect(r.rows[0]![0]!.toString()).toBe('{a,"b\\"","null","c d",caf\u00e9\u00a0}'); // NBSP isn't array_out whitespace
	});

	test('arrays with no element decoder come back as the same raw literal the wire driver returns', async () => {
		const { fetchImpl } = rs(
			[{ name: 'ip', typeName: '_inet' }, { name: 'mood', typeName: '_mood_enum' }, { name: 'bx', typeName: '_box' }],
			[[{ arrayValue: { stringValues: ['192.168.1.1', '10.0.0.0/8'] } }, {
				arrayValue: { stringValues: ['happy', 'so so'] },
			}, { arrayValue: { stringValues: ['(1,1),(0,0)', '(3,3),(2,2)'] } }]],
		);
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({
			ip: '{192.168.1.1,10.0.0.0/8}',
			mood: '{happy,"so so"}',
			bx: '{(1,1),(0,0);(3,3),(2,2)}',
		}); // box[] delimits with ';'
	});

	test('jsonb[] elements honor jsonBigints (the big integer stays exact inside the stringValues)', async () => {
		const { fetchImpl } = rs([{ name: 'j', typeName: '_jsonb' }], [[{
			arrayValue: { stringValues: ['\x01{"x": 9007199254740993}', '\x01{"y": [1, -1000000000000000001]}'] },
		}]]);
		const r = await client({ ...CFG(fetchImpl), jsonBigints: 'bigint' }).query('select …', [], {
			mode: 'object',
		});
		expect(r.rows[0]).toEqual({ j: [{ x: 9007199254740993n }, { y: [1, -1000000000000000001n] }] });
	});

	test('bytea[] elements arrive as UTF-8 text of their bytes', async () => {
		const { fetchImpl } = rs([{ name: 'b', typeName: '_bytea' }], [[{
			arrayValue: { stringValues: ['ab', '\u00e9', '\u0000\u007f\n', ''] },
		}]]);
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({
			b: [Buffer.from('ab'), Buffer.from([0xc3, 0xa9]), Buffer.from([0, 0x7f, 0x0a]), Buffer.from([])],
		});
	});
});

describe('aurora: hosted Data API text quirks', () => {
	test('astronomical BC years and millisecond-padded fractions are rewritten to PG text', async () => {
		const { fetchImpl } = rs([
			{ name: 'd', typeName: 'date' },
			{ name: 'ts', typeName: 'timestamp' },
			{ name: 'tz', typeName: 'timestamptz' },
			{ name: 't', typeName: 'time' },
			{ name: 'ats', typeName: '_timestamp' },
		], [[
			{ stringValue: '0000-01-01' },
			{ stringValue: '-2019-06-01 10:00:00.500' },
			{ stringValue: '2022-01-01 02:00:00.100' },
			{ stringValue: '12:00:00.500' },
			{
				arrayValue: { stringValues: ['2022-01-01 02:00:00.123456', '2022-01-01 02:00:00', '-0001-01-01 00:00:00.120'] },
			},
		]]);
		const r = await client({ ...CFG(fetchImpl), temporal: 'string' }).query('select …', [], {
			mode: 'object',
		});
		expect(r.rows[0]).toEqual({
			d: '0001-01-01 BC',
			ts: '2020-06-01 10:00:00.5 BC',
			tz: '2022-01-01 02:00:00.1+00',
			t: '12:00:00.5',
			ats: ['2022-01-01 02:00:00.123456', '2022-01-01 02:00:00', '0002-01-01 00:00:00.12 BC'],
		});
	});

	test('years past 9999 lose their + sign', async () => {
		const { fetchImpl } = rs([
			{ name: 'd', typeName: 'date' },
			{ name: 'ts', typeName: 'timestamp' },
			{ name: 'tz', typeName: 'timestamptz' },
			{ name: 'ats', typeName: '_timestamp' },
		], [[
			{ stringValue: '+10000-01-01' },
			{ stringValue: '+10000-01-01 00:00:00.500' },
			{ stringValue: '+262142-01-01 00:00:00' },
			{ arrayValue: { stringValues: ['+10000-01-01 00:00:00'] } },
		]]);
		const r = await client({ ...CFG(fetchImpl), temporal: 'string' }).query('select …', [], {
			mode: 'object',
		});
		expect(r.rows[0]).toEqual({
			d: '10000-01-01',
			ts: '10000-01-01 00:00:00.5',
			tz: '262142-01-01 00:00:00+00',
			ats: ['10000-01-01 00:00:00'],
		});
	});

	test('BC years decode to Dates', async () => {
		const { fetchImpl } = rs([{ name: 'ts', typeName: 'timestamp' }], [[{ stringValue: '-2019-06-01 10:00:00.500' }]]);
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({ ts: new Date(Date.UTC(-2019, 5, 1, 10, 0, 0, 500)) });
	});

	test('null array elements are kept', async () => {
		const { fetchImpl } = rs([
			{ name: 'i', typeName: '_int4' },
			{ name: 't', typeName: '_text' },
			{ name: 'b', typeName: '_bool' },
			{ name: 'f', typeName: '_float8' },
		], [[
			{ arrayValue: { longValues: [1, null, 3] } },
			{ arrayValue: { stringValues: ['a', null, 'NULL'] } },
			{ arrayValue: { booleanValues: [null, true] } },
			{ arrayValue: { doubleValues: [1.5, null] } },
		]]);
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({ i: [1, null, 3], t: ['a', null, 'NULL'], b: [null, true], f: [1.5, null] });
	});

	test('int8 past 2^53 after a null array element stays exact', async () => {
		const raw = '{"records":[[{"arrayValue":{"longValues":[null,9007199254740993]}}]],'
			+ '"columnMetadata":[{"name":"a","typeName":"_int8"}]}';
		const { fetchImpl } = mockFetch(() => ({ raw }));
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({ a: [null, 9007199254740993n] });
	});

	test('binary-format ranges throw instead of decoding corrupted text', async () => {
		const { fetchImpl } = rs([{ name: 'r', typeName: 'int4range' }], [[{
			stringValue: '\u0002\u0000\u0000\u0000\u0004\u0000\u0000\u0000\u0001',
		}]]);
		await expect(client(CFG(fetchImpl)).execute('select …', [], { mode: 'object' })).rejects.toThrow(
			"the Data API returns int4range values in PG's binary format",
		);
	});

	test("a box[] shape splits on ';', never inside a box (1-D and multi-dimensional)", async () => {
		const { fetchImpl } = rs(
			[{ name: 'a', typeName: '_box' }, { name: 'm', typeName: '_box' }, { name: 's', typeName: 'box' }],
			[[{ arrayValue: { stringValues: ['(3,4),(1,2)', '(7,8),(5,6)'] } }, {
				arrayValue: { arrayValues: [{ stringValues: ['(1,1),(0,0)'] }, { stringValues: ['(2,2),(0,0)'] }] },
			}, { stringValue: '(3,4),(1,2)' }]],
		);
		const r = await client(CFG(fetchImpl)).query('select …', [], {
			shape: { a: 'box[]', m: 'box[]', s: 'box' },
		});
		expect(r.rows[0]).toEqual({
			a: ['(3,4),(1,2)', '(7,8),(5,6)'],
			m: [['(1,1),(0,0)'], ['(2,2),(0,0)']],
			s: '(3,4),(1,2)',
		});
	});
});

describe('aurora: int8 past 2^53 stays exact when the Data API sends a bare JSON number (report #2)', () => {
	test('longValue and longValues keep their digits; a lookalike inside a string is untouched', async () => {
		const raw = '{"records":[[{"longValue":1000000000000000001},{"longValue": -9007199254740993},{"longValue":42},'
			+ '{"arrayValue":{"longValues":[9007199254740993,1,-1000000000000000001]}},{"stringValue":"\\"longValue\\":12345678901234567890"}]],'
			+ '"columnMetadata":[{"name":"a","typeName":"int8"},{"name":"b","typeName":"int8"},{"name":"c","typeName":"int4"},{"name":"d","typeName":"_int8"},{"name":"e","typeName":"text"}]}';
		const { fetchImpl } = mockFetch(() => ({ raw }));
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({
			a: 1000000000000000001n,
			b: -9007199254740993n,
			c: 42,
			d: [9007199254740993n, 1n, -1000000000000000001n],
			e: '"longValue":12345678901234567890',
		});
	});
});

describe('aurora: JS array params are sent as PG array literals (report #3)', () => {
	test('raw arrays -> untyped stringValue literal, never JSON', () => {
		const p = toParameters([['abc', 'def'], [1, 2], [['a"b', null], ['c,d', 'e']], [], { k: [1] }]);
		expect(p[0]).toEqual({ name: 'p1', value: { stringValue: '{"abc","def"}' } });
		expect(p[1]).toEqual({ name: 'p2', value: { stringValue: '{1,2}' } });
		expect(p[2]).toEqual({ name: 'p3', value: { stringValue: '{{"a\\"b",NULL},{"c,d","e"}}' } });
		expect(p[3]).toEqual({ name: 'p4', value: { stringValue: '{}' } });
		expect(p[4]).toEqual({ name: 'p5', typeHint: 'JSON', value: { stringValue: '{"k":[1]}' } }); // plain objects stay JSON
	});
});

describe('aurora: serial/identity columns decode as their integer type (report #4)', () => {
	test("JDBC 'serial' / 'bigserial' / 'smallserial' typeNames", async () => {
		const { fetchImpl } = rs(
			[{ name: 'id', typeName: 'serial' }, { name: 'big', typeName: 'bigserial' }, {
				name: 'small',
				typeName: 'smallserial',
			}],
			[[{ longValue: 1 }, { longValue: 1 }, { longValue: 1 }]],
		);
		const r = await client(CFG(fetchImpl)).query('select …', [], { mode: 'object' });
		expect(r.rows[0]).toEqual({ id: 1, big: 1n, small: 1 });
	});
});

describe('aurora: timestamptz/timetz get their UTC offset back (report #5)', () => {
	const cols = [
		{ name: 'tstz', typeName: 'timestamptz' },
		{ name: 'ttz', typeName: 'timetz' },
		{ name: 'ts', typeName: 'timestamp' },
		{ name: 'arr', typeName: '_timestamptz' },
		{ name: 'off', typeName: 'timestamptz' },
		{ name: 'inf', typeName: 'timestamptz' },
		{ name: 'bc', typeName: 'timestamptz' },
	];
	const recs = [[
		{ stringValue: '2022-01-01 02:00:00.123456' },
		{ stringValue: '08:00:00' },
		{ stringValue: '2022-01-01 00:00:00' },
		{ arrayValue: { stringValues: ['2022-01-01 02:00:00.5'] } },
		{ stringValue: '2022-01-01 02:00:00+05:30' },
		{ stringValue: 'infinity' },
		{ stringValue: '0001-01-01 00:00:00 BC' },
	]];

	test("temporal:'string' matches the other entries' output", async () => {
		const db = client({ ...CFG(rs(cols, recs).fetchImpl), temporal: 'string' });
		expect((await db.query('select …', [], { mode: 'object' })).rows[0]).toEqual({
			tstz: '2022-01-01 02:00:00.123456+00',
			ttz: '08:00:00+00',
			ts: '2022-01-01 00:00:00', // plain timestamp untouched
			arr: ['2022-01-01 02:00:00.5+00'],
			off: '2022-01-01 02:00:00+05:30',
			inf: 'infinity',
			bc: '0001-01-01 00:00:00+00 BC',
		});
	});

	test("temporal:'date' still reads the instant as UTC", async () => {
		const r = await (client(CFG(rs(cols.slice(0, 1), [recs[0]!.slice(0, 1)]).fetchImpl))).query('select …', [], {
			mode: 'object',
		});
		expect((r.rows[0] as { tstz: Date }).tstz.toISOString()).toBe('2022-01-01T02:00:00.123Z');
	});
});

describe('aurora: error body edge cases', () => {
	test('a JSON null error body still surfaces as a Drizzle Postgres error, not a TypeError', async () => {
		const { fetchImpl } = mockFetch(() => ({ status: 500, raw: 'null' }));
		const err = await client(CFG(fetchImpl)).query('select 1').catch((e) => e) as Error;
		expect(err).not.toBeInstanceOf(TypeError);
		expect(err.message).toContain('HTTP 500');
	});
});

describe('row building: many rows share a few chunks', () => {
	const respond = (columnMetadata: unknown[], records: unknown[][]) =>
		(async () => new Response(JSON.stringify({ columnMetadata, records }), { status: 200 })) as unknown as typeof fetch;
	const meta = (typeName: string, name: string) => ({ name, label: name, typeName });

	test('rows that cross chunk boundaries, wide cells, multi-byte text, nulls', async () => {
		// 3,000 rows of ~60 bytes fill several chunks; every 500th row holds a cell larger than a chunk
		const wide = 'ж'.repeat(200_000); // 400,000 UTF-8 bytes
		const text = (i: number) => (i % 500 === 499 ? wide + i : i % 7 === 0 ? `naïve €${i} 日本` : `row ${i}`);
		const records = Array.from({ length: 3000 }, (_, i) => [
			{ longValue: i },
			i % 5 === 0 ? { isNull: true } : { stringValue: text(i) },
			{ booleanValue: i % 2 === 0 },
			{ stringValue: String(9007199254740993n + BigInt(i)) },
		]);
		const db = client(
			CFG(respond([meta('int4', 'id'), meta('text', 't'), meta('bool', 'b'), meta('int8', 'big')], records)),
		);
		const { rows } = await db.query('select 1', [], { mode: 'object' });
		expect(rows.length).toBe(3000);
		for (let i = 0; i < 3000; i++) {
			const r = rows[i] as { id: number; t: string | null; b: boolean; big: bigint };
			if (
				r.id !== i || r.t !== (i % 5 === 0 ? null : text(i)) || r.b !== (i % 2 === 0)
				|| r.big !== 9007199254740993n + BigInt(i)
			) {
				throw new Error(
					`row ${i} decoded wrong: ${JSON.stringify({ id: r.id, t: r.t?.slice(0, 20), b: r.b, big: String(r.big) })}`,
				);
			}
		}
		const arr = await db.query('select 1', []);
		expect(arr.rows[6]).toEqual([6, 'row 6', true, 9007199254740999n]);
	});

	test('a decoder may keep the bytes it was given: later rows do not overwrite them', async () => {
		const records = Array.from({ length: 2000 }, (_, i) => [{ stringValue: 'value-' + i }]);
		const kept: Buffer[] = [];
		const db = client({
			...CFG(respond([meta('text', 'v')], records)),
			types: { 25: (b: Buffer) => (kept.push(b), b) },
		});
		const { rows } = await db.query('select 1', [], { mode: 'object' });
		expect(rows.length).toBe(2000);
		for (let i = 0; i < 2000; i++) {
			if (kept[i]!.toString() !== 'value-' + i) {
				throw new Error(`kept bytes of row ${i} now read ${kept[i]!.toString()}`);
			}
		}
	});
});

describe('bind() types', () => {
	test('each bind type -> its Data API parameter', () => {
		const at = new Date('2024-01-02T03:04:05.678Z');
		const p = toParameters([
			bind.int(7),
			bind.float(1.5),
			bind.numeric('12345678901234567890.5'),
			bind.text('x'),
			bind.bool(1),
			bind.date('2024-01-02'),
			bind.time('03:04:05'),
			bind.timestamp(at),
			bind.timestamp('2024-01-02 03:04:05'),
			bind.bytea(new Uint8Array([1, 2])),
		]);
		expect(p).toEqual([
			{ name: 'p1', value: { longValue: 7 } },
			{ name: 'p2', value: { doubleValue: 1.5 } },
			{ name: 'p3', typeHint: 'DECIMAL', value: { stringValue: '12345678901234567890.5' } },
			{ name: 'p4', value: { stringValue: 'x' } },
			{ name: 'p5', value: { booleanValue: true } },
			{ name: 'p6', typeHint: 'DATE', value: { stringValue: '2024-01-02' } },
			{ name: 'p7', typeHint: 'TIME', value: { stringValue: '03:04:05' } },
			{ name: 'p8', typeHint: 'TIMESTAMP', value: { stringValue: '2024-01-02 03:04:05.678' } },
			{ name: 'p9', typeHint: 'TIMESTAMP', value: { stringValue: '2024-01-02 03:04:05' } },
			{ name: 'p10', value: { blobValue: 'AQI=' } },
		]);
	});
});

describe('credentials and signing', () => {
	const ENV = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN'] as const;
	const withEnv = async (env: Partial<Record<(typeof ENV)[number], string>>, fn: () => Promise<void>) => {
		const saved = ENV.map((k) => [k, process.env[k]] as const);
		for (const k of ENV) delete process.env[k];
		Object.assign(process.env, env);
		try {
			await fn();
		} finally {
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	};
	const ok = () => ({ json: { columnMetadata: [{ name: 'v', typeName: 'int4' }], records: [[{ longValue: 1 }]] } });
	const { credentials: _, ...noCredentials } = CFG(fetch);

	test('without credentials, the AWS_* environment signs the requests, its session token included', async () => {
		await withEnv(
			{ AWS_ACCESS_KEY_ID: 'ENVKEY', AWS_SECRET_ACCESS_KEY: 'ENVSECRET', AWS_SESSION_TOKEN: 'ENVTOKEN' },
			async () => {
				const { fetchImpl, calls } = mockFetch(ok);
				const db = client({ ...noCredentials, fetch: fetchImpl });
				await db.query('select 1 as v');
				const h = calls[0]!.headers;
				expect(h['Authorization']).toContain('Credential=ENVKEY/');
				expect(h['X-Amz-Security-Token']).toBe('ENVTOKEN');
			},
		);
	});

	test('given credentials win over the environment', async () => {
		await withEnv({ AWS_ACCESS_KEY_ID: 'ENVKEY', AWS_SECRET_ACCESS_KEY: 'ENVSECRET' }, async () => {
			const { fetchImpl, calls } = mockFetch(ok);
			const db = client(CFG(fetchImpl));
			await db.query('select 1 as v');
			expect(calls[0]!.headers['Authorization']).toContain('Credential=AKID/');
		});
	});

	test('neither credentials nor the environment nor sign: the constructor throws', async () => {
		await withEnv({ AWS_ACCESS_KEY_ID: 'only-the-key' }, async () => {
			expect(() => createSync(noCredentials)).toThrow(/no AWS credentials/);
		});
	});

	test('sign replaces the SigV4 signer: its headers go out as returned', async () => {
		await withEnv({}, async () => {
			const { fetchImpl, calls } = mockFetch(ok);
			const seen: { method: string; url: string; body: string }[] = [];
			const db = client({
				...noCredentials,
				fetch: fetchImpl,
				sign: (req) => {
					seen.push(req);
					return { 'content-type': 'application/json', 'x-signed-by': 'test' };
				},
			});
			await db.query('select 1 as v');
			expect(seen).toHaveLength(1);
			expect(seen[0]!.method).toBe('POST');
			expect(seen[0]!.url).toMatch(/\/Execute$/);
			expect(JSON.parse(seen[0]!.body).sql).toBe('select 1 as v');
			expect(calls[0]!.headers).toEqual({ 'content-type': 'application/json', 'x-signed-by': 'test' });
		});
	});
});

describe('openTransaction(): a transaction whose ends the caller owns', () => {
	const script = (op: string, body: { sql?: string }) => {
		if (op === 'BeginTransaction') return { json: { transactionId: 'TX-1' } };
		if (op === 'CommitTransaction') return { json: { transactionStatus: 'Transaction Committed' } };
		if (op === 'RollbackTransaction') return { json: { transactionStatus: 'Rollback Complete' } };
		if (body.sql === 'fail') {
			return {
				status: 400,
				headers: { 'x-amzn-errortype': 'DatabaseErrorException' },
				json: { message: 'ERROR: boom' },
			};
		}
		return { json: { records: [], numberOfRecordsUpdated: 0 } };
	};

	test('statements carry the transactionId; commitTransaction and rollbackTransaction end it', async () => {
		const { fetchImpl, calls } = mockFetch(script);
		const db = client(CFG(fetchImpl));
		const tx = await db.openTransaction();
		expect(tx.inTransaction).toBe(true);
		expect(db.inTransaction).toBe(false);
		await tx.query('insert into t values (1)');
		await tx.commitTransaction();
		expect(tx.inTransaction).toBe(false);
		const tx2 = await db.openTransaction();
		await tx2.rollbackTransaction();
		expect(calls.map((c) => [c.op, c.body.transactionId])).toEqual([
			['BeginTransaction', undefined],
			['Execute', 'TX-1'],
			['CommitTransaction', 'TX-1'],
			['BeginTransaction', undefined],
			['RollbackTransaction', 'TX-1'],
		]);
	});

	test('a client in a transaction cannot open another; one in none cannot end one', async () => {
		const { fetchImpl } = mockFetch(script);
		const db = client(CFG(fetchImpl));
		const tx = await db.openTransaction();
		await expect(tx.openTransaction()).rejects.toThrow(/already in one/);
		await expect(db.commitTransaction()).rejects.toThrow(/CommitTransaction on a client that is in no transaction/);
		await expect(db.rollbackTransaction()).rejects.toThrow(/RollbackTransaction on a client that is in no transaction/);
		await tx.rollbackTransaction();
		await expect(tx.commitTransaction()).rejects.toThrow(/in no transaction/); // ended
	});

	test('commitTransaction after a statement failed and its error was caught rolls back and rejects', async () => {
		const { fetchImpl, calls } = mockFetch(script);
		const db = client(CFG(fetchImpl));
		const tx = await db.openTransaction();
		await tx.query('fail').catch(() => undefined);
		await expect(tx.commitTransaction()).rejects.toThrow(/COMMIT rolled back the transaction/);
		expect(calls.at(-1)!.op).toBe('RollbackTransaction');
		expect(tx.inTransaction).toBe(false);
	});

	test('a failure that a nested begin() rolled back to its savepoint leaves the transaction committable', async () => {
		const { fetchImpl, calls } = mockFetch(script);
		const db = client(CFG(fetchImpl));
		await db.begin(async (tx) => {
			await tx.begin((inner) => inner.query('fail')).catch(() => undefined);
		});
		expect(calls.map((c) => c.body.sql ?? c.op)).toEqual([
			'BeginTransaction',
			'savepoint postgres_sp_1',
			'fail',
			'rollback to savepoint postgres_sp_1',
			'release savepoint postgres_sp_1',
			'CommitTransaction',
		]);
	});

	test('a failed batch inside the transaction counts as a failed statement', async () => {
		const { fetchImpl } = mockFetch((op, body) =>
			op === 'BatchExecute' ? script('Execute', { sql: 'fail' }) : script(op, body)
		);
		const db = client(CFG(fetchImpl));
		const tx = await db.openTransaction();
		await tx.batch('insert into t values (:v)', [[bind.int(1, 'v')]]).catch(() => undefined);
		await expect(tx.commitTransaction()).rejects.toThrow(/COMMIT rolled back/);
	});
});

describe('transaction-control SQL guard: savepoints', () => {
	// aurora issues them itself for nested transactions
	test('SAVEPOINT forms are NOT refused: they reach the transport', async () => {
		const hanging = (async (_url: unknown, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
			})) as unknown as typeof fetch;
		const db = client(CFG(hanging));
		for (const sql of ['savepoint s1', 'release savepoint s1', 'rollback to savepoint s1']) {
			// a short timeout proves it REACHED the transport instead of being refused up front
			const err = await db.execute(sql, [], { timeout: 10 }).catch((e: Error) => e) as Error;
			expect(err.message).not.toContain('bypasses the Data API');
			expect(err.message).toContain('timed out');
		}
	});
});

describe('batch: timeout and signal', () => {
	test('`timeout` aborts the request with QUERY_TIMEOUT, and `signal` with its reason, as a query', async () => {
		const hanging = (async (_url: unknown, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				if (init?.signal?.aborted) return reject(init.signal.reason); // aborted while the request was signed
				init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
			})) as unknown as typeof fetch;
		const db = client(CFG(hanging));
		const timedOut = await db.batch('insert into t values (:p1)', [[1]], { timeout: 10 }).catch((e: Error) => e);
		expect((timedOut as { code?: string }).code).toBe('QUERY_TIMEOUT');
		expect((timedOut as Error).message).toBe('query timed out after 10ms');
		const ac = new AbortController();
		const aborted = db.batch('insert into t values (:p1)', [[1]], { timeout: 10_000, signal: ac.signal }).catch((
			e: Error,
		) => e);
		ac.abort(new Error('stop'));
		expect(((await aborted) as Error).message).toBe('stop');
	});
});
