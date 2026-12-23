// The constructors of the entries take a config the same way and fail on one the same way: a wire entry's `connect()`
// rejects, never throws, its `createPool()` and a stateless entry's `client()` throw at once, and the Effect `make` of an
// entry fails with what its own constructor throws. These tests need no server: nothing connects or sends.
import { afterAll, describe, expect, mock, test } from 'bun:test';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Reactivity from 'effect/reactivity/Reactivity';
import * as Redacted from 'effect/Redacted';
import { client as aurora } from '../../src/aurora.ts';
import { registerDefaultTransport } from '../../src/connection.ts';
import * as Core from '../../src/core.ts';
import * as Deno from '../../src/deno.ts';
import * as EffectDeno from '../../src/effect/deno-client.ts';
import * as EffectAurora from '../../src/effect/DrizzleAuroraClient.ts';
import * as EffectHttp from '../../src/effect/http-client.ts';
import * as EffectNeonHttp from '../../src/effect/neon-http-client.ts';
import * as EffectNeonWs from '../../src/effect/neon-ws-client.ts';
import * as EffectNode from '../../src/effect/node-client.ts';
import { toPoolConfig } from '../../src/effect/owned-pool.ts';
import * as EffectPglite from '../../src/effect/pglite-client.ts';
import { client as http, HttpClient } from '../../src/http.ts';
import * as Node from '../../src/index.ts';
import { client as neonHttp, NeonHttpClient } from '../../src/neon-http.ts';
import * as NeonWs from '../../src/neon-ws.ts';
import * as Pglite from '../../src/pglite.ts';
import { nodeCancel, nodeTransport } from '../../src/transport-node.ts';

// the cf entries import it at load; nothing here dials
mock.module('cloudflare:sockets', () => ({ connect: () => ({}) }));
const Cf = await import('../../src/cf.ts');
const EffectCf = await import('../../src/effect/cf-client.ts');
// the cf and deno entries register their transports as the default: the other files of this process dial with Node's
afterAll(() => registerDefaultTransport(nodeTransport, nodeCancel));

const URL_ = 'postgres://app:secret@db.example.test:6543/appdb';
const BOTH = /`url` and `connectionString` name the same setting/;
const BINDING = /channel_binding=require cannot be honoured/;
const PG = {} as Pglite.PGliteLike;
const PGLITE_TIMEOUT = /statement_timeout .*leave it out/;

