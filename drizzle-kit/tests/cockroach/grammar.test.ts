import { parseViewDefinition, splitSqlType, trimDefaultValueSuffix } from 'src/dialects/cockroach/grammar';
import { expect, test } from 'vitest';

test.each([
	["'a'::my_enum", "'a'"],
	["'abc'::text", "'abc'"],
	["'abc'::character varying", "'abc'"],
	["'abc'::bpchar", "'abc'"],
	[`'{"attr":"value"}'::json`, `'{"attr":"value"}'`],
	[`'{"attr": "value"}'::jsonb`, `'{"attr": "value"}'`],
	[`'00:00:00'::time without time zone`, `'00:00:00'`],
	[`'2025-04-24 08:30:45.08+00'::timestamp with time zone`, `'2025-04-24 08:30:45.08+00'`],
	[`'2024-01-01'::date`, `'2024-01-01'`],
	[`'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid`, `'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'`],
	[`now()`, `now()`],
	[`CURRENT_TIMESTAMP`, `CURRENT_TIMESTAMP`],
	[`timezone('utc'::text, now())`, `timezone('utc'::text, now())`],
	[`'{a,b}'::my_enum[]`, `'{a,b}'`],
	[`'{10,20}'::smallint[]`, `'{10,20}'`],
	[`'{10,20}'::integer[]`, `'{10,20}'`],
	[`'{99.9,88.8}'::some::string[]`, `'{99.9,88.8}'`],
	[`'{99.9,88.8}'::some::string(3)[]`, `'{99.9,88.8}'`],
	[`'{99.9,88.8}'::numeric[]`, `'{99.9,88.8}'`],
	[`'{100,200}'::bigint[]`, `'{100,200}'`],
	[`'{t,f}'::boolean[]`, `'{t,f}'`],
	[`'{abc,def}'::text[]`, `'{abc,def}'`],
	[`'{abc,def}'::character varying[]`, `'{abc,def}'`],
	[`'{abc,def}'::bpchar[]`, `'{abc,def}'`],
	[`'{100,200}'::double precision[]`, `'{100,200}'`],
	[`'{100,200}'::real[]`, `'{100,200}'`],
	[
		`'{"{\"attr\":\"value1\"}","{\"attr\":\"value2\"}"}'::json[]`,
		`'{"{\"attr\":\"value1\"}","{\"attr\":\"value2\"}"}'`,
	],
	[
		`'{"{\"attr\": \"value1\"}","{\"attr\": \"value2\"}"}'::jsonb[]`,
		`'{"{\"attr\": \"value1\"}","{\"attr\": \"value2\"}"}'`,
	],
	[`'{00:00:00,01:00:00}'::time without time zone[]`, `'{00:00:00,01:00:00}'`],
	[
		`'{"2025-04-24 10:41:36.623+00","2025-04-24 10:41:36.623+00"}'::timestamp with time zone[]`,
		`'{"2025-04-24 10:41:36.623+00","2025-04-24 10:41:36.623+00"}'`,
	],
	[`'{2024-01-01,2024-01-02}'::date[]`, `'{2024-01-01,2024-01-02}'`],
	[
		`'{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11,a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12}'::uuid[]`,
		`'{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11,a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a12}'`,
	],
	[`'{127.0.0.1,127.0.0.2}'::inet[]`, `'{127.0.0.1,127.0.0.2}'`],
	[`'{127.0.0.1/32,127.0.0.2/32}'::cidr[]`, `'{127.0.0.1/32,127.0.0.2/32}'`],
	[`'{00:00:00:00:00:00,00:00:00:00:00:01}'::macaddr[]`, `'{00:00:00:00:00:00,00:00:00:00:00:01}'`],
	[
		`'{00:00:00:ff:fe:00:00:00,00:00:00:ff:fe:00:00:01}'::macaddr8[]`,
		`'{00:00:00:ff:fe:00:00:00,00:00:00:ff:fe:00:00:01}'`,
	],
	[`'{"1 day 01:00:00","1 day 02:00:00"}'::interval[]`, `'{"1 day 01:00:00","1 day 02:00:00"}'`],
])('trim default suffix %#: %s', (it, expected) => {
	expect(trimDefaultValueSuffix(it)).toBe(expected);
});

