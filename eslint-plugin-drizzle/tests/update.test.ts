// @ts-ignore
import { RuleTester } from '@typescript-eslint/rule-tester';

import myRule from '../src/enforce-update-with-where';

const parserResolver = require.resolve('@typescript-eslint/parser');

const ruleTester = new RuleTester({
	parser: parserResolver,
});

ruleTester.run('enforce update with where (default options)', myRule, {
	valid: [
		'const a = db.update({}).set().where({});',
		'const a = db.update();',
		'update()',
		`db
      .update()
      .set()
      .where()`,
		`dataSource
      .update()
      .set()
      .where()`,
		`this
      .dataSource
      .update()
      .set()
      .where()`,
	],
	invalid: [
		{
			code: 'db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
		},
		{
			code: 'this.database.db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
		},
		{
			code: 'const a = await db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
		},
		{
			code: 'const a = db.update({}).set',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
		},
		{
			code: `const a = database
        .update({})
        .set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
		},
		{
			code: `const a = getDatabase().update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
		},
		{
			code: `const a = getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
		},
		{
			code: `const a = getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
		},
		{
			code: `const a = this.dataSource.getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'this.dataSource.getDatabase(...)' } }],
		},
		{
			code: `const a = this.getDataSource().getDatabase(arg1, arg2).update({}).set()`,
			errors: [{
				messageId: 'enforceUpdateWithWhere',
				data: { drizzleObjName: 'this.getDataSource(...).getDatabase(...)' },
			}],
		},
		{
			code: `const a = this.getDataSource().db.update({}).set()`,
			errors: [{
				messageId: 'enforceUpdateWithWhere',
				data: { drizzleObjName: 'this.getDataSource(...).db' },
			}],
		},
	],
});

ruleTester.run('enforce update with where (string option)', myRule, {
	valid: [
		{ code: 'const a = db.update({}).set().where({});', options: [{ drizzleObjectName: 'db' }] },
		{ code: 'const a = this.database.db.update({}).set().where({});', options: [{ drizzleObjectName: 'db' }] },
		{ code: 'update.db.update()', options: [{ drizzleObjectName: 'db' }] },
		{
			code: `dataSource
      .update()
      .set()`,
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: `const a = database
        .update({})`,
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: `const a = getDatabase(arg1, arg2).update({}).set()`,
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: `const a = this.database.getDatabase().update({}).set()`,
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: `const a = this.getDataSource().getDatabase(arg1, arg2).update({}).set()`,
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: `const a = this.getDataSource().db.update({}).set()`,
			options: [{ drizzleObjectName: 'getDataSource' }],
		},
	],
	invalid: [
		{
			code: 'db.update({}).set({})',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: 'this.dataSource.db.update({}).set({})',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: 'const a = await db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: 'const a = db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: 'db' }],
		},
		{
			code: `const a = getDatabase().update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
			options: [{ drizzleObjectName: 'getDatabase' }],
		},
		{
			code: `const a = getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
			options: [{ drizzleObjectName: 'getDatabase' }],
		},
		{
			code: `const a = getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
			options: [{ drizzleObjectName: 'getDatabase' }],
		},
		{
			code: `const a = this.dataSource.getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'this.dataSource.getDatabase(...)' } }],
			options: [{ drizzleObjectName: 'getDatabase' }],
		},
		{
			code: `const a = this.getDataSource().getDatabase(arg1, arg2).update({}).set()`,
			errors: [{
				messageId: 'enforceUpdateWithWhere',
				data: { drizzleObjName: 'this.getDataSource(...).getDatabase(...)' },
			}],
			options: [{ drizzleObjectName: 'getDatabase' }],
		},
		{
			code: `const a = this.getDataSource().db.update({}).set()`,
			errors: [{
				messageId: 'enforceUpdateWithWhere',
				data: { drizzleObjName: 'this.getDataSource(...).db' },
			}],
			options: [{ drizzleObjectName: 'db' }],
		},
	],
});

ruleTester.run('enforce update with where (array option)', myRule, {
	valid: [
		{ code: 'const a = db.update({}).set().where({});', options: [{ drizzleObjectName: ['db'] }] },
		{ code: 'const a = this.dataSource.db.update({}).set().where({});', options: [{ drizzleObjectName: ['db'] }] },
		{ code: 'update.db.something', options: [{ drizzleObjectName: ['db'] }] },
		{
			code: `dataSource
      .update()
      .set()
      .where()`,
			options: [{ drizzleObjectName: ['db', 'dataSource'] }],
		},
		{
			code: `const a = database
        .update({})`,
			options: [{ drizzleObjectName: ['db'] }],
		},
		{
			code: `const a = getDatabase(arg1, arg2).update({}).set()`,
			options: [{ drizzleObjectName: ['db'] }],
		},
		{
			code: `const a = this.database.getDatabase().update({}).set()`,
			options: [{ drizzleObjectName: ['db', 'database'] }],
		},
		{
			code: `const a = this.getDataSource().getDatabase(arg1, arg2).update({}).set()`,
			options: [{ drizzleObjectName: ['db', 'getDataSource'] }],
		},
		{
			code: `const a = this.getDataSource().db.update({}).set()`,
			options: [{ drizzleObjectName: ['getDataSource'] }],
		},
	],
	invalid: [
		{
			code: 'db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: ['db', 'anotherName'] }],
		},
		{
			code: 'this.dataSource.db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: ['db', 'anotherName'] }],
		},
		{
			code: 'dataSource.update({}).set({})',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: ['db', 'dataSource'] }],
		},
		{
			code: 'const a = await db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: ['db'] }],
		},
		{
			code: 'const a = db.update({}).set()',
			errors: [{ messageId: 'enforceUpdateWithWhere' }],
			options: [{ drizzleObjectName: ['db'] }],
		},
		{
			code: `const a = getDatabase().update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
			options: [{ drizzleObjectName: ['getDatabase', 'db'] }],
		},
		{
			code: `const a = getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
			options: [{ drizzleObjectName: ['getDatabase', 'db'] }],
		},
		{
			code: `const a = getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'getDatabase(...)' } }],
			options: [{ drizzleObjectName: ['getDatabase', 'db'] }],
		},
		{
			code: `const a = this.dataSource.getDatabase(arg1, arg2).update({}).set()`,
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'this.dataSource.getDatabase(...)' } }],
			options: [{ drizzleObjectName: ['getDatabase', 'dataSource'] }],
		},
		{
			code: `const a = this.getDataSource().getDatabase(arg1, arg2).update({}).set()`,
			errors: [{
				messageId: 'enforceUpdateWithWhere',
				data: { drizzleObjName: 'this.getDataSource(...).getDatabase(...)' },
			}],
			options: [{ drizzleObjectName: ['getDatabase'] }],
		},
		{
			code: `const a = this.getDataSource().db.update({}).set()`,
			errors: [{
				messageId: 'enforceUpdateWithWhere',
				data: { drizzleObjName: 'this.getDataSource(...).db' },
			}],
			options: [{ drizzleObjectName: ['db'] }],
		},
	],
});

