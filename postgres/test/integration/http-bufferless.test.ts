// The entries that run without Node compatibility — http, neon-http, aurora — must work where the global Buffer is
// missing (Vercel Edge, browsers) and where it's a shim without the surface the driver uses (a partial polyfill a
// bundler injected): creating a client installs MiniBuffer in both cases, and leaves a full Buffer alone. Loading the
// entry installs nothing and needs no Buffer, so a bundler that drops modules without used exports keeps it working.
// https://github.com/drizzle-team/drizzle-orm/issues/6715
//
// Each entry runs one script in a subprocess under three globals: the native Buffer, none, and a shim. The script
// sends a query with a bytea param to a canned response and prints the request body and the decoded rows. Without
// the native Buffer, both must come out as they do with it.
import { describe, expect, test } from 'bun:test';
import { TEST_TIMEOUT, testConnect } from '../helpers/db.ts';

const SRC = import.meta.dir + '/../../src';

// What the global Buffer is before the entry loads
const SETUPS = {
	native: '',
	none: 'delete globalThis.Buffer',
	// has `from` and `alloc`, but none of the reads, writes or encodings the driver uses
	shim:
		'globalThis.Buffer = class Shim extends Uint8Array { static from(a) { return new Shim(a) } static alloc(n) { return new Shim(n) } }',
} as const;

// Printable without Buffer: bigint, bytes and Dates spelled out
const SHOW = `
	const hex = (u) => Array.from(u, (x) => x.toString(16).padStart(2, '0')).join('')
	// the holder's value: JSON.stringify hands the replacer what toJSON (Buffer's, Date's) made of it
	const show = (v) => JSON.stringify(v, function (k) {
		const x = this[k]
		return typeof x === 'bigint' ? x + 'n'
		: x instanceof Uint8Array ? 'bytes:' + hex(x)
		: x instanceof Date ? 'date:' + x.toISOString()
		: x
	})
	const body = (b) => typeof b === 'string' ? b : hex(new Uint8Array(b))
`;

function run(setup: string, entry: string, script: string): { out: unknown; err: string } {
	const code = `${setup}
		const usable = () => typeof globalThis.Buffer?.prototype?.readInt32BE === 'function'
		const before = usable()
		const m = await import(${JSON.stringify(`${SRC}/${entry}.ts`)})
		if (usable() !== before) throw new Error('loading the entry installed a Buffer')
		${SHOW}
		${script}
		if (!usable()) throw new Error('no usable Buffer installed')`;
	const proc = Bun.spawnSync(['bun', '-e', code]);
	const err = proc.stderr.toString();
	if (proc.exitCode !== 0) throw new Error(`exit ${proc.exitCode}: ${err}`);
	return { out: JSON.parse(proc.stdout.toString().trim()), err };
}

function bufferless(entry: string, script: () => Promise<string> | string, expected: (out: any) => void) {
	describe(`${entry} without a usable global Buffer`, () => {
		let native: unknown;
		test('the native Buffer: the expected request and rows', async () => {
			native = run(SETUPS.native, entry, await script()).out;
			expected(native);
		}, TEST_TIMEOUT);
		for (const setup of ['none', 'shim'] as const) {
			test(`${setup}: MiniBuffer installs, and the request and rows are the native ones`, async () => {
				const { out, err } = run(SETUPS[setup], entry, await script());
				expect(err.includes('ReferenceError')).toBe(false);
				expect(out).toEqual(native ?? run(SETUPS.native, entry, await script()).out);
			}, TEST_TIMEOUT);
		}
	});
}

const ROW = {
	big: '9007199254740993n',
	s: 'café 😀',
	b: 'bytes:deadbeef',
	j: { k: 1 },
	ts: 'date:2024-01-15T10:30:45.123Z',
	arr: ['1n', '2n'],
	z: null,
};

bufferless('http', async () => {
	// a real pgwire body, captured from the server
	const c = await testConnect();
	let frames: Uint8Array[];
	try {
		frames = await c.query(
			`select 9007199254740993::int8 as big, 'café 😀' as s, '\\xdeadbeef'::bytea as b, '{"k": 1}'::jsonb as j,
				'2024-01-15 10:30:45.123+00'::timestamptz as ts, '{1,2}'::int8[] as arr, null::text as z`,
			[],
			{ mode: 'wire' },
		);
	} finally {
		await c.end();
	}
	const b64 = Buffer.concat(frames.map((f) => Buffer.from(f))).toString('base64');
	return `
		let sent
		const db = m.client({ url: 'https://gw.example/query', authToken: 'k', fetch: async (_, init) => {
			sent = body(init.body)
			return new Response(Uint8Array.fromBase64(${
		JSON.stringify(b64)
	}), { headers: { 'Content-Type': 'application/vnd.minipg.pgwire' } })
		} })
		const r = await db.query('select $1::bytea', [Buffer.from([0xde, 0xad, 0xbe, 0xef])], { mode: 'object' })
		console.log(show({ sent, rows: r.rows }))`;
}, (out) => {
	expect(out.rows).toEqual([ROW]);
	expect(out.sent).toContain('deadbeef');
});

