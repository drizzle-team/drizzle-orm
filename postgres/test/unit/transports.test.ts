// Which transport what each entry creates dials with: its own, given in the config of each connection, pool and
// replication connection, so it survives a bundler that drops modules without used exports, and never reaches what
// another entry, or the core, creates.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Core from '../../src/core.ts';
import * as Deno from '../../src/deno.ts';
import * as Node from '../../src/index.ts';
import { nodeTransport } from '../../src/transport-node.ts';

// a port nothing listens on: a dial through node:net is refused
const closedPort = async () => {
	const server = net.createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as net.AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
};

// the error's message, code and cause: the Prisma adapters report a refused dial in `cause` alone
const failure = (p: PromiseLike<unknown>) =>
	Promise.resolve(p).then(
		() => 'connected',
		(e: Error & { code?: string }) =>
			[e.message, e.code, e.cause === undefined ? undefined : JSON.stringify(e.cause)].filter(Boolean).join(' '),
	);

const REFUSED = /ECONNREFUSED|DatabaseNotReachable/;
const NO_TRANSPORT = /no transport/;
const DENO = /the Deno global is not available/;

describe('each entry dials with its own transport, whatever else the process loaded', () => {
	let port: number;
	beforeAll(async () => {
		port = await closedPort();
	});
	const config = () => ({ host: '127.0.0.1', port, connectTimeout: 2000, reconnect: false });

	test('the core has none: its connect, createPool and replication need a transport or a socket', async () => {
		expect(await failure(Core.connect(config()))).toMatch(NO_TRANSPORT);
		const pool = Core.createPool({ ...config(), max: 1 });
		try {
			expect(await failure(pool.query('select 1'))).toMatch(NO_TRANSPORT);
		} finally {
			await pool.end();
		}
		expect(await failure(Core.replication(config()))).toMatch(NO_TRANSPORT);
	});

	test('the node entry dials through node:net', async () => {
		expect(await failure(Node.connect(config()))).toMatch(REFUSED);
		const pool = Node.createPool({ ...config(), max: 1 });
		try {
			expect(await failure(pool.query('select 1'))).toMatch(REFUSED);
		} finally {
			await pool.end();
		}
		expect(await failure(Node.replication(config()))).toMatch(REFUSED);
	});

	test('the deno entry dials through Deno.connect, not node:net', async () => {
		expect(await failure(Deno.connect(config()))).toMatch(DENO);
		const pool = Deno.createPool({ ...config(), max: 1 });
		try {
			expect(await failure(pool.query('select 1'))).toMatch(DENO);
		} finally {
			await pool.end();
		}
		expect(await failure(Deno.replication(config()))).toMatch(DENO);
	});

	test("new on an entry's Connection and Pool dials as its connect and createPool do", async () => {
		const viaNew = async (entry: { Connection: typeof Core.Connection; Pool: typeof Core.Pool }) => {
			const pool = new entry.Pool({ ...config(), max: 1 });
			try {
				return [await failure(new entry.Connection(config()).connect()), await failure(pool.query('select 1'))];
			} finally {
				await pool.end();
			}
		};
		expect(await viaNew(Core)).toEqual([expect.stringMatching(NO_TRANSPORT), expect.stringMatching(NO_TRANSPORT)]);
		expect(await viaNew(Node)).toEqual([expect.stringMatching(REFUSED), expect.stringMatching(REFUSED)]);
		expect(await viaNew(Deno)).toEqual([expect.stringMatching(DENO), expect.stringMatching(DENO)]);
	});

	test("an entry's Connection and Pool are the driver's classes: instanceof matches across entries", () => {
		const pools = [new Core.Pool(config()), new Node.Pool(config()), Deno.createPool(config())];
		expect(pools.flatMap((p) => [p instanceof Core.Pool, p instanceof Node.Pool, p instanceof Deno.Pool]))
			.toEqual(Array(9).fill(true));
		const connection = new Node.Connection(config());
		expect([connection instanceof Core.Connection, connection instanceof Deno.Connection]).toEqual([true, true]);
		for (const p of pools) void p.end();
	});

	test('a transport in the config replaces the entry’s own', async () => {
		const dialed: string[] = [];
		const transport = {
			connect: (target: Parameters<typeof nodeTransport.connect>[0], signal: AbortSignal) => {
				dialed.push('own');
				return nodeTransport.connect(target, signal);
			},
		};
		expect(await failure(Node.connect({ ...config(), transport }))).toMatch(REFUSED);
		expect(await failure(Core.connect({ ...config(), transport }))).toMatch(REFUSED);
		expect(dialed).toEqual(['own', 'own']);
	});
});

