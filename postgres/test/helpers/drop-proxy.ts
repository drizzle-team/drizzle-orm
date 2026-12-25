// A TCP proxy in front of the local cluster that drops a client's connection, both ways, as soon as the client sends a
// statement whose text matches `pattern`. The statement never reaches the server, and the client sees its connection
// lost while it was ready: how a ROLLBACK fails on a live connection.
import net from 'node:net';
import { LOCAL_CONFIG } from './db.ts';

export interface DropProxy {
	port: number;
	/** How many connections were dropped */
	readonly dropped: number;
	close(): Promise<void>;
}

export function dropProxy(pattern: RegExp): Promise<DropProxy> {
	const sockets = new Set<net.Socket>();
	let dropped = 0;
	const srv = net.createServer((client) => {
		const server = net.connect({ host: LOCAL_CONFIG.host, port: LOCAL_CONFIG.port });
		sockets.add(client).add(server);
		client.on('error', () => {});
		server.on('error', () => {});
		client.on('data', (chunk: Buffer) => {
			if (pattern.test(chunk.toString('latin1'))) {
				dropped++;
				client.destroy();
				server.destroy();
				return;
			}
			server.write(chunk);
		});
		server.pipe(client);
		client.on('close', () => server.destroy());
		server.on('close', () => client.destroy());
	});
	return new Promise((resolve) => {
		srv.listen(0, '127.0.0.1', () => {
			resolve({
				port: (srv.address() as net.AddressInfo).port,
				get dropped() {
					return dropped;
				},
				close: () => {
					for (const s of sockets) s.destroy();
					return new Promise<void>((r) => srv.close(() => r()));
				},
			});
		});
	});
}
