import { ast } from 'open-grammar/postgres/query';
import { isSameAst, type SameAstOptions, type SqlParseError } from 'src/dialects/postgres/sql-compare';
import { describe, expect, test } from 'vitest';

/** A text as a schema has it, and the text that PostgreSQL 17 returns for it. */
type TextPair = readonly [schema: string, stored: string];

const columnTypes = {
	span: 'interval',
	spans: 'interval[]',
	price: 'numeric',
	data: 'jsonb',
	mood: 'mood',
	a: 'integer',
	b: 'integer',
	c: 'boolean',
	email: 'varchar(255)',
	Email: 'varchar',
	status: 'text',
	name: 'text',
	d: 'date',
	v: 'varchar(20)',
	vc: 'varchar',
	bp: 'bpchar',
	s: 'smallint',
	r: 'real',
	dp: 'double precision',
	number: 'serial',
	list: 'integer[]',
	id: 'bigint',
	created: 'timestamptz',
};

const checks: readonly TextPair[] = [
	['a > 0 and b < 5', '((a > 0) AND (b < 5))'],
	['(a > 0 and b < 5) and c', '((a > 0) AND (b < 5) AND c)'],
	["email <> 'test@gmail.com'", "((email)::text <> 'test@gmail.com'::text)"],
	[`lower("Email") = 'x'`, `(lower(("Email")::text) = 'x'::text)`],
	["status in ('a', 'b')", "(status = ANY (ARRAY['a'::text, 'b'::text]))"],
	['a not in (1, 2)', '(a <> ALL (ARRAY[1, 2]))'],
	['a between 1 and 5', '((a >= 1) AND (a <= 5))'],
	['a not between 1 and 5', '((a < 1) OR (a > 5))'],
	["name like 'x%'", "(name ~~ 'x%'::text)"],
	["name not ilike 'x%'", "(name !~~* 'x%'::text)"],
	['a != 1', '(a <> 1)'],
	['cast(a as bigint) > id', '((a)::bigint > id)'],
	['A + B > 0', '((a + b) > 0)'],
	['price * 100 > 5', '((price * (100)::numeric) > (5)::numeric)'],
	['a::pg_catalog.int8 > id', '((a)::bigint > id)'],
	['c is not true or d is null', '((c IS NOT TRUE) OR (d IS NULL))'],
	["case when a > 0 then status = 'x' else c end", "CASE WHEN (a > 0) THEN (status = 'x'::text) ELSE c END"],
	['coalesce(a, b, 0) >= 0 and char_length(name) < 10', '((COALESCE(a, b, 0) >= 0) AND (char_length(name) < 10))'],
	['"t"."a" is null and t.b is null', '((a IS NULL) AND (b IS NULL))'],
	["d > date '2020-01-01'", "(d > '2020-01-01'::date)"],
	["mood = 'happy'", "(mood = 'happy'::mood)"],
	[
		'id > 9007199254740993 and a > -5 and price < -1.5',
		"((id > '9007199254740993'::bigint) AND (a > '-5'::integer) AND (price < '-1.5'::numeric))",
	],
	['a in (1)', '(a = 1)'],
	['a > 0 and (b < 5 and c)', '((a > 0) AND ((b < 5) AND c))'],
	['c or (a > 0 or b < 5)', '(c OR ((a > 0) OR (b < 5)))'],
	['c and a between 1 and 5', '(c AND ((a >= 1) AND (a <= 5)))'],
	['c or a not between 1 and 5', '(c OR ((a < 1) OR (a > 5)))'],
	['(a, b) = (1, 2) and c', '(((a = 1) AND (b = 2)) AND c)'],
	['(a, b) <> (1, 2)', '((a <> 1) OR (b <> 2))'],
	["pg_catalog.lower(name) = 'x'", "(lower(name) = 'x'::text)"],
	['case when c then a end > 0', '(CASE WHEN c THEN a ELSE NULL::integer END > 0)'],
	['a * price > 0', '(((a)::numeric * price) > (0)::numeric)'],
	['price * a > 0', '((price * (a)::numeric) > (0)::numeric)'],
	['number * price > 0', '(((number)::numeric * price) > (0)::numeric)'],
	['s * price > 0', '(((s)::numeric * price) > (0)::numeric)'],
	['a + id > 0', '((a + id) > 0)'],
	['a > price', '((a)::numeric > price)'],
	['a > 1.5', '((a)::numeric > 1.5)'],
	['a / 2.0 > 1', '(((a)::numeric / 2.0) > (1)::numeric)'],
	['r * price > 0', '((r * (price)::double precision) > (0)::double precision)'],
	['a * r > 0', '(((a)::double precision * r) > (0)::double precision)'],
	['price * dp > 0', '(((price)::double precision * dp) > (0)::double precision)'],
	['a between price and id', '(((a)::numeric >= price) AND (a <= id))'],
	['a::numeric / 2 > 1', '(((a)::numeric / (2)::numeric) > (1)::numeric)'],
	["vc in ('a','b')", "((vc)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))"],
	["vc not in ('a','b')", "((vc)::text <> ALL ((ARRAY['a'::character varying, 'b'::character varying])::text[]))"],
	["vc in ('a')", "((vc)::text = 'a'::text)"],
	["vc = any (array['a','b'])", "((vc)::text = ANY (ARRAY['a'::text, 'b'::text]))"],
	["v in ('a','b')", "((v)::text = ANY ((ARRAY['a'::character varying, 'b'::character varying])::text[]))"],
	["v in ('a')", "((v)::text = 'a'::text)"],
	["v = any (array['a','b'])", "((v)::text = ANY (ARRAY['a'::text, 'b'::text]))"],
	["name in ('a','b')", "(name = ANY (ARRAY['a'::text, 'b'::text]))"],
	["name in ('a')", "(name = 'a'::text)"],
	["bp in ('a','b')", "(bp = ANY (ARRAY['a'::bpchar, 'b'::bpchar]))"],
	["bp in ('a')", "(bp = 'a'::bpchar)"],
	["bp = any (array['a','b'])", "((bp)::text = ANY (ARRAY['a'::text, 'b'::text]))"],
	["a = '5'", '(a = 5)'],
	["dp = '1.50'", "(dp = '1.5'::double precision)"],
	['price = 1e3', "(price = '1000'::numeric)"],
	["created > '2026-01-01'", "(created > '2026-01-01 00:00:00+00'::timestamp with time zone)"],
	// The server has the time zone Europe/Kyiv.
	["created > '2026-01-01'", "(created > '2026-01-01 00:00:00+02'::timestamp with time zone)"],
	["d > '2026-01-01 00:00:00'", "(d > '2026-01-01'::date)"],
	["status::text = 'x'", "(status = 'x'::text)"],
	["v::text = 'x'", "((v)::text = 'x'::text)"],
	['a + b > 1.5', '(((a + b))::numeric > 1.5)'],
	['(a + b)::numeric / 2 > 1', '((((a + b))::numeric / (2)::numeric) > (1)::numeric)'],
	['a > 5::numeric', '((a)::numeric > (5)::numeric)'],
	['char_length(v) * 1.5 > 1', '(((char_length((v)::text))::numeric * 1.5) > (1)::numeric)'],
	['coalesce(a, price) > 1', '(COALESCE((a)::numeric, price) > (1)::numeric)'],
	['round(a) > 1', '(round((a)::double precision) > (1)::double precision)'],
	[
		"date_trunc('day', d) > '2026-01-01'",
		"(date_trunc('day'::text, (d)::timestamp with time zone) > '2026-01-01 00:00:00+00'::timestamp with time zone)",
	],
	[`data @> '{"b":1,"a":2}'`, `(data @> '{"a": 2, "b": 1}'::jsonb)`],
	["span > '1 day 3 second'", "(span > '1 day 00:00:03'::interval)"],
	['a::bigint * price > 0', '((((a)::bigint)::numeric * price) > (0)::numeric)'],
	["v::varchar(1) = 'a'", "(((v)::character varying(1))::text = 'a'::text)"],
];

