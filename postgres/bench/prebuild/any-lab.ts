// `= any($1)` as inArray, per column type. Three rows hold a, b, c in every column (and a fourth holds nulls); each
// variant looks for [a, b, absent] and must find the rows inArray finds:
//   inArray      col in ($1, $2, $3)                          the reference
//   bare         col = any(${sql.param(list)})                the list as is, no column encoder, no type
//   encoded      col = any(${sql.param(list.map(encode))})    each item through the column's encoder (jsonb: its JSON text)
//   cast         … = any(${encoded}::<type>[])                plus the column's array type
//   not          notInArray vs col <> all(encoded::<type>[])
//   bun --preload ../precompile/preload.ts any-lab.ts
import { type AnyColumn, inArray, notInArray, type SQL, sql } from 'drizzle-orm';
import {
	bigint,
	boolean,
	bytea,
	char,
	customType,
	date,
	doublePrecision,
	inet,
	integer,
	interval,
	json,
	jsonb,
	numeric,
	pgEnum,
	pgTable,
	real,
	serial,
	smallint,
	text,
	time,
	timestamp,
	uuid,
	varchar,
} from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres';

const db = drizzle({
	connection: { path: '/tmp/postgres_sock/.s.PGSQL.54329', user: 'postgres', database: 'testdb', password: '', max: 1 },
});

// a custom type stored as text 'x,y'
const point = customType<{ data: { x: number; y: number }; driverData: string }>({
	dataType: () => 'text',
	toDriver: (v) => `${v.x},${v.y}`,
	fromDriver: (s) => {
		const [x, y] = s.split(',').map(Number);
		return { x: x!, y: y! };
	},
});
const mood = pgEnum('any_lab_mood', ['sad', 'ok', 'happy']);
const t = pgTable('any_lab', {
	id: serial().primaryKey(),
	int: integer(),
	small: smallint(),
	big: bigint({ mode: 'bigint' }),
	bigNum: bigint('big_num', { mode: 'number' }),
	num: numeric(),
	dbl: doublePrecision(),
	rl: real(),
	bool: boolean(),
	ts: timestamp(),
	tsStr: timestamp('ts_str', { mode: 'string' }),
	tstz: timestamp({ withTimezone: true }),
	day: date(),
	dayDate: date('day_date', { mode: 'date' }),
	tm: time(),
	iv: interval(),
	id2: uuid(),
	ip: inet(),
	txt: text(),
	vc: varchar({ length: 20 }),
	ch: char({ length: 3 }),
	mood: mood(),
	doc: jsonb(),
	js: json(),
	bin: bytea(),
	tags: text().array(),
	nums: integer().array(),
	pt: point(),
});
type Key = Exclude<keyof typeof t.$inferInsert, 'id'>;

const d = (s: string) => new Date(s);
// [a, b, c] stored in rows 1..3, then the value looked for that no row has
const cases: [Key, unknown[], unknown][] = [
	['int', [1, 2, 3], 99],
	['small', [1, 2, 3], 99],
	['big', [9007199254740993n, 2n, 3n], 99n],
	['bigNum', [1, 2, 3], 99],
	['num', ['1.50', '2.25', '3'], '9.9'],
	['dbl', [1.5, 2.25, 3], 9.9],
	['rl', [1.5, 2.25, 3], 9.9],
	['bool', [true, false, false], null],
	[
		'ts',
		[d('2026-12-24T10:00:00.123Z'), d('2026-12-25T10:00:00Z'), d('2026-12-26T10:00:00Z')],
		d('2020-01-01T00:00:00Z'),
	],
	['tsStr', ['2026-12-24 10:00:00.123', '2026-12-25 10:00:00', '2026-12-26 10:00:00'], '2020-01-01 00:00:00'],
	[
		'tstz',
		[d('2026-12-24T10:00:00.123Z'), d('2026-12-25T10:00:00Z'), d('2026-12-26T10:00:00Z')],
		d('2020-01-01T00:00:00Z'),
	],
	['day', ['2026-12-24', '2026-12-25', '2026-12-26'], '2020-01-01'],
	['dayDate', [d('2026-12-24'), d('2026-12-25'), d('2026-12-26')], d('2020-01-01')],
	['tm', ['10:00:00', '11:30:00', '12:00:00'], '23:59:59'],
	['iv', ['1 day', '2 hours', '3 minutes'], '9 days'],
	['id2', [
		'6f1c3d2e-8a4b-4c5d-9e6f-7a8b9c0d1e2f',
		'00000000-0000-0000-0000-000000000002',
		'00000000-0000-0000-0000-000000000003',
	], '00000000-0000-0000-0000-000000000099'],
	['ip', ['10.0.0.1', '::1', '192.168.1.0/24'], '8.8.8.8'],
	['txt', ['plain', 'a,"b"\\c {x} NULL', 'NULL'], 'absent'],
	['txt', ['', ' spaced ', 'üñí'], 'absent'],
	['vc', ['a', 'b,c', 'NULL'], 'absent'],
	['ch', ['a', 'bb', 'ccc'], 'zz'],
	['mood', ['sad', 'ok', 'happy'], 'happy'],
	['doc', [{ a: 1 }, { b: [true, null] }, { c: 'x' }], { z: 0 }],
	['doc', [[1, 2], 'str', 3], [9]],
	['js', [{ a: 1 }, { b: 2 }, { c: 3 }], { z: 0 }],
	['bin', [Buffer.from([1, 2]), Buffer.from([3]), Buffer.from([4])], Buffer.from([9])],
	['tags', [['x', 'y'], ['z'], ['w']], ['q']],
	['nums', [[1, 2], [3], [4]], [9]],
	['pt', [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }], { x: 9, y: 9 }],
];

