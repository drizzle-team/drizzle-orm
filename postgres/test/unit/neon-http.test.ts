// @drizzle-team/postgres/neon-http against an injected fetch: the shared stateless tests (test/common/unit/stateless.ts),
// with Neon's JSON answers; the endpoint the client derives or is given, the Authorization header of `authToken`, the
// errors of a response that isn't OK; and the row mapper lookups against canned responses: the `fields` JSON key for
// plain queries, a static shape by identity, 'unknown' shape columns per response, and the batch path.
import { describe, expect, test } from 'bun:test';
import { createPool, type NeonHttpClient, type NeonHttpConfig, PgError } from '../../src/neon-http.ts';
import { runStatelessUnitTests } from '../common/unit/stateless.ts';
import { bunRunner } from '../helpers/bun-runner.ts';

runStatelessUnitTests({
	entry: '@drizzle-team/postgres/neon-http',
	client: async (fetch, o = {}) => createPool({ url: 'postgres://u:p@ep-x.region.aws.neon.tech/db', fetch, ...o }),
	rows: (columns, rows) =>
		Response.json({
			fields: columns.map((c) => ({ name: c.name, dataTypeID: c.oid })),
			rows,
			command: 'SELECT',
			rowCount: rows.length,
		}),
	pgError: (code, message) => Response.json({ message, code }, { status: 400 }),
	transaction: (db, sqls, options) => (db as NeonHttpClient).transaction(sqls.map((sql) => ({ sql })), options),
}, { runner: bunRunner });

const NEON_URL = 'postgres://u:p@ep-x-123.eu-central-1.aws.neon.tech/db';
const OK = { fields: [{ name: 'v', dataTypeID: 23 }], rows: [['1']], command: 'SELECT', rowCount: 1 };

// A batch request (`queries`) is answered with one OK result per query, a single one with OK itself
const answer = (body: { queries?: unknown[] }) =>
	new Response(JSON.stringify(body.queries ? { results: body.queries.map(() => OK) } : OK));

function recorder(respond: (body: { queries?: unknown[] }) => Response = answer) {
	const calls: { url: string; headers: Record<string, string> }[] = [];
	const fetch = (async (url: unknown, init?: RequestInit) => {
		calls.push({ url: String(url), headers: init!.headers as Record<string, string> });
		return respond(JSON.parse(init!.body as string));
	}) as typeof globalThis.fetch;
	return { calls, client: (c: Partial<NeonHttpConfig> = {}) => createPool({ url: NEON_URL, fetch, ...c }) };
}

describe('the endpoint', () => {
	test("derived from the host: its first label becomes 'api', or 'apiauth' with an authToken", async () => {
		const { calls, client } = recorder();
		await client().query('select 1 as v');
		await client({ authToken: 't' }).query('select 1 as v');
		expect(calls.map((c) => c.url)).toEqual([
			'https://api.eu-central-1.aws.neon.tech/sql',
			'https://apiauth.eu-central-1.aws.neon.tech/sql',
		]);
	});

	test('fetchEndpoint as a string is used as given; as a function it gets the host and port', async () => {
		const { calls, client } = recorder();
		await client({ fetchEndpoint: 'http://proxy.test/sql' }).query('select 1 as v');
		const seen: [string, number][] = [];
		await client({
			url: 'postgres://u:p@ep-y.neon.tech:6543/db',
			fetchEndpoint: (host, port) => {
				seen.push([host, port]);
				return `http://${host}:4444/sql`;
			},
		}).query('select 1 as v');
		expect(seen).toEqual([['ep-y.neon.tech', 6543]]);
		expect(calls.map((c) => c.url)).toEqual(['http://proxy.test/sql', 'http://ep-y.neon.tech:4444/sql']);
	});
});

