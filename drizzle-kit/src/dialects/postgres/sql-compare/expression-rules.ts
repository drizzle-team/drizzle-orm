import {
	type AstNode,
	type ColumnReference,
	type Expression,
	nodeFrom,
	type NodeOfKind,
	type QualifiedName,
	type RewriteRules,
} from 'open-grammar/postgres/query';
import { isSameTree } from './equality';
import { canonicalLiteral, isValueType } from './literals';
import { lastPartOf, withoutCatalogSchema } from './names';
import { canonicalTypeName, type ColumnTypes, isNumberType, isStringArrayType } from './types';

export interface ExpressionContext {
	/** The table that owns the expression. */
	readonly table: string | undefined;
	readonly columnTypes: ColumnTypes;
	/** The new names of the renamed columns by old name. Postgres renames a column in the expressions that use it. */
	readonly renamedColumns: ReadonlyMap<string, string>;
	/** The tables of the expression by the aliases that Postgres made for them. */
	readonly tablesByAlias: ReadonlyMap<string, string>;
}

// The examples are SQL text, but the rules change trees.

// The function builds the node "left operator right" with the position of the node `source`.
const comparison = (
	source: Expression,
	operator: string,
	left: Expression,
	right: Expression,
): NodeOfKind<'binaryExpression'> => nodeFrom(source, 'binaryExpression', { operator: [operator], left, right });

// The parser reads a chain of AND as one node, also with parentheses inside it. The rules for BETWEEN and for a
// comparison of rows can put an AND node inside such a chain. The function moves the operands of the inner node into
// the chain: "c AND (a >= 1 AND a <= 5)" -> "c AND a >= 1 AND a <= 5". It does the same for a chain of OR.
const flattenNested = (node: NodeOfKind<'and' | 'or'>): Expression => ({
	...node,
	operands: node.operands.flatMap((operand) => (operand.kind === node.kind ? operand.operands : [operand])),
});

// Postgres stores "=" and "<>" between two rows as a comparison of each pair of items. The function does the same and
// keeps other operators:
// "(a, b) = (1, 2)" -> "a = 1 AND b = 2" and "(a, b) <> (1, 2)" -> "a <> 1 OR b <> 2".
function rowComparisonAsItemComparisons(node: NodeOfKind<'binaryExpression'>): Expression {
	const { left, right } = node;
	if (left.kind !== 'row' || right.kind !== 'row' || left.items.length !== right.items.length) return node;
	const operator = node.operator.join('.');
	if (operator !== '=' && operator !== '<>') return node;
	const operands = left.items.map((item, index) => comparison(node, operator, item, right.items[index]));
	return nodeFrom(node, operator === '=' ? 'and' : 'or', { operands });
}

// Postgres stores IN with one value as a comparison, and IN with several constants as a comparison with an array.
// The function writes these forms for all values: "a IN (1)" -> "a = 1", "a IN (1, 2)" -> "a = ANY (ARRAY[1, 2])" and
// "a NOT IN (1, 2)" -> "a <> ALL (ARRAY[1, 2])".
function inListAsComparison(node: NodeOfKind<'inList'>): Expression {
	const operator = node.isNegated ? '<>' : '=';
	if (node.values.length === 1) return comparison(node, operator, node.expression, node.values[0]);
	return nodeFrom(node, 'arrayComparison', {
		expression: node.expression,
		operator: [operator],
		quantifier: node.isNegated ? 'all' : 'any',
		array: nodeFrom(node, 'arrayConstructor', { elements: node.values }),
	});
}

// Postgres stores BETWEEN as two comparisons. The function does the same:
// "a BETWEEN 1 AND 5" -> "a >= 1 AND a <= 5" and "a NOT BETWEEN 1 AND 5" -> "a < 1 OR a > 5".
function betweenAsTwoComparisons(node: NodeOfKind<'between'>): Expression {
	const { expression, lower, upper } = node;
	if (node.isSymmetric) return node;
	return node.isNegated
		? nodeFrom(node, 'or', {
			operands: [comparison(node, '<', expression, lower), comparison(node, '>', expression, upper)],
		})
		: nodeFrom(node, 'and', {
			operands: [comparison(node, '>=', expression, lower), comparison(node, '<=', expression, upper)],
		});
}

// Postgres stores LIKE and ILIKE as operators. The function does the same:
// "name LIKE 'x%'" -> "name ~~ 'x%'" and "name NOT ILIKE 'x%'" -> "name !~~* 'x%'".
function likeAsOperator(node: NodeOfKind<'like'>): Expression {
	if (node.escape !== null) return node;
	const operator = `${node.isNegated ? '!' : ''}~~${node.isCaseInsensitive ? '*' : ''}`;
	return comparison(node, operator, node.expression, node.pattern);
}

// Postgres stores a CASE without ELSE with `ELSE NULL`. The function removes it:
// "CASE WHEN c THEN a ELSE NULL END" -> "CASE WHEN c THEN a END".
const withoutElseNull = (node: NodeOfKind<'case'>): Expression =>
	node.defaultResult?.kind === 'nullLiteral' ? { ...node, defaultResult: null } : node;

// Postgres writes a function of the schema `pg_catalog` without the schema. The function does the same:
// "pg_catalog.lower(name)" -> "lower(name)".
const withoutFunctionCatalog = (node: NodeOfKind<'functionCall'>): Expression => ({
	...node,
	name: withoutCatalogSchema(node.name),
});

