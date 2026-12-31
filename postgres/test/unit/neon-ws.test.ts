// @drizzle-team/postgres/neon-ws against scripted servers (test/common/unit/wire.ts): its WebSocket transport through a
// bridge that does what Neon's proxy does with the bytes, a WebSocket in front of a TCP Postgres. The bridge reads the
// server's port from the url `wsProxy` builds; a CancelRequest goes to that port over TCP, as neon-ws sends it to the
// proxy's Postgres port.
import type { Server, ServerWebSocket } from 'bun';
import net from 'node:net';
import { connect, createPool } from '../../src/neon-ws.ts';
import { runWireUnitTests } from '../common/unit/wire.ts';
import { bunRunner } from '../helpers/bun-runner.ts';

interface Tunnel {
	port: number;
	tcp?: net.Socket;
	/** what the client sent before the TCP connection opened */
	pending: Buffer[];
}

let bridge: Server<Tunnel> | undefined;
/** The bridge's open WebSockets, which the teardown closes itself */
const open = new Set<ServerWebSocket<Tunnel>>();

/** A WebSocket server that pipes each WebSocket to a TCP connection to 127.0.0.1:<?port>, closing one with the other */
function startBridge(): Server<Tunnel> {
	return Bun.serve<Tunnel>({
		port: 0,
		hostname: '127.0.0.1',
		fetch(req, server) {
			const port = Number(new URL(req.url).searchParams.get('port'));
			return server.upgrade(req, { data: { port, pending: [] } })
				? undefined
				: new Response('no upgrade', { status: 400 });
		},
		websocket: {
			open(ws: ServerWebSocket<Tunnel>) {
				open.add(ws);
				const tcp = net.connect(ws.data.port, '127.0.0.1');
				ws.data.tcp = tcp;
				tcp.on('connect', () => {
					for (const b of ws.data.pending.splice(0)) tcp.write(b);
				});
				tcp.on('data', (d: Buffer) => ws.sendBinary(d)); // no setEncoding: always a Buffer
				tcp.on('error', () => {});
				// on Bun 1.3 a socket the server hangs up on at once ends without a 'close'
				for (const e of ['end', 'close']) tcp.on(e, () => ws.close());
			},
			message(ws: ServerWebSocket<Tunnel>, msg) {
				const b = typeof msg === 'string' ? Buffer.from(msg) : Buffer.from(msg);
				const tcp = ws.data.tcp!;
				if (tcp.connecting) ws.data.pending.push(b);
				else tcp.write(b);
			},
			close(ws: ServerWebSocket<Tunnel>) {
				open.delete(ws);
				ws.data.tcp?.destroy();
			},
		},
	});
}

runWireUnitTests({
	config: (port, o = {}) =>
		({
			host: '127.0.0.1',
			port,
			secure: false,
			wsProxy: (_host: string, p: number) => `127.0.0.1:${bridge!.port}/v2?port=${p}`,
			...o,
		}) as never,
	connect: (c) => connect(c as never),
	createPool: (c) => createPool(c as never),
	async setup() {
		bridge = startBridge();
	},
	async teardown() {
		for (const ws of open) ws.terminate();
		// not awaited: Bun 1.3 never drops closed WebSockets from `pendingWebSockets`, so the promise never settles once
		// the bridge has served a few; `stop(true)` still closes the listener at once
		void bridge?.stop(true);
	},
}, {
	runner: bunRunner,
	skipTests: [
		// the entry has no replication(): a replication connection needs a transport of its own
		'handshake > replication connection',
		// the WebSocket carries TLS: there is no SSLRequest to fail
		'handshake > a TLS upgrade that fails closes the socket',
	],
});