const policies: readonly TextPair[] = [
	['exists (select 1 from t) and a > 0', '((EXISTS ( SELECT 1 FROM t t_1)) AND (a > 0))'],
	[
		'exists (select 1 from t where t.id > 0 and a > 0)',
		'(EXISTS ( SELECT 1 FROM t t_1 WHERE ((t_1.id > 0) AND (t_1.a > 0))))',
	],
	[
		"(select current_setting('x.y', true)) = name",
		"(( SELECT current_setting('x.y'::text, true) AS current_setting) = name)",
	],
	[
		'exists (select 1 from t as other where other.id = t.id)',
		'(EXISTS ( SELECT 1 FROM t other WHERE (other.id = t.id)))',
	],
	['name = current_user', '(name = CURRENT_USER)'],
];

const defaults: readonly (readonly [column: keyof typeof columnTypes, ...TextPair])[] = [
	['d', 'current_date::date', 'CURRENT_DATE'],
	['d', 'now()', 'now()'],
	['status', "'x'", "'x'::text"],
	['v', "'x'", "'x'::character varying"],
	['d', "'2026-01-01'", "'2026-01-01'::date"],
	['list', "'{}'", "'{}'::integer[]"],
	['list', 'array[1, 2]', 'ARRAY[1, 2]'],
	['a', '1 + 2', '(1 + 2)'],
	['id', "nextval('s'::regclass)", "nextval('s'::regclass)"],
	['c', 'TRUE', 'true'],
	['name', "upper('a') || 'b'", "(upper('a'::text) || 'b'::text)"],
	['price', '100', '100'],
	['data', `'{"some":"test"}'`, `'{"some": "test"}'::jsonb`],
	['span', "'1 day 3 second'", "'1 day 00:00:03'::interval"],
	['span', "'2 hours 30 min'", "'02:30:00'::interval"],
	['span', "'1 year 2 mons -3 days'", "'1 year 2 mons -3 days'::interval"],
	['created', "'2026-01-01'", "'2026-01-01 00:00:00+02'::timestamp with time zone"],
	['dp', "'1.50'", "'1.5'::double precision"],
	['spans', `'{"1 day 3 second",2 hours}'`, `'{"1 day 00:00:03",02:00:00}'::interval[]`],
];

