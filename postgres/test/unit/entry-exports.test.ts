// What each entry exports, by layer: every entry the runtime-free API (src/api-shared.ts), the wire entries the
// connection API (src/api-wire.ts), the TCP entries all of src/api.ts, and the Effect entries the parts of them their
// statements take. An entry left out of a layer makes its users import that part from another entry, which loads
// another runtime's transport.
import { afterAll, describe, expect, mock, test } from 'bun:test';
import * as shared from '../../src/api-shared.ts';
import * as wire from '../../src/api-wire.ts';
import * as tcp from '../../src/api.ts';
import { registerDefaultTransport } from '../../src/connection.ts';
import { nodeCancel, nodeTransport } from '../../src/transport-node.ts';

// the cf entries import it at load; only what they export is under test here
mock.module('cloudflare:sockets', () => ({ connect: () => ({}) }));
// the cf and deno entries register their transports as the default: the other files of this process dial with Node's
afterAll(() => registerDefaultTransport(nodeTransport, nodeCancel));

const entries = {
	index: () => import('../../src/index.ts'),
	node: () => import('../../src/node.ts'),
	core: () => import('../../src/core.ts'),
	cf: () => import('../../src/cf.ts'),
	deno: () => import('../../src/deno.ts'),
	'neon-ws': () => import('../../src/neon-ws.ts'),
	pglite: () => import('../../src/pglite.ts'),
	http: () => import('../../src/http.ts'),
	'neon-http': () => import('../../src/neon-http.ts'),
	aurora: () => import('../../src/aurora.ts'),
	'effect/index': () => import('../../src/effect/index.ts'),
	'effect/node': () => import('../../src/effect/node.ts'),
	'effect/core': () => import('../../src/effect/core.ts'),
	'effect/cf': () => import('../../src/effect/cf.ts'),
	'effect/deno': () => import('../../src/effect/deno.ts'),
	'effect/neon-ws': () => import('../../src/effect/neon-ws.ts'),
	'effect/pglite': () => import('../../src/effect/pglite.ts'),
	'effect/http': () => import('../../src/effect/http.ts'),
	'effect/neon-http': () => import('../../src/effect/neon-http.ts'),
	'effect/aurora': () => import('../../src/effect/aurora.ts'),
} satisfies Record<string, () => Promise<object>>;
type Entry = keyof typeof entries;

const TCP: Entry[] = ['index', 'node', 'core', 'cf', 'deno'];
const WIRE: Entry[] = [...TCP, 'neon-ws', 'pglite'];
const STATELESS: Entry[] = ['http', 'neon-http', 'aurora'];
const EFFECT_WIRE: Entry[] = [
	'effect/index',
	'effect/node',
	'effect/core',
	'effect/cf',
	'effect/deno',
	'effect/neon-ws',
	'effect/pglite',
];
const EFFECT_STATELESS: Entry[] = ['effect/http', 'effect/neon-http', 'effect/aurora'];

/** The names of `layer` that `entry` doesn't export as the same value */
const missing = async (entry: Entry, layer: Record<string, unknown>, only?: readonly string[]) => {
	const mod = (await entries[entry]()) as Record<string, unknown>;
	return (only ?? Object.keys(layer)).filter((name) => mod[name] !== layer[name]);
};

describe('entry exports', () => {
	for (const entry of Object.keys(entries) as Entry[]) {
		test(`${entry} exports the runtime-free API`, async () => {
			expect(await missing(entry, shared)).toEqual([]);
		});
	}
	for (const entry of TCP) {
		test(`${entry} exports the whole TCP API`, async () => {
			expect(await missing(entry, tcp)).toEqual([]);
		});
	}
	for (const entry of WIRE) {
		test(`${entry} exports the wire API`, async () => {
			expect(await missing(entry, wire)).toEqual([]);
		});
	}
	for (const entry of [...STATELESS, ...WIRE]) {
		test(`${entry} exports its client factories and the lazy query`, async () => {
			const mod = (await entries[entry]()) as Record<string, unknown>;
			// a stateless client holds no connection or pool: its one factory is `client`
			const factories = STATELESS.includes(entry) ? ['client'] : ['connect', 'createPool'];
			expect(factories.filter((name) => typeof mod[name] !== 'function')).toEqual([]);
			expect(mod.LazyQuery).toBe(wire.LazyQuery);
		});
	}
	for (const entry of [...EFFECT_WIRE, ...EFFECT_STATELESS]) {
		test(`${entry} exports the client namespace with its constructors`, async () => {
			const mod = (await entries[entry]()) as unknown as Record<string, Record<string, unknown>>;
			const [namespace] = [
				'DrizzlePostgresClient',
				'DrizzlePostgresHttpClient',
				'DrizzlePostgresNeonHttpClient',
				'DrizzleAuroraClient',
			]
				.filter((name) => name in mod);
			const own = EFFECT_WIRE.includes(entry) ? ['fromPool', 'layerFromPool'] : ['fromClient', 'layerFromClient'];
			expect(
				['make', 'layer', 'layerConfig', 'layerFrom', ...own].filter((name) =>
					typeof mod[namespace!]![name] !== 'function'
				),
			).toEqual([]);
		});
	}
	for (const entry of EFFECT_WIRE) {
		test(`${entry} exports raw params and the connection errors`, async () => {
			expect(
				await missing(entry, wire, [
					'rawParams',
					'isRawParams',
					'ConnectTimeoutError',
					'isConnectFailed',
					'isConnectionLost',
				]),
			).toEqual([]);
		});
	}
	for (
		const entry of [
			'neon-ws',
			'neon-http',
			'effect/neon-ws',
			...TCP,
			...EFFECT_WIRE.filter((e) => e !== 'effect/pglite'),
		] as Entry[]
	) {
		test(`${entry}, which takes a connection string, exports its parser`, async () => {
			expect(await missing(entry, tcp, ['parseConnectionString'])).toEqual([]);
		});
	}
});
