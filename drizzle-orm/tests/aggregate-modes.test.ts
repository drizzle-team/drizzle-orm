// count, sum and avg say what they return: a number (exact up to 2^53 - 1, past it an error) or a bigint. Plain
// count() is a number, and throws past 2^53 - 1 rather than return a wrong one.
import { expect, test } from 'vitest';
import { avg, count, countDistinct, sum, sumDistinct } from '~/index.ts';
import { integer, pgTable } from '~/pg-core/index.ts';
import { drizzle } from '~/postgres/index.ts';
import type { SQL } from '~/sql/sql.ts';

const t = pgTable('t', { id: integer().primaryKey(), n: integer() });

const decode = (aggregate: SQL<unknown>, value: unknown) => aggregate.decoder.mapFromDriverValue(value);
const PAST = '9007199254740993'; // 2^53 + 1

test('count() and count.num() are numbers, and throw past 2^53 - 1', () => {
	for (const c of [count(), count.num(), countDistinct(t.id), countDistinct.num(t.id)]) {
		expect(decode(c, '42')).toBe(42);
		expect(decode(c, 42n)).toBe(42);
		expect(decode(c, 42)).toBe(42);
		expect(() => decode(c, PAST)).toThrow(/past Number.MAX_SAFE_INTEGER.*\.big\(\)/);
		expect(() => decode(c, 2 ** 53)).toThrow(/past Number.MAX_SAFE_INTEGER/);
	}
	expect(decode(count(), String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
});

test('count.big() is an exact bigint, and throws on a number a driver already rounded', () => {
	for (const c of [count.big(), countDistinct.big(t.id)]) {
		expect(decode(c, PAST)).toBe(9007199254740993n);
		expect(decode(c, 9007199254740993n)).toBe(9007199254740993n);
		expect(decode(c, 42)).toBe(42n);
		expect(() => decode(c, 2 ** 53 + 2)).toThrow(/as a number, past Number.MAX_SAFE_INTEGER/);
	}
});

test('sum.num() throws on an integer past 2^53 - 1, and lets a fraction round', () => {
	for (const s of [sum.num(t.n), sumDistinct.num(t.n)]) {
		expect(decode(s, '12')).toBe(12);
		expect(decode(s, '12.5')).toBe(12.5);
		expect(decode(s, 12.5)).toBe(12.5);
		expect(decode(s, 12n)).toBe(12);
		expect(decode(s, '90071992547409930.25')).toBe(Number('90071992547409930.25'));
		expect(decode(s, null)).toBe(null);
		expect(() => decode(s, PAST)).toThrow(/\.num\(\) returned 9007199254740993/);
		expect(() => decode(s, 9007199254740993n)).toThrow(/past Number.MAX_SAFE_INTEGER/);
	}
});

test('sum.big() is an exact bigint of an integer sum, and throws on a fraction', () => {
	for (const s of [sum.big(t.n), sumDistinct.big(t.n)]) {
		expect(decode(s, PAST)).toBe(9007199254740993n);
		expect(decode(s, '-7')).toBe(-7n);
		expect(decode(s, null)).toBe(null);
		expect(() => decode(s, '12.5')).toThrow(/not an integer: use sum(Distinct)?\.num\(\)/);
		expect(() => decode(s, 12.5)).toThrow(/not an integer/);
	}
});

test('plain sum() and avg() keep the exact digits; avg.num() is a number', () => {
	expect(decode(sum(t.n), PAST)).toBe(PAST);
	expect(decode(avg(t.n), '2.5000000000000000')).toBe('2.5000000000000000');
	expect(decode(avg.num(t.n), '2.5000000000000000')).toBe(2.5);
	expect(decode(avg.num(t.n), null)).toBe(null);
});

const shapeOf = (query: unknown) => (query as { _prepare(): { shape: unknown } })._prepare().shape as [string, any][];

test('drizzle-orm/postgres declares counts as int8, so their mappers are known before the result', () => {
	const db = drizzle.mock();
	const shape = shapeOf(
		db.select({ a: count(), b: count.num(t.id), c: count.big(), d: countDistinct.big(t.id), e: sum.num(t.n) }).from(t),
	);
	expect(shape.map(([key, leaf]) => [key, typeof leaf === 'string' ? leaf : leaf.type])).toEqual([
		['a', 'int8:number'],
		['b', 'int8:number'],
		['c', 'int8:bigint'],
		['d', 'int8:bigint'],
		// sum's type depends on the database: in Postgres sum(int4) is int8, in CockroachDB it is decimal
		['e', 'unknown'],
	]);
	// a number count still goes through the check
	expect(() => shape[0]![1].fn(2 ** 53)).toThrow(/past Number.MAX_SAFE_INTEGER/);
	// a count's leaf is shared, so the shape memo still hits for a builder made per call
	const counted = () => db.select({ n: count() }).from(t);
	expect(shapeOf(counted())).toBe(shapeOf(counted()));
});
