import { type AnyColumn, Column } from '~/column.ts';
import { is } from '~/entity.ts';
import { DrizzleError } from '~/errors.ts';
import { type DriverValueDecoder, type SQL, sql, type SQLWrapper } from '../sql.ts';

// Integer results come from the database as bigints, digit strings or numbers, depending on the dialect and the
// driver. `number` results are exact only up to Number.MAX_SAFE_INTEGER (2^53 - 1): past it they throw rather than
// return a wrong number. Any value past it converts to a number past it, so the check also catches a driver that
// already converted the value to an inexact number.
const INTEGER = /^-?\d+$/;

function exactNumber(name: string) {
	return (value: unknown): number | null => {
		if (value === null) return null;
		const n = Number(value);
		if (Number.isSafeInteger(n)) return n;
		// a number from the driver is already rounded: its digits are not the count's
		const shown = typeof value === 'number' ? `about ${value}` : String(value);
		throw new DrizzleError({
			message: `${name}() returned ${shown}, past Number.MAX_SAFE_INTEGER, where a number is no longer exact: `
				+ `use ${name}.big() to get a bigint`,
		});
	};
}

function exactBigint(name: string) {
	return (value: unknown): bigint | null => {
		if (value === null) return null;
		if (typeof value === 'bigint') return value;
		if (typeof value === 'number' ? Number.isSafeInteger(value) : INTEGER.test(String(value))) {
			return BigInt(value as number | string);
		}
		throw new DrizzleError({
			message: typeof value === 'number' && Number.isInteger(value)
				? `${name}.big() got ${value} from the driver as a number, past Number.MAX_SAFE_INTEGER, where it is no `
					+ 'longer exact: have the driver return big integers as strings or bigints'
				: `${name}.big() got ${value}, which is not an integer: use ${name}.num() for a number`,
		});
	};
}

/** A number, exact when the result is an integer: integer results past 2^53 - 1 throw, fractions may round. */
function sumNumber(name: string) {
	return (value: unknown): number | null => {
		if (value === null) return null;
		// a number from the driver: whether it was an integer before the driver converted it is unknown here
		if (typeof value === 'number') return value;
		const n = Number(value);
		if (Number.isSafeInteger(n) || (typeof value === 'string' && !INTEGER.test(value))) return n;
		throw new DrizzleError({
			message: `${name}.num() returned ${value}, past Number.MAX_SAFE_INTEGER, where a number is no longer exact: `
				+ `use ${name}.big() to get a bigint, or ${name}() for the exact digits`,
		});
	};
}

const toNumber = (value: unknown): number | null => value === null ? null : Number(value);

/**
 * @internal
 * The decoder of `count()` and `countDistinct()`: what the query counts in, for a dialect that declares the types of
 * its results upfront (drizzle-orm/postgres declares `int8`). Other aggregates return types that differ between
 * databases speaking the same protocol, and stay resolved from the result.
 */
export interface CountDecoder<T> extends DriverValueDecoder<T, unknown> {
	readonly count: 'number' | 'bigint';
}

/** @internal */
export const isCountDecoder = (decoder: DriverValueDecoder<any, any>): decoder is CountDecoder<unknown> =>
	'count' in decoder;

const countAsNumber: CountDecoder<number> = {
	mapFromDriverValue: exactNumber('count') as (value: unknown) => number,
	count: 'number',
};
const countAsBigint: CountDecoder<bigint> = {
	mapFromDriverValue: exactBigint('count') as (value: unknown) => bigint,
	count: 'bigint',
};
const countDistinctAsNumber: CountDecoder<number> = {
	mapFromDriverValue: exactNumber('countDistinct') as (value: unknown) => number,
	count: 'number',
};
const countDistinctAsBigint: CountDecoder<bigint> = {
	mapFromDriverValue: exactBigint('countDistinct') as (value: unknown) => bigint,
	count: 'bigint',
};

/**
 * Returns the number of values in `expression`, as a number.
 *
 * A count past `Number.MAX_SAFE_INTEGER` (2^53 - 1) throws rather than return an inexact number: say which you
 * expect with `count.num()` (a number, up to 2^53 - 1) or `count.big()` (a bigint, any size).
 *
 * ## Examples
 *
 * ```ts
 * // Number employees with null values
 * db.select({ value: count() }).from(employees)
 * // Number of employees where `name` is not null
 * db.select({ value: count(employees.name) }).from(employees)
 * ```
 *
 * @see countDistinct to get the number of non-duplicate values in `expression`
 */
export function count(expression?: SQLWrapper): SQL<number> {
	return sql`count(${expression || sql.raw('*')})`.mapWith(countAsNumber);
}

export namespace count {
	/** `count()` as a number: you expect at most 2^53 - 1, and a larger count throws. */
	export function num(expression?: SQLWrapper): SQL<number> {
		return sql`count(${expression || sql.raw('*')})`.mapWith(countAsNumber);
	}

	/** `count()` as a bigint, exact at any size. */
	export function big(expression?: SQLWrapper): SQL<bigint> {
		return sql`count(${expression || sql.raw('*')})`.mapWith(countAsBigint);
	}
}

/**
 * Returns the number of non-duplicate values in `expression`, as a number.
 *
 * A count past `Number.MAX_SAFE_INTEGER` (2^53 - 1) throws rather than return an inexact number: say which you
 * expect with `countDistinct.num()` (a number) or `countDistinct.big()` (a bigint).
 *
 * ## Examples
 *
 * ```ts
 * // Number of employees where `name` is distinct
 * db.select({ value: countDistinct(employees.name) }).from(employees)
 * ```
 *
 * @see count to get the number of values in `expression`, including duplicates
 */
