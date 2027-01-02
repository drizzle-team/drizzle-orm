// @drizzle-team/postgres/cf against scripted servers (test/common/unit/wire.ts), through its own transport: cfTransport
// dials `cloudflare:sockets`, here a stand-in that opens a TCP socket and hands it out as Web streams with `opened` and
// `closed`, the shape workerd's socket has. workerd itself can't host the scripted servers (no net.createServer), and
// the tests drive them in-process.
//
// Importing the entry registers its transport as the default one (replication dials through it): the node transport is
// put back after this file, as the files after it in the same process expect it.
import { mock } from 'bun:test';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { runWireUnitTests } from '../common/unit/wire.ts';
import { bunRunner } from '../helpers/bun-runner.ts';

let dials = 0;
// Whether each socket dialed was closed. As in workerd, a socket stays open until close(), and an aborted writer keeps
// it open even through close().
const sockets: { closed: boolean }[] = [];
mock.module('cloudflare:sockets', () => ({
	connect({ hostname, port }: { hostname: string; port: number }) {
		dials++;
		const tcp = net.connect(port, hostname);
		const opened = new Promise<void>((resolve, reject) => {
			tcp.once('connect', resolve);
			tcp.once('error', reject);
		});
		const closed = new Promise<void>((resolve) => tcp.once('close', () => resolve()));
		opened.catch(() => {});
		const state = { closed: false };
		sockets.push(state);
		let aborted = false;
		const { readable } = Duplex.toWeb(tcp);
		const writable = new WritableStream<Uint8Array>({
			write: (chunk) => new Promise<void>((resolve, reject) => tcp.write(chunk, (e) => (e ? reject(e) : resolve()))),
			close: () => new Promise<void>((resolve) => tcp.end(resolve)),
			abort: () => {
				aborted = true;
			},
		});
		return {
			readable,
			writable,
			opened,
			closed,
			close: async () => {
				if (aborted) return;
				state.closed = true;
				tcp.destroy();
			},
			startTls: () => {
				throw new Error('no TLS in this stand-in');
			},
		};
	},
}));
const cf = await import('../../src/cf.ts');

runWireUnitTests({
	config: (port, o = {}) => ({ host: '127.0.0.1', port, ssl: false, ...o }),
	connect: (c) => cf.connect(c as never),
	createPool: (c) => cf.createPool(c as never),
	replication: (c) => cf.replication(c as never),
}, {
	runner: bunRunner,
	addTests: ({ at, describe, expect, test, withMock }) => {
		describe('cf: the transport', () => {
			test('connections and their CancelRequests dial through cloudflare:sockets', async () => {
				await withMock(async (m) => {
					const before = dials;
					const pool = cf.createPool(at(m, { max: 1 }) as never);
					try {
						m.setMode('hang');
						await pool.query('select 1', [], { timeout: 50 }).catch(() => {});
						await new Promise((r) => setTimeout(r, 100));
						expect(m.cancelRequests).toBe(1);
						expect(dials - before).toBe(2); // the session, then the cancel
					} finally {
						await pool.end();
					}
				});
			});

			// https://github.com/drizzle-team/drizzle-orm/issues/6729
			test('pool.end() closes the sockets, and so does the server closing one', async () => {
				await withMock(async (m) => {
					const before = sockets.length;
					const pool = cf.createPool(at(m, { max: 2 }) as never);
					await Promise.all([pool.query('select 1'), pool.query('select 1')]);
					await pool.end();
					await new Promise((r) => setTimeout(r, 20));
					expect(sockets.slice(before).map((s) => s.closed)).toEqual([true, true]);

					const conn = await cf.connect(at(m) as never);
					m.setMode('drop-mid-query');
					await conn.query('select 1').catch(() => {});
					await new Promise((r) => setTimeout(r, 20));
					expect(sockets.at(-1)!.closed).toBe(true);
					await conn.end();
				});
			});

			test('a connect that fails before a clean end closes its socket', async () => {
				const silent = net.createServer(() => {}); // takes the connection, never answers the startup
				await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
				try {
					const before = sockets.length;
					const port = (silent.address() as net.AddressInfo).port;
					const e = await cf.connect({ host: '127.0.0.1', port, ssl: false, connectTimeout: 100 } as never).catch((
						e: unknown,
					) => e);
					expect(e).toBeInstanceOf(Error);
					await new Promise((r) => setTimeout(r, 20));
					expect(sockets.slice(before).map((s) => s.closed)).toEqual([true]);
				} finally {
					silent.close();
				}
			});
		});
	},
});
