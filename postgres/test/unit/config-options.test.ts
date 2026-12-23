// `connectionString` is read as `url` on every entry that takes a connection string: before, it was dropped without
// a word, and the client dialled localhost:5432 (#6713). The settings an entry decides itself (the socket of neon-ws,
// the user of a PGlite session, Prisma's decode settings) are left out of its config type, so passing one is a type
// error; what the types can't say (both names of one setting set at once) throws. These tests need no
// server: nothing connects.
import { describe, expect, test } from 'bun:test';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Reactivity from 'effect/reactivity/Reactivity';
import * as Redacted from 'effect/Redacted';
import { PrismaPg } from '../../src/compat/prisma7.ts';
import { createPool as prisma8Pool } from '../../src/compat/prisma8.ts';
import * as EffectNeonHttp from '../../src/effect/neon-http-client.ts';
import { toPoolConfig } from '../../src/effect/owned-pool.ts';
import { type ConnectConfig, Connection, createPool, Pool } from '../../src/index.ts';
import { NeonHttpClient, type NeonHttpConfig } from '../../src/neon-http.ts';
import { createPool as neonWsPool } from '../../src/neon-ws.ts';
import { connect as pgliteConnect, createPool as pglitePool, type PGliteLike } from '../../src/pglite.ts';
import { parseConnectionString, resolveUrl, targetOf } from '../../src/url.ts';

const URL_ = 'postgres://app:secret@db.example.test:6543/appdb';

// https://github.com/drizzle-team/drizzle-orm/issues/6713
describe("connectionString: node-postgres' name for url", () => {
	test('resolves to the same settings as `url`', () => {
		const { connectionString: _, ...viaAlias } = resolveUrl({ connectionString: URL_ });
		expect(viaAlias).toEqual(resolveUrl({ url: URL_ }));
		expect(viaAlias).toMatchObject({ host: 'db.example.test', port: 6543, user: 'app', database: 'appdb' });
	});

	test('new Connection / new Pool / createPool read it: host and port come from it, not localhost:5432', () => {
		const conn = new Connection({ connectionString: URL_ });
		expect([conn.cfg.host, conn.cfg.port, conn.cfg.user, conn.cfg.database]).toEqual([
			'db.example.test',
			6543,
			'app',
			'appdb',
		]);
		// a pool keeps the resolved config for the connections it opens
		for (const pool of [new Pool({ connectionString: URL_ }), createPool({ connectionString: URL_ })]) {
			expect((pool as unknown as { cfg: object }).cfg).toMatchObject({ host: 'db.example.test', port: 6543 });
			void pool.end();
		}
	});

	test('explicit fields still win over it, as over `url`', () => {
		const conn = new Connection({ connectionString: URL_, port: 5433, database: 'other' });
		expect([conn.cfg.host, conn.cfg.port, conn.cfg.database]).toEqual(['db.example.test', 5433, 'other']);
	});

	test('both names set throw, even to the same string', () => {
		const both = /`url` and `connectionString` name the same setting/;
		expect(() => new Connection({ url: URL_, connectionString: URL_ })).toThrow(both);
		expect(() => new Connection({ url: URL_, connectionString: 'postgres://x@other/db' })).toThrow(both);
		expect(() => new NeonHttpClient({ url: URL_, connectionString: URL_ })).toThrow(both);
	});

	test('the Effect configs take it Redacted, as `url`', async () => {
		const conn = Redacted.make(URL_);
		expect(resolveUrl(toPoolConfig({ connectionString: conn }))).toEqual(resolveUrl(toPoolConfig({ url: conn })));
		expect(() => new Pool(toPoolConfig({ url: conn, connectionString: conn }))).toThrow(
			/`url` and `connectionString` name the same setting/,
		);
		const exit = await Effect.runPromiseExit(
			EffectNeonHttp.make({ url: conn, connectionString: conn }).pipe(Effect.provide(Reactivity.layer)),
		);
		expect(Exit.isFailure(exit)).toBe(true);
		expect(String(Exit.isFailure(exit) && Cause.squash(exit.cause))).toMatch(/name the same setting/);
		await Effect.runPromise(EffectNeonHttp.make({ connectionString: conn }).pipe(Effect.provide(Reactivity.layer)));
	});
});

