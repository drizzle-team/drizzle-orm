import { ast, type Expression, parseAst, type StringLiteral, type TypeName } from 'open-grammar/postgres/query';
import { parse } from '../../../utils/when-json-met-bigint';
import { canonicalMoment, canonicalTime, isSameMoment } from './moments';
import { lastPartOf } from './names';
import { isNumberType } from './types';

interface IntervalUnit {
	readonly names: readonly string[];
	readonly part: 'months' | 'days' | 'microseconds';
	/** How many months, days or microseconds one unit has. */
	readonly factor: number;
}

const intervalUnits: readonly IntervalUnit[] = [
	{ names: ['year', 'yr', 'y'], part: 'months', factor: 12 },
	{ names: ['month', 'mon'], part: 'months', factor: 1 },
	{ names: ['week', 'w'], part: 'days', factor: 7 },
	{ names: ['day', 'd'], part: 'days', factor: 1 },
	{ names: ['hour', 'hr', 'h'], part: 'microseconds', factor: 3_600_000_000 },
	{ names: ['minute', 'min', 'm'], part: 'microseconds', factor: 60_000_000 },
	{ names: ['second', 'sec', 's'], part: 'microseconds', factor: 1_000_000 },
	{ names: ['millisecond', 'ms'], part: 'microseconds', factor: 1000 },
	{ names: ['microsecond', 'us'], part: 'microseconds', factor: 1 },
];

/** The unit with this name in singular or plural and in any letter case, or undefined if no unit has the name. */
function intervalUnitOf(word: string): IntervalUnit | undefined {
	/** The unit that has exactly this name in its list of names. */
	const unitOfName = (name: string) => intervalUnits.find((unit) => unit.names.includes(name));
	const name = word.toLowerCase();
	// The plural comes second, because `ms` is a unit of its own and not the plural of `m`.
	return unitOfName(name) ?? unitOfName(name.replace(/s$/, ''));
}

/** One part of an interval: a time such as `-01:02:03.5`, or a number with a unit such as `2 hours`. */
const intervalPart = /\s*(?:([+-]?)(\d+):(\d+)(?::(\d+(?:\.\d+)?))?|([+-]?\d+(?:\.\d+)?)\s*([a-z]+))/giy;

/**
 * Postgres stores the value of an interval and not its text, so it returns `1 day 3 second` as `1 day 00:00:03`.
 * The function writes the text as its months, days and microseconds: `1 day 3 second` ->
 * `interval 0 1 3000000`. A text of another form, such as `P1D`, does not change.
 */
function canonicalInterval(text: string): string {
	const total = { months: 0, days: 0, microseconds: 0 };
	let end = 0;
	for (const match of text.matchAll(intervalPart)) {
		const [part, sign, hours, minutes, seconds = '0', amount, unitName] = match;
		end = match.index + part.length;
		if (unitName === undefined) {
			const time = Number(hours) * 3_600_000_000 + Number(minutes) * 60_000_000
				+ Math.round(Number(seconds) * 1_000_000);
			total.microseconds += sign === '-' ? -time : time;
			continue;
		}
		const unit = intervalUnitOf(unitName);
		if (unit === undefined) return text;
		total[unit.part] += Math.round(Number(amount) * unit.factor);
	}
	const isWholeTextRead = end > 0 && text.slice(end).trim() === '';
	return isWholeTextRead ? `interval ${total.months} ${total.days} ${total.microseconds}` : text;
}

type JsonValue = string | number | bigint | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * The same JSON value with sorted keys in every object, also in the objects inside arrays and other objects. A bigint
 * becomes an object with its text, because `JSON.stringify` rejects a bigint.
 */
function withSortedKeys(value: JsonValue): JsonValue {
	if (typeof value === 'bigint') return { '\u0000bigint': value.toString() };
	if (Array.isArray(value)) return value.map(withSortedKeys);
	if (typeof value !== 'object' || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([left], [right]) => (left < right ? -1 : 1))
			.map(([key, item]) => [key, withSortedKeys(item)]),
	);
}

