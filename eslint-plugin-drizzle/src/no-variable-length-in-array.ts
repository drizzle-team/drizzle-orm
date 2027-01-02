import { ASTUtils, ESLintUtils, type TSESLint, type TSESTree } from '@typescript-eslint/utils';

const createRule = ESLintUtils.RuleCreator(() => 'https://github.com/drizzle-team/eslint-plugin-drizzle');

type MessageIds = 'variableLength';

/** the operator each function becomes with the whole list as one array parameter */
const ARRAY_OPERATORS: Record<string, string> = { inArray: '= any', notInArray: '<> all' };

/** builder methods that make a query, which inArray takes as a subquery: its SQL is fixed */
const QUERY_METHODS = new Set([
	'select',
	'selectDistinct',
	'selectDistinctOn',
	'from',
	'union',
	'unionAll',
	'intersect',
	'intersectAll',
	'except',
	'exceptAll',
]);

type Scope = TSESLint.Scope.Scope;

function scopeOf(context: Readonly<TSESLint.RuleContext<MessageIds, []>>, node: TSESTree.Node): Scope {
	const sourceCode = context.sourceCode as { getScope?: (n: TSESTree.Node) => Scope } | undefined;
	return sourceCode?.getScope ? sourceCode.getScope(node) : context.getScope();
}

/** A subquery or SQL expression: a builder chain that selects, `sql`…``, or a const holding one */
function isQuery(node: TSESTree.Node, scope: Scope, seen = new Set<TSESTree.Node>()): boolean {
	if (seen.has(node)) return false;
	seen.add(node);
	switch (node.type) {
		case 'TaggedTemplateExpression':
			return true;
		case 'CallExpression': {
			const callee = node.callee;
			if (callee.type !== 'MemberExpression') return false;
			if (callee.property.type === 'Identifier' && QUERY_METHODS.has(callee.property.name)) return true;
			return isQuery(callee.object, scope, seen);
		}
		case 'MemberExpression':
			return isQuery(node.object, scope, seen);
		case 'Identifier': {
			const def = ASTUtils.findVariable(scope, node)?.defs[0];
			if (def?.type !== 'Variable' || def.parent.kind !== 'const' || !def.node.init) return false;
			return isQuery(def.node.init, scope, seen);
		}
		default:
			return false;
	}
}

/** inArray/notInArray as drizzle-orm's: imported from it, or handed in as a parameter (the operators of a callback) */
function isDrizzleFunction(callee: TSESTree.Identifier, scope: Scope): boolean {
	const def = ASTUtils.findVariable(scope, callee)?.defs[0];
	if (!def) return false;
	if (def.type === 'ImportBinding') {
		const source = def.parent.type === 'ImportDeclaration' ? def.parent.source.value : '';
		return /^drizzle-orm(\/|$)/.test(source);
	}
	return def.type === 'Parameter';
}

const rule = createRule<[], MessageIds>({
	defaultOptions: [],
	name: 'no-variable-length-in-array',
	meta: {
		type: 'suggestion',
		docs: {
			description:
				"Disallow `inArray`/`notInArray` with a list whose length is only known at run time: every length is a different SQL statement, so the query can't be prepared or prebuilt.",
		},
		messages: {
			variableLength:
				"`{{fn}}` gets a list whose length is only known at run time. The SQL has one placeholder per element (`in ($1, $2, …)`), so every length is a different statement, which can't be prepared or prebuilt. Pass the list as one array parameter instead: sql`${{{column}}} {{operator}}(${sql.param({{values}})})`",
		},
		schema: [],
	},
	create(context) {
		const sourceCode = context.sourceCode ?? context.getSourceCode();
		return {
			CallExpression(node) {
				if (node.callee.type !== 'Identifier') return;
				const operator = ARRAY_OPERATORS[node.callee.name];
				if (!operator) return;
				const [column, values] = node.arguments;
				if (!column || !values || values.type === 'SpreadElement') return;
				if (values.type === 'ArrayExpression' && values.elements.every((e) => e?.type !== 'SpreadElement')) return;

				const scope = scopeOf(context, node);
				if (!isDrizzleFunction(node.callee, scope)) return;
				if (values.type !== 'ArrayExpression' && isQuery(values, scope)) return;

				context.report({
					node: values,
					messageId: 'variableLength',
					data: {
						fn: node.callee.name,
						column: sourceCode.getText(column),
						operator,
						values: values.type === 'ArrayExpression' ? '[…]' : sourceCode.getText(values),
					},
				});
			},
		};
	},
});

export default rule;