test('split sql type', () => {
	expect.soft(splitSqlType('numeric')).toStrictEqual({ type: 'numeric', options: null });
	expect.soft(splitSqlType('numeric(10)')).toStrictEqual({ type: 'numeric', options: '10' });
	expect.soft(splitSqlType('numeric(10,0)')).toStrictEqual({ type: 'numeric', options: '10,0' });
	expect.soft(splitSqlType('numeric(10,2)')).toStrictEqual({ type: 'numeric', options: '10,2' });

	expect.soft(splitSqlType('numeric[]')).toStrictEqual({ type: 'numeric', options: null });
	expect.soft(splitSqlType('numeric(10)[]')).toStrictEqual({ type: 'numeric', options: '10' });
	expect.soft(splitSqlType('numeric(10,0)[]')).toStrictEqual({ type: 'numeric', options: '10,0' });
	expect.soft(splitSqlType('numeric(10,2)[]')).toStrictEqual({ type: 'numeric', options: '10,2' });

	expect.soft(splitSqlType('numeric[][]')).toStrictEqual({ type: 'numeric', options: null });
	expect.soft(splitSqlType('numeric(10)[][]')).toStrictEqual({ type: 'numeric', options: '10' });
	expect.soft(splitSqlType('numeric(10,0)[][]')).toStrictEqual({ type: 'numeric', options: '10,0' });
	expect.soft(splitSqlType('numeric(10,2)[][]')).toStrictEqual({ type: 'numeric', options: '10,2' });
});

test.each([
	['app', 'SELECT id, name FROM app.public.users', 'SELECT id, name FROM public.users'],
	['app', 'SELECT id, label FROM app.other.items', 'SELECT id, label FROM other.items'],
	[
		'app',
		'SELECT u.id, i.label FROM app.public.users AS u JOIN app.other.items AS i ON i.id = u.id',
		'SELECT u.id, i.label FROM public.users AS u JOIN other.items AS i ON i.id = u.id',
	],
	[
		'app',
		"SELECT id AS x, name || 'app.public.users' AS y FROM app.public.users",
		"SELECT id AS x, name || 'app.public.users' AS y FROM public.users",
	],
	[
		'app',
		"SELECT e'a\\'b\\\\ app.public.users' AS s, e'it\\'s app.public.users' AS t, id FROM app.public.users",
		"SELECT e'a\\'b\\\\ app.public.users' AS s, e'it\\'s app.public.users' AS t, id FROM public.users",
	],
	[
		'app',
		'SELECT users.id, app.id AS j, public.users.name FROM app.public.users, app.public.app WHERE users.id = app.id',
		'SELECT users.id, app.id AS j, public.users.name FROM public.users, public.app WHERE users.id = app.id',
	],
	[
		'app',
		"SELECT b'a\\'b app.public.users' AS x, b'A' AS y, B'101' AS z, id FROM app.public.users",
		"SELECT b'a\\'b app.public.users' AS x, b'A' AS y, B'101' AS z, id FROM public.users",
	],
	['app', 'SELECT app.id FROM app.public.users AS app', 'SELECT app.id FROM public.users AS app'],
	['app', 'SELECT id AS "app.public.users" FROM app.public.users', 'SELECT id AS "app.public.users" FROM public.users'],
	['app', 'SELECT id FROM appx.public.users', 'SELECT id FROM appx.public.users'],
	[
		'Shop-Db',
		'SELECT id, \'Shop-Db.public.users\' AS s FROM "Shop-Db".public.users',
		"SELECT id, 'Shop-Db.public.users' AS s FROM public.users",
	],
	['Shop-Db', 'SELECT id FROM "Shop-Db"."My Schema"."T"', 'SELECT id FROM "My Schema"."T"'],
])('parse view definition of database %s: %s', (database, definition, expected) => {
	expect(parseViewDefinition(definition, database)).toBe(expected);
});