const differentPairs: readonly (readonly [left: string, right: string, options: SameAstOptions])[] = [
	['a > 0', '(a >= 0)', {}],
	['a and b', '(a OR b)', {}],
	['"Email"', 'email', {}],
	['u.a', 'a', { table: 't' }],
	['(select f(1) as g)', '(select f(1))', {}],
	['a::integer', 'a', {}],
	['id::text', 'id', { columnTypes: { id: 'integer' } }],
	['id::text', 'id', {}],
	["'x'::text", "'y'::text", {}],
	['a + b', '(b + a)', {}],
	['now()', 'CURRENT_TIMESTAMP', {}],
	["'1 day'", "'2 days'", { type: 'interval' }],
	["'1 day'", "'24 hours'", { type: 'interval' }],
	['price * a > 0', '(((price)::integer * a) > 0)', { columnTypes }],
	['a / 2 > 1', '(((a)::numeric / (2)::numeric) > (1)::numeric)', { columnTypes }],
	['a * price > 0', '((((a)::numeric(3,1)) * price) > (0)::numeric)', { columnTypes }],
	[
		"vc in ('a','b')",
		"((vc)::text = ANY ((ARRAY['a'::character varying, 'c'::character varying])::text[]))",
		{ columnTypes },
	],
	["a = '5'", '(a = 6)', { columnTypes }],
	['id > 9007199254740993', "(id > '9007199254740992'::bigint)", { columnTypes }],
	["status = '2026-01-01'", "(status = '2026-01-01 00:00:00'::text)", { columnTypes }],
	["created > '2026-01-01'", "(created > '2026-01-02 00:00:00+00'::timestamp with time zone)", { columnTypes }],
	['(a + b) / 2 > 1', '((((a + b))::numeric / (2)::numeric) > (1)::numeric)', { columnTypes }],
	["a::text = '5'", '(a = 5)', { columnTypes }],
	["v::varchar(1) = 'a'", "((v)::text = 'a'::text)", { columnTypes }],
	["'5'", '5', { type: 'text' }],
	["'2026-01-01'", "'2026-01-01 00:00:00'::text", { type: 'text' }],
];