/** The messages of `error` and of its causes */
const messages = (error: unknown): string => {
	const out: string[] = [];
	for (let e = error as { message?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
		if (typeof e.message === 'string') out.push(e.message);
	}
	return out.join(' <- ');
};

const failure = async (make: Effect.Effect<unknown, unknown, any>) => {
	const exit = await Effect.runPromiseExit(
		Effect.scoped(make).pipe(Effect.provide(Reactivity.layer)) as Effect.Effect<unknown, unknown>,
	);
	expect(Exit.isFailure(exit)).toBe(true);
	return Exit.isFailure(exit) ? messages(Cause.squash(exit.cause)) : '';
};

/** What `call` returns, or what it threw as `{ threw }` */
const returned = (call: () => unknown): unknown => {
	try {
		return call();
	} catch (threw) {
		return { threw };
	}
};

const plain = {
	node: Node,
	core: Core,
	cf: Cf,
	deno: Deno,
	'neon-ws': NeonWs,
} satisfies Record<string, { connect: (config: never) => Promise<unknown>; createPool: (config: never) => unknown }>;

describe('wire entry constructors', () => {
	for (const [name, entry] of Object.entries(plain)) {
		test(`${name}: connect() rejects a config it refuses, createPool() throws on it`, async () => {
			const config = { url: URL_, connectionString: URL_ } as never;
			const promise = returned(() => entry.connect(config));
			expect(promise).toBeInstanceOf(Promise);
			await expect(promise).rejects.toThrow(BOTH);
			expect(() => entry.createPool(config)).toThrow(BOTH);
		});
	}

	test('pglite: connect() rejects a config it refuses, createPool() throws on it', async () => {
		const config = { options: '-c statement_timeout=5s' };
		const promise = returned(() => Pglite.connect(PG, config));
		expect(promise).toBeInstanceOf(Promise);
		await expect(promise).rejects.toThrow(PGLITE_TIMEOUT);
		expect(() => Pglite.createPool(PG, config)).toThrow(PGLITE_TIMEOUT);
	});

	test('cf, deno: connect(), createPool() and the Effect make refuse channel_binding=require alike', async () => {
		const url = `${URL_}?channel_binding=require`;
		for (const entry of [Cf, Deno]) {
			await expect(entry.connect(url)).rejects.toThrow(BINDING);
			expect(() => entry.createPool(url)).toThrow(BINDING);
		}
		for (const make of [EffectCf.make, EffectDeno.make]) {
			expect(await failure(make({ url: Redacted.make(url) }))).toMatch(BINDING);
			expect(await failure(make({ url: Redacted.make(URL_), channelBinding: 'require' }))).toMatch(BINDING);
		}
	});

	test('the Effect make of every wire entry fails on what its createPool throws on', async () => {
		const both = { url: Redacted.make(URL_), connectionString: Redacted.make(URL_) };
		for (const make of [EffectNode.make, EffectCf.make, EffectDeno.make, EffectNeonWs.make]) {
			expect(await failure(make(both))).toMatch(BOTH);
		}
		expect(await failure(EffectPglite.make(PG, { options: '-c statement_timeout=5s' }))).toMatch(PGLITE_TIMEOUT);
	});

	test('the Effect config takes every pool setting, durations as Duration', () => {
		const plugins = [{ name: 'p' }];
		expect(toPoolConfig({
			acquireTimeout: '2 seconds',
			statementTimeout: '3 seconds',
			idleInTransactionSessionTimeout: 4000,
			options: '-c search_path=app',
			channelBinding: 'disable',
			encode: 'interpreted',
			binaryParams: false,
			plugins,
		})).toMatchObject({
			acquireTimeoutMillis: 2000,
			statementTimeout: 3000,
			idleInTransactionSessionTimeout: 4000,
			options: '-c search_path=app',
			channelBinding: 'disable',
			encode: 'interpreted',
			binaryParams: false,
			plugins,
		});
	});

	test('the Effect configs leave out what the entry leaves out', () => {
		// type-only: never called
		const _ = () => [
			// @ts-expect-error - cloudflare:sockets has no unix-domain sockets
			EffectCf.make({ path: '/tmp' }),
			// @ts-expect-error - cloudflare:sockets takes no TLS options
			EffectCf.make({ ssl: { ca: 'pem' } }),
			// @ts-expect-error - Deno.startTls takes only `ca` and `servername`
			EffectDeno.make({ ssl: { cert: 'pem' } }),
			// @ts-expect-error - the WebSocket carries the TLS: `secure`
			EffectNeonWs.make({ ssl: true }),
			// @ts-expect-error - the session runs as the user of the instance
			EffectPglite.make(PG, { username: 'app' }),
			// @ts-expect-error - PGlite runs no statement timer
			EffectPglite.make(PG, { statementTimeout: 1000 }),
			// @ts-expect-error - PGlite runs one session
			EffectPglite.make(PG, { maxConnections: 2 }),
		];
	});
});

describe('stateless entry constructors', () => {
	const GATEWAY = 'https://gw.example.test/query';
	const ARN = { resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:c', secretArn: 'arn:secret' };
	const credentials = { accessKeyId: 'a', secretAccessKey: 'b' };

	test('client() takes the string that names the server, as createPool() does: the gateway url, the connection string', () => {
		expect(http(GATEWAY)).toBeInstanceOf(HttpClient);
		expect(neonHttp(URL_)).toBeInstanceOf(NeonHttpClient);
	});

	test('client() throws at once on a config it refuses, and the Effect make fails with it', async () => {
		const NOT_HTTP = /must be an http\(s\) URL \(received: "postgres:"\)/;
		// a connection string where the gateway's endpoint goes reaches no gateway
		expect(() => http(URL_)).toThrow(NOT_HTTP);
		expect(await failure(EffectHttp.make({ url: URL_ }))).toMatch(NOT_HTTP);

		expect(() => neonHttp({ url: URL_, connectionString: URL_ })).toThrow(BOTH);
		expect(await failure(EffectNeonHttp.make({ url: Redacted.make(URL_), connectionString: Redacted.make(URL_) })))
			.toMatch(BOTH);

		const endpoint = 'rds-data.eu-central-1.amazonaws.com';
		expect(() => aurora({ ...ARN, credentials, endpoint })).toThrow(/endpoint must be an http\(s\) URL/);
		expect(
			await failure(
				EffectAurora.make({ ...ARN, credentials: { accessKeyId: 'a', secretAccessKey: Redacted.make('b') }, endpoint }),
			),
		).toMatch(/endpoint must be an http\(s\) URL/);
	});
});
