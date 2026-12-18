// The Neon suites run against the local proxy from compose/neon.yml (Neon's own proxy over a local Postgres, reached
// as host db.localtest.me): `bash compose/dockers.sh up neon`. NEON_HTTP_URL / NEON_WS_URL point them at Neon's cloud
// instead (or at the local proxy by hand: postgres://postgres:postgres@db.localtest.me:54328/main).
// The local proxy serves plain HTTP and WebSocket on port 4444 (NEON_LOCAL_PROXY_PORT when shifted), so the client
// needs its endpoint spelled out. The url's own port is the WebSocket proxy's Postgres port, as on Neon: neon-ws sends
// a CancelRequest there, and only the proxy knows the server session behind its cancel key.
import { connect } from '../../src/index.ts';
import { TEST_DATABASE } from './db.ts';

const LOCAL_NEON_HOST = /@db\.localtest\.me[:/]/;
const localEndpoint = `http://db.localtest.me:${process.env.NEON_LOCAL_PROXY_PORT ?? '4444'}/sql`;

/** The neon-http config for a NEON_HTTP_URL, plus the local proxy's endpoint when it names that host. */
export const neonHttpConfig = <T extends object>(
	url: string,
	extra?: T,
): T & { url: string; fetchEndpoint?: string } => ({
	...(extra as T),
	url,
	...(LOCAL_NEON_HOST.test(url) ? { fetchEndpoint: localEndpoint } : {}),
});

/** The neon-ws config for a NEON_WS_URL, plus the local proxy's plain WebSocket address when it names that host. */
export const neonWsConfig = <T extends object>(
	url: string,
	extra?: T,
): T & { url: string; secure?: boolean; wsProxy?: () => string } => ({
	...(extra as T),
	url,
	...(LOCAL_NEON_HOST.test(url)
		? { secure: false, wsProxy: () => `db.localtest.me:${process.env.NEON_LOCAL_PROXY_PORT ?? '4444'}/v2` }
		: {}),
});

/** This worker's database behind the local proxy: test/helpers/worker-db.ts's name, on the proxy's Postgres */
export const LOCAL_NEON_URL = `postgres://postgres:postgres@db.localtest.me:${
	process.env.DRIZZLE_PORT_NEON_PROXY_TCP ?? '54328'
}/${TEST_DATABASE}`;

/** LOCAL_NEON_URL's database straight on the local proxy's Postgres, without the proxy */
export const LOCAL_NEON_DIRECT = {
	host: '127.0.0.1',
	port: Number(process.env.DRIZZLE_PORT_NEON_POSTGRES ?? '54327'),
	user: 'postgres',
	password: 'postgres',
	database: TEST_DATABASE,
};

/** Makes LOCAL_NEON_URL's database from scratch, straight on the local proxy's Postgres */
export async function prepareLocalNeon(): Promise<void> {
	const admin = await connect({ ...LOCAL_NEON_DIRECT, database: 'main' });
	try {
		await admin.query(`drop database if exists "${TEST_DATABASE}" with (force)`);
		await admin.query(`create database "${TEST_DATABASE}"`);
	} finally {
		await admin.end();
	}
}