ruleTester.run('enforce update with where (no cross-statement state leak)', myRule, {
	valid: [
		// `.where(...)` chained on the update call itself stays valid even after another statement
		'const filtered = base.where(x);\nconst a = db.update({}).set({}).where({});',
	],
	invalid: [
		{
			// a `.where()` on a previous statement must not suppress the report
			code: 'const filtered = base.where(x);\ndb.update(users).set({});',
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'db' } }],
		},
		{
			code: 'const filtered = base.where(x);\nthis.dataSource.db.update({}).set({});',
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'this.dataSource.db' } }],
		},
		{
			code: 'let q = db.select().from(users).$dynamic();\nq = q.where(filter);\nawait db.update(users).set({});',
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'db' } }],
		},
	],
});

ruleTester.run('enforce update with where (.from() before .where())', myRule, {
	valid: [
		'const a = db.update({}).set({}).from({}).where({});',
		'const a = db.update({}).set({}).from({}).where({}).returning();',
	],
	invalid: [
		{
			code: 'const a = db.update({}).set({}).from({});',
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'db' } }],
		},
	],
});

ruleTester.run('enforce update with where (actual chained method call)', myRule, {
	valid: [
		'db.update(users).set({}).from(other)["where"](filter);',
	],
	invalid: [
		{
			code: 'wrapper(db.update(users).set({})).where(filter);',
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'db' } }],
		},
		{
			code: 'wrapper[db.update(users).set({})].where(filter);',
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'db' } }],
		},
		{
			code: 'const where = db.update(users).set({}).where;',
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'db' } }],
		},
		{
			code: 'db.update(users).set({})[where](filter);',
			errors: [{ messageId: 'enforceUpdateWithWhere', data: { drizzleObjName: 'db' } }],
		},
	],
});
