// A TCP proxy in front of a Postgres server that drops a client's connection, both ways, as soon as the client sends a
// statement whose text matches `pattern`. The statement never reaches the server, and the client sees its connection
// lost while it was ready: how a ROLLBACK fails on a live connection. The connection must not use TLS.
import net from 'node:net';

export interface DropProxy {
	/** `url` with its host and port replaced by the proxy's */
	url: string;
	/** How many connections were dropped */
	readonly dropped: number;
	close(): Promise<void>;
}

export function dropProxy(url: string, pattern: RegExp): Promise<DropProxy> {
	const target = new URL(url);
	const sockets = new Set<net.Socket>();
	let dropped = 0;
	const srv = net.createServer((client) => {
		const server = net.connect({ host: target.hostname, port: Number(target.port || 5432) });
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
			const proxied = new URL(url);
			proxied.hostname = '127.0.0.1';
			proxied.port = String((srv.address() as net.AddressInfo).port);
			resolve({
				url: proxied.toString(),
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
