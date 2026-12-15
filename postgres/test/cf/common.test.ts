// @drizzle-team/postgres/cf in real workerd: the shared driver tests (test/common) over cloudflare:sockets to the local
// cluster (`bun run test:setup`), and the entry's own: STARTTLS through startTls, channel binding it can't honour, the
// options cloudflare:sockets refuses, the cancel request, and the decode settings. Run with `bun run test:cf`.
import { describe, expect, test } from 'vitest';
import * as cfEntry from '../../src/cf.ts';
import { cfTransport, connect, createPool } from '../../src/cf.ts';
import { connect as coreConnect } from '../../src/core.ts';
import { runCommonTests } from '../common/index.ts';
import { DECODE_CASES, DECODE_SQL } from '../helpers/decode-options-cases.ts';
import { vitestRunner } from '../helpers/vitest-runner.ts';

const CFG = { host: '127.0.0.1', port: 54329, user: 'postgres', password: 'postgres', database: 'testdb' };

runCommonTests({
	connect: (o = {}) => connect({ ...CFG, ...o } as never),
	pool: (o = {}) => createPool({ ...CFG, ...o } as never),
	config: CFG,
	url: 'postgres://postgres:postgres@127.0.0.1:54329/testdb',
	entry: cfEntry as unknown as Record<string, unknown>,
	decode: 'jit',
	timeout: 10000,
	// workerd's clock only moves on I/O (a Spectre mitigation)
	lacks: ['coarse-clock'],
}, {
	runner: vitestRunner,
	skipTests: [
		// no node TCP connection in workerd to compare against: the decode settings run as the cases node gives
		// (test/helpers/decode-options-cases.ts, checked against node in test/integration/node.test.ts, 'node: the decode settings parity compares against')
		'parity',
		// workerd trusts no self-signed certificate (its TLS takes no CA): the local cluster's fails the handshake
		'out-of-scope > runtime parity — Bun (primary) > SSL connect, select, and end() RESOLVES (no end-over-SSL hang)',
		// workerd has no server sockets (net.createServer): no fake peer with a round trip of its own
		"query/pipelining > depth: 'auto' follows the round trip",
		// workerd's clock only moves on I/O (a Spectre mitigation): a stream's first row and last can land on the same tick
		'streaming > streaming :: large results — bounded & non-blocking > first row is observed well before the stream completes (incremental delivery)',
		// workerd reads the socket in smaller chunks than node: more contiguous runs than node's bound of 10, still
		// independent of the row count
		"wire > span coalescing: entry count is independent of row count ('nothing per message, nothing per row')",
	],
	addTests: () => {
		describe('cf: the entry', () => {
			test(
				'sslmode=require does the Postgres STARTTLS dance (reaches TLS; self-signed cert then fails verification)',
				async () => {
					// The local cluster has ssl=on with a SELF-SIGNED cert. Pre-fix (implicit TLS) this died before
					// any TLS with a protocol error; post-fix the SSLRequest exchange succeeds and the failure moves
					// to the TLS handshake itself (workerd trusts no self-signed cert) — proving STARTTLS negotiated.
					let err: Error | null = null;
					try {
						await connect({ ...CFG, ssl: 'require', connectTimeout: 8000 });
					} catch (e) {
						err = e as Error;
					}
					expect(err).not.toBeNull();
					expect(err!.message).toMatch(/TLS handshake failed/);
					expect(err!.message).not.toMatch(/startup|SSLRequest reply/i);
				},
				15000,
			);

			test('`channel_binding=require` is refused up front, naming the workerd limit', async () => {
				// cloudflare:sockets owns the TLS session and its Socket exposes no certificate API, so SCRAM's
				// tls-server-end-point cannot be computed here by anyone. This entry dials ANY Postgres, so a caller
				// who asked for binding is told it is impossible rather than silently downgraded to an unbound session.
				// (@drizzle-team/postgres/neon-ws relaxes instead — one provider, whose own drivers ignore the parameter.)
				let err: Error | null = null;
				try {
					await connect('postgres://postgres:postgres@127.0.0.1:54329/testdb?channel_binding=require');
				} catch (e) {
					err = e as Error;
				}
				expect(err).not.toBeNull();
				expect(err!.message).toMatch(/channel_binding=require cannot be honoured/);
				expect(err!.message).toMatch(/cloudflare:sockets/); // says WHY, not just "unsupported"
				expect(err!.message).toContain('`channel_binding=prefer`'); // …and what to do instead,
				expect(err!.message).toContain('`@drizzle-team/postgres/node`'); // …or where to go for a bound connection
				expect((err as unknown as { fatal?: boolean }).fatal).toBe(true); // a pool must not retry this
			});

			test('createPool refuses it synchronously too — no lazy 30s breaker timeout', () => {
				expect(() => createPool('postgres://postgres:postgres@127.0.0.1:54329/testdb?channel_binding=require'))
					.toThrow(/channel_binding=require cannot be honoured/);
			});

			test('channel_binding=prefer and disable still connect normally', async () => {
				for (const mode of ['prefer', 'disable']) {
					const db = await connect(`postgres://postgres:postgres@127.0.0.1:54329/testdb?channel_binding=${mode}`);
					try {
						expect((await db.query('select 1 as ok', [], { mode: 'object' })).rows[0]).toEqual({ ok: 1 });
					} finally {
						await db.end();
					}
				}
			});

			// The package root resolves to THIS entry under the `workerd` export condition, so it must expose
			// everything the root does — with its own connect/createPool (cloudflare:sockets), not the core's.
			test('exposes the whole core API, with its own connect/createPool', async () => {
				const cf = await import('../../src/cf.ts');
				const core = await import('../../src/core.ts');
				const missing = Object.keys(core).filter((k) => !(k in cf));
				expect(missing).toEqual([]);
				expect(cf.connect).not.toBe(core.connect);
				expect(cf.createPool).not.toBe(core.createPool);
				expect(cf.Shape).toBe(core.Shape);
			});

			// Without a cancel request, the server keeps running pg_sleep(5), so the next query waits about 5 s for it.
			test('a timeout cancels the query on the server, and the same backend serves the next query', async () => {
				const pool = createPool({ ...CFG, max: 1 });
				const db = await pool.acquire();
				try {
					const pid = db.backendKey!.pid;
					const t0 = Date.now();
					const err = await db.query('select pg_sleep(5)', [], { timeout: 200 }).then(() => null, (e: Error) => e);
					expect((err as { code?: string } | null)?.code).toBe('QUERY_TIMEOUT');
					const r = await db.query('select pg_backend_pid() as pid', [], { mode: 'object' });
					expect(Date.now() - t0).toBeLessThan(3000);
					expect((r.rows[0] as { pid: number }).pid).toBe(pid);
				} finally {
					await pool.end();
				}
			});

			test('a single connection rejects timeout and signal', async () => {
				const db = await connect(CFG);
				try {
					const err = await db.query('select 1', [], { timeout: 200 } as never).then(() => null, (e: Error) => e);
					expect((err as { code?: string } | null)?.code).toBe('CANCEL_NEEDS_POOL');
				} finally {
					await db.end();
				}
			});

			// The entry's types leave out a unix socket and `ssl` options, but a url can carry `?host=/path`, and the core entry
			// takes the transport with a full ConnectConfig: the transport refuses them.
			test('a unix socket and `ssl` options throw at the transport', async () => {
				await expect(coreConnect({ ...CFG, ssl: { rejectUnauthorized: false }, transport: cfTransport })).rejects
					.toThrow(
						"`ssl` options can't apply: cloudflare:sockets takes no TLS options",
					);
				// cloudflare:sockets wouldn't throw here: openSocket passes no path, so without the check this connects over TCP
				// to localhost:<port>, a server other than the one the url names
				await expect(connect(`postgres://postgres:postgres@127.0.0.1:54329/testdb?host=/tmp`)).rejects.toThrow(
					'`path`: cloudflare:sockets has no unix-domain sockets',
				);
			});

			// Every decode setting through the cf entry: the rows node gives (test/helpers/decode-options-cases.ts)
			for (const [label, settings, row] of DECODE_CASES) {
				test(`decode setting ${label}: connect and createPool`, async () => {
					const db = await connect({ ...CFG, ...settings } as Parameters<typeof connect>[0] & object);
					try {
						expect((await db.query(DECODE_SQL, [], { mode: 'object' })).rows[0]).toEqual(row);
					} finally {
						await db.end();
					}
					const pool = createPool({ ...CFG, ...settings } as Parameters<typeof createPool>[0] & object);
					try {
						expect((await pool.query(DECODE_SQL, [], { mode: 'object' })).rows[0]).toEqual(row);
					} finally {
						await pool.end();
					}
				});
			}
		});
	},
});
