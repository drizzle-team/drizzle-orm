import type { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'drizzle-orm/postgres';
import { expectTypeOf, test } from 'vitest';
import { type Config, defineConfig } from '../../src';
import type {
	CheckOptions,
	ExportOptions,
	GenerateOptions,
	PullOptions,
	PushOptions,
	UpOptions,
} from '../../src/cli/contract';
import type { Hint } from '../../src/cli/hints';
import type { MssqlDeltaSnapshot, MssqlSchemaState } from '../../src/dialects/mssql/snapshot';
import type { MysqlDeltaSnapshot, MysqlSchemaState } from '../../src/dialects/mysql/snapshot';
import type { PostgresSchemaState, PostgresSnapshot } from '../../src/dialects/postgres/snapshot';
import type * as postgresApi from '../../src/ext/api-postgres';
import type * as mssqlApi from '../../src/payload/mssql';
import type * as mysqlApi from '../../src/payload/mysql';

type IsKeyOf<K extends PropertyKey, T> = K extends keyof T ? true : false;

test('SDK option types omit the CLI-only output/json keys', () => {
	expectTypeOf<IsKeyOf<'output', GenerateOptions>>().toEqualTypeOf<false>();
	expectTypeOf<IsKeyOf<'json', GenerateOptions>>().toEqualTypeOf<false>();
	expectTypeOf<IsKeyOf<'output', PushOptions>>().toEqualTypeOf<false>();
	expectTypeOf<IsKeyOf<'json', PushOptions>>().toEqualTypeOf<false>();
	expectTypeOf<IsKeyOf<'output', CheckOptions>>().toEqualTypeOf<false>();
});

test('CheckOptions omits output', () => {
	expectTypeOf<IsKeyOf<'output', CheckOptions>>().toEqualTypeOf<false>();
});

test('ExportOptions omits output and hints', () => {
	expectTypeOf<IsKeyOf<'output', ExportOptions>>().toEqualTypeOf<false>();
	expectTypeOf<IsKeyOf<'hints', ExportOptions>>().toEqualTypeOf<false>();
});

test('UpOptions omits output and hints', () => {
	expectTypeOf<IsKeyOf<'output', UpOptions>>().toEqualTypeOf<false>();
	expectTypeOf<IsKeyOf<'hints', UpOptions>>().toEqualTypeOf<false>();
});

test('PullOptions omits output', () => {
	expectTypeOf<IsKeyOf<'output', PullOptions>>().toEqualTypeOf<false>();
});

test('PushOptions takes flat credentials, not a dbCredentials wrapper', () => {
	expectTypeOf<IsKeyOf<'dbCredentials', PushOptions>>().toEqualTypeOf<false>();
});

test('SDK hints is a raw Hint[], never a JSON string', () => {
	expectTypeOf<GenerateOptions['hints']>().toEqualTypeOf<Hint[] | undefined>();
	expectTypeOf<PushOptions['hints']>().toEqualTypeOf<Hint[] | undefined>();
});

// https://github.com/drizzle-team/drizzle-orm/issues/2995
// https://github.com/drizzle-team/drizzle-orm/issues/3222
// https://github.com/drizzle-team/drizzle-orm/issues/4476
test('Config accepts a pglite client instead of dbCredentials', () => {
	expectTypeOf<{
		dialect: 'postgresql';
		driver: 'pglite';
		client: PGlite;
	}>().toMatchTypeOf<Config>();
});

// Vitest also runs this file, so the value must exist at runtime.
const pool = {} as Pool;

test('defineConfig accepts a Drizzle Postgres Pool as dbCredentials.client', () => {
	defineConfig({ dialect: 'postgresql', dbCredentials: { client: pool } });
});

test('defineConfig rejects dbCredentials.client combined with url', () => {
	defineConfig({
		dialect: 'postgresql',
		// @ts-expect-error
		dbCredentials: { client: pool, url: 'postgres://localhost:5432/db' },
	});
});

test('the mysql programmatic API works with schema states, as the postgres API does', () => {
	expectTypeOf<ReturnType<typeof mysqlApi.generateDrizzleJson>>().toEqualTypeOf<Promise<MysqlSchemaState>>();
	expectTypeOf<Parameters<typeof mysqlApi.generateDrizzleJson>>().toEqualTypeOf<
		[imports: Record<string, unknown>, prevId?: string]
	>();

	expectTypeOf<ReturnType<typeof mysqlApi.generateMigration>>().toEqualTypeOf<
		Promise<{ sqlStatements: string[]; snapshot: MysqlDeltaSnapshot; hints: Hint[] }>
	>();
	expectTypeOf<Parameters<typeof mysqlApi.generateMigration>>().toEqualTypeOf<
		[
			prev: MysqlSchemaState | Record<string, any> | null | undefined,
			cur: MysqlSchemaState | Record<string, any>,
			options?: { hints?: Hint[]; interactive?: boolean },
		]
	>();

	expectTypeOf<ReturnType<typeof mysqlApi.reconstruct>>().toEqualTypeOf<Promise<MysqlSchemaState>>();
	expectTypeOf<Parameters<typeof mysqlApi.reconstruct>>().toEqualTypeOf<Parameters<typeof postgresApi.reconstruct>>();

	expectTypeOf<ReturnType<typeof mysqlApi.up>>().toEqualTypeOf<
		Promise<{ snapshots: Record<string, MysqlDeltaSnapshot>; hints: string[] }>
	>();
	expectTypeOf<Parameters<typeof mysqlApi.up>>().toEqualTypeOf<Parameters<typeof postgresApi.up>>();

	expectTypeOf<ReturnType<typeof postgresApi.reconstruct>>().toEqualTypeOf<Promise<PostgresSchemaState>>();
	expectTypeOf<ReturnType<typeof postgresApi.up>>().toEqualTypeOf<
		Promise<{ snapshots: Record<string, PostgresSnapshot>; hints: string[] }>
	>();
});

test('a mysql schema state and snapshot have the fields of their postgres twins', () => {
	expectTypeOf<keyof MysqlSchemaState>().toEqualTypeOf<keyof PostgresSchemaState>();
	expectTypeOf<keyof MysqlDeltaSnapshot>().toEqualTypeOf<keyof PostgresSnapshot>();
});

test('the mssql programmatic API works with schema states, as the postgres API does', () => {
	expectTypeOf<ReturnType<typeof mssqlApi.generateDrizzleJson>>().toEqualTypeOf<Promise<MssqlSchemaState>>();
	expectTypeOf<Parameters<typeof mssqlApi.generateDrizzleJson>>().toEqualTypeOf<
		[imports: Record<string, unknown>, prevId?: string, schemaFilters?: string[]]
	>();

	expectTypeOf<ReturnType<typeof mssqlApi.generateMigration>>().toEqualTypeOf<
		Promise<{ sqlStatements: string[]; snapshot: MssqlDeltaSnapshot; hints: Hint[] }>
	>();
	expectTypeOf<Parameters<typeof mssqlApi.generateMigration>>().toEqualTypeOf<
		[
			prev: MssqlSchemaState | Record<string, any> | null | undefined,
			cur: MssqlSchemaState | Record<string, any>,
			options?: { hints?: Hint[]; interactive?: boolean },
		]
	>();

	expectTypeOf<ReturnType<typeof mssqlApi.reconstruct>>().toEqualTypeOf<Promise<MssqlSchemaState>>();
	expectTypeOf<Parameters<typeof mssqlApi.reconstruct>>().toEqualTypeOf<Parameters<typeof postgresApi.reconstruct>>();

	expectTypeOf<ReturnType<typeof mssqlApi.up>>().toEqualTypeOf<
		Promise<{ snapshots: Record<string, MssqlDeltaSnapshot>; hints: string[] }>
	>();
	expectTypeOf<Parameters<typeof mssqlApi.up>>().toEqualTypeOf<Parameters<typeof postgresApi.up>>();
});

test('an mssql schema state and snapshot have the fields of their postgres twins', () => {
	expectTypeOf<keyof MssqlSchemaState>().toEqualTypeOf<keyof PostgresSchemaState>();
	expectTypeOf<keyof MssqlDeltaSnapshot>().toEqualTypeOf<keyof PostgresSnapshot>();
});
