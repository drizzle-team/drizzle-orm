import { ast, parseAst, type TypeName } from 'open-grammar/postgres/query';
import { isSameTree } from './equality';
import { withoutCatalogSchema } from './names';

/** The types of the columns by column name, or by `relation.column` for a query. The type is null if it is not known. */
export type ColumnTypes = ReadonlyMap<string, TypeName | null>;

/** The string types that `isSameType` counts as one type. */
const stringTypes: ReadonlySet<string> = new Set(['text', 'varchar', 'bpchar']);

// `format_type` writes the scale 0 of a numeric type. The function removes it: "numeric(6,0)" -> "numeric(6)".
function withoutZeroScale(type: TypeName): TypeName {
	const [precision, scale] = type.modifiers;
	const hasZeroScale = type.name.at(-1) === 'numeric' && type.modifiers.length === 2
		&& scale.kind === 'integerLiteral' && scale.value === 0;
	return hasZeroScale ? { ...type, modifiers: [precision] } : type;
}

/**
 * The type without the schema `pg_catalog` and without the scale 0, because one type can have both spellings:
 * "pg_catalog.int8" -> "int8" and "numeric(6,0)" -> "numeric(6)". The parser already reads "bigint" as "int8".
 */
export function canonicalTypeName(type: TypeName): TypeName {
	return { ...withoutZeroScale(type), name: withoutCatalogSchema(type.name) };
}

/**
 * The function parses the text of a type and returns the type in the form of `canonicalTypeName`, or null for a syntax
 * error.
 */
export function parseTypeName(text: string): TypeName | null {
	const type = parseAst(text, ast.typeName).ast;
	return type === null ? null : canonicalTypeName(type);
}

// True for `text`, `varchar` and `bpchar` without a schema and without array brackets.
const isStringType = (type: TypeName): boolean =>
	type.name.length === 1 && type.arrayBounds.length === 0 && stringTypes.has(type.name[0]);

/** True for an array of a string type without a length, such as `text[]`. */
export const isStringArrayType = (type: TypeName): boolean =>
	type.arrayBounds.length > 0 && type.modifiers.length === 0 && isStringType({ ...type, arrayBounds: [] });

/**
 * True if the comparison counts the two types as one type. `text`, `varchar` and `bpchar` of any length are one type
 * here, because Postgres casts a `varchar` column to `text` to compare it: it writes "(email)::text" for the column
 * `email`.
 */
export function isSameType(left: TypeName, right: TypeName): boolean {
	if (isStringType(left) && isStringType(right)) return true;
	if (left.name.length > 1 && right.name.length > 1) return isSameTree(left, right);
	// Postgres writes the schema of a type only if the search path does not have it. The function removes the schema:
	// "app.mood" -> "mood".
	const withoutSchema = (type: TypeName): TypeName => ({ ...type, name: type.name.slice(-1) });
	return isSameTree(withoutSchema(left), withoutSchema(right));
}

// Postgres casts a value by itself only to a later type of the same list. The types of one group never change into each
// other. `smallserial`, `serial` and `bigserial` are the types that a schema file has for an integer column.
const numberTypes: readonly (readonly string[])[] = [
	['int2', 'smallserial'],
	['int4', 'serial'],
	['int8', 'bigserial'],
	['numeric'],
	['float4'],
	['float8'],
];
const castLists: readonly (readonly (readonly string[])[])[] = [
	numberTypes,
	[['date'], ['timestamp'], ['timestamptz']],
	[['time'], ['timetz', 'interval']],
	[['bool']],
	[['uuid']],
	[['json']],
	[['jsonb']],
];

/** The position of the type in the list, or -1 for an array and for a type that is not in the list. */
const rankOf = (type: TypeName, list: readonly (readonly string[])[]): number =>
	type.name.length === 1 && type.arrayBounds.length === 0
		? list.findIndex((names) => names.includes(type.name[0]))
		: -1;

/** True for a type such as `integer` or `numeric(6)`. */
export const isNumberType = (type: TypeName): boolean => rankOf(type, numberTypes) !== -1;

/** The wider of two number types, for example `numeric` for `integer` and `numeric`, or null if a type is no number type. */
export function widerNumberType(left: TypeName | null, right: TypeName | null): TypeName | null {
	if (left === null || right === null || !isNumberType(left) || !isNumberType(right)) return null;
	return rankOf(left, numberTypes) < rankOf(right, numberTypes) ? right : left;
}

/**
 * True if Postgres can add a cast between the types by itself, for example from `varchar` to `text` or from `integer` to
 * `numeric`. The length of the types does not count. It is also true for a type without a rule, such as a domain, because Postgres casts a domain to its base type.
 */
export function isAddedByPostgres(from: TypeName, to: TypeName): boolean {
	if (isSameType(from, to)) return true;
	if (isStringArrayType({ ...from, modifiers: [] })) return isStringArrayType(to);
	if (from.arrayBounds.length > 0 || isStringType(from)) return false;
	const list = castLists.find((types) => rankOf(from, types) !== -1);
	return list === undefined || rankOf(from, list) < rankOf(to, list);
}
