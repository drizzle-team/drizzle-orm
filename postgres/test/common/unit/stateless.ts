// The stateless entries (http, neon-http, aurora) against an injected fetch, with no service behind it: what must hold
// identically on each, though each carries its own copy of the plumbing. The copies drifting is how these shipped:
//   - http combined `timeout` and `signal` with AbortSignal.any (Node 20.3+, the package says node >= 18), so passing
//     both threw "AbortSignal.any is not a function" instead of running the query;
//   - aurora accepted `timeout` in its options and on every query overload, but never applied it;
//   - http defaulted int8 to 'string' while the wire driver, neon-http and aurora gave BigInt;
//   - an unknown isolation level went into the gateway's body, Neon's header and Aurora's `set transaction` as written.
// A variant answers in its own protocol: the gateway's wire frames, Neon's JSON, the Data API's typed fields.
import type { QueryResult, TxOptions } from '../../../src/core.ts';
import { PgError } from '../../../src/core.ts';
import type { SuiteOptions } from '../context.ts';
import { type Registrar, registrar, type Runner } from '../suite.ts';

/** The part of a stateless client these tests use */
export interface StatelessClient {
	// a lazy query: awaited (or caught), it runs
	query(
		sql: string,
		params?: readonly unknown[] | Record<string, unknown>,
		opts?: Record<string, unknown>,
	): Pick<Promise<QueryResult<unknown>>, 'then' | 'catch'>;
	// sent at once
	execute(
		sql: string,
		params?: readonly unknown[] | Record<string, unknown>,
		opts?: Record<string, unknown>,
	): Promise<QueryResult<unknown>>;
}

/** A result column: its name and type OID */
export interface Column {
	name: string;
	oid: number;
}

export interface StatelessVariant {
	/** The entry, as its messages name it */
	entry: string;
	/** A client over `fetch`, with `o` over the variant's settings */
	client(fetch: typeof globalThis.fetch, o?: Record<string, unknown>): Promise<StatelessClient>;
	/** The service's answer to one statement: `rows` as Postgres's text */
	rows(columns: Column[], rows: (string | null)[][]): Response;
	/** The service's answer to a statement that fails with a Postgres error */
	pgError(code: string, message: string): Response;
	/** Runs `sqls` through the entry's transaction API with `options` */
	transaction(db: StatelessClient, sqls: string[], options: Exclude<TxOptions, string>): Promise<unknown>;
	/** Runs `statements`, lazy queries of `db.query()`, as one batch; an entry without one skips the tests that use it */
	batch?(db: StatelessClient, statements: unknown[]): Promise<unknown>;
}

export interface StatelessSuite extends Registrar<Record<never, never>> {
	variant: StatelessVariant;
	/** A client whose fetch answers every request with `respond` */
	answering(respond: () => Response, o?: Record<string, unknown>): Promise<StatelessClient>;
	/** A client whose fetch never answers until its signal aborts */
	hanging(o?: Record<string, unknown>): Promise<StatelessClient>;
	/** A client whose fetch records each request's url and fails it */
	recording(): Promise<{ db: StatelessClient; sent: string[] }>;
}

export type StatelessSuiteOptions = SuiteOptions<StatelessSuite>;

function statelessSuiteFor(variant: StatelessVariant, runner: Runner, skipTests?: readonly string[]) {
	const reg = registrar<Record<never, never>>(runner, {}, skipTests, 10_000);
	const suite: StatelessSuite & { checkSkips(): void } = {
		...reg,
		variant,
		answering: (respond, o) => variant.client((async () => respond()) as unknown as typeof fetch, o),
		hanging: (o) =>
			variant.client(
				(async (_url: unknown, init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						const sig = init?.signal;
						if (!sig) return; // hangs forever; every client here passes one
						if (sig.aborted) return reject(sig.reason);
						sig.addEventListener('abort', () => reject(sig.reason), { once: true });
					})) as unknown as typeof fetch,
				o,
			),
		async recording() {
			const sent: string[] = [];
			const db = await variant.client(
				(async (url: unknown) => {
					sent.push(String(url));
					throw new Error('no request should be sent');
				}) as unknown as typeof fetch,
			);
			return { db, sent };
		},
	};
	return suite;
}

