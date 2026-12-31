// The decode settings with the rows they give, for the runners that have no @drizzle-team/postgres/node to compare against
// test/integration/node.test.ts checks these rows against node's, so they can't drift from it
// No runtime-specific imports: every runner loads this file

export const DECODE_SQL = `select 9007199254740993::int8 as big, '{1,NULL}'::int8[] as bigs, 12.50::numeric as num,
	1.1::float4 as f4, 1e15::float8 as f8, true as ok, '2024-02-29'::date as d,
	'2024-01-15 10:30:45.123456'::timestamp as ts, '{"n": 12345678901234567890}'::jsonb as jb, null::text as nul`;

type Settings = {
	temporal?: 'date' | 'string';
	int8?: 'bigint' | 'string' | 'number';
	textValues?: boolean;
	jsonBigints?: 'number' | 'string' | 'bigint';
	types?: Record<number, (b: Uint8Array & { toString(): string }) => unknown>;
	decode?: 'auto' | 'jit' | 'interpreted';
};

const DEFAULTS = {
	big: 9007199254740993n,
	bigs: [1n, null],
	num: '12.50',
	f4: 1.1,
	f8: 1e15,
	ok: true,
	d: new Date('2024-02-29T00:00:00.000Z'),
	ts: new Date('2024-01-15T10:30:45.123Z'),
	jb: { n: 12345678901234567000 },
	nul: null,
};

export const DECODE_CASES: [label: string, settings: Settings, row: Record<string, unknown>][] = [
	['defaults', {}, DEFAULTS],
	['temporal: string', { temporal: 'string' }, { ...DEFAULTS, d: '2024-02-29', ts: '2024-01-15 10:30:45.123456' }],
	['int8: string', { int8: 'string' }, { ...DEFAULTS, big: '9007199254740993', bigs: ['1', null] }],
	['int8: number', { int8: 'number' }, { ...DEFAULTS, big: 9007199254740992, bigs: [1, null] }],
	['textValues', { textValues: true }, {
		big: '9007199254740993',
		bigs: '{1,NULL}',
		num: '12.50',
		f4: '1.1',
		f8: '1e+15',
		ok: 't',
		d: '2024-02-29',
		ts: '2024-01-15 10:30:45.123456',
		jb: '{"n": 12345678901234567890}',
		nul: null,
	}],
	['jsonBigints: bigint', { jsonBigints: 'bigint' }, { ...DEFAULTS, jb: { n: 12345678901234567890n } }],
	['jsonBigints: string', { jsonBigints: 'string' }, { ...DEFAULTS, jb: { n: '12345678901234567890' } }],
	['types', { types: { 1700: (b) => `numeric ${b.toString()}`, 16: (b) => `bool ${b.toString()}` } }, {
		...DEFAULTS,
		num: 'numeric 12.50',
		ok: 'bool t',
	}],
	['decode: interpreted', { decode: 'interpreted' }, DEFAULTS],
	['decode: jit', { decode: 'jit' }, DEFAULTS],
];
