import type { PoolConfig } from '../../src/core.ts';

export type Settings = Pick<PoolConfig, 'temporal' | 'int8' | 'textValues' | 'jsonBigints' | 'types' | 'decode'>;

// [name, expression]: the types the settings act on, NULLs and array elements included
export const COLUMNS: [string, string][] = [
	['i2', `7::int2`],
	['i4', `42::int4`],
	['big', `9007199254740993::int8`],
	['bigs', `'{1,-9007199254740993,NULL}'::int8[]`],
	['num', `12345678901234567890.123::numeric`],
	['f4', `1.1::float4`],
	['f4big', `16777217::float4`],
	['f8', `0.1::float8`],
	['f8e', `1e15::float8`],
	['f8s', `0.00001::float8`],
	['ok', `true`],
	['txt', `'café 😀'::text`],
	['by', `'\\xdeadbeef'::bytea`],
	['j', `'{"n": 12345678901234567890, "a": [1, 2.5]}'::json`],
	['jb', `'{"n": 12345678901234567890}'::jsonb`],
	['d', `'2024-02-29'::date`],
	['ts', `'2024-01-15 10:30:45.123456'::timestamp`],
	['tz', `'2024-01-15 10:30:45.123+02'::timestamptz`],
	['tm', `'12:00:00.5'::time`],
	['u', `'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid`],
	['tarr', `'{"a b",NULL,c}'::text[]`],
	['tzs', `'{2024-01-15 10:30:45+00,NULL}'::timestamptz[]`],
	['iv', `'1 day 02:00:00'::interval`],
	['nul', `null::text`],
	['nulbig', `null::int8`],
];
/** The float columns of SETTINGS_SQL */
export const FLOAT_COLUMNS: readonly string[] = COLUMNS.filter(([, e]) => /::float[48]$/.test(e)).map(([n]) => n);
/** `rows` with their float columns compared by value: where floats arrive as numbers (the Data API), a float as
 *  text is the number's JS text (`1000000000000000`), not Postgres' (`1e+15`) */
export const floatsByValue = (rows: readonly unknown[]): unknown[] =>
	rows.map((row) => {
		const out = { ...(row as Record<string, unknown>) };
		for (const k of FLOAT_COLUMNS) if (typeof out[k] === 'string') out[k] = Number(out[k]);
		return out;
	});
export const SETTINGS_SQL = `select ${COLUMNS.map(([n, e]) => `${e} as ${n}`).join(', ')}`;
export const SETTINGS: Record<string, Settings> = {
	defaults: {},
	'temporal: string': { temporal: 'string' },
	'int8: string': { int8: 'string' },
	'int8: number': { int8: 'number' },
	textValues: { textValues: true },
	'jsonBigints: bigint': { jsonBigints: 'bigint' },
	'jsonBigints: string': { jsonBigints: 'string' },
	types: {
		types: {
			1700: (b) => `numeric ${b.toString()}`,
			16: (b) => `bool ${b.toString()}`,
			23: (b) => `INT4:${b.toString()}`,
		},
	},
	'decode: interpreted': { decode: 'interpreted' },
	'decode: jit': { decode: 'jit' },
};