export function countDistinct(expression: SQLWrapper): SQL<number> {
	return sql`count(distinct ${expression})`.mapWith(countDistinctAsNumber);
}

export namespace countDistinct {
	/** `countDistinct()` as a number: you expect at most 2^53 - 1, and a larger count throws. */
	export function num(expression: SQLWrapper): SQL<number> {
		return sql`count(distinct ${expression})`.mapWith(countDistinctAsNumber);
	}

	/** `countDistinct()` as a bigint, exact at any size. */
	export function big(expression: SQLWrapper): SQL<bigint> {
		return sql`count(distinct ${expression})`.mapWith(countDistinctAsBigint);
	}
}

/**
 * Returns the average (arithmetic mean) of all non-null values in `expression`.
 *
 * ## Examples
 *
 * ```ts
 * // Average salary of an employee
 * db.select({ value: avg(employees.salary) }).from(employees)
 * ```
 *
 * @see avgDistinct to get the average of all non-null and non-duplicate values in `expression`
 */
export function avg(expression: SQLWrapper): SQL<string | null> {
	return sql`avg(${expression})`.mapWith(String);
}

export namespace avg {
	/** `avg()` as a number, which may round: `avg()` returns the exact digits as a string. */
	export function num(expression: SQLWrapper): SQL<number | null> {
		return sql`avg(${expression})`.mapWith(toNumber) as SQL<number | null>;
	}
}

/**
 * Returns the average (arithmetic mean) of all non-null and non-duplicate values in `expression`.
 *
 * ## Examples
 *
 * ```ts
 * // Average salary of an employee where `salary` is distinct
 * db.select({ value: avgDistinct(employees.salary) }).from(employees)
 * ```
 *
 * @see avg to get the average of all non-null values in `expression`, including duplicates
 */
export function avgDistinct(expression: SQLWrapper): SQL<string | null> {
	return sql`avg(distinct ${expression})`.mapWith(String);
}

export namespace avgDistinct {
	/** `avgDistinct()` as a number, which may round: `avgDistinct()` returns the exact digits as a string. */
	export function num(expression: SQLWrapper): SQL<number | null> {
		return sql`avg(distinct ${expression})`.mapWith(toNumber) as SQL<number | null>;
	}
}

const sumAsNumber = sumNumber('sum');
const sumAsBigint = exactBigint('sum');
const sumDistinctAsNumber = sumNumber('sumDistinct');
const sumDistinctAsBigint = exactBigint('sumDistinct');

/**
 * Returns the sum of all non-null values in `expression`.
 *
 * ## Examples
 *
 * ```ts
 * // Sum of every employee's salary
 * db.select({ value: sum(employees.salary) }).from(employees)
 * ```
 *
 * @see sumDistinct to get the sum of all non-null and non-duplicate values in `expression`
 */
export function sum(expression: SQLWrapper): SQL<string | null> {
	return sql`sum(${expression})`.mapWith(String);
}

export namespace sum {
	/**
	 * `sum()` as a number. An integer sum past `Number.MAX_SAFE_INTEGER` (2^53 - 1) throws rather than return an
	 * inexact number; a sum with a fraction may round.
	 */
	export function num(expression: SQLWrapper): SQL<number | null> {
		return sql`sum(${expression})`.mapWith(sumAsNumber) as SQL<number | null>;
	}

	/** `sum()` of integers as a bigint, exact at any size. A sum with a fraction throws. */
	export function big(expression: SQLWrapper): SQL<bigint | null> {
		return sql`sum(${expression})`.mapWith(sumAsBigint) as SQL<bigint | null>;
	}
}

/**
 * Returns the sum of all non-null and non-duplicate values in `expression`.
 *
 * ## Examples
 *
 * ```ts
 * // Sum of every employee's salary where `salary` is distinct (no duplicates)
 * db.select({ value: sumDistinct(employees.salary) }).from(employees)
 * ```
 *
 * @see sum to get the sum of all non-null values in `expression`, including duplicates
 */
export function sumDistinct(expression: SQLWrapper): SQL<string | null> {
	return sql`sum(distinct ${expression})`.mapWith(String);
}

export namespace sumDistinct {
	/**
	 * `sumDistinct()` as a number. An integer sum past `Number.MAX_SAFE_INTEGER` (2^53 - 1) throws rather than return
	 * an inexact number; a sum with a fraction may round.
	 */
	export function num(expression: SQLWrapper): SQL<number | null> {
		return sql`sum(distinct ${expression})`.mapWith(sumDistinctAsNumber) as SQL<number | null>;
	}

	/** `sumDistinct()` of integers as a bigint, exact at any size. A sum with a fraction throws. */
	export function big(expression: SQLWrapper): SQL<bigint | null> {
		return sql`sum(distinct ${expression})`.mapWith(sumDistinctAsBigint) as SQL<bigint | null>;
	}
}

/**
 * Returns the maximum value in `expression`.
 *
 * ## Examples
 *
 * ```ts
 * // The employee with the highest salary
 * db.select({ value: max(employees.salary) }).from(employees)
 * ```
 */
export function max<T extends SQLWrapper>(expression: T): SQL<(T extends AnyColumn ? T['_']['data'] : string) | null> {
	return sql`max(${expression})`.mapWith(is(expression, Column) ? expression : String) as any;
}

/**
 * Returns the minimum value in `expression`.
 *
 * ## Examples
 *
 * ```ts
 * // The employee with the lowest salary
 * db.select({ value: min(employees.salary) }).from(employees)
 * ```
 */
export function min<T extends SQLWrapper>(expression: T): SQL<(T extends AnyColumn ? T['_']['data'] : string) | null> {
	return sql`min(${expression})`.mapWith(is(expression, Column) ? expression : String) as any;
}
