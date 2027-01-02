// Throwaway: a JS literal in an insert … select, per column type. For each column, insert the value
//   values   .values({ col: v })                              the reference
//   bare     select ${v}                                      what a literal would be with no help
//   encoded  select ${sql.param(v, column)}                   the column's encoder, no cast
//   cast     select ${sql.param(v, column)}::<column type>    the column's encoder and type
// and compare what is read back with the reference.
//   bun --preload ../precompile/preload.ts literal-lab.ts
import { type AnyColumn, sql } from 'drizzle-orm';
import {
	bigint,
	boolean,
	customType,
	date,
	doublePrecision,
	integer,
	jsonb,
	numeric,
	pgEnum,
	pgTable,
	serial,
	smallint,
	text,
	timestamp,
	uuid,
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
const mood = pgEnum('lit_lab_mood', ['sad', 'ok', 'happy']);
const t = pgTable('lit_lab', {
	id: serial().primaryKey(),
	int: integer(),
	small: smallint(),
	big: bigint({ mode: 'bigint' }),
	bigNum: bigint('big_num', { mode: 'number' }),
	num: numeric(),
	dbl: doublePrecision(),
	bool: boolean(),
	ts: timestamp(),
	tstz: timestamp({ withTimezone: true }),
	day: date(),
	id2: uuid(),
	doc: jsonb(),
	tags: text().array(),
	nums: integer().array(),
	mood: mood(),
	txt: text(),
	pt: point(),
});

const cases: [keyof typeof t.$inferInsert, unknown][] = [
	['int', 42],
	['small', 7],
	['big', 9007199254740993n],
	['bigNum', 42],
	['num', '1.50'],
	['dbl', 1.5],
	['bool', true],
	['ts', new Date('2026-12-24T10:00:00.123Z')],
	['tstz', new Date('2026-12-24T10:00:00.123Z')],
	['day', '2026-12-24'],
	['id2', '6f1c3d2e-8a4b-4c5d-9e6f-7a8b9c0d1e2f'],
	['doc', { a: 1, b: [true, null] }],
	['tags', ['x', 'y']],
	['nums', [1, 2]],
	['mood', 'happy'],
	['txt', null],
	['int', null],
	['doc', [1, 2]],
	['doc', 'hello'],
	['pt', { x: 1, y: 2 }],
];

await db.execute(sql`drop table if exists ${t}`);
await db.execute(sql`drop type if exists ${mood}`);
await db.execute(sql`create type ${mood} as enum ('sad', 'ok', 'happy')`);
await db.execute(sql`create table ${t} (
	id serial primary key, int integer, small smallint, big bigint, big_num bigint, num numeric,
	dbl double precision, bool boolean, ts timestamp, tstz timestamptz, day date, id2 uuid, doc jsonb,
	tags text[], nums integer[], mood ${mood}, txt text, pt text)`);

const show = (v: unknown) =>
	JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x instanceof Date ? x.toISOString() : x));
// a one-row source for the selects
const one = pgTable('lit_lab_one', { x: integer() });
await db.execute(sql`drop table if exists ${one}`);
await db.execute(sql`create table ${one} (x integer)`);
await db.insert(one).values({ x: 1 });

for (const [key, value] of cases) {
	const col = t[key] as AnyColumn;
	const type = sql.raw(col.getSQLType());
	const variants = {
		values: () => db.insert(t).values({ [key]: value }).returning({ id: t.id }),
		bare: () =>
			db.insert(t).select((qb) => qb.select({ [key]: sql`${value}` } as never).from(one))
				.returning({ id: t.id }),
		encoded: () =>
			db.insert(t).select((qb) => qb.select({ [key]: sql`${sql.param(value, col)}` } as never).from(one))
				.returning({ id: t.id }),
		cast: () =>
			db.insert(t).select((qb) => qb.select({ [key]: sql`${sql.param(value, col)}::${type}` } as never).from(one))
				.returning({ id: t.id }),
		'encoded distinct': () =>
			db.insert(t).select((qb) => qb.selectDistinct({ [key]: sql`${sql.param(value, col)}` } as never).from(one))
				.returning({ id: t.id }),
		'cast distinct': () =>
			db.insert(t).select((qb) =>
				qb.selectDistinct({ [key]: sql`${sql.param(value, col)}::${type}` } as never).from(one)
			).returning({ id: t.id }),
	};
	let reference = '';
	const out: string[] = [];
	for (const [name, run] of Object.entries(variants)) {
		try {
			const [r] = await run();
			const [back] = await db.select({ v: col }).from(t).where(sql`${t.id} = ${r!.id}`);
			const s = show(back!.v);
			if (name === 'values') reference = s;
			out.push(name === 'values' ? s : s === reference ? 'same' : `DIFFERS: ${s}`);
		} catch (e) {
			const m = (e as { cause?: { message?: string } }).cause?.message ?? (e as Error).message;
			out.push(`ERROR: ${m.split('\n')[0]!.slice(0, 70)}`);
		}
	}
	console.log(`${String(key).padEnd(7)} ${col.getSQLType().padEnd(12)} ${show(value).padEnd(40)} | ${out.join(' | ')}`);
}

await db.execute(sql`drop table if exists ${t}, ${one}`);
await db.execute(sql`drop type if exists ${mood}`);
process.exit(0);