// https://github.com/drizzle-team/drizzle-orm/issues/6715
describe('bundled with every module side-effect free, each entry still installs what it needs', () => {
	// drizzle-orm ships the driver in a package with `"sideEffects": false`: a bundler drops any module whose
	// exports go unused
	let dir: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'postgres-bundle-'));
		cpSync(join(import.meta.dir, '../../src'), join(dir, 'pkg/src'), { recursive: true });
		writeFileSync(join(dir, 'pkg/package.json'), JSON.stringify({ name: 'pkg', type: 'module', sideEffects: false }));
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	// Bundles `code`, which imports from `./pkg/src/…`, and runs the bundle's default export
	const bundle = async (name: string, code: string) => {
		writeFileSync(join(dir, `${name}.ts`), code);
		const out = await Bun.build({ entrypoints: [join(dir, `${name}.ts`)], target: 'node', outdir: join(dir, 'out') });
		expect(out.success).toBe(true);
		return (await import(out.outputs[0]!.path)).default as (port: number) => unknown;
	};
	const bundled = async (name: string, code: string): Promise<string> =>
		failure((await bundle(name, code))(await closedPort()) as Promise<unknown>);
	const cfg = "{ host: '127.0.0.1', port, connectTimeout: 2000, reconnect: false }";

	test('the root entry dials through node:net', async () => {
		expect(
			await bundled(
				'root',
				`import { createPool } from './pkg/src/index.ts';
export default async (port: number) => {
	const pool = createPool({ ...${cfg}, max: 1 });
	try { await pool.query('select 1'); } finally { await pool.end(); }
};`,
			),
		).toMatch(REFUSED);
		expect(
			await bundled(
				'root-connect',
				`import { connect } from './pkg/src/index.ts';
export default (port: number) => connect(${cfg});`,
			),
		).toMatch(REFUSED);
	});

	test('the replication entry', async () => {
		expect(
			await bundled(
				'replication',
				`import { replication } from './pkg/src/replication-node.ts';
export default (port: number) => replication(${cfg});`,
			),
		).toMatch(REFUSED);
	});

	test('the cdc entry', async () => {
		expect(
			await bundled(
				'cdc',
				`import { replicate } from './pkg/src/cdc-node.ts';
export default (port: number) => new Promise((_, reject) => {
	replicate({
		url: ${cfg},
		slot: 'temporary',
		publications: ['p'],
		retryDelayMs: () => null,
		onFatalError: reject,
	});
});`,
			),
		).toMatch(REFUSED);
	});

	test('the compat entries', async () => {
		expect(
			await bundled(
				'kysely',
				`import { createPool } from './pkg/src/compat/kysely-node.ts';
export default async (port: number) => {
	const pool = createPool({ ...${cfg}, max: 1 });
	try { await (await pool.connect()).query('select 1', []); } finally { await pool.end(); }
};`,
			),
		).toMatch(REFUSED);
		expect(
			await bundled(
				'prisma8',
				`import { createPool } from './pkg/src/compat/prisma8-node.ts';
export default async (port: number) => {
	const pool = createPool({ ...${cfg}, max: 1 });
	try { await (await pool.connect()).query('select 1'); } finally { await pool.end(); }
};`,
			),
		).toMatch(REFUSED);
		expect(
			await bundled(
				'prisma7',
				`import { PrismaPg } from './pkg/src/compat/prisma7-node.ts';
export default async (port: number) => {
	const adapter = await new PrismaPg({ ...${cfg}, max: 1 }).connect();
	try { await adapter.queryRaw({ sql: 'select 1', args: [], argTypes: [] }); } finally { await adapter.dispose(); }
};`,
			),
		).toMatch(REFUSED);
	});

	test('the http, neon-http and aurora entries install their Buffer polyfill when they create a client', async () => {
		const create = {
			http: "client({ url: 'https://gw.example/query' })",
			'neon-http': "client('postgres://u:p@ep-x.region.aws.neon.tech/db')",
			aurora: `client({
				resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:c',
				secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:s',
				credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET' },
			})`,
		};
		const installed: Record<string, unknown> = {};
		for (const [entry, call] of Object.entries(create)) {
			const run = await bundle(
				`buffer-${entry}`,
				`import { client } from './pkg/src/${entry}.ts';
export default () => {
	const native = globalThis.Buffer;
	delete globalThis.Buffer;
	try {
		${call};
		return globalThis.Buffer?.name;
	} finally {
		globalThis.Buffer = native;
	}
};`,
			);
			installed[entry] = run(0);
		}
		expect(installed).toEqual({ http: 'MiniBuffer', 'neon-http': 'MiniBuffer', aurora: 'MiniBuffer' });
	});
});
