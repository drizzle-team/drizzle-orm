// $assert says whether a prebuilt query's SQL fits a call: whether drizzle, given a value in a slot, binds it as the
// one parameter the build's placeholder stands for. Each slot here is built through drizzle twice, with the value
// and with the build's placeholder, for every kind of value; $assert must be true exactly when both give the same
// SQL and, with the value filled in, the same parameters. Where drizzle throws, it must be false: the call site then
// runs the query as written, and that throws the same error it always did.
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, test } from 'vitest';
import type { Column } from '~/column.ts';
import { is } from '~/entity.ts';
import {
	between,
	defineRelations,
	EmptyFilter,
	eq,
	gt,
	gte,
	ilike,
	inArray,
	like,
	lt,
	lte,
	ne,
	notBetween,
	notIlike,
	notInArray,
	notLike,
	Param,
	Placeholder,
	sql,
} from '~/index.ts';
import { customType, integer, pgEnum, pgTable, text } from '~/pg-core/index.ts';
import { drizzle } from '~/postgres/index.ts';
import { $assert, type PrebuiltSlot, prebuiltSlots } from '~/prebuilt.ts';
import { fillPlaceholders, type Query } from '~/sql/sql.ts';

const mood = pgEnum('mood', ['ok', 'sad']);
// a column whose encoder changes the value: where drizzle doesn't encode by the column (like()), neither may the build
const loud = customType<{ data: string; driverData: string }>({
	dataType: () => 'text',
	toDriver: (v) => v.toUpperCase(),
});
const t = pgTable('t', {
	id: integer().primaryKey(),
	name: text(),
	age: integer(),
	tags: text().array(),
	shout: loud(),
});
const r = pgTable('r', { id: integer().primaryKey(), tId: integer() });
const relations = defineRelations({ t, r }, (h) => ({ t: { rs: h.many.r({ from: h.t.id, to: h.r.tId }) } }));
const db = drizzle.mock({ relations });

const P = 'p';
const ph = () => sql.placeholder(P);
/** the build's placeholder where an operator's column encodes the value (the plugin's evaluate.ts does the same) */
const encoded = (col: Column) => new Param(ph(), col);

type Slot = {
	/** the query with the value in the slot */
	real: (v: unknown) => { toSQL(): Query };
	/** the same query with the build's placeholder there */
	prebuilt: () => { toSQL(): Query };
	/** a relational filter's column: the build leaves the placeholder bare there and encodes the value by it */
	column?: Column;
};

const select = (where: unknown) => db.select({ id: t.id }).from(t).where(where as never);
const op = (f: (c: never, v: never) => unknown, col: Column = t.age): Slot => ({
	real: (v) => select(f(col as never, v as never)),
	prebuilt: () => select(f(col as never, encoded(col) as never)),
});
const rel = (filter: (v: unknown) => object, column?: Column): Slot => ({
	real: (v) => db.query.t.findMany({ where: filter(v) as never }),
	prebuilt: () => db.query.t.findMany({ where: filter(ph()) as never }),
	column,
});
const relOp = (name: string, col: 'age' | 'tags') => rel((v) => ({ [col]: { [name]: v } }), t[col]);
/** like(): the value goes into the SQL as a sql`` substitution does, unencoded, and so does the build's placeholder */
const raw = (f: (c: never, v: never) => unknown): Slot => ({
	real: (v) => select(f(t.shout as never, v as never)),
	prebuilt: () => select(f(t.shout as never, ph() as never)),
});
const relRaw = (name: string) => rel((v) => ({ shout: { [name]: v } }));

