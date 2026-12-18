// @drizzle-team/postgres/cf against scripted servers (test/common/unit/wire.ts), through its own transport: cfTransport
// dials `cloudflare:sockets`, here a stand-in that opens a TCP socket and hands it out as Web streams with `opened` and
// `closed`, the shape workerd's socket has. workerd itself can't host the scripted servers (no net.createServer), and
// the tests drive them in-process.
//
// Importing the entry registers its transport as the default one (replication dials through it): the node transport is
// put back after this file, as the files after it in the same process expect it.
import { afterAll, mock } from 'bun:test';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { registerDefaultTransport } from '../../src/connection.ts';
import { nodeCancel, nodeTransport } from '../../src/transport-node.ts';
import { runWireUnitTests } from '../common/unit/wire.ts';
import { bunRunner } from '../helpers/bun-runner.ts';

let dials = 0;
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
		const { readable, writable } = Duplex.toWeb(tcp);
		return {
			readable,
			writable,
			opened,
			closed,
			close: async () => void tcp.destroy(),
			startTls: () => {
				throw new Error('no TLS in this stand-in');
			},
		};
	},
}));
const cf = await import('../../src/cf.ts');
afterAll(() => registerDefaultTransport(nodeTransport, nodeCancel));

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
		});
	},
});