// Postgres writes the name of a function as the alias of an output column of a subquery. The function removes an alias
// that is equal to the name of the function or of the column:
// "SELECT lower(a) AS lower" -> "SELECT lower(a)" and "SELECT a AS a" -> "SELECT a".
function withoutAddedOutputAlias(node: NodeOfKind<'target'>): AstNode {
	const { expression, alias } = node;
	const hasName = expression.kind === 'columnReference' || expression.kind === 'functionCall';
	return hasName && alias === lastPartOf(expression.name) ? { ...node, alias: null } : node;
}

// Postgres writes a cast around a literal and drops a cast that does nothing. The function removes a cast in three cases:
// 1. The cast is around a literal: "'x'::text" -> "'x'" and "'-5'::integer" -> "-5". It keeps the cast of a string
//    to a type such as `date` and the cast of an integer to a number type, because `allowances.ts` reads the type.
// 2. The column already has the type of the cast: "a::integer" -> "a" for an `integer` column `a`.
// 3. The cast makes an array of a string type from string literals, which Postgres writes for IN on a `varchar` column:
//    "(ARRAY['a', 'b'])::text[]" -> "ARRAY['a', 'b']".
export function withoutAddedCast(node: NodeOfKind<'cast'>, columnTypes: ColumnTypes): Expression {
	const { expression, type } = node;
	switch (expression.kind) {
		case 'stringLiteral':
			return isValueType(type) ? node : canonicalLiteral(expression, type);
		case 'integerLiteral':
			return isNumberType(type) ? node : expression;
		case 'numericLiteral':
		case 'booleanLiteral':
		case 'nullLiteral':
			return expression;
		case 'columnReference': {
			const columnType = columnTypes.get(expression.name.join('.')) ?? null;
			return columnType !== null && isSameTree(type, columnType) ? expression : node;
		}
		case 'arrayConstructor': {
			const hasOnlyStrings = expression.elements.every((element) => element.kind === 'stringLiteral');
			return hasOnlyStrings && isStringArrayType(type) ? expression : node;
		}
		default:
			return node;
	}
}

// Postgres writes a column of the table that owns the expression without the table. The function does the same:
// "t.a" -> "a" for an expression of the table `t`.
const withoutOwnTable = (name: QualifiedName, table: string | undefined): QualifiedName =>
	name.length > 1 && name[name.length - 2] === table ? name.slice(-1) : name;

// Postgres gives a table of a subquery an alias if the owner of the expression has the same name, for example `t_1` for
// the table `t` in a policy on `t`. The function writes the table in place of the alias: "t_1.id" -> "t.id".
function withTableOfAddedAlias(name: QualifiedName, tablesByAlias: ReadonlyMap<string, string>): QualifiedName {
	const table = name.length > 1 ? tablesByAlias.get(name[name.length - 2]) : undefined;
	return table === undefined ? name : [...name.slice(0, -2), table, lastPartOf(name)];
}

/**
 * The function gives a renamed column of the table that owns the expression its new name and keeps the table before the
 * name: "t.a" -> "t.b" for a column `a` of the table `t` with the new name `b`.
 */
export function withNewColumnName(
	node: ColumnReference,
	table: string | undefined,
	renamedColumns: ReadonlyMap<string, string>,
): ColumnReference {
	const { name } = node;
	const newName = renamedColumns.get(lastPartOf(name));
	const isOwnColumn = name.length === 1 || name[name.length - 2] === table;
	return newName !== undefined && isOwnColumn ? { ...node, name: [...name.slice(0, -1), newName] } : node;
}

// Postgres writes a renamed column with its new name. The function does the same, after it replaces an added alias and
// removes the table that owns the expression: "t.a" -> "b" for a column `a` of the table `t` with the new name `b`.
function comparableColumn(node: ColumnReference, context: ExpressionContext): Expression {
	const name = withoutOwnTable(withTableOfAddedAlias(node.name, context.tablesByAlias), context.table);
	return withNewColumnName({ ...node, name }, context.table, context.renamedColumns);
}

/**
 * The function returns the table name if the alias has the form that Postgres makes, a table name with a number: `t_1`
 * for `t`. It returns null for any other alias.
 */
export function tableOfAddedAlias({ name, alias }: NodeOfKind<'relation'>): string | null {
	const table = lastPartOf(name);
	if (alias === null || alias.columns.length > 0 || !alias.name.startsWith(`${table}_`)) return null;
	return /^\d+$/.test(alias.name.slice(table.length + 1)) ? table : null;
}

/** The rules that rewrite the trees of both texts to one form, by the kind of the node that they change. */
export const expressionRules = (context: ExpressionContext): RewriteRules => ({
	and: flattenNested,
	or: flattenNested,
	binaryExpression: rowComparisonAsItemComparisons,
	inList: inListAsComparison,
	between: betweenAsTwoComparisons,
	like: likeAsOperator,
	case: withoutElseNull,
	functionCall: withoutFunctionCatalog,
	typeName: canonicalTypeName,
	target: withoutAddedOutputAlias,
	// The function passes the column types to `withoutAddedCast`.
	cast: (node) => withoutAddedCast(node, context.columnTypes),
	// The function passes the context to `comparableColumn`.
	columnReference: (node) => comparableColumn(node, context),
	// The function removes an alias that Postgres made: "FROM t t_1" -> "FROM t".
	relation: (node) => (tableOfAddedAlias(node) === null ? node : { ...node, alias: null }),
});