const slots: Record<PrebuiltSlot, Slot> = {
	eq: op(eq),
	ne: op(ne),
	gt: op(gt),
	gte: op(gte),
	lt: op(lt),
	lte: op(lte),
	between: {
		real: (v) => select(between(t.age, v as never, 9)),
		prebuilt: () => select(between(t.age, encoded(t.age), 9)),
	},
	notBetween: {
		real: (v) => select(notBetween(t.age, v as never, 9)),
		prebuilt: () => select(notBetween(t.age, encoded(t.age), 9)),
	},
	inArray: {
		real: (v) => select(inArray(t.age, [v, 9] as never)),
		prebuilt: () => select(inArray(t.age, [encoded(t.age), 9] as never)),
	},
	notInArray: {
		real: (v) => select(notInArray(t.age, [v, 9] as never)),
		prebuilt: () => select(notInArray(t.age, [encoded(t.age), 9] as never)),
	},
	like: raw(like as never),
	notLike: raw(notLike as never),
	ilike: raw(ilike as never),
	notIlike: raw(notIlike as never),
	sql: { real: (v) => select(sql`${t.id} = ${v}`), prebuilt: () => select(sql`${t.id} = ${ph()}`) },
	param: {
		real: (v) => select(sql`${t.id} = any(${sql.param(v)})`),
		prebuilt: () => select(sql`${t.id} = any(${ph()})`),
	},
	limit: { real: (v) => select(undefined).limit(v as never), prebuilt: () => select(undefined).limit(ph()) },
	offset: { real: (v) => select(undefined).offset(v as never), prebuilt: () => select(undefined).offset(ph()) },
	set: {
		real: (v) => db.update(t).set({ name: v as never }).where(eq(t.id, 1)),
		prebuilt: () => db.update(t).set({ name: ph() }).where(eq(t.id, 1)),
	},
	values: {
		real: (v) => db.insert(t).values({ id: 1, name: v as never }),
		prebuilt: () => db.insert(t).values({ id: 1, name: ph() }),
	},
	'rel.column': rel((v) => ({ age: v }), t.age),
	'rel.eq': relOp('eq', 'age'),
	'rel.ne': relOp('ne', 'age'),
	'rel.gt': relOp('gt', 'age'),
	'rel.gte': relOp('gte', 'age'),
	'rel.lt': relOp('lt', 'age'),
	'rel.lte': relOp('lte', 'age'),
	'rel.like': relRaw('like'),
	'rel.notLike': relRaw('notLike'),
	'rel.ilike': relRaw('ilike'),
	'rel.notIlike': relRaw('notIlike'),
	'rel.arrayOverlaps': relOp('arrayOverlaps', 'tags'),
	'rel.arrayContained': relOp('arrayContained', 'tags'),
	'rel.arrayContains': relOp('arrayContains', 'tags'),
	'rel.in': rel((v) => ({ age: { in: [v, 9] } }), t.age),
	'rel.notIn': rel((v) => ({ age: { notIn: [v, 9] } }), t.age),
	'rel.limit': {
		real: (v) => db.query.t.findMany({ limit: v as never }),
		prebuilt: () => db.query.t.findMany({ limit: ph() }),
	},
	'rel.offset': {
		real: (v) => db.query.t.findMany({ offset: v as never }),
		prebuilt: () => db.query.t.findMany({ offset: ph() }),
	},
};

// every kind of value a call can pass: plain data, and every drizzle object that can stand where a value goes
const values: Array<[string, unknown]> = [
	['undefined', undefined],
	['null', null],
	['0', 0],
	['7', 7],
	["'x'", 'x'],
	["''", ''],
	['true', true],
	['7n', 7n],
	['a Date', new Date(0)],
	['bytes', new Uint8Array([1, 2])],
	['[]', []],
	["['x']", ['x']],
	["['x', 'y']", ['x', 'y']],
	['{}', {}],
	['{ gt: 1 }', { gt: 1 }],
	['EmptyFilter', EmptyFilter],
	['a column', t.age],
	['a table', t],
	['sql``', sql`1`],
	['sql.raw()', sql.raw('1')],
	['sql.identifier()', sql.identifier('x')],
	['an aliased sql``', sql`1`.as('a')],
	['a placeholder', sql.placeholder('q')],
	['a Param', new Param(7)],
	['a subquery', db.select({ id: t.id }).from(t).as('s')],
	['a pg enum', mood],
];

const attempt = <T>(f: () => T): { ok: true; value: T } | { ok: false; error: unknown } => {
	try {
		return { ok: true, value: f() };
	} catch (error) {
		return { ok: false, error };
	}
};

