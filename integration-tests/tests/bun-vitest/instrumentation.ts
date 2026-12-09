import { composeHint, createProvider, requireEnv } from '@drizzle/test-utils';
import { SQL } from 'bun';
import {
	defineRelations,
	type ExtractTablesFromSchema,
	type RelationsBuilder,
	type RelationsBuilderConfig,
} from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sql/postgres';
import { test as base } from 'vitest';
import type { PgTestFixtures, PostgresSchema } from '../pg/instrumentation';
import { relations } from '../pg/relations';

// The fixtures of `tests/pg/instrumentation.ts` for the drivers that only run in Bun, so the pg suites (`tests/pg/*.ts`)
// run on them as they are. Only types come from there: its module loads every Node driver

/** Drops and creates the databases, so each run starts from empty ones whatever an earlier run left */
const recreateDatabases = async (dbs: string[]) => {
	const admin = new SQL(requireEnv('PG_CONNECTION_STRING', composeHint('postgres')), { max: 1 });
	for (const db of dbs) {
		await admin.unsafe(`drop database if exists "${db}" with (force)`);
		await admin.unsafe(`create database "${db}"`);
	}
	await admin.close();
};

const databaseUrl = (db: string) => {
	const url = new URL(process.env['PG_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	return url.toString();
};

export const prepareBunSql = async (db: string) => {
	const client = new SQL(databaseUrl(db), { max: 1 });

	await client.unsafe('drop schema if exists public, "mySchema" cascade;');
	await client.unsafe('create schema public');
	await client.unsafe('create schema "mySchema";');

	const query = async (sql: string, params: any[] = []) => [...await client.unsafe(sql, params)];

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.unsafe(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const provideForBunSql = async () => {
	const dbs = ['db0', 'db1', 'db2', 'db3', 'db4'].map((it) =>
		`${process.env['DRIZZLE_TEST_DB_PREFIX'] ?? ''}bun_${it}`
	);
	await recreateDatabases(dbs);

	// `reopen`: a new client on the same database, for the migrator tests (see `tests/pg/migrator.ts`)
	const clients = [];
	for (const db of dbs) clients.push({ ...await prepareBunSql(db), reopen: () => prepareBunSql(db) });
	return createProvider(clients);
};

type Vendor = 'bun-sql';

const testFor = (vendor: Vendor) => {
	return base.extend<PgTestFixtures>({
		provider: [
			// oxlint-disable-next-line no-empty-pattern
			async ({}, use) => {
				const provider = vendor === 'bun-sql' ? await provideForBunSql() : '' as never;

				// `PgTestFixtures['provider']` lists the clients of the Node drivers
				await use(provider as unknown as PgTestFixtures['provider']);
			},
			{ scope: 'file' },
		],
		kit: [
			async ({ provider }, use) => {
				const { client, batch, query, release, database } = await provider();
				await use({ client: client as any, query, batch, database });
				release();
			},
			{ scope: 'test' },
		],
		client: [
			async ({ kit }, use) => {
				await use(kit.client);
			},
			{ scope: 'test' },
		],
		peer: [
			async ({ kit }, use) => {
				const client = new SQL(databaseUrl(kit.database!), { max: 1 });
				const peer = { query: async (sql: string) => [...await client.unsafe(sql)], close: () => client.close() };
				await use(peer);
				await peer.close();
			},
			{ scope: 'test' },
		],
		db: [
			async ({ kit }, use) => {
				const db = drizzle({ client: kit.client as SQL, relations });

				// Bun's result array carries `count`, `command`…: `'objects'` rows are copied into a plain array, as other drivers give
				const execute = db.execute.bind(db);
				db.execute = ((query: any, mode?: any) => {
					if (mode !== 'objects') return execute(query, mode);
					const raw = execute(query, 'objects');
					const then = raw.then.bind(raw);
					raw.then = ((onFulfilled, onRejected) =>
						then((rows) => [...rows]).then(onFulfilled, onRejected)) as typeof raw.then;
					return raw;
				}) as typeof db.execute;

				await use(db);
			},
			{ scope: 'test' },
		],
		push: [
			async ({ kit }, use) => {
				const push = async (schema: any, params?: { log: 'statements' }) => {
					const { diff } = await import('../../../drizzle-kit/tests/postgres/mocks' as string);
					const res = await diff({}, schema, []);
					for (const s of res.sqlStatements) {
						if (params?.log === 'statements') {
							console.log(s);
						}
						await kit.query(s, []);
					}
				};

				await use(push);
			},
			{ scope: 'test' },
		],
		createDB: [
			async ({ kit }, use) => {
				const createDB = <S extends PostgresSchema>(
					schema: S,
					cb?: (
						helpers: RelationsBuilder<ExtractTablesFromSchema<S>>,
					) => RelationsBuilderConfig<ExtractTablesFromSchema<S>>,
					useJitMappers?: boolean,
					paramsInErrors?: boolean,
				) => {
					const relations = cb ? defineRelations(schema, cb) : defineRelations(schema);

					return drizzle({ client: kit.client as SQL, relations, jit: useJitMappers, paramsInErrors });
				};

				await use(createDB as PgTestFixtures['createDB']);
			},
			{ scope: 'test' },
		],
	});
};

export const bunSqlTest = testFor('bun-sql');

export type Test = ReturnType<typeof testFor>;