function tests(suite: StatelessSuite): void {
	suite.describe('query is lazy, execute is not', () => {
		const { expect, test, variant } = suite;
		const counting = async () => {
			const sent = { n: 0 };
			let onSend!: () => void;
			const called = new Promise<void>((r) => (onSend = r));
			const db = await variant.client(
				(async () => {
					sent.n++;
					onSend();
					return variant.rows([{ name: 'a', oid: 23 }], [['1']]);
				}) as unknown as typeof fetch,
			);
			return { db, sent, called };
		};

		test('query() sends nothing until it is awaited, and awaited twice it sends once', async () => {
			const { db, sent } = await counting();
			const q = db.query('select 1 as a');
			await Promise.resolve();
			expect(sent.n).toBe(0);
			const r1 = await q;
			const r2 = await q;
			expect(sent.n).toBe(1);
			expect(r2).toBe(r1);
			expect(r1.rows).toEqual([[1]]);
		});

		test('execute() sends at once', async () => {
			const { db, sent, called } = await counting();
			const p = db.execute('select 1 as a');
			// not awaiting `p`: aurora signs the request (async WebCrypto) before it sends it
			await called;
			expect(sent.n).toBe(1);
			expect((await p).rows).toEqual([[1]]);
		});

		test('options in the params position take the params as `params`', async () => {
			const bodies: string[] = [];
			const db = await variant.client(
				(async (_url: unknown, init?: RequestInit) => {
					bodies.push(String(init?.body));
					return variant.rows([{ name: 'a', oid: 23 }], [['1']]);
				}) as unknown as typeof fetch,
			);
			expect((await db.query('select length($1)::int4 as a', { params: ['p-4242'], mode: 'object' })).rows).toEqual([
				{ a: 1 },
			]);
			expect((await db.execute('select length($1)::int4 as a', { params: ['p-4243'], mode: 'object' })).rows).toEqual([
				{ a: 1 },
			]);
			expect((await db.execute('select 1 as a', { mode: 'object' })).rows).toEqual([{ a: 1 }]);
			expect(bodies.map((b) => [b.includes('"p-4242"'), b.includes('"p-4243"')])).toEqual([
				[true, false],
				[false, true],
				[false, false],
			]);
		});

		test('an object in the params position with options after it, or a `params` that is not an array, rejects before any request', async () => {
			const { db, sent } = await counting();
			const lazy = await db.query('select 1 as a', { mode: 'object' }, {}).then(() => null, (e: Error) => e);
			expect(lazy?.message).toMatch(/params must be an array/);
			await expect(db.execute('select 1 as a', { params: { id: 1 } })).rejects.toThrow('params must be an array');
			expect(sent.n).toBe(0);
		});
	});

	suite.describe('timeouts and signals', () => {
		const { expect, hanging, test } = suite;
		const withoutAbortSignalAny = async <T>(fn: () => Promise<T>): Promise<T> => {
			const saved = (AbortSignal as unknown as { any?: unknown }).any;
			delete (AbortSignal as unknown as { any?: unknown }).any; // as on Node 18
			try {
				return await fn();
			} finally {
				(AbortSignal as unknown as { any?: unknown }).any = saved;
			}
		};

		test('`timeout` is honored', async () => {
			const err = await (await hanging()).query('select 1', [], { timeout: 10 }).catch((e) => e) as Error;
			expect(err.message).toContain('timed out after 10ms');
			expect((err as { code?: string }).code).toBe('QUERY_TIMEOUT');
		});

		test('`timeout` and `signal` together time out without AbortSignal.any (Node 18)', async () => {
			const db = await hanging();
			const err = await withoutAbortSignalAny(() =>
				db.query('select 1', [], { timeout: 10, signal: new AbortController().signal }).catch((e) => e)
			) as Error;
			expect(err.message).toContain('timed out after 10ms');
			expect((err as { code?: string }).code).toBe('QUERY_TIMEOUT'); // tagged: not an external abort
		});

		test("an external abort rejects with the caller's own reason, not the timeout error", async () => {
			const outer = new AbortController();
			const p = (await hanging()).query('select 1', [], { timeout: 10_000, signal: outer.signal }).catch((e) => e);
			outer.abort(new Error('caller changed its mind'));
			expect(((await p) as Error).message).toBe('caller changed its mind');
		});
	});

	suite.describe('transaction control', () => {
		const { expect, recording, test, variant } = suite;

		test('transaction-control SQL is rejected before any request, naming the entry', async () => {
			const { db, sent } = await recording();
			for (const sql of ['begin', 'BEGIN', '  start transaction', 'commit', 'end', 'rollback', 'abort']) {
				const err = await db.query(sql).catch((e: Error) => e) as Error;
				expect(err).toBeInstanceOf(Error);
				expect(err.message).toContain(variant.entry); // its own message, naming its own alternative
			}
			expect(sent).toEqual([]);
		});

		test("a lazy query's timeout, signal or authToken rejects its batch before any request: the batch's settings apply", async () => {
			const { db, sent } = await recording();
			for (const opts of [{ timeout: 1000 }, { signal: new AbortController().signal }, { authToken: 't' }]) {
				const e = await variant.batch!(db, [db.query('select 1'), db.query('select 2', [], opts)]).catch((x) => x);
				expect((e as Error).message).toMatch(/query 1 of batch\(\) sets timeout, signal or authToken/);
			}
			expect(sent).toEqual([]);
		});

		test("a statement whose params aren't an array rejects its batch before any request", async () => {
			const { db, sent } = await recording();
			const e = await variant.batch!(db, [{ sql: 'select $1', params: { id: 1 } }]).catch((x) => x);
			expect((e as Error).message).toMatch(/params must be an array/);
			expect(sent).toEqual([]);
		});

		test('an unknown isolation level rejects before any request, naming it', async () => {
			const { db, sent } = await recording();
			await expect(variant.transaction(db, ['select 1'], { isolation: 'read committed; drop table x' as never }))
				.rejects.toThrow(/the isolation level "read committed; drop table x" is unknown/);
			expect(sent).toEqual([]);
		});
	});

	suite.describe('decode defaults', () => {
		// A transport decides how bytes are moved, never what a value decodes to: the same columns give the values the
		// wire entries give
		const { answering, expect, test, variant } = suite;
		const columns = [
			{ name: 'big', oid: 20 },
			{ name: 'bigs', oid: 1016 },
			{ name: 'num', oid: 1700 },
			{ name: 'ts', oid: 1184 },
			{ name: 'tss', oid: 1185 },
			{ name: 'n', oid: 23 },
			{ name: 'b', oid: 16 },
		];
		const row = [
			'9007199254740993',
			'{1,9007199254740993}',
			'10.50',
			'2024-01-02 03:04:05+00',
			'{"2024-01-02 03:04:05+00"}',
			'7',
			't',
		];
		const first = async (o?: Record<string, unknown>) =>
			((await (await answering(() => variant.rows(columns, [row]), o)).query('select …', [], { mode: 'object' }))
				.rows[0]) as Record<string, unknown>;

		test('int8 -> BigInt (scalar and array), numeric -> string, temporal -> Date', async () => {
			const r = await first();
			expect(r.big).toBe(9007199254740993n);
			expect(r.bigs).toEqual([1n, 9007199254740993n]); // int8[] elements follow the scalar rule
			expect(r.num).toBe('10.50');
			expect(r.ts).toBeInstanceOf(Date);
			expect((r.tss as Date[])[0]).toBeInstanceOf(Date);
			expect(r.n).toBe(7);
			expect(r.b).toBe(true);
		});

		test("temporal: 'string' reaches temporal[] elements, as on the wire", async () => {
			const r = await first({ temporal: 'string' });
			expect(r.ts).toBe('2024-01-02 03:04:05+00');
			expect(r.tss).toEqual(['2024-01-02 03:04:05+00']);
		});
	});

	suite.describe('errors', () => {
		const { answering, expect, test, variant } = suite;

		test("a Postgres error rejects as a PgError, with the server's message and SQLSTATE", async () => {
			const db = await answering(() => variant.pgError('42P01', 'relation "nope" does not exist'));
			const e = await db.query('select * from nope').catch((x: unknown) => x);
			expect(e).toBeInstanceOf(PgError);
			expect((e as Error).message).toBe('relation "nope" does not exist');
			expect((e as PgError).code).toBe('42P01');
		});

		test('a failed response without a JSON body rejects, naming the entry and the status', async () => {
			const db = await answering(() =>
				new Response('<html>bad gateway</html>', { status: 502, statusText: 'Bad Gateway' })
			);
			const e = await db.query('select 1').catch((x: unknown) => x) as Error;
			expect(e).toBeInstanceOf(Error);
			expect(e).not.toBeInstanceOf(PgError);
			expect(e.message).toContain(variant.entry);
			expect(e.message).toMatch(/HTTP 502/);
		});
	});
}

/** Runs the shared stateless tests on `variant`, then its own tests */
export function runStatelessUnitTests(
	variant: StatelessVariant,
	{ runner, skipTests, addTests }: StatelessSuiteOptions,
): void {
	const suite = statelessSuiteFor(variant, runner, skipTests);
	tests(suite);
	// the variant's own tests are never skipped
	addTests?.(statelessSuiteFor(variant, runner));
	suite.checkSkips();
}
