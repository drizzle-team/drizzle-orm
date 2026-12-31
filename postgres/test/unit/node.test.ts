// @drizzle-team/postgres/node against scripted servers (test/common/unit/wire.ts) over TCP, and the node transport's own
// seams: where its CancelRequest dials, a custom Transport or `socket` factory, nodeCancel and the Web-stream
// sendCancelRequest, an in-process duplex, channel binding the transport can't honour, and transport errors no retry
// can fix.
import net from 'node:net';
import os from 'node:os';
import { Duplex } from 'node:stream';
import { connect, createPool, replication, type Transport } from '../../src/index.ts';
import { nodeCancel, nodeTransport } from '../../src/transport-node.ts';
import { negotiateSslRequest, sendCancelRequest } from '../../src/webstream.ts';
import { runWireUnitTests } from '../common/unit/wire.ts';
import { bunRunner } from '../helpers/bun-runner.ts';

const hasIpv6Loopback = Object.values(os.networkInterfaces()).flat().some((i) => i?.address === '::1');

runWireUnitTests({
	config: (port, o = {}) => ({ host: '127.0.0.1', port, ssl: false, ...o }),
	connect,
	createPool,
	replication: (c) => replication(c as never),
}, {
	runner: bunRunner,
	addTests: ({ at, describe, expect, rawServer, test, tick, withMock }) => {
		describe('node: the cancel connection', () => {
			// The host name does not resolve, so the cancel reaches the mock only through the IP address of the session
			test('dials the IP address of the session, not the host name', async () => {
				await withMock(async (m) => {
					const transport: Transport = {
						connect: (target, signal) => nodeTransport.connect({ ...target, host: '127.0.0.1' }, signal),
						cancel: nodeCancel,
					};
					const pool = createPool(at(m, { max: 1, host: 'db.invalid', transport }));
					try {
						m.setMode('hang');
						const err = await pool.query('select 1', [], { timeout: 50 }).then(() => null, (e) => e);
						expect((err as { code?: string }).code).toBe('QUERY_TIMEOUT');
						await tick(100);
						expect(m.cancelRequests).toBe(1);
					} finally {
						await pool.end();
					}
				});
			});

			// The proxy listens on ::1 and the mock on 127.0.0.1 only, so a cancel that dials the peer of the socket finds
			// no server
			test.skipIf(!hasIpv6Loopback)('dials the host when a socket factory opened the session', async () => {
				await withMock(async (m) => {
					const proxy = net.createServer((client) => {
						const server = net.connect(m.port, '127.0.0.1');
						client.on('error', () => server.destroy());
						server.on('error', () => client.destroy());
						client.pipe(server).pipe(client);
					});
					await new Promise<void>((resolve) => proxy.listen(0, '::1', resolve));
					const proxyPort = (proxy.address() as net.AddressInfo).port;
					const pool = createPool(at(m, { max: 1, socket: () => net.connect(proxyPort, '::1') }));
					try {
						m.setMode('hang');
						const err = await pool.query('select 1', [], { timeout: 50 }).then(() => null, (e) => e);
						expect((err as { code?: string }).code).toBe('QUERY_TIMEOUT');
						await tick(100);
						expect(m.cancelRequests).toBe(1);
					} finally {
						await pool.end();
						proxy.close();
					}
				});
			});

			test('a query that has ended gets no CancelRequest, and the connection stays in use', async () => {
				await withMock(async (m) => {
					let openCancel!: () => void;
					const isCancelHeld = new Promise<void>((resolve) => {
						openCancel = resolve;
					});
					// The real cancel waits until the query has ended. A real network cannot be timed that precisely.
					const transport: Transport = {
						connect: nodeTransport.connect,
						cancel: async (target, key, isQueryRunning) => {
							await isCancelHeld;
							await nodeCancel(target, key, isQueryRunning);
						},
					};
					// Behind a pooler, a cancel that was sent retires the connection. Reuse shows that nothing was sent.
					const pool = createPool(at(m, { max: 1, pooler: true, transport }));
					const c = await pool.acquire();
					try {
						m.setMode('hang');
						const timedOut = c.query('select 1', [], { timeout: 50 });
						await tick(80);
						m.setMode('normal');
						m.finishHung();
						// it ended before the cancel went out, so it settles as it ended
						expect((await timedOut).rows).toEqual([[1]] as never);
						openCancel();
						await tick(50);
						expect(m.cancelRequests).toBe(0);
						expect(c.cancelSettled).toBeUndefined();
						expect((await c.query('select 1')).rows).toEqual([[1]] as never);
					} finally {
						pool.release(c);
						await pool.end();
					}
				});
			});

			test('nodeCancel writes a CancelRequest only while the query runs', async () => {
				await withMock(async (m) => {
					const target = { ...at(m), host: '127.0.0.1', port: m.port, ssl: false as const, connectTimeout: 1000 };
					await nodeCancel(target, { pid: 1, secret: 1 }, () => false);
					await nodeCancel(target, { pid: 1, secret: 1 }, () => true);
					await tick();
					expect(m.cancelRequests).toBe(1);
					expect(m.connectAttempts).toBe(2);
				});
			});

			test('sendCancelRequest writes a CancelRequest only while the query runs', async () => {
				await withMock(async (m) => {
					const send = async (isQueryRunning: () => boolean) => {
						const socket = net.connect(m.port, '127.0.0.1');
						await new Promise((resolve) => socket.once('connect', resolve));
						const { readable, writable } = Duplex.toWeb(socket);
						try {
							await sendCancelRequest(readable, writable, { pid: 1, secret: 1 }, isQueryRunning);
						} finally {
							socket.destroy();
						}
					};
					await send(() => false);
					await send(() => true);
					await tick();
					expect(m.cancelRequests).toBe(1);
					expect(m.connectAttempts).toBe(2);
				});
			});
		});

		describe('node: the socket option', () => {
			test('runs over an in-process duplex (no TCP)', async () => {
				await withMock(async (m) => {
					const c = await connect({
						host: 'in-process',
						port: 0,
						user: 'u',
						database: 'd',
						socket: () => m.inProcessConnect(),
					});
					const r = await c.query('select 7');
					expect((r.rows[0] as unknown[])[0]).toBe(7);
					const r2 = await c.query('select $1::int', [42], { mode: 'object' });
					expect((r2.rows[0] as Record<string, unknown>).n).toBe(7); // mock echoes canned result
					await c.end();
				}, { onQuery: () => ({ fields: [{ name: 'n', oid: 23 }], rows: [['7']], command: 'SELECT' }) });
			});

			test('channel_binding=require over SASL on a socket that exposes no certificate: rejects before answering', async () => {
				const plus = Buffer.from('SCRAM-SHA-256\0SCRAM-SHA-256-PLUS\0\0');
				const req = Buffer.alloc(9);
				req.write('R');
				req.writeInt32BE(8 + plus.length, 1);
				req.writeInt32BE(10, 5);
				const port = await rawServer((s) => s.once('data', () => s.write(Buffer.concat([req, plus]))));
				const socket = () => net.connect(port, '127.0.0.1'); // plain TCP from a factory: no TLS refusal up front
				await expect(
					connect({
						host: '127.0.0.1',
						port,
						user: 'u',
						password: 'p',
						database: 'd',
						socket,
						channelBinding: 'require',
					}),
				).rejects.toThrow(/does not expose the server certificate/);
			});
		});

		// channel_binding=require over plain TCP: the binding hashes a TLS certificate, and there is no TLS. (require with
		// a CUSTOM socket is not decided here: that transport owns its TLS and may expose the certificate, so
		// scramForChannel settles it at auth time.) The other entries refuse or relax it before the pool exists.
		describe('node: a config error fails the pool fast instead of masquerading as an outage', () => {
			const badCb = {
				host: '127.0.0.1',
				port: 1,
				user: 'u',
				password: 'p',
				database: 'db',
				ssl: false as const,
				channelBinding: 'require' as const,
				reconnect: { baseMs: 20, acquireTimeoutMs: 5000 },
			};

			test('rejects in milliseconds with the config error, not "waiting for the database to recover"', async () => {
				const pool = createPool(badCb);
				const t0 = Date.now();
				const err = await pool.query('select 1').catch((e) => e) as Error;
				expect(Date.now() - t0).toBeLessThan(1000); // was the full 30s acquireTimeout
				expect(err.message).toMatch(/channel_binding=require needs TLS/);
				expect(err.message).not.toMatch(/waiting for the database to recover/);
				await pool.end();
			});

			test('latches BROKEN — no probe loop re-running a constructor that cannot succeed', async () => {
				const pool = createPool(badCb);
				await pool.query('select 1').catch(() => {});
				await tick(150); // several backoff rounds would have elapsed
				expect(pool.isDown).toBe(false); // never entered recovery
				const again = await pool.query('select 1').catch((e) => e) as Error;
				expect(again.message).toMatch(/channel_binding=require/); // same real message, still immediate
				expect(pool.lastError?.message).toMatch(/channel_binding=require/);
				await pool.end();
			});
		});

		// A transport error that no retry can fix rejects the pool at once, as a bad password does, instead of tripping
		// the recovery breaker and holding every caller for the full acquireTimeout
		describe('node: transport errors no retry can fix', () => {
			test("a server that answers 'N' to SSLRequest fails the pool fast", async () => {
				const pool = createPool({
					host: 'db.example',
					ssl: 'require',
					socket: async () => {
						const readable = new ReadableStream<Uint8Array>({
							start(c) {
								c.enqueue(new Uint8Array([0x4e]));
								c.close();
							},
						});
						await negotiateSslRequest(readable, new WritableStream<Uint8Array>());
						throw new Error('unreachable');
					},
				} as never);
				const started = Date.now();
				await expect(Promise.resolve(pool.query('select 1'))).rejects.toThrow(/server refused TLS \('N'/);
				expect(Date.now() - started).toBeLessThan(2000);
				await pool.end();
			}, 40000);

			test('the root entry on workerd fails the pool fast', async () => {
				const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
				Object.defineProperty(globalThis, 'navigator', {
					value: { userAgent: 'Cloudflare-Workers' },
					configurable: true,
				});
				try {
					// the check runs when the transport dials, not when the module loads
					const pool = createPool({ host: 'db.example' });
					const started = Date.now();
					await expect(Promise.resolve(pool.query('select 1'))).rejects.toThrow(/cannot run on Cloudflare Workers/);
					expect(Date.now() - started).toBeLessThan(2000);
					await pool.end();
				} finally {
					if (desc) Object.defineProperty(globalThis, 'navigator', desc);
					else delete (globalThis as Record<string, unknown>).navigator;
				}
			}, 40000);
		});
	},
});
