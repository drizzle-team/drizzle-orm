import { ASTUtils, ESLintUtils, type TSESLint, type TSESTree } from '@typescript-eslint/utils';

const createRule = ESLintUtils.RuleCreator(() => 'https://github.com/drizzle-team/eslint-plugin-drizzle');

type MessageIds = 'notANumber';

/** aggregates whose Postgres type is bigint or numeric: the drivers give them as a string or a BigInt */
const AGGREGATE = /\b(count|sum|avg)\s*\(/i;
/** a cast to a type the drivers give as a JS number, over the whole expression */
const NUMBER_TYPE = String.raw`(?:int|integer|int2|int4|smallint|float|float4|float8|real|double\s+precision)`;
const CAST_AFTER = new RegExp(String.raw`::\s*${NUMBER_TYPE}\s*$`, 'i');
const CAST_AROUND = new RegExp(String.raw`^\s*cast\s*\([\s\S]*\bas\s+${NUMBER_TYPE}\s*\)\s*$`, 'i');

type Scope = TSESLint.Scope.Scope;

function scopeOf(context: Readonly<TSESLint.RuleContext<MessageIds, []>>, node: TSESTree.Node): Scope {
	const sourceCode = context.sourceCode as { getScope?: (n: TSESTree.Node) => Scope } | undefined;
	return sourceCode?.getScope ? sourceCode.getScope(node) : context.getScope();
}

/** `sql` as drizzle-orm's: imported from it */
function isDrizzleSql(tag: TSESTree.Identifier, scope: Scope): boolean {
	const def = ASTUtils.findVariable(scope, tag)?.defs[0];
	if (def?.type !== 'ImportBinding') return false;
	const source = def.parent.type === 'ImportDeclaration' ? def.parent.source.value : '';
	return /^drizzle-orm(\/|$)/.test(source);
}

const rule = createRule<[], MessageIds>({
	defaultOptions: [],
	name: 'no-number-typed-aggregate',
	meta: {
		type: 'problem',
		docs: {
			description:
				'Disallow `sql<number>` over count, sum or avg without a cast or a mapping: Postgres returns bigint or numeric, which the driver gives as a string or a BigInt, so the type is not what the value is.',
		},
		messages: {
			notANumber:
				'`sql<number>` over {{fn}}(…): Postgres returns it as {{pgType}}, which the driver gives as a string or a BigInt, not a number, so `=== 0` is never true and `+` concatenates. Cast it in SQL ({{fix}}) or map it: `.mapWith(Number)`.',
		},
		schema: [],
	},
	create(context) {
		return {
			TaggedTemplateExpression(node) {
				if (node.tag.type !== 'Identifier' || node.tag.name !== 'sql') return;
				const args = (node as { typeArguments?: TSESTree.TSTypeParameterInstantiation }).typeArguments
					?? (node as { typeParameters?: TSESTree.TSTypeParameterInstantiation }).typeParameters;
				const type = args?.params[0];
				if (type?.type !== 'TSNumberKeyword') return;
				// the SQL text, each ${…} a placeholder
				const text = node.quasi.quasis.map((q) => q.value.cooked ?? q.value.raw).join('$x');
				const found = AGGREGATE.exec(text);
				if (!found) return;
				if (CAST_AFTER.test(text) || CAST_AROUND.test(text)) return;
				// `sql<number>`…`.mapWith(Number)`
				const parent = node.parent;
				if (
					parent?.type === 'MemberExpression' && parent.object === node && parent.property.type === 'Identifier'
					&& parent.property.name === 'mapWith'
				) return;
				if (!isDrizzleSql(node.tag, scopeOf(context, node))) return;
				const fn = found[1]!.toLowerCase();
				context.report({
					node,
					messageId: 'notANumber',
					data: {
						fn,
						pgType: fn === 'count' ? 'bigint' : fn === 'avg' ? 'numeric' : 'bigint or numeric',
						fix: fn === 'count' ? '`count(*)::int`' : `\`${fn}(…)::float8\`, or \`::int\` when it is whole`,
					},
				});
			},
		};
	},
});

export default rule;
