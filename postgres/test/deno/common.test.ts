// @drizzle-team/postgres/deno under real Deno: the shared driver tests (test/common) over Deno.connect to the local
// cluster (`bun run test:setup`), and the entry's own: the Web-stream bridge under load, a url's host is the one dialled,
// STARTTLS through Deno.startTls, channel binding it can't honour, the cancel request, replication, the `ssl` options
// Deno.startTls refuses, and the decode settings. Run with `bun run test:deno`.
import './globals.ts';
import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@1';
import { createPool as createCorePool } from '../../src/core.ts';
import * as denoEntry from '../../src/deno.ts';
import { connect, createPool, denoTransport, replication, type TransportTarget } from '../../src/deno.ts';
import { runCommonTests } from '../common/index.ts';
import { DECODE_CASES, DECODE_SQL } from '../helpers/decode-options-cases.ts';
import { denoRunner } from './runner.ts';

const HOST = Deno.env.get('PGTEST_HOST') ?? '127.0.0.1';
const PORT = Number(Deno.env.get('PGTEST_PORT') ?? 54329);
const URL_ = `postgres://postgres:postgres@${HOST}:${PORT}/testdb`;
const CFG = { host: HOST, port: PORT, user: 'postgres', password: 'postgres', database: 'testdb' };

runCommonTests({
	connect: (o = {}) => denoEntry.connect({ ...CFG, ...o } as never),
	pool: (o = {}) => denoEntry.createPool({ ...CFG, ...o } as never),
	config: CFG,
	url: URL_,
	entry: denoEntry as unknown as Record<string, unknown>,
	decode: 'jit',
	timeout: 10000,
}, {
	runner: denoRunner,
	skipTests: [
		// no reference connection to compare against here: the decode settings run as the cases node gives
		// (test/helpers/decode-options-cases.ts, checked against node in test/integration/node.test.ts, 'node: the decode settings parity compares against')
		'parity',
		// Deno's rustls refuses the local cluster's self-signed certificate (CA:TRUE as an end entity, CaUsedAsEndEntity)
		'out-of-scope > runtime parity — Bun (primary) > SSL connect, select, and end() RESOLVES (no end-over-SSL hang)',
	],
	addTests: ({ describe, test }) => {
		describe('deno: the entry', () => {
			test('the Web-stream transport decodes a full result set (bridge carries real traffic)', async () => {
				const db = await connect(URL_);
				try {
					const r = await db.query('select id, name, n8, amount, ok, data from t order by id', [], { mode: 'object' });
					assertEquals(r.rows.length, 3);
					const first = r.rows[0] as Record<string, unknown>;
					assertEquals(first.name, 'alice');
					assertEquals(first.n8, 9007199254740993n); // exact past 2^53
					assertEquals(first.amount, '1234.56'); // numeric -> exact string
					assertEquals(first.data, { a: 1 });
					// a large result exercises multi-chunk reassembly + backpressure through the bridge
					const big = await db.query("select g, repeat('x', 900) as pad from generate_series(1, 3000) g");
					assertEquals(big.rows.length, 3000);
				} finally {
					await db.end();
				}
			});

			test('a bad host in the url fails loudly instead of silently hitting localhost', async () => {
				let msg = '';
				try {
					const db = await connect(`postgres://postgres:postgres@${HOST}:1/testdb`);
					await db.end();
				} catch (e) {
					msg = (e as Error).message;
				}
				assertStringIncludes(msg.toLowerCase(), 'refused');
			});

			// TLS. The regression being pinned is that this entry used Deno.connectTls — IMPLICIT TLS — where
			// Postgres speaks plaintext until it answers 'S' to an SSLRequest. That must be caught on the standard
			// fixture, so this test always runs:
			//
			//   - with a CA that ISSUED the server's leaf (DRIZZLE_POSTGRES_DENO_TLS_CA), it asserts the full handshake;
			//   - without one it asserts the failure is a CERTIFICATE rejection, which can only happen if the
			//     SSLRequest exchange already succeeded and Deno.startTls actually ran. The fixture cert from
			//     test/setup-pg.sh is self-signed with CA:TRUE, which Deno's rustls refuses as an end-entity
			//     (CaUsedAsEndEntity) — a rejection at that stage IS the proof. The old implicit-TLS code never
			//     got that far: Postgres read the ClientHello as a startup packet and the handshake died without
			//     any certificate ever being evaluated.
			const TLS_CA = Deno.env.get('DRIZZLE_POSTGRES_DENO_TLS_CA');

			test('sslmode=require in the url performs the SSLRequest dance, then startTls', async () => {
				const ca = TLS_CA ? await Deno.readTextFile(TLS_CA) : undefined;
				const ssl = ca ? { ca, servername: 'localhost' } : { servername: 'localhost' };
				const cfg = { url: `${URL_}?sslmode=require`, ssl };

				if (ca) { // a trusted chain: the session must actually come up encrypted
					const db = await connect(cfg);
					try {
						const r = await db.query('select ssl from pg_stat_ssl where pid = pg_backend_pid()', [], {
							mode: 'object',
						});
						assertEquals((r.rows[0] as { ssl: boolean }).ssl, true);
					} finally {
						await db.end();
					}
					return;
				}

				const err = await connect(cfg).then((db) => db.end().then(() => null), (e: Error) => e);
				if (err === null) throw new Error('untrusted certificate was accepted — TLS is not failing closed');
				assertStringIncludes(err.message.toLowerCase(), 'certificate'); // reached verification => STARTTLS worked
			});

			// Deno.startTls returns a stream, never the peer certificate — Deno.TlsConn exposes only handshake(), and
			// node:tls under Deno hands back {subject, subjectaltname} with no raw DER. So SCRAM's tls-server-end-point
			// cannot be computed on this transport by anyone. This entry dials ANY Postgres, so `require` is refused
			// with that reason rather than quietly downgraded to an unbound session. (@drizzle-team/postgres/neon-ws relaxes it to
			// 'prefer' instead: it points at one provider whose URLs always carry the parameter and whose own drivers
			// ignore it — @neondatabase/serverless always picks plain SCRAM-SHA-256 with the gs2 header `n,,`.)
			test('channel_binding=require is refused up front, naming the Deno limit', async () => {
				const err = await connect(`${URL_}?channel_binding=require`).then(
					(db) => db.end().then(() => null),
					(e: Error) => e,
				);
				if (err === null) throw new Error('channel_binding=require was accepted — it cannot be honoured here');
				assertStringIncludes(err.message, 'channel_binding=require cannot be honoured');
				assertStringIncludes(err.message, 'Deno.TlsConn'); // says WHY, not just "unsupported"
				assertStringIncludes(err.message, '`channel_binding=prefer`'); // …and what to do instead,
				assertStringIncludes(err.message, '`@drizzle-team/postgres/node`'); // …or where to go for a bound connection
				assertEquals((err as unknown as { fatal?: boolean }).fatal, true); // a pool must not retry this
			});

			test('createPool refuses it synchronously — no lazy 30s breaker timeout', () => {
				let threw = '';
				try {
					createPool(`${URL_}?channel_binding=require`);
				} catch (e) {
					threw = (e as Error).message;
				}
				assertStringIncludes(threw, 'channel_binding=require cannot be honoured');
			});

			test('prefer and disable still connect normally', async () => {
				for (const mode of ['prefer', 'disable']) {
					const db = await connect(`${URL_}?channel_binding=${mode}`);
					try {
						assertEquals(((await db.query('select 1 as ok', [], { mode: 'object' })).rows[0] as { ok: number }).ok, 1);
					} finally {
						await db.end();
					}
				}
			});

			// Without a cancel request, the server keeps running pg_sleep(5), so the next query waits about 5 s for it.
			test('a timeout cancels the query on the server, and the same backend serves the next query', async () => {
				const pool = createPool({ url: URL_, max: 1 });
				const db = await pool.acquire();
				try {
					const pid = db.backendKey!.pid;
					const t0 = Date.now();
					const err = await db.query('select pg_sleep(5)', [], { timeout: 200 }).then(() => null, (e: Error) => e);
					assertEquals((err as { code?: string } | null)?.code, 'QUERY_TIMEOUT');
					const r = await db.query('select pg_backend_pid() as pid', [], { mode: 'object' });
					if (Date.now() - t0 >= 3000) {
						throw new Error(`the next query waited ${Date.now() - t0} ms, so the cancel did not stop the sleep`);
					}
					assertEquals((r.rows[0] as { pid: number }).pid, pid);
				} finally {
					await pool.end();
				}
			});

			// The pool's host name does not resolve, so the cancel reaches the server only through the IP address
			// of the session. The Deno entry replaces a `transport` option with its own, so this pool comes from
			// the core entry.
			test('the cancel connection dials the IP address of the session', async () => {
				const transport = {
					connect: (target: TransportTarget, signal: AbortSignal) =>
						denoTransport.connect({ ...target, host: HOST }, signal),
					cancel: denoTransport.cancel,
				};
				const pool = createCorePool({ url: URL_, host: 'db.invalid', max: 1, transport });
				const db = await pool.acquire();
				try {
					const pid = db.backendKey!.pid;
					const t0 = Date.now();
					await db.query('select pg_sleep(5)', [], { timeout: 200 }).catch(() => {});
					const r = await db.query('select pg_backend_pid() as pid', [], { mode: 'object' });
					if (Date.now() - t0 >= 3000) {
						throw new Error(`the next query waited ${Date.now() - t0} ms, so the cancel did not stop the sleep`);
					}
					assertEquals((r.rows[0] as { pid: number }).pid, pid);
				} finally {
					await pool.end();
				}
			});

			test('a single connection rejects timeout and signal', async () => {
				const db = await connect(URL_);
				try {
					const err = await db.query('select 1', [], { timeout: 200 } as never).then(() => null, (e: Error) => e);
					assertEquals((err as { code?: string } | null)?.code, 'CANCEL_NEEDS_POOL');
				} finally {
					await db.end();
				}
			});

			test('replication dials through the Deno transport', async () => {
				const repl = await replication(URL_);
				try {
					assertEquals((await repl.identify()).dbname, 'testdb');
				} finally {
					repl.end();
				}
			});

			test('a pool fails fast when Deno rejects the self-signed certificate', async () => {
				const pool = createPool(`${URL_}?sslmode=verify-full`);
				const t0 = Date.now();
				try {
					const err = await pool.acquire().then(() => null, (e: Error) => e);
					assertStringIncludes(err?.message ?? '', 'invalid peer certificate');
				} finally {
					await pool.end();
				}
				assertEquals(Date.now() - t0 < 3000, true);
			});

			// The entry's types leave out the `ssl` options Deno.startTls can't take, but the core entry takes the transport with
			// a full ConnectConfig: the transport refuses them, and a pool fails at once.
			test("`ssl` options Deno.startTls can't take throw at the transport", async () => {
				const pool = createCorePool({
					url: URL_,
					ssl: { cert: 'x', rejectUnauthorized: false },
					transport: denoTransport,
				});
				const t0 = Date.now();
				try {
					const err = await pool.acquire().then(() => null, (e: Error) => e);
					assertStringIncludes(
						err?.message ?? '',
						"`ssl` `cert` can't apply: Deno.startTls takes only `ca` and `servername`",
					);
				} finally {
					await pool.end();
				}
				assertEquals(Date.now() - t0 < 3000, true);
				const strict = createCorePool({ url: URL_, ssl: { rejectUnauthorized: false }, transport: denoTransport });
				try {
					const err = await strict.acquire().then(() => null, (e: Error) => e);
					assertStringIncludes(err?.message ?? '', "`ssl.rejectUnauthorized: false` can't apply");
				} finally {
					await strict.end();
				}
			});

			// Every decode setting through the deno entry: the rows node gives (test/helpers/decode-options-cases.ts)
			for (const [label, settings, row] of DECODE_CASES) {
				test(`decode setting ${label}: connect and createPool`, async () => {
					const db = await connect({ url: URL_, ...settings } as Parameters<typeof connect>[0] & object);
					try {
						assertEquals((await db.query(DECODE_SQL, [], { mode: 'object' })).rows[0], row);
					} finally {
						await db.end();
					}
					const pool = createPool({ url: URL_, ...settings } as Parameters<typeof createPool>[0] & object);
					try {
						assertEquals((await pool.query(DECODE_SQL, [], { mode: 'object' })).rows[0], row);
					} finally {
						await pool.end();
					}
				});
			}
		});
	},
});