type Codecs = { codecsOf(c: Column): { normalizeParam?: (v: unknown, dims?: number) => unknown } | undefined };
const codecs = (db as unknown as { dialect: { codecs?: Codecs } }).dialect.codecs;

/** the prebuilt query's parameters with `v` in the placeholder's place, encoded as the prebuilt query does */
function filled(query: Query, v: unknown, column: Column | undefined): unknown[] {
	return query.params.map((p) => {
		if (is(p, Placeholder) && column) {
			// the relational filter's bare placeholder: encoded by the column, as the plugin's runtime does
			const normalize = codecs?.codecsOf(column)?.normalizeParam;
			const param = new Param(p, column);
			param.codec = normalize ? (x) => normalize(x, (column as { dimensions?: number }).dimensions) : undefined;
			return fillPlaceholders([param], { [P]: v })[0];
		}
		return fillPlaceholders([p], { [P]: v })[0];
	});
}

/** $assert's verdict for `v` in the slot, against what drizzle does with it */
function check(name: PrebuiltSlot, slot: Slot, v: unknown, encoder?: Column): void {
	const prebuilt = slot.prebuilt().toSQL();
	// what awaiting it sends: its SQL and its parameters, placeholders filled (with none: a call passes no values)
	const real = attempt(() => {
		const q = slot.real(v).toSQL();
		return { sql: q.sql, params: fillPlaceholders(q.params, {}) };
	});
	const verdict = $assert(name, v, encoder);
	if (!real.ok) {
		// drizzle rejects it: the call must run the query as written, which throws as it always did
		expect(verdict).toBe(false);
		return;
	}
	const same = attempt(() => isDeepStrictEqual(real.value.params, filled(prebuilt, v, slot.column)));
	const fits = real.value.sql === prebuilt.sql && same.ok && same.value;
	expect({ sql: real.value.sql, verdict }).toStrictEqual({ sql: real.value.sql, verdict: fits });
}

describe.each(prebuiltSlots)('%s', (name) => {
	const slot = slots[name];

	test('the build gives the slot one parameter', () => {
		const { params } = slot.prebuilt().toSQL();
		expect(params.filter((p) => is(p, Placeholder) || (is(p, Param) && is(p.value, Placeholder)))).toHaveLength(1);
	});

	test.each(values)('%s', (_, v) => check(name, slot, v));
});

test('every slot has a case here', () => {
	expect(Object.keys(slots).sort()).toStrictEqual([...prebuiltSlots].sort());
});

// a custom type's toDriver may write SQL for a value, which then is query text; or throw, as drizzle builds the query
describe('a value a custom type encodes', () => {
	const point = customType<{ data: [number, number]; driverData: string }>({
		dataType: () => 'point',
		toDriver: (v) => (v[0] === 0 ? `(${v.join(',')})` : sql`point(${v[0]}, ${v[1]})` as never),
	});
	const g = pgTable('g', { id: integer().primaryKey(), at: point() });
	const encodedBy: Partial<Record<PrebuiltSlot, Slot>> = {
		eq: {
			real: (v) => db.select({ id: g.id }).from(g).where(eq(g.at, v as never)),
			prebuilt: () => db.select({ id: g.id }).from(g).where(eq(g.at, new Param(ph(), g.at) as never)),
		},
		set: {
			real: (v) => db.update(g).set({ at: v as never }).where(eq(g.id, 1)),
			prebuilt: () => db.update(g).set({ at: ph() as never }).where(eq(g.id, 1)),
		},
		values: {
			real: (v) => db.insert(g).values({ id: 1, at: v as never }),
			prebuilt: () => db.insert(g).values({ id: 1, at: ph() as never }),
		},
	};
	const cases: Array<[string, unknown]> = [
		['a value it writes as SQL', [1, 2]],
		['a value it writes as a string', [0, 2]],
		['a value it throws on', 7],
		['null', null],
		['undefined', undefined],
	];
	for (const [name, slot] of Object.entries(encodedBy) as Array<[PrebuiltSlot, Slot]>) {
		test.each(cases)(`${name}: %s`, (_, v) => check(name, slot, v, g.at));
	}
});