await db.execute(sql`drop table if exists ${t}`);
await db.execute(sql`drop type if exists ${mood}`);
await db.execute(sql`create type ${mood} as enum ('sad', 'ok', 'happy')`);
await db.execute(sql`create table ${t} (
	id serial primary key, int integer, small smallint, big bigint, big_num bigint, num numeric, dbl double precision,
	rl real, bool boolean, ts timestamp, ts_str timestamp, tstz timestamptz, day date, day_date date, tm time, iv interval,
	id2 uuid, ip inet, txt text, vc varchar(20), ch char(3), mood ${mood}, doc jsonb, js json, bin bytea, tags text[],
	nums integer[], pt text)`);

const show = (v: unknown) =>
	JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x instanceof Date ? x.toISOString() : x));
const err = (e: unknown) => {
	const m = (e as { cause?: { message?: string } }).cause?.message ?? (e as Error).message;
	return `ERROR: ${m.split('\n')[0]!.slice(0, 60)}`;
};
const ids = async (where: SQL) => {
	const rows = await db.select({ id: t.id }).from(t).where(where).orderBy(t.id);
	return rows.map((r) => r.id).join(',') || '-';
};

const counts: Record<string, number> = {};
for (const [key, vals, absent] of cases) {
	await db.delete(t);
	await db.execute(sql`alter sequence any_lab_id_seq restart`);
	for (const v of vals) await db.insert(t).values({ [key]: v });
	await db.insert(t).values({});
	const col = t[key] as AnyColumn;
	const list = [vals[0], vals[1], absent];
	// jsonb has no encoder (the driver writes objects as JSON); inside an array a JS array would turn into a sub-array,
	// so each item goes as its JSON text
	const encoded = list.map((v) =>
		v === null ? null : col.getSQLType() === 'jsonb' ? JSON.stringify(v) : col.mapToDriverValue(v)
	);
	const arrayType = sql.raw(`${col.getSQLType()}[]`);
	const variants: Record<string, () => SQL> = {
		bare: () => sql`${col} = any(${sql.param(list)})`,
		encoded: () => sql`${col} = any(${sql.param(encoded)})`,
		cast: () => sql`${col} = any(${sql.param(encoded)}::${arrayType})`,
	};
	let reference = '';
	const out: string[] = [];
	try {
		reference = await ids(inArray(col, list));
		out.push(reference);
	} catch (e) {
		out.push(err(e));
	}
	for (const [name, where] of Object.entries(variants)) {
		let cell: string;
		try {
			const got = await ids(where());
			cell = got === reference ? 'same' : `DIFFERS: ${got}`;
		} catch (e) {
			cell = err(e);
		}
		counts[`${name} ${cell.split(':')[0]}`] = (counts[`${name} ${cell.split(':')[0]}`] ?? 0) + 1;
		out.push(cell);
	}
	try {
		const a = await ids(notInArray(col, list));
		const b = await ids(sql`${col} <> all(${sql.param(encoded)}::${arrayType})`);
		out.push(a === b ? `same (${a})` : `DIFFERS: ${a} vs ${b}`);
	} catch (e) {
		out.push(err(e));
	}
	console.log(
		`${String(key).padEnd(7)} ${col.getSQLType().padEnd(16)} ${show(list).slice(0, 50).padEnd(50)} | ${
			out.join(' | ')
		}`,
	);
}
console.log(counts);

await db.execute(sql`drop table if exists ${t}`);
await db.execute(sql`drop type if exists ${mood}`);
process.exit(0);
