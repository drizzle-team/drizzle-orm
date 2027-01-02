// @ts-ignore
import { RuleTester } from '@typescript-eslint/rule-tester';

import myRule from '../src/no-variable-length-in-array';

const parserResolver = require.resolve('@typescript-eslint/parser');

const ruleTester = new RuleTester({
	parser: parserResolver,
	parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
});

const imports = `import { inArray, notInArray, sql } from 'drizzle-orm';\n`;

ruleTester.run('no variable length in array', myRule, {
	valid: [
		imports + 'inArray(users.id, [1, 2, 3])',
		imports + 'inArray(users.id, [a, b.c, f()])',
		imports + 'notInArray(users.id, [])',
		imports + 'inArray(users.id, db.select({ id: posts.authorId }).from(posts))',
		imports + 'inArray(users.id, db.select({ id: posts.authorId }).from(posts).where(gt(posts.views, n)))',
		imports + 'inArray(users.id, sql`(select 1)`)',
		imports + 'const sq = db.select({ id: posts.authorId }).from(posts);\ninArray(users.id, sq)',
		imports + 'sql`${users.id} = any(${sql.param(ids)})`',
		// not drizzle's
		`import { inArray } from './utils';\ninArray(users.id, ids)`,
		'function inArray(a, b) {}\ninArray(users.id, ids)',
	],
	invalid: [
		{
			code: imports + 'inArray(users.id, ids)',
			errors: [{
				messageId: 'variableLength',
				data: { fn: 'inArray', column: 'users.id', operator: '= any', values: 'ids' },
			}],
		},
		{
			code: imports + 'notInArray(users.id, input.ids)',
			errors: [{
				messageId: 'variableLength',
				data: { fn: 'notInArray', column: 'users.id', operator: '<> all', values: 'input.ids' },
			}],
		},
		{
			code: imports + 'inArray(users.id, ids.map(Number))',
			errors: [{
				messageId: 'variableLength',
				data: { fn: 'inArray', column: 'users.id', operator: '= any', values: 'ids.map(Number)' },
			}],
		},
		{
			code: imports + 'inArray(users.id, [1, ...rest])',
			errors: [{
				messageId: 'variableLength',
				data: { fn: 'inArray', column: 'users.id', operator: '= any', values: '[…]' },
			}],
		},
		{
			code: imports + "inArray(users.id, sql.placeholder('ids'))",
			errors: [{
				messageId: 'variableLength',
				data: { fn: 'inArray', column: 'users.id', operator: '= any', values: "sql.placeholder('ids')" },
			}],
		},
		{
			// a `let` can be reassigned, so it isn't taken as a subquery
			code: imports + 'let ids = db.select({ id: posts.id }).from(posts);\ninArray(users.id, ids)',
			errors: [{
				messageId: 'variableLength',
				data: { fn: 'inArray', column: 'users.id', operator: '= any', values: 'ids' },
			}],
		},
		{
			code: `import { inArray } from 'drizzle-orm/sql';\ninArray(users.id, ids)`,
			errors: [{
				messageId: 'variableLength',
				data: { fn: 'inArray', column: 'users.id', operator: '= any', values: 'ids' },
			}],
		},
		{
			// the operators handed to a callback
			code: 'db.query.users.findMany({ where: (u, { inArray }) => inArray(u.id, ids) })',
			errors: [{
				messageId: 'variableLength',
				data: { fn: 'inArray', column: 'u.id', operator: '= any', values: 'ids' },
			}],
		},
	],
});
