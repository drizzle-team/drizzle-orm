import {
	type AstDefinition,
	type AstNode,
	nodeFrom,
	parse,
	parseAst,
	type ParsedAst,
	rewrite,
	type SchemaDescription,
	type TypeName,
	utils,
} from 'open-grammar/postgres/query';
import { allowedDifferences } from './allowances';
import { isSameTree } from './equality';
import {
	type ExpressionContext,
	expressionRules,
	tableOfAddedAlias,
	withNewColumnName,
	withoutAddedCast,
} from './expression-rules';
import { canonicalLiteral } from './literals';
import { lastPartOf } from './names';
import { type ColumnTypes, isSameType, parseTypeName } from './types';
import { resolveViewQuery } from './view-query';

// Postgres does not keep the text of an expression or a view. It writes a new text from the stored tree, and this
// text has another form than the schema. The functions here compare the two texts by meaning, in these steps:
// 1. Parse both texts.
// 2. For the query of a view, resolve the names (`view-query.ts`).
// 3. Rewrite both trees to one form (`expression-rules.ts`).
// 4. Compare the trees without their positions (`equality.ts`) and allow the differences that Postgres makes and a
//    rewrite cannot remove (`allowances.ts`).
// Two texts that a person wrote need no rewrite, so the strict comparison omits steps 2 and 3 and allows no difference.

/** A text that the parser cannot read. */
export interface SqlParseError {
	readonly text: string;
	/** The message of the parser, for example "syntax error at end of input". */
	readonly message: string;
	/** The offset in the text where the error starts, or null if the parser does not give it. */
	readonly offset: number | null;
}

export interface SameAstOptions {
	/**
	 * True if a person wrote both texts, so that each difference between the trees counts, also a cast. Only the new
	 * names of renamed columns and the values of `json`, `jsonb` and `timestamptz` defaults are still taken into
	 * account.
	 */
	readonly isStrict?: boolean;
	/** The type of the column that owns the expression. A cast of the whole expression to this type makes no difference. */
	readonly type?: string;
	/** The types of the columns that the expression can name, by column name. A cast of a column to its own type makes no difference. */
	readonly columnTypes?: Readonly<Record<string, string>>;
	/** The table that owns the expression. A column with this table before its name is the column without it. */
	readonly table?: string;
	/** The new names of renamed columns of the table, by old name. Postgres renames a column in the expressions that use it. */
	readonly renamedColumns?: Readonly<Record<string, string>>;
	/** Gets each of the two texts that does not parse. */
	readonly onParseError?: (error: SqlParseError) => void;
}

export interface SameQueryOptions {
	/** True if a person wrote both queries, so that each difference between the trees counts, also a cast or an alias. */
	readonly isStrict?: boolean;
	/** The tables of the database with their columns in order. It gives the columns of `*` and the table of a column without a qualifier. */
	readonly schema?: SchemaDescription;
	/** Gets each of the two texts that does not parse. */
	readonly onParseError?: (error: SqlParseError) => void;
}

/** Returns the AST of the text, which is null for a text without SQL, or reports the error and returns undefined. */
function readAst<Tree>(
	source: string,
	read: (source: string) => ParsedAst<Tree>,
	onParseError: SameAstOptions['onParseError'],
): Tree | null | undefined {
	let parsed: ParsedAst<Tree>;
	try {
		parsed = read(source);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		onParseError?.({ text: source, message, offset: null });
		return undefined;
	}
	const [error] = parsed.errors;
	if (error === undefined) return parsed.ast;
	onParseError?.({ text: source, message: error.message, offset: error.start });
	return undefined;
}

// The function rewrites a tree with the rules of `expression-rules.ts`.
function comparableTree(tree: AstNode, context: Omit<ExpressionContext, 'tablesByAlias'>): AstNode {
	// The function collects the added aliases first, because a subquery can use a column before the FROM clause that
	// gives the alias.
	const tablesByAlias = new Map<string, string>();
	utils.ast.walk(tree, {
		relation: (node) => {
			const table = tableOfAddedAlias(node);
			if (table !== null && node.alias !== null) tablesByAlias.set(node.alias.name, table);
		},
	});
	return rewrite(tree, expressionRules({ ...context, tablesByAlias }));
}

// Postgres drops a cast to the type that the expression already has. The function removes a cast to the type of the
// column: "current_date::date" -> "current_date" for a `date` column.
const withoutCastToOwner = (tree: AstNode, type: TypeName): AstNode =>
	tree.kind === 'cast' && isSameType(tree.type, type) ? tree.expression : tree;

// Postgres stores a literal as a value of the type of the column. The function reads the literal as this type:
// "'-5'" -> "-5" for an `integer` column and "'2026-01-01'" -> "'2026-01-01'::date" for a `date` column.
function withValueOfOwner(tree: AstNode, type: TypeName, columnTypes: ColumnTypes): AstNode {
	const value = withoutCastToOwner(tree, type);
	if (value.kind !== 'stringLiteral') return value;
	return withoutAddedCast(nodeFrom(value, 'cast', { expression: value, type }), columnTypes);
}

