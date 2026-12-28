import { describe, expect, it } from 'vitest';
import {
	gelTable,
	getTableConfig as getGelTableConfig,
	index as gelIndex,
	integer as gelInteger,
} from '~/gel-core/index.ts';
import {
	getTableConfig as getMySqlTableConfig,
	index as mysqlIndex,
	int as mysqlInt,
	mysqlTable,
} from '~/mysql-core/index.ts';
import {
	getTableConfig as getPgTableConfig,
	index as pgIndex,
	integer,
	pgTable,
	primaryKey,
	text,
} from '~/pg-core/index.ts';
import {
	getTableConfig as getSingleStoreTableConfig,
	index as singleStoreIndex,
	int as singleStoreInt,
	singlestoreTable,
} from '~/singlestore-core/index.ts';
import {
	getTableConfig as getSQLiteTableConfig,
	index as sqliteIndex,
	integer as sqliteInteger,
	sqliteTable,
} from '~/sqlite-core/index.ts';

// https://github.com/drizzle-team/drizzle-orm/issues/6140
describe('unknown extra config values', () => {
	it('pgTable throws on unknown extra config values', () => {
		const t = pgTable('t', { id: integer('id') }, () => [{ totallyBogus: 42 }] as never);
		expect(() => getPgTableConfig(t)).toThrow('Can\'t use "Object" as an extra config value for pg table "t"');
	});

	it('mysqlTable throws on unknown extra config values', () => {
		const t = mysqlTable('t', { id: mysqlInt('id') }, () => [{ totallyBogus: 42 }] as never);
		expect(() => getMySqlTableConfig(t)).toThrow('Can\'t use "Object" as an extra config value for mysql table "t"');
	});

	it('sqliteTable throws on unknown extra config values', () => {
		const t = sqliteTable('t', { id: sqliteInteger('id') }, () => [{ totallyBogus: 42 }] as never);
		expect(() => getSQLiteTableConfig(t)).toThrow('Can\'t use "Object" as an extra config value for sqlite table "t"');
	});

	it('singlestoreTable throws on unknown extra config values', () => {
		const t = singlestoreTable('t', { id: singleStoreInt('id') }, () => [{ totallyBogus: 42 }] as never);
		expect(() => getSingleStoreTableConfig(t)).toThrow(
			'Can\'t use "Object" as an extra config value for singlestore table "t"',
		);
	});

	it('gelTable throws on unknown extra config values', () => {
		const t = gelTable('t', { id: gelInteger('id') }, () => [{ totallyBogus: 42 }] as never);
		expect(() => getGelTableConfig(t)).toThrow('Can\'t use "Object" as an extra config value for gel table "t"');
	});

	it('rejects invalid entries in the legacy object form', () => {
		const t = pgTable('legacy', { id: integer('id') }, () => ({ invalid: false }) as never);
		expect(() => getPgTableConfig(t)).toThrow('Can\'t use "Boolean" as an extra config value for pg table "legacy"');
	});

	it('rejects null entries without misidentifying the type', () => {
		const t = pgTable('null_config', { id: integer('id') }, () => [null] as never);
		expect(() => getPgTableConfig(t)).toThrow('Can\'t use "null" as an extra config value for pg table "null_config"');
	});

	it('rejects a mixed nested config instead of silently dropping a value', () => {
		const t = pgTable('nested', { id: integer('id') }, (t) => [[pgIndex('idx').on(t.id), { bogus: 1 }]] as never);
		expect(() => getPgTableConfig(t)).toThrow('Can\'t use "Object" as an extra config value for pg table "nested"');
	});

	it('still accepts valid extra config builders in all five dialects', () => {
		const pg = pgTable('t', { id: integer('id'), name: text('name') }, (t) => [
			primaryKey({ columns: [t.id] }),
			pgIndex('pg_idx').on(t.name),
		]);
		const mysql = mysqlTable('t', { id: mysqlInt('id') }, (t) => [mysqlIndex('mysql_idx').on(t.id)]);
		const sqlite = sqliteTable('t', { id: sqliteInteger('id') }, (t) => [sqliteIndex('sqlite_idx').on(t.id)]);
		const single = singlestoreTable(
			't',
			{ id: singleStoreInt('id') },
			(t) => [singleStoreIndex('single_idx').on(t.id)],
		);
		const gel = gelTable('t', { id: gelInteger('id') }, (t) => [gelIndex('gel_idx').on(t.id)]);
		expect(getPgTableConfig(pg).primaryKeys).toHaveLength(1);
		expect(getPgTableConfig(pg).indexes).toHaveLength(1);
		expect(getMySqlTableConfig(mysql).indexes).toHaveLength(1);
		expect(getSQLiteTableConfig(sqlite).indexes).toHaveLength(1);
		expect(getSingleStoreTableConfig(single).indexes).toHaveLength(1);
		expect(getGelTableConfig(gel).indexes).toHaveLength(1);
	});
});
