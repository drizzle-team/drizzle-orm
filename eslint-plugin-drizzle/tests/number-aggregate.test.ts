// @ts-ignore
import { RuleTester } from '@typescript-eslint/rule-tester';

import myRule from '../src/no-number-typed-aggregate';

const parserResolver = require.resolve('@typescript-eslint/parser');

const ruleTester = new RuleTester({
	parser: parserResolver,
	parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
});

const imports = `import { sql } from 'drizzle-orm';\n`;

ruleTester.run('no number typed aggregate', myRule, {
	valid: [
		imports + 'sql<number>`count(*)::int`',
		imports + 'sql<number>`count(*)::integer`',
		imports + 'sql<number>`cast(count(*) as integer)`',
		imports + 'sql<number>`sum(${t.amount})::float8`',
		imports + 'sql<number>`count(*)`.mapWith(Number)',
		imports + 'sql<string>`count(*)`',
		imports + 'sql`count(*)`',
		imports + 'sql<number>`${t.a} + 1`',
		// not drizzle's sql
		'import { sql } from "./db";\nsql<number>`count(*)`',
	],
	invalid: [
		{
			code: imports + 'sql<number>`count(*)`',
			errors: [{ messageId: 'notANumber', data: { fn: 'count', pgType: 'bigint', fix: '`count(*)::int`' } }],
		},
		{
			code: imports + 'sql<number>`count(distinct ${t.id}) filter (where ${t.ok})`',
			errors: [{ messageId: 'notANumber', data: { fn: 'count', pgType: 'bigint', fix: '`count(*)::int`' } }],
		},
		{
			code: imports + 'sql<number>`coalesce(sum(${t.amount}), 0)`',
			errors: [{
				messageId: 'notANumber',
				data: { fn: 'sum', pgType: 'bigint or numeric', fix: '`sum(…)::float8`, or `::int` when it is whole' },
			}],
		},
		{
			code: imports + 'sql<number>`avg(${t.amount})::numeric`',
			errors: [{
				messageId: 'notANumber',
				data: { fn: 'avg', pgType: 'numeric', fix: '`avg(…)::float8`, or `::int` when it is whole' },
			}],
		},
	],
});