/**
 * True for `json`, `jsonb`, `timestamptz` and arrays of them. The strict comparison compares a default of these types by
 * its value, because the snapshot of a pulled database has the text of Postgres and the schema file has the text of a
 * JavaScript value: `2026-01-01 10:00:00.26+00` and `2026-01-01 10:00:00.260+00`.
 */
const isComparedByValue = (type: TypeName): boolean => ['json', 'jsonb', 'timestamptz'].includes(lastPartOf(type.name));

/**
 * True if the two texts mean the same, for example the default of a column as the schema has it and as `pg_get_expr`
 * gives it. `left` is the older text, which can have the old names of renamed columns. A text with an error is equal
 * only to the same text.
 *
 * Without `isStrict`, a cast that Postgres can add does not count: "'x'::text" is equal to "'x'". Numbers, dates,
 * intervals and JSON texts are compared by their value: "a = '5'" is equal to "a = 5". A cast of the whole expression
 * counts if it is not a cast to `type`.
 *
 * @example
 * isSameAst("email <> 'x'", "((email)::text <> 'x'::text)", ast.expression, { columnTypes: { email: 'varchar' } }); // true
 * isSameAst("email <> 'x'", "(email <> 'x'::text)", ast.expression, { isStrict: true }); // false
 * isSameAst('int', 'integer', ast.typeName); // true
 */
export function isSameAst(
	left: string,
	right: string,
	definition: AstDefinition<AstNode | null>,
	options: SameAstOptions = {},
): boolean {
	/** Parses one of the two texts with the definition. */
	const read = (source: string) => parseAst(source, definition);
	const leftAst = readAst(left, read, options.onParseError);
	const rightAst = readAst(right, read, options.onParseError);
	if (leftAst === undefined || rightAst === undefined) return left.trim() === right.trim();

	if (leftAst === null || rightAst === null) return leftAst === rightAst;

	const type = options.type === undefined ? null : parseTypeName(options.type);
	const renamedColumns = new Map(Object.entries(options.renamedColumns ?? {}));
	if (options.isStrict) {
		/** The tree with one spelling of the default value if `isComparedByValue` is true for the type. */
		const strictTreeOf = (tree: AstNode): AstNode => {
			if (type === null || !isComparedByValue(type)) return tree;
			const value = withoutCastToOwner(tree, type);
			return value.kind === 'stringLiteral' ? canonicalLiteral(value, type) : value;
		};
		const renamed = rewrite(leftAst, {
			// The function gives a column of the older text its new name.
			columnReference: (node) => withNewColumnName(node, options.table, renamedColumns),
		});
		return isSameTree(strictTreeOf(renamed), strictTreeOf(rightAst));
	}

	const columnTypes = new Map(
		Object.entries(options.columnTypes ?? {}).map(([column, text]) => [column, parseTypeName(text)]),
	);
	/** The tree in the form for the comparison. */
	const treeOf = (parsed: AstNode): AstNode => {
		const tree = comparableTree(parsed, { table: options.table, columnTypes, renamedColumns });
		return type === null ? tree : withValueOfOwner(tree, type, columnTypes);
	};
	return isSameTree(treeOf(leftAst), treeOf(rightAst), allowedDifferences(columnTypes));
}

/**
 * True if the two queries mean the same, for example the query of a view as the schema has it and as `pg_get_viewdef`
 * gives it. The result is null if the function cannot compare the queries: a text has a syntax error or is not one
 * query, the schema description does not explain a name, or `resolveViewQuery` does not support the query. With
 * `isStrict`, only a text with a syntax error or a text that is not one query gives null.
 *
 * @example
 * isSameQuery('select * from users', 'SELECT id, name FROM users', { schema }); // true
 * isSameQuery('select id from users where id > 1', 'SELECT id FROM users WHERE id > 2'); // false
 * isSameQuery('select * from users', 'SELECT id FROM users'); // null
 * isSameQuery('select 1 as x', "select '1' as x", { isStrict: true }); // false
 */
export function isSameQuery(left: string, right: string, options: SameQueryOptions = {}): boolean | null {
	/** The tree of a query in the form for the comparison, or null if the function cannot build this form. */
	const columnTypes = new Map<string, TypeName | null>();
	const treeOf = (source: string): AstNode | null => {
		const statement = readAst(source, parse, options.onParseError);
		if (!statement || statement.kind === 'createView' || statement.kind === 'createMaterializedView') {
			return null;
		}
		if (options.isStrict) return statement;
		const query = resolveViewQuery(statement, options.schema, columnTypes);
		if (query === null) return null;
		return comparableTree(query, { table: undefined, columnTypes, renamedColumns: new Map() });
	};
	const leftTree = treeOf(left);
	const rightTree = treeOf(right);
	if (leftTree === null || rightTree === null) return null;
	return isSameTree(leftTree, rightTree, options.isStrict ? undefined : allowedDifferences(columnTypes));
}