/**
 * Postgres stores the value of a `jsonb` and not its text, so the white space and the order of the keys can change.
 * The function removes the white space and sorts the keys: `{"b": "x", "a": "y"}` -> `{"a":"y","b":"x"}`. A text that
 * is no JSON does not change.
 */
function canonicalJson(text: string): string {
	try {
		// `JSON.parse` loses the last digits of a large integer, and this parser gives a bigint for it.
		const value: JsonValue = parse(text);
		return JSON.stringify(withSortedKeys(value));
	} catch {
		return text;
	}
}

/** The array text with each element changed by `change`, for example each interval in `{"1 day",2 hours}`. */
const mapArrayText = (text: string, change: (element: string) => string): string =>
	text.replace(
		/"((?:[^"\\]|\\.)*)"|[^{},"\s][^{},"]*/g,
		(element, quoted: string | undefined) =>
			change(quoted === undefined ? element.trim() : quoted.replace(/\\(.)/g, '$1')),
	);

/**
 * The function that rewrites the text of a literal, by type name. Postgres keeps the text of a `json` value, but the
 * comparison also ignores its white space and its order of keys.
 */
const canonicalTexts: ReadonlyMap<string, (text: string) => string> = new Map([
	['json', canonicalJson],
	['jsonb', canonicalJson],
	['timestamptz', canonicalMoment],
	['time', canonicalTime],
	['timetz', canonicalTime],
	['interval', canonicalInterval],
]);

const momentTypes: ReadonlySet<string> = new Set(['date', 'timestamp', 'timestamptz']);

/** The text of a literal in one spelling for its type. A text of a type without a rule does not change. */
function canonicalText(text: string, type: TypeName): string {
	const change = canonicalTexts.get(lastPartOf(type.name));
	if (change === undefined) return text;
	return type.arrayBounds.length > 0 ? mapArrayText(text, change) : change(text);
}

/** True for a type whose literals `isSameValue` compares by their value, such as `date`, `interval` or `jsonb`. */
export const isValueType = (type: TypeName): boolean =>
	momentTypes.has(lastPartOf(type.name)) || canonicalTexts.has(lastPartOf(type.name));

/** True if the two texts give the same value of the type: `1 day 3 second` and `1 day 00:00:03` for an `interval`. */
export function isSameValue(left: string, right: string, type: TypeName): boolean {
	const isMoment = momentTypes.has(lastPartOf(type.name)) && type.arrayBounds.length === 0;
	return (isMoment && isSameMoment(left, right)) || canonicalText(left, type) === canonicalText(right, type);
}

/**
 * The function rewrites a string literal to one spelling for its type. A literal of a number type becomes a number, and
 * a literal of a type without a rule does not change.
 */
export function canonicalLiteral(literal: StringLiteral, type: TypeName): Expression {
	return isNumberType(type) ? numberOfText(literal) : { ...literal, value: canonicalText(literal.value, type) };
}

// Postgres stores a negative number, and an integer outside the range of int4, as a string with a cast. The function
// turns the string into a number: "'-5'" -> "-5".
function numberOfText(literal: StringLiteral): Expression {
	const number = parseAst(literal.value, ast.expression).ast;
	return number?.kind === 'integerLiteral' || number?.kind === 'numericLiteral' ? number : literal;
}

/**
 * The function writes a decimal number in one spelling and keeps every digit: `1e3`, `1000` and `1000.0` -> `1e3`. The
 * result is null for a text that is no decimal number.
 */
export function decimalOf(text: string): string | null {
	const match = /^\s*([-+]?)(?=\.?\d)(\d*)\.?(\d*)(?:e([-+]?\d+))?\s*$/i.exec(text);
	if (match === null) return null;
	const [, sign, whole, fraction, exponent = '0'] = match;
	const digits = `${whole}${fraction}`.replace(/^0+/, '');
	const significant = digits.replace(/0+$/, '');
	if (significant === '') return '0';
	const power = Number(exponent) - fraction.length + digits.length - significant.length;
	return `${sign === '-' ? '-' : ''}${significant}e${power}`;
}