describe('authToken', () => {
	test('a string is sent as a bearer token on every request', async () => {
		const { calls, client } = recorder();
		const db = client({ authToken: 'jwt-1' });
		await db.query('select 1 as v');
		await db.transaction([{ sql: 'select 1 as v' }]);
		expect(calls.map((c) => c.headers['Authorization'])).toEqual(['Bearer jwt-1', 'Bearer jwt-1']);
	});

	test('a getter, sync or async, is asked again for each request', async () => {
		const { calls, client } = recorder();
		let n = 0;
		await client({ authToken: () => `sync-${++n}` }).query('select 1 as v');
		const db = client({ authToken: async () => `async-${++n}` });
		await db.query('select 1 as v');
		await db.query('select 1 as v');
		expect(calls.map((c) => c.headers['Authorization'])).toEqual(['Bearer sync-1', 'Bearer async-2', 'Bearer async-3']);
	});

	test("a request's authToken replaces the config's on query, transaction and parallel", async () => {
		const { calls, client } = recorder();
		const db = client({ authToken: 'config' });
		await db.query('select 1 as v', [], { authToken: 'query' });
		await db.query('select 1 as v', { authToken: async () => 'shifted' } as never); // options in place of params
		await db.transaction([{ sql: 'select 1 as v' }], { authToken: () => 'transaction' });
		await db.parallel([{ sql: 'select 1 as v' }], { authToken: 'parallel' });
		await db.query('select 1 as v');
		expect(calls.map((c) => c.headers['Authorization'])).toEqual([
			'Bearer query',
			'Bearer shifted',
			'Bearer transaction',
			'Bearer parallel',
			'Bearer config',
		]);
	});

	test("a request's authToken without a config one goes to the 'apiauth' endpoint, as a config one does", async () => {
		const { calls, client } = recorder();
		const db = client();
		await db.query('select 1 as v', [], { authToken: 't' });
		await db.query('select 1 as v');
		expect(calls.map((c) => [c.url, c.headers['Authorization']])).toEqual([
			['https://apiauth.eu-central-1.aws.neon.tech/sql', 'Bearer t'],
			['https://api.eu-central-1.aws.neon.tech/sql', undefined],
		]);
	});

	test('no token, or an empty one from the getter: no Authorization header', async () => {
		const { calls, client } = recorder();
		await client().query('select 1 as v');
		await client({ authToken: () => '' }).query('select 1 as v');
		expect(calls.map((c) => 'Authorization' in c.headers)).toEqual([false, false]);
	});
});

describe('a response that is not OK', () => {
	const failing = (status: number, body: string) =>
		recorder(() => new Response(body, { status, statusText: status === 401 ? 'Unauthorized' : 'Bad Gateway' }));

	test('with any other JSON body: an Error naming the status and the body', async () => {
		const { client } = failing(401, JSON.stringify({ reason: 'token expired' }));
		const e = await client({ authToken: 'old' }).query('select 1').catch((x: unknown) => x);
		expect(e).not.toBeInstanceOf(PgError);
		expect((e as Error).message).toBe(
			'@drizzle-team/postgres/neon-http: HTTP 401 Unauthorized — {"reason":"token expired"}',
		);
	});
});

describe('missing config', () => {
	test('no host throws', () => {
		expect(() => createPool({ fetch: (async () => new Response()) as never })).toThrow(/no host/);
	});
});

type Field = { name: string; dataTypeID: number };
const result = (fields: Field[], rows: (string | null)[][]) => ({
	fields,
	rows,
	command: 'SELECT',
	rowCount: rows.length,
});

function mapperClient(respond: (body: { query?: string; queries?: unknown[] }) => unknown) {
	const fetch =
		(async (_url: unknown, init?: RequestInit) =>
			new Response(JSON.stringify(respond(JSON.parse(init!.body as string))), {
				status: 200,
			})) as typeof globalThis.fetch;
	return createPool({ url: 'postgres://u:p@ep-x.region.aws.neon.tech/db', fetch });
}

const idName = [{ name: 'id', dataTypeID: 23 }, { name: 'name', dataTypeID: 25 }];
const other = [{ name: 'n', dataTypeID: 23 }, { name: 'label', dataTypeID: 25 }];