describe('settings an entry decides itself are not in its config type', () => {
	test('neon-ws: socket, transport, path, ssl', () => {
		// type-only: never called
		const _ = (socket: () => never) => [
			// @ts-expect-error - the entry opens its own WebSocket
			neonWsPool({ socket }),
			// @ts-expect-error - the entry opens its own WebSocket
			neonWsPool({ transport: { connect: socket } }),
			// @ts-expect-error - the proxy is reached by host
			neonWsPool({ path: '/tmp' }),
			// @ts-expect-error - the WebSocket carries the TLS: `secure`
			neonWsPool({ ssl: true }),
		];
		// sslmode in Neon's own url is not a setting of the caller's: it passes
		void neonWsPool(`${URL_}?sslmode=require&channel_binding=require`).end();
	});

	test('pglite: the server settings, the session user and database, and reconnect on connect()', () => {
		const _ = (pg: PGliteLike) => [
			// @ts-expect-error - the session runs as the user of the instance
			pglitePool(pg, { user: 'app' }),
			// @ts-expect-error - the session runs in the database of the instance
			pglitePool(pg, { database: 'app' }),
			// @ts-expect-error - there is no server
			pglitePool(pg, { connectionString: URL_ }),
			// @ts-expect-error - no network to come back from
			pgliteConnect(pg, { reconnect: true }),
		];
	});

	test("compat-prisma7: the decode settings are Prisma's (a `types` decoder of the caller's own is not one)", () => {
		const _ = () => [
			// @ts-expect-error - values decode the way Prisma reads them
			new PrismaPg({ int8: 'bigint' }),
			// @ts-expect-error - values decode the way Prisma reads them
			new PrismaPg({ temporal: 'string' }),
		];
	});

	test('compat-prisma8: every value is server text', () => {
		const _ = () => [
			// @ts-expect-error - every value decodes to server text
			prisma8Pool({ temporal: 'string' }),
			// @ts-expect-error - every value decodes to server text
			prisma8Pool({ types: {} }),
		];
	});
});

describe('neon-http: the connection string Neon gets', () => {
	async function sent(config: ConstructorParameters<typeof NeonHttpClient>[0]) {
		let headers: Headers | undefined;
		let endpoint = '';
		const fetch = (async (input: string, init: RequestInit) => {
			endpoint = input;
			headers = new Headers(init.headers);
			throw new Error('sent');
		}) as unknown as typeof globalThis.fetch;
		const client = new NeonHttpClient(typeof config === 'string' ? { url: config, fetch } : { ...config, fetch });
		await client.query('select 1').catch(() => {});
		return { endpoint, connString: headers?.get('Neon-Connection-String') };
	}

	// https://github.com/drizzle-team/drizzle-orm/issues/6713
	test('connectionString is read as url', async () => {
		expect(await sent({ connectionString: URL_ })).toEqual(await sent({ url: URL_ }));
		expect((await sent({ connectionString: URL_ })).endpoint).toBe('https://api.example.test/sql');
	});

	test("explicit fields win over the url, in the header as on every other entry; the url's parameters stay", async () => {
		const { connString } = await sent({
			url: `${URL_}?options=endpoint%3Dep-1`,
			user: 'other user',
			password: 'p@ss',
			database: 'other db',
		});
		const u = new URL(connString!);
		expect([decodeURIComponent(u.username), decodeURIComponent(u.password), u.hostname, u.port]).toEqual([
			'other user',
			'p@ss',
			'db.example.test',
			'6543',
		]);
		expect(decodeURIComponent(u.pathname)).toBe('/other db');
		expect(u.searchParams.get('options')).toBe('endpoint=ep-1');
		// without explicit fields the url goes as given
		expect((await sent({ url: URL_ })).connString).toBe(URL_);
	});

	// Read back, the header has to give the server and credentials every other entry connects with (targetOf: the
	// url, the fields over it, then the PG* env and libpq's defaults)
	const ENV = {
		PGHOST: 'env.example.test',
		PGPORT: '5440',
		PGUSER: 'env-user',
		PGPASSWORD: 'env%pw',
		PGDATABASE: 'env db',
	};
	test.each([
		['a literal `%` in a password', { url: URL_, password: 'p%41x' }],
		['a literal `%` in a user', { url: URL_, user: 'u%2Fx' }],
		['reserved characters', { url: URL_, user: 'a:b', password: 'a#b?c/d@e' }],
		['an IPv6 host', { url: URL_, host: '::1' }],
		['a host and port', { url: URL_, host: 'other.example.test', port: 5433 }],
		['no url', { user: 'a%b', password: 'p%q', database: 'x y', host: 'h.example.test' }],
		['no url, an IPv6 host', { host: '::1', port: 5433 }],
		['no url, everything from the env', {}],
		['a url without credentials, the env fills them', { url: 'postgresql://db.example.test/app' }],
	])('%s: the header reads back as every entry resolves it', async (_, config: ConnectConfig) => {
		const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
		Object.assign(process.env, ENV);
		try {
			const read = parseConnectionString((await sent(config as NeonHttpConfig)).connString!);
			const target = targetOf(resolveUrl(config));
			for (const k of ['user', 'password', 'host', 'port', 'database'] as const) expect(read[k]).toBe(target[k]);
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});
});
