import type { AstNode, Expression, NodeOfKind, TypeName } from 'open-grammar/postgres/query';
import { isSameTree, type NodeComparison, type Place } from './equality';
import { decimalOf, isSameValue, isValueType } from './literals';
import { type ColumnTypes, isAddedByPostgres, isNumberType, isSameType, parseTypeName, widerNumberType } from './types';

// Postgres writes the same text for an expression of a check and for the same expression of a view. The differences that
// remain after the rewrite are allowed here, in one place for all texts. The examples have the text of the schema first
// and the text of Postgres second.

const integerType = parseTypeName('integer');
const numericType = parseTypeName('numeric');
const arithmeticOperators: ReadonlySet<string> = new Set(['+', '-', '*', '/', '%']);

/** The text of a string literal, also of a literal inside a cast, or null for any other node: "'x'::date" -> "x". */
function textOf(node: AstNode): string | null {
	const literal = node.kind === 'cast' ? node.expression : node;
	return literal.kind === 'stringLiteral' ? literal.value : null;
}

/** The type of a cast around a string literal of a value type, or null for any other node: "'x'::date" -> "date". */
const valueTypeOf = (node: AstNode): TypeName | null =>
	node.kind === 'cast' && node.expression.kind === 'stringLiteral' && isValueType(node.type) ? node.type : null;

/** The value of a number literal in one spelling, also inside a cast, or null for any other node: "(5)::numeric" -> "5e0". */
function numberOf(node: AstNode): string | null {
	const literal = node.kind === 'cast' ? node.expression : node;
	const isNumber = literal.kind === 'integerLiteral' || literal.kind === 'numericLiteral';
	return isNumber ? decimalOf(String(literal.value)) : null;
}

/** True for the whole tree and for the whole expression of an output column, where Postgres adds no cast. */
const isWholeExpression = (place: Place | null): boolean => place === null || place.left.kind === 'target';

/** True for an operand if the other operand of its operator is an integer literal: `a` in "a / 2". */
const isNextToInteger = (place: Place | null): boolean =>
	place !== null && [place.left, place.right].some((node) =>
		node.kind === 'binaryExpression'
		&& (place.field === 'left' ? node.right : node.left)?.kind === 'integerLiteral'
	);

/** Returns the function that decides for two nodes if Postgres stores the one in the form of the other. */
export function allowedDifferences(columnTypes: ColumnTypes): NodeComparison {
	/** The type of a column, a number or a calculation with numbers, or null if the text does not give the type. */
	function typeOf(node: Expression): TypeName | null {
		switch (node.kind) {
			case 'columnReference':
				return columnTypes.get(node.name.join('.')) ?? null;
			case 'integerLiteral':
				return integerType;
			case 'numericLiteral':
				return numericType;
			case 'cast':
				return node.type;
			case 'binaryExpression': {
				if (node.left === null || node.right === null || !arithmeticOperators.has(node.operator.join('.'))) return null;
				return widerNumberType(typeOf(node.left), typeOf(node.right));
			}
			default:
				return null;
		}
	}

	// Postgres casts an operand, an argument, or a branch of CASE that needs another type: "a > 1.5" is equal to
	// "(a)::numeric > 1.5", and "lower(email)" to "lower((email)::text)" for a `varchar` column. Next to an integer literal
	// Postgres does not add a cast to a wider number type, and the cast can change the result: "a / 2" is not equal to
	// "(a)::numeric / 2". Postgres never adds a length or a precision: "v" is not equal to "v::varchar(1)". If the text does
	// not give the type inside the cast, the function allows the cast.
	function isAddedCast({ expression, type }: NodeOfKind<'cast'>, place: Place | null): boolean {
		if (type.modifiers.length > 0) return false;
		const from = typeOf(expression);
		if (from === null) return true;
		return isAddedByPostgres(from, type) && !(isNumberType(type) && isNextToInteger(place));
	}

	const allow: NodeComparison = (left, right, place) => {
		// Postgres stores the value of a date, an interval or a JSON text: "created_at > '2026-01-01'" is equal to
		// "created_at > '2026-01-01 00:00:00+00'::timestamptz". Without a cast to such a type, only the same text is equal.
		const [leftType, rightType] = [valueTypeOf(left), valueTypeOf(right)];
		const valueType = leftType ?? rightType;
		if (valueType !== null) {
			const [leftText, rightText] = [textOf(left), textOf(right)];
			if (leftText === null || rightText === null) return false;
			const isOneType = leftType === null || rightType === null
				? !isWholeExpression(place)
				: isSameType({ ...leftType, modifiers: [] }, { ...rightType, modifiers: [] });
			return isOneType && isSameValue(leftText, rightText, valueType);
		}

		// Postgres stores a number in the type that its place needs: "a = '5'" is equal to "a = 5" for an `integer` column,
		// and "a = '1.50'" to "a = '1.5'::double precision". A whole output column keeps its type, so "SELECT '5'" is not
		// equal to "SELECT 5".
		const [leftNumber, rightNumber] = [numberOf(left), numberOf(right)];
		if (leftNumber !== null && rightNumber !== null) return leftNumber === rightNumber;
		if (isWholeExpression(place)) return null;
		if (leftNumber !== null && right.kind === 'stringLiteral') return leftNumber === decimalOf(right.value);
		if (rightNumber !== null && left.kind === 'stringLiteral') return rightNumber === decimalOf(left.value);

		// A cast of a whole output column changes the type of the column, so the code above excludes it: "SELECT a::text" is
		// not equal to "SELECT a".
		if (left.kind === 'cast' && right.kind === 'cast') {
			// Postgres also casts the result of a cast: "a::bigint * price" is equal to "((a)::bigint)::numeric * price".
			if (isSameTree(left.type, right.type)) return null;
			if (right.expression.kind === 'cast' && isAddedCast(right, place)) {
				return isSameTree(left, right.expression, allow, place);
			}
			if (left.expression.kind === 'cast' && isAddedCast(left, place)) {
				return isSameTree(left.expression, right, allow, place);
			}
			return null;
		}
		if (left.kind === 'cast' && isAddedCast(left, place)) return isSameTree(left.expression, right, allow, place);
		if (right.kind === 'cast' && isAddedCast(right, place)) return isSameTree(left, right.expression, allow, place);
		return null;
	};
	return allow;
}
