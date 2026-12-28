import { describe, it } from 'vitest';
import { toCamelCase, toSnakeCase } from '~/casing';

describe.concurrent('casing', () => {
	it('transforms to snake case', ({ expect }) => {
		expect(toSnakeCase('drizzleKit')).toEqual('drizzle_kit');
	});

	it('transforms an uppercase acronym/abbreviation to snake case', ({ expect }) => {
		expect(toSnakeCase('drizzleORM')).toEqual('drizzle_orm');
	});

	it('transforms a camel case acronym/abbreviation to snake case', ({ expect }) => {
		expect(toSnakeCase('drizzleOrm')).toEqual('drizzle_orm');
	});

	it('transforms an uppercase acronym/abbreviation followed by a word to snake case', ({ expect }) => {
		expect(toSnakeCase('drizzleORMAndKit')).toEqual('drizzle_orm_and_kit');
	});

	it('transforms a camel case acronym/abbreviation followed by a word to snake case', ({ expect }) => {
		expect(toSnakeCase('drizzleOrmAndKit')).toEqual('drizzle_orm_and_kit');
	});

	it('transforms to camel case 1', ({ expect }) => {
		expect(toCamelCase('drizzle_kit')).toEqual('drizzleKit');
	});

	// Unicode-aware casing (non-Latin scripts)
	// https://github.com/drizzle-team/drizzle-orm/issues/6082
	it('preserves caseless scripts when transforming to snake case', ({ expect }) => {
		// Korean, Japanese and Arabic have no case, so they are kept as-is (previously dropped entirely)
		expect(toSnakeCase('칼럼명')).toEqual('칼럼명');
		expect(toSnakeCase('日本語')).toEqual('日本語');
		expect(toSnakeCase('العمود')).toEqual('العمود');
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/6082
	it('preserves caseless scripts when transforming to camel case', ({ expect }) => {
		expect(toCamelCase('칼럼명')).toEqual('칼럼명');
		expect(toCamelCase('日本語')).toEqual('日本語');
		expect(toCamelCase('العمود')).toEqual('العمود');
	});

	it('preserves combining marks when transforming identifiers', ({ expect }) => {
		expect(toSnakeCase('cafe\u0301Menu')).toEqual('cafe\u0301_menu');
		expect(toCamelCase('cafe\u0301_menu')).toEqual('cafe\u0301Menu');
		expect(toSnakeCase('कर्म')).toEqual('कर्म');
		expect(toCamelCase('कर्म')).toEqual('कर्म');
		expect(toSnakeCase('ABC\u0301Def')).toEqual('abc\u0301_def');
		expect(toSnakeCase('A\u0301BC')).toEqual('a\u0301bc');
		expect(toCamelCase('foo_A\u0301BC')).toEqual('fooA\u0301BC');
	});

	it('preserves titlecase letters when transforming identifiers', ({ expect }) => {
		expect(toSnakeCase('ǅuroName')).toEqual('ǆuro_name');
		expect(toCamelCase('ǅuro_name')).toEqual('ǆuroName');
	});

	it('splits cased non-Latin words on case boundaries', ({ expect }) => {
		expect(toSnakeCase('ПриветМир')).toEqual('привет_мир');
		expect(toCamelCase('привет_мир')).toEqual('приветМир');
		expect(toSnakeCase('中文')).toEqual('中文');
		expect(toCamelCase('中文')).toEqual('中文');
	});
});