bufferless('neon-http', () => `
	let sent
	const fields = [['big', 20], ['s', 25], ['b', 17], ['j', 3802], ['ts', 1184], ['arr', 1016], ['z', 25]]
		.map(([name, dataTypeID]) => ({ name, dataTypeID }))
	const rows = [['9007199254740993', 'café 😀', '\\\\xdeadbeef', '{"k": 1}', '2024-01-15 10:30:45.123+00', '{1,2}', null]]
	const db = m.client({ url: 'postgres://u:p@ep-x.region.aws.neon.tech/db', fetch: async (_, init) => {
		sent = body(init.body)
		return new Response(JSON.stringify({ command: 'SELECT', rowCount: 1, fields, rows }))
	} })
	const r = await db.query('select $1::bytea', [Buffer.from([0xde, 0xad, 0xbe, 0xef])], { mode: 'object' })
	console.log(show({ sent, rows: r.rows }))`, (out) => {
	expect(out.rows).toEqual([ROW]);
	expect(JSON.parse(out.sent).params).toEqual(['\\xdeadbeef']);
});

bufferless('aurora', () => `
	let sent
	const columnMetadata = [['big', 'int8'], ['s', 'text'], ['b', 'bytea'], ['j', 'jsonb'], ['ts', 'timestamptz'], ['arr', '_int8'], ['z', 'text']]
		.map(([name, typeName]) => ({ name, typeName }))
	const records = [[
		{ stringValue: '9007199254740993' }, { stringValue: 'café 😀' }, { blobValue: btoa('\\xde\\xad\\xbe\\xef') },
		{ stringValue: '{"k": 1}' }, { stringValue: '2024-01-15 10:30:45.123+00' },
		{ arrayValue: { stringValues: ['1', '2'] } }, { isNull: true },
	]]
	const db = m.client({
		resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:c', secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:s',
		credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET' },
		fetch: async (_, init) => {
			sent = body(init.body)
			return new Response(JSON.stringify({ columnMetadata, records }))
		},
	})
	const r = await db.query('select :p1', [Buffer.from([0xde, 0xad, 0xbe, 0xef])], { mode: 'object' })
	console.log(show({ sent, rows: r.rows }))`, (out) => {
	expect(out.rows).toEqual([ROW]);
	expect(JSON.parse(out.sent).parameters).toEqual([{ name: 'p1', value: { blobValue: '3q2+7w==' } }]);
});

// The Effect entries reach the same modules through their own import order
describe('the Effect entries of http, neon-http, aurora without a usable global Buffer', () => {
	const MAKE = {
		'effect/http': `m.DrizzlePostgresHttpClient.make({ url: 'https://gw.example/query' })`,
		'effect/neon-http':
			`m.DrizzlePostgresNeonHttpClient.make({ url: Redacted.make('postgres://u:p@ep-x.region.aws.neon.tech/db') })`,
		'effect/aurora': `m.DrizzleAuroraClient.make({
			resourceArn: 'arn:aws:rds:eu-central-1:123456789012:cluster:c',
			secretArn: 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:s',
			credentials: { accessKeyId: 'AKID', secretAccessKey: Redacted.make('SECRET') },
		})`,
	};
	for (const [entry, make] of Object.entries(MAKE)) {
		for (const setup of ['none', 'shim'] as const) {
			test(`${entry}, ${setup}: imports, and making a client installs MiniBuffer`, () => {
				const { out, err } = run(
					SETUPS[setup],
					entry,
					`const { Effect, Redacted } = await import('effect')
					const Reactivity = await import('effect/reactivity/Reactivity')
					await Effect.runPromise(Effect.scoped(${make}).pipe(Effect.provide(Reactivity.layer)))
					console.log(show(globalThis.Buffer.name))`,
				);
				expect(err.includes('ReferenceError')).toBe(false);
				expect(out).toBe('MiniBuffer');
			}, TEST_TIMEOUT);
		}
	}
});

test('a full Buffer is left in place', () => {
	expect(
		run(SETUPS.native, 'http', `console.log(show(globalThis.Buffer === (await import('node:buffer')).Buffer))`).out,
	)
		.toBe(true);
}, TEST_TIMEOUT);