describe('isSameAst', () => {
	test.each(checks)('check: %s', (schema, stored) => {
		expect(isSameAst(schema, stored, ast.expression, { columnTypes, table: 't' })).toBe(true);
	});

	test.each(policies)('policy: %s', (schema, stored) => {
		expect(isSameAst(schema, stored, ast.expression, { columnTypes, table: 't' })).toBe(true);
	});

	test.each(defaults)('default of %s: %s', (column, schema, stored) => {
		expect(isSameAst(schema, stored, ast.expression, { type: columnTypes[column] })).toBe(true);
	});

	test.each(differentPairs)('%s is not %s', (left, right, options) => {
		expect(isSameAst(left, right, ast.expression, options)).toBe(false);
	});

	test('texts without SQL', () => {
		expect(isSameAst('', '  ', ast.with, { type: 'text' })).toBe(true);
		expect(isSameAst('', 'with a as (select 1)', ast.with)).toBe(false);
		expect(isSameAst('', 'with', ast.with)).toBe(false);
	});

	test('type names are compared by their canonical name', () => {
		expect(isSameAst('int', 'integer', ast.typeName)).toBe(true);
		expect(isSameAst('decimal(10, 2)', 'numeric(10,2)', ast.typeName)).toBe(true);
		expect(isSameAst('timestamptz(3)', 'timestamp(3) with time zone', ast.typeName)).toBe(true);
		expect(isSameAst('character varying(20)[]', 'varchar(20)[]', ast.typeName)).toBe(true);
		expect(isSameAst('numeric(6)', 'numeric(6,0)', ast.typeName)).toBe(true);
		expect(isSameAst('numeric(6)', 'numeric(6,1)', ast.typeName)).toBe(false);
		expect(isSameAst('varchar(20)', 'varchar(21)', ast.typeName)).toBe(false);
		expect(isSameAst('int', 'bigint', ast.typeName)).toBe(false);
	});

	test('the expression of an index is compared with the types of the columns', () => {
		const options = { columnTypes: { email: 'varchar' } };
		const definition = ast.indexElement.parts.expression;
		expect(isSameAst('abs(email)', 'abs((email)::text)', definition, { columnTypes: { email: 'integer' } })).toBe(
			false,
		);
		expect(isSameAst('lower(email)', 'lower((email)::text)', definition, options)).toBe(true);
		// Without the type of the column, the cast can be one that Postgres added.
		expect(isSameAst('lower(email)', 'lower((email)::text)', definition)).toBe(true);
		expect(isSameAst('lower(email)', 'upper(email)', definition, options)).toBe(false);
	});

	test('a renamed column', () => {
		expect(isSameAst('a is null and b is null', '"t"."a" is null and "t"."c" is null', ast.expression, {
			table: 't',
			renamedColumns: { b: 'c' },
		})).toBe(true);
		expect(isSameAst('a is null and b is null', 'a is null and c is null', ast.expression)).toBe(false);
	});

	const strictlySamePairs: readonly (readonly [left: string, right: string, options: SameAstOptions])[] = [
		['a > 0 and b < 5', '((A > 0)  AND ("b" < 5)) -- comment', {}],
		['a::numeric > 1', 'cast(a as numeric) > 1', {}],
		['a > 0', 'b > 0', { renamedColumns: { a: 'b' } }],
		['"t"."a" > 0', '"t"."b" > 0', { table: 't', renamedColumns: { a: 'b' } }],
		['a > b', 'b > a', { renamedColumns: { a: 'b', b: 'a' } }],
		[`'{"a": 1, "b": 2}'`, `'{"b":2,"a":1}'`, { type: 'jsonb' }],
		[`'{"a": 1, "b": 2}'`, `'{"b":2,"a":1}'`, { type: 'json' }],
		["'2026-01-01 10:00:00.26+00'", "'2026-01-01 10:00:00.260+00'", { type: 'timestamptz' }],
	];

	test.each(strictlySamePairs)('strict: %s is %s', (left, right, options) => {
		expect(isSameAst(left, right, ast.expression, { ...options, isStrict: true })).toBe(true);
	});

	const strictlyDifferentPairs: readonly (readonly [left: string, right: string, options: SameAstOptions])[] = [
		['"a" / 2::numeric > 1', '"a" / 2 > 1', {}],
		["v = 'a'", "v::varchar(1) = 'a'", { columnTypes: { v: 'text' } }],
		["'x'::text", "'x'", { type: 'text' }],
		["'5'", '5', { type: 'integer' }],
		["'1 day 3 second'", "'1 day 00:00:03'", { type: 'interval' }],
		["'2026-01-01 10:00:00.26+00'", "'2026-01-01 10:00:00.261+00'", { type: 'timestamptz' }],
		['a in (1)', 'a = 1', {}],
		['a between 1 and 5', 'a >= 1 and a <= 5', {}],
		['"t"."a" > 0', 'a > 0', { table: 't' }],
		['u.a > 0', 'u.b > 0', { table: 't', renamedColumns: { a: 'b' } }],
		['a > b', 'a > b', { renamedColumns: { a: 'b', b: 'a' } }],
	];

	test.each(strictlyDifferentPairs)('strict: %s is not %s', (left, right, options) => {
		expect(isSameAst(left, right, ast.expression, { ...options, isStrict: true })).toBe(false);
	});

	test('texts that do not parse are compared as texts', () => {
		expect(isSameAst('a +', ' a + ', ast.expression)).toBe(true);
		expect(isSameAst('a +', 'a', ast.expression)).toBe(false);
	});

	test('each text that does not parse is reported', () => {
		const reportsOf = (left: string, right: string) => {
			const reports: SqlParseError[] = [];
			isSameAst(left, right, ast.expression, { onParseError: (error) => reports.push(error) });
			return reports;
		};
		expect(reportsOf('(age > 1', 'age > 1 )')).toStrictEqual([
			{ text: '(age > 1', message: 'syntax error at end of input', offset: 8 },
			{ text: 'age > 1 )', message: 'syntax error at or near ")"', offset: 8 },
		]);
		expect(reportsOf('age > 1', '(age > 1)')).toStrictEqual([]);
	});

	test('an error while the tree is built is reported', () => {
		const reports: SqlParseError[] = [];
		// The parser package can throw for a statement that it does not support, but no known text of an expression does it.
		const definition = {
			...ast.expression,
			build: () => {
				throw new Error('no builder');
			},
		};
		expect(isSameAst('a', 'a', definition, { onParseError: (error) => reports.push(error) })).toBe(true);
		expect(reports[0]).toStrictEqual({ text: 'a', message: 'no builder', offset: null });
	});

	test('a default is compared by its value for the types that Postgres stores as a value', () => {
		const isSame = (type: string, left: string, right: string) => isSameAst(left, right, ast.expression, { type });
		expect(isSame('jsonb', `'{"a": 1, "b": 2}'`, `'{"b":2,"a":1}'`)).toBe(true);
		expect(isSame('jsonb', `'{"a": 9007199254740993}'`, `'{"a": 9007199254740992}'`)).toBe(false);
		expect(isSame('jsonb', `'{"a": 9007199254740993, "b": 2}'`, `'{"b":2,"a":9007199254740993}'`)).toBe(true);
		expect(isSame('jsonb', `'{"a": 9007199254740993}'`, `'{"a": "9007199254740993"}'`)).toBe(false);
		expect(isSame('json', `'{"a": 1}'`, `'{"a":1}'`)).toBe(true);
		expect(isSame('jsonb[]', String.raw`'{"{\"a\": 1, \"b\": 2}"}'`, String.raw`'{"{\"b\":2,\"a\":1}"}'`)).toBe(true);
		const timestamp = 'timestamp(4) with time zone';
		expect(isSame(timestamp, "'2025-05-23 09:53:53.115+00'", "'2025-05-23 12:53:53.115+03:00'")).toBe(true);
		expect(isSame('timestamptz', "'2026-12-21 14:19:34.46+00'", "'2026-12-21 14:19:34.460+00'")).toBe(true);
		expect(isSame('timestamptz', "'2026-12-21 14:19:34.123456+00'", "'2026-12-21 14:19:34.123457+00'")).toBe(false);
		expect(isSame('timestamptz[]', `'{"2025-05-23 09:53:53.115+00"}'`, `'{"2025-05-23 12:53:53.115+03:00"}'`)).toBe(
			true,
		);
		expect(isSame('time with time zone', "'12:00+00'", "'12:00:00+00'")).toBe(true);
		expect(isSame('time with time zone', "'12:00+00'", "'12:01+00'")).toBe(false);
	});
});