describe('neon-http row mappers', () => {
	test('plain queries: repeated results, both modes, other column names on the same types', async () => {
		const db = mapperClient((b) => result(b.query === 'q1' ? idName : other, [['1', 'a'], ['2', null]]));
		for (let i = 0; i < 3; i++) {
			expect((await db.query('q1', [], { mode: 'object' })).rows).toEqual([{ id: 1, name: 'a' }, {
				id: 2,
				name: null,
			}]);
		}
		expect((await db.query('q1', [])).rows).toEqual([[1, 'a'], [2, null]]);
		const r = await db.query('q2', [], { mode: 'object' });
		expect(r.rows).toEqual([{ n: 1, label: 'a' }, { n: 2, label: null }]);
		expect(r.columns).toEqual(['n', 'label']);
	});

	test('remembered `fields` bytes: a list that starts like another one, and more lists than are kept', async () => {
		// `longer` begins with the bytes of `idName` minus its closing bracket; neither may match the other
		const longer = [...idName, { name: 'age', dataTypeID: 23 }];
		const db = mapperClient((
			b,
		) => (b.query === 'two' ? result(idName, [['1', 'a']]) : result(longer, [['1', 'a', '9']])));
		for (let i = 0; i < 3; i++) {
			expect((await db.query('two', [], { mode: 'object' })).rows).toEqual([{ id: 1, name: 'a' }]);
			const r = await db.query('three', [], { mode: 'object' });
			expect(r.rows).toEqual([{ id: 1, name: 'a', age: 9 }]);
			expect(r.columns).toEqual(['id', 'name', 'age']);
			expect((await db.query('three', [])).rows).toEqual([[1, 'a', 9]]);
		}
		// 40 distinct layouts, each asked for twice: the ones past the cap still decode
		const many = mapperClient((b) => result([{ name: 'c' + b.query, dataTypeID: 23 }], [[b.query!]]));
		for (let pass = 0; pass < 2; pass++) {
			for (let n = 0; n < 40; n++) {
				const r = await many.query(String(n), [], { mode: 'object' });
				expect(r.rows).toEqual([{ ['c' + n]: n }]);
				expect(r.columns).toEqual(['c' + n]);
			}
		}
	});

	test('a decoder may keep the bytes it was given: later rows and later queries do not overwrite them', async () => {
		const kept: Buffer[] = [];
		const fetch = (async (_url: unknown, init?: RequestInit) => {
			const q = JSON.parse(init!.body as string).query as string;
			const rows = Array.from({ length: 1500 }, (_, i) => [`${q}-${i}`, i % 3 ? 'plain' : 'esc\\"aped\n']);
			return new Response(JSON.stringify(result([{ name: 'v', dataTypeID: 25 }, { name: 'w', dataTypeID: 25 }], rows)));
		}) as typeof globalThis.fetch;
		const db = createPool({
			url: 'postgres://u:p@ep-x.region.aws.neon.tech/db',
			fetch,
			types: { 25: (b: Buffer) => (kept.push(b), b) },
		});
		const a = await db.query('a', [], { mode: 'object' });
		await db.query('b', [], { mode: 'object' });
		expect(String((a.rows[0] as { v: Buffer }).v)).toBe('a-0');
		expect(String((a.rows[1499] as { v: Buffer }).v)).toBe('a-1499');
		for (let i = 0; i < 1500; i++) {
			if (String(kept[i * 2]) !== `a-${i}`) throw new Error(`kept bytes of row ${i} now read ${String(kept[i * 2])}`);
		}
		expect(String(kept[1])).toBe('esc\\"aped\n'); // the cell with JSON escapes takes the string path
		expect(String(kept[3000])).toBe('b-0');
	});

	test('a wide row, then narrow ones, then concurrent queries', async () => {
		const wide = 'x'.repeat(20_000);
		const db = mapperClient((b) =>
			result(idName, b.query === 'wide' ? [['1', wide], ['2', wide + 'y']] : [[b.query!, 'n' + b.query]])
		);
		expect((await db.query('wide', [], { mode: 'object' })).rows).toEqual([{ id: 1, name: wide }, {
			id: 2,
			name: wide + 'y',
		}]);
		expect((await db.query('5', [], { mode: 'object' })).rows).toEqual([{ id: 5, name: 'n5' }]);
		const all = await Promise.all([1, 2, 3, 4].map((n) => db.query(String(n), [], { mode: 'object' })));
		expect(all.map((r) => r.rows)).toEqual([1, 2, 3, 4].map((n) => [{ id: n, name: 'n' + n }]));
	});

	test('static shape: decoded by the shape on every call', async () => {
		const db = mapperClient(() => result(idName, [['7', 'x']]));
		const shape = { id: 'int8', name: 'text' } as const;
		for (let i = 0; i < 3; i++) {
			const r = await db.query('q', [], { shape });
			expect(r.rows).toEqual([{ id: 7n, name: 'x' }]);
			expect(r.columns).toEqual(['id', 'name']);
		}
	});

	test("a shape's 'unknown' columns take each response's type", async () => {
		let oid = 23;
		const db = mapperClient(() => result([{ name: 'v', dataTypeID: oid }], [['1']]));
		const shape = { v: 'unknown' } as const;
		expect((await db.query('q', [], { shape })).rows).toEqual([{ v: 1 }]);
		oid = 25;
		expect((await db.query('q', [], { shape })).rows).toEqual([{ v: '1' }]);
	});

	test('batch transaction results decode per query', async () => {
		const db = mapperClient(() => ({ results: [result(idName, [['1', 'a']]), result(other, [['2', 'b']])] }));
		const [a, b] = await db.transaction([{ sql: 'q1', mode: 'object' }, {
			sql: 'q2',
			shape: { n: 'int4', label: 'text' },
		}]);
		expect(a!.rows as unknown[]).toEqual([{ id: 1, name: 'a' }]);
		expect(b!.rows as unknown[]).toEqual([{ n: 2, label: 'b' }]);
	});
});
