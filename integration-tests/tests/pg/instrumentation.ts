import {
	BeginTransactionCommand,
	CommitTransactionCommand,
	ExecuteStatementCommand,
	RDSDataClient,
	RollbackTransactionCommand,
} from '@aws-sdk/client-rds-data';
import { neon, neonConfig, type NeonQueryFunction, Pool as NeonPool } from '@neondatabase/serverless';

import { createPool as createPostgresPool } from '@drizzle-team/postgres';
import { createPool as createAuroraClient } from '@drizzle-team/postgres/aurora';
import { client as createHttpClient } from '@drizzle-team/postgres/http';
import { createPool as createPostgresNeonHttpClient } from '@drizzle-team/postgres/neon-http';
import { createPool as createPostgresNeonWsPool } from '@drizzle-team/postgres/neon-ws';
import { createPool as createPostgresPglitePool } from '@drizzle-team/postgres/pglite';
import { createProvider, requireEnv } from '@drizzle/test-utils';
import { PGlite } from '@electric-sql/pglite';
import {
	type AnyRelationsBuilderConfig,
	defineRelations,
	DrizzleConfig,
	type ExtractTablesFromSchema,
	type ExtractTablesWithRelations,
	type RelationsBuilder,
	type RelationsBuilderConfig,
} from 'drizzle-orm';
import { drizzle as drizzleAwsDataApi } from 'drizzle-orm/aws-data-api/pg';
import { drizzle as drizzleNeonHttp, type NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { drizzle as drizzleNeonWs } from 'drizzle-orm/neon-serverless';
import { drizzle as drizzleNetlify, type ServerlessDrizzleClient } from 'drizzle-orm/netlify-db';
import { drizzle as drizzleNodePostgres, nodePgCodecs } from 'drizzle-orm/node-postgres';
import { nodePgRawTextTypes } from 'drizzle-orm/node-postgres';
import type {
	PgEnum,
	PgEnumObject,
	PgMaterializedView,
	PgPolicy,
	PgRole,
	PgSchema,
	PgSequence,
	PgTable,
	PgView,
} from 'drizzle-orm/pg-core';
import { PgAsyncDatabase } from 'drizzle-orm/pg-core/async/db';
import { drizzle as drizzleProxy } from 'drizzle-orm/pg-proxy';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres';
import { drizzle as drizzlePostgresjs } from 'drizzle-orm/postgres-js';
import { drizzle as drizzleAurora } from 'drizzle-orm/postgres/aurora';
import { drizzle as drizzleHttp } from 'drizzle-orm/postgres/http';
import { drizzle as drizzlePostgresNeonHttp } from 'drizzle-orm/postgres/neon-http';
import { drizzle as drizzlePostgresNeonWs } from 'drizzle-orm/postgres/neon-ws';
import { drizzle as drizzlePostgresPglite } from 'drizzle-orm/postgres/pglite';
import { Client as ClientNodePostgres } from 'pg';
import postgres from 'postgres';
import { test as base } from 'vitest';
import ws from 'ws';
import { relations } from './relations';

export type PostgresSchema = Record<
	string,
	| PgTable<any>
	| PgEnum<any>
	| PgEnumObject<any>
	| PgSchema
	| PgSequence
	| PgView
	| PgMaterializedView
	| PgRole
	| PgPolicy
	| unknown
>;

neonConfig.webSocketConstructor = ws;

// compose/neon.yml runs Neon's proxy over a local Postgres, reached as host db.localtest.me: HTTP and WebSocket
// in plain text on port 4444 (NEON_LOCAL_PROXY_PORT on a shifted CI runner instance). Connection strings with that host
// switch every Neon driver to it.
const LOCAL_NEON_HOST = 'db.localtest.me';
const isLocalNeon = (connectionString: string | undefined) =>
	!!connectionString && new URL(connectionString).hostname === LOCAL_NEON_HOST;
const LOCAL_NEON_PROXY_PORT = process.env['NEON_LOCAL_PROXY_PORT'] ?? '4444';
const localNeonFetchEndpoint = (host: string) => `http://${host}:${LOCAL_NEON_PROXY_PORT}/sql`;
const localNeonWsProxy = (host: string) => `${host}:${LOCAL_NEON_PROXY_PORT}/v1`;
/** What drizzle's own Neon clients need to reach the local proxy (empty for real Neon). Tests that create such a client themselves spread these in. */
export const localNeonWsOptions = (connectionString: string) =>
	isLocalNeon(connectionString) ? { wsProxy: localNeonWsProxy, secure: false } : {};
export const localNeonHttpOptions = (connectionString: string) =>
	isLocalNeon(connectionString) ? { fetchEndpoint: localNeonFetchEndpoint } : {};
if (isLocalNeon(process.env['NEON_CONNECTION_STRING']) || isLocalNeon(process.env['NETLIFY_DB_URL'])) {
	neonConfig.fetchEndpoint = localNeonFetchEndpoint;
	neonConfig.wsProxy = localNeonWsProxy;
	neonConfig.useSecureWebSocket = false;
}

// NEON_LOCAL=1 (set by .github/ci/run-shard.sh for int:neon): fail loudly instead of quietly reaching Neon's cloud.
// Every Neon driver goes through fetch or a WebSocket, so both only accept the local proxy's host.
if (process.env['NEON_LOCAL']) {
	for (const name of ['NEON_CONNECTION_STRING', 'NETLIFY_DB_URL']) {
		const value = process.env[name];
		if (value && !isLocalNeon(value)) {
			throw new Error(`NEON_LOCAL is set, but ${name} does not point at the local Neon proxy (${LOCAL_NEON_HOST})`);
		}
	}
	// Host and port: a client that kept its cloud defaults (wss://db.localtest.me/v2) would otherwise only fail
	// with an opaque handshake error.
	const assertLocalNeon = (target: unknown) => {
		const raw = target instanceof Request ? target.url : String(target);
		const url = new URL(raw.includes('://') ? raw : `ws://${raw}`);
		if (url.hostname !== LOCAL_NEON_HOST) {
			throw new Error(
				`NEON_LOCAL is set, but a Neon driver connected to ${url.hostname} instead of ${LOCAL_NEON_HOST}`,
			);
		}
		if (url.port !== LOCAL_NEON_PROXY_PORT) {
			throw new Error(
				`NEON_LOCAL is set, but a Neon driver connected to ${url.origin} instead of the local proxy on port ${LOCAL_NEON_PROXY_PORT} — `
					+ 'pass localNeonWsOptions()/localNeonHttpOptions() to clients created outside instrumentation.ts',
			);
		}
	};
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		assertLocalNeon(input); // rejects the returned promise, as a failing fetch does
		return realFetch(input, init);
	}) as typeof fetch;
	const localOnly = <T extends new(...args: any[]) => object>(Base: T) =>
		class extends Base {
			constructor(...args: any[]) {
				assertLocalNeon(args[0]);
				super(...args);
			}
		};
	neonConfig.webSocketConstructor = localOnly(ws) as unknown as typeof ws;
	if (typeof globalThis.WebSocket !== 'undefined') globalThis.WebSocket = localOnly(globalThis.WebSocket);
	console.info(
		`NEON_LOCAL: every Neon driver goes through the local proxy at ${LOCAL_NEON_HOST}:${LOCAL_NEON_PROXY_PORT}`,
	);
}

/**
 * Locally all these databases live in one Postgres server behind the proxy, created on first use, so each driver
 * gets databases of its own whatever name a suite asks for: files that run in parallel never share one (the
 * neon-http and postgres-neon-http batch suites both ask for db6). On Neon the names are the hosted ones.
 */
const localNeonDatabase = (driver: string, name: string, connectionString: string | undefined) =>
	isLocalNeon(connectionString) ? `${driver}_${name}` : name;

/** The databases a provider hands to concurrent tests: the hosted names on Neon, per-driver local ones otherwise. */
export const neonPoolDatabases = (hosted: string[], connectionString: string | undefined) =>
	isLocalNeon(connectionString) ? hosted.map((_, i) => `pool${i}`) : hosted;

/**
 * Prepares a provider's clients one after another, as the providers always did. `reopen` prepares a new client on the
 * same database, for tests that need one of their own (the migrator's)
 */
const prepareSequentially = async <T extends object>(names: string[], prepare: (name: string) => Promise<T>) => {
	const clients: (T & { reopen: () => Promise<T> })[] = [];
	for (const name of names) clients.push({ ...await prepare(name), reopen: () => prepare(name) });
	return clients;
};

// The local proxy sits on a plain Postgres, so a test's database is created on first use: suites and concurrent
// workers each get their own, whatever their names. On Neon itself CI creates them through the API.
const ensuredLocalNeonDatabases = new Set<string>();
const ensureLocalNeonDatabase = async (url: URL) => {
	if (!isLocalNeon(url.toString())) return;
	const database = decodeURIComponent(url.pathname.slice(1));
	if (!database || ensuredLocalNeonDatabases.has(database)) return;

	const admin = new URL(url);
	admin.pathname = '/main';
	const pool = new NeonPool({ connectionString: admin.toString(), max: 1 });
	try {
		for (let attempt = 1;; attempt++) {
			try {
				await pool.query(`CREATE DATABASE "${database.replaceAll('"', '""')}"`);
				break;
			} catch (error) {
				const code = (error as { code?: string }).code;
				if (code === '42P04') break; // duplicate_database: another worker created it first
				// object_in_use: concurrent CREATE DATABASE commands can briefly contend for template1
				if (code === '55006' && attempt < 10) {
					await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
					continue;
				}
				throw error;
			}
		}
	} finally {
		await pool.end();
	}
	ensuredLocalNeonDatabases.add(database);
};

class ServerSimulator {
	constructor(private db: ClientNodePostgres) {}

	async query(sql: string, params: any[], method: 'all' | 'execute') {
		if (method === 'all') {
			try {
				const result = await this.db.query({
					text: sql,
					values: params,
					rowMode: 'array',
					// `all` serves queries drizzle decodes with codecs, which decode these column types from text
					types: nodePgRawTextTypes,
				});

				return { data: result.rows as any };
			} catch (e: any) {
				return { error: e };
			}
		} else if (method === 'execute') {
			try {
				const result = await this.db.query({
					text: sql,
					values: params,
				});

				return { data: result.rows as any };
			} catch (e: any) {
				return { error: e };
			}
		} else {
			return { error: 'Unknown method value' };
		}
	}

	async migrations(queries: string[]) {
		await this.db.query('BEGIN');
		try {
			for (const query of queries) {
				await this.db.query(query);
			}
			await this.db.query('COMMIT');
		} catch (e) {
			await this.db.query('ROLLBACK');
			throw e;
		}

		return {};
	}
}

export const _push = async (
	query: (sql: string, params: any[]) => Promise<any[]>,
	schema: any,
	log?: 'statements',
) => {
	const { diff } = await import('../../../drizzle-kit/tests/postgres/mocks' as string);

	const res = await diff({}, schema, []);

	for (const s of res.sqlStatements) {
		if (log === 'statements') console.log(s);
		await query(s, []).catch((e) => {
			console.error(s);
			console.error(e);
			throw e;
		});
	}
};

/**
 * Reset potentially broken by previous test runs schemas on hosted dbs
 */
export const resetSchemas = async (run: (sql: string) => Promise<any[]>) => {
	const schemas = await run(
		`select nspname from pg_namespace where nspname not in ('information_schema', 'neon_auth') and nspname !~ '^pg_'`,
	);

	for (const schema of schemas) {
		const name = String(Object.values(schema)[0]).replaceAll('"', '""');
		await run(`drop schema if exists "${name}" cascade`);
	}

	await run('create schema public');
	await run('create schema "mySchema"');
};

// CI gives each job its own copies of the hosted databases, and this prefix names them.
const hostedDatabase = (name: string) => `${process.env['CI_DATABASE_PREFIX'] ?? ''}${name}`;

export const prepareNeonHttpClient = async (name: string) => {
	const db = hostedDatabase(localNeonDatabase('neon_http', name, process.env['NEON_CONNECTION_STRING']));
	const url = new URL(process.env['NEON_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	await ensureLocalNeonDatabase(url);
	const client = neon(url.toString());

	await resetSchemas(async (sql) => await client(sql) as any[]);
	await client(`SET TIME ZONE 'UTC';`);

	const query = async (sql: string, params: any[] = []) => {
		const res = await client(sql, params);
		return res as any[];
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const prepareHttpClient = async (db: string) => {
	const gateway = requireEnv('PG_HTTP_GATEWAY_URL');

	const url = new URL(process.env['PG_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	const connectionString = url.toString();

	const client = createHttpClient({
		url: gateway,
		fetch: ((input: any, init: any) => {
			const headers = new Headers(init?.headers);
			headers.set('Neon-Connection-String', connectionString);
			return fetch(input, { ...init, headers });
		}) as any,
	});

	await client.query('drop schema if exists public, "mySchema" cascade;', []);
	await client.query('create schema public', []);
	await client.query('create schema "mySchema";', []);

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params, { mode: 'object' });
		return res.rows as any[];
	};

	const batch = async (statements: string[]) => {
		return client.batch(statements.map((sql) => ({ sql }))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const prepareNeonWsClient = async (name: string) => {
	const db = hostedDatabase(localNeonDatabase('neon_ws', name, process.env['NEON_CONNECTION_STRING']));
	const url = new URL(process.env['NEON_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	await ensureLocalNeonDatabase(url);
	const client = new NeonPool({ connectionString: url.toString(), max: 1 });

	await resetSchemas(async (sql) => (await client.query(sql)).rows);
	await client.query(`SET TIME ZONE 'UTC';`);

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params);
		return res.rows;
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.query(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const preparePostgresNeonWsClient = async (name: string) => {
	const db = hostedDatabase(localNeonDatabase('postgres_neon_ws', name, process.env['NEON_CONNECTION_STRING']));
	const url = new URL(process.env['NEON_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	await ensureLocalNeonDatabase(url);
	const client = createPostgresNeonWsPool({
		url: url.toString(),
		max: 1,
		...localNeonWsOptions(url.toString()),
	});

	await resetSchemas(async (sql) => (await client.query(sql)).rows as any[]);
	await client.query(`SET TIME ZONE 'UTC';`);

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params);
		return res.rows as any[];
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.query(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const preparePostgresNeonHttpClient = async (name: string) => {
	const db = hostedDatabase(localNeonDatabase('postgres_neon_http', name, process.env['NEON_CONNECTION_STRING']));
	const url = new URL(process.env['NEON_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	await ensureLocalNeonDatabase(url);
	const client = createPostgresNeonHttpClient({
		url: url.toString(),
		...localNeonHttpOptions(url.toString()),
	});

	await resetSchemas(async (sql) => (await client.query(sql, [])).rows as any[]);
	await client.query(`SET TIME ZONE 'UTC';`, []);

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params, { mode: 'object' });
		return res.rows as any[];
	};

	const batch = async (statements: string[]) => {
		return client.transaction(statements.map((sql) => ({ sql }))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const preparePglite = async () => {
	const client = new PGlite();
	await client.query('create schema "mySchema";');
	await client.query("SET TIME ZONE 'UTC';");

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params);
		return res.rows;
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.query(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: undefined };
};

/** The Drizzle Postgres pool on an in-process PGlite: UTC as a startup setting, so a reset session keeps it */
export const preparePostgresPglite = async () => {
	const client = createPostgresPglitePool(new PGlite(), { options: '-c TimeZone=UTC' });
	await client.query('create schema "mySchema";');

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params);
		return res.rows as any[];
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.query(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: undefined };
};

export const prepareNodePostgres = async (db: string) => {
	const url = new URL(process.env['PG_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	if (!url) throw new Error();

	const client = new ClientNodePostgres(url.toString());
	client.connect();

	await client.query('drop schema if exists public, "mySchema" cascade;');
	await client.query('create schema public');
	await client.query('create schema "mySchema";');

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params);
		return res.rows;
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.query(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const preparePostgres = async (db: string) => {
	const url = new URL(process.env['PG_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	if (!url) throw new Error();

	const client = createPostgresPool({ url: url.toString(), max: 1 });

	await client.query('drop schema if exists public, "mySchema" cascade;');
	await client.query('create schema public');
	await client.query('create schema "mySchema";');

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params);
		return res.rows;
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.query(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const preparePostgresjs = async (db: string) => {
	const url = new URL(process.env['PG_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	if (!url) throw new Error();

	const client = postgres(url.toString(), { max: 1, onnotice: () => {} });
	await client`drop schema if exists public, "mySchema" cascade;`;
	await client`create schema public`;
	await client`create schema "mySchema";`;

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.unsafe(sql, params);
		return res;
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.unsafe(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const prepareProxy = async (db: string) => {
	const url = new URL(process.env['PG_CONNECTION_STRING']!);
	url.pathname = `/${db}`;
	if (!url) throw new Error();

	const client = new ClientNodePostgres(url.toString());
	client.connect();

	await client.query('drop schema if exists public, "mySchema" cascade;');
	await client.query('create schema public');
	await client.query('create schema "mySchema";');

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.query(sql, params);
		return res.rows;
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.query(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

export const prepareNetlifyDb = async (name: string) => {
	const db = hostedDatabase(localNeonDatabase('netlify', name, process.env['NETLIFY_DB_URL']));
	const url = new URL(process.env['NETLIFY_DB_URL']!);
	url.pathname = `/${db}`;
	await ensureLocalNeonDatabase(url);
	const conStr = url.toString();
	const client: ServerlessDrizzleClient = {
		driver: 'serverless',
		connectionString: conStr,
		httpClient: neon(conStr),
		pool: new NeonPool({
			connectionString: conStr,
			max: 1,
		}),
	};

	await resetSchemas(async (sql) => (await client.pool.query(sql)).rows);
	await client.pool.query(`SET TIME ZONE 'UTC';`);

	const query = async (sql: string, params: any[] = []) => {
		const res = await client.pool.query(sql, params);
		return res.rows as any[];
	};

	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => client.pool.query(x))).then((results) => [results] as any);
	};

	return { client, query, batch, database: db };
};

/**
 * The hosted Aurora cluster the Data API suites (`tests/pg/aurora`: `aws-data-api/pg`, `postgres/aurora`,
 * `postgres/effect/aurora`) run on, local only for now. The cluster is reachable only through the Data API itself, so
 * databases, schemas and snapshot peers are all set up with Data API calls. Throws without the credentials
 */
export const hostedDataApiConfig = () => {
	const hint = 'Data API suites run on a hosted Aurora cluster, see integration-tests/.env.example';

	return {
		resourceArn: requireEnv('AURORA_RESOURCE_ARN', hint),
		secretArn: requireEnv('AURORA_SECRET_ARN', hint),
		region: requireEnv('AURORA_REGION', hint),
		credentials: {
			accessKeyId: requireEnv('AURORA_ACCESS_KEY', hint),
			secretAccessKey: requireEnv('AURORA_SECRET_ACCESS_KEY', hint),
		},
	};
};

export const prepareAurora = async (db: string) => {
	const { query, batch } = await prepareHostedDataApiDatabase(db);
	const client = createAuroraClient(auroraClientConfig(db));

	return { client, query, batch, database: db };
};

/** `@drizzle-team/postgres/aurora` client config for a database of the hosted cluster */
export const auroraClientConfig = (database: string) => ({ ...hostedDataApiConfig(), database });

const awsDataApiArns = () => {
	const { resourceArn, secretArn } = hostedDataApiConfig();
	return { resourceArn, secretArn };
};

let hostedDataApiClient: RDSDataClient | undefined;
const hostedDataApi = () => {
	const { resourceArn, secretArn, ...rdsConfig } = hostedDataApiConfig();
	hostedDataApiClient ??= new RDSDataClient(rdsConfig);
	return { client: hostedDataApiClient, resourceArn, secretArn };
};

const hostedDataApiStatement = async (sql: string, database?: string, transactionId?: string): Promise<any[]> => {
	const { client, resourceArn, secretArn } = hostedDataApi();
	// A paused serverless cluster rejects statements while it resumes
	for (let attempt = 0;; attempt++) {
		try {
			const res = await client.send(
				new ExecuteStatementCommand({ resourceArn, secretArn, database, transactionId, sql, formatRecordsAs: 'JSON' }),
			);
			return res.formattedRecords ? JSON.parse(res.formattedRecords) : [];
		} catch (e: any) {
			if (e?.name !== 'DatabaseResumingException' || attempt >= 12) throw e;
			await new Promise((r) => setTimeout(r, 5000));
		}
	}
};

export const recreateHostedDataApiDatabases = async (dbs: string[]) => {
	for (const db of dbs) {
		await hostedDataApiStatement(`drop database if exists ${db} with (force)`);
		await hostedDataApiStatement(`create database ${db}`);
	}
};

const prepareHostedDataApiDatabase = async (db: string) => {
	await hostedDataApiStatement('create schema "mySchema"', db);

	const query = async (sql: string, params: any[] = []) => {
		if (params.length) throw new Error('Hosted Data API kit queries take no params');
		return hostedDataApiStatement(sql, db);
	};
	const batch = async (statements: string[]) => {
		return Promise.all(statements.map((x) => hostedDataApiStatement(x, db))).then((results) => [results] as any);
	};

	return { query, batch };
};

/** A Data API transaction pins a connection, standing in for a second session in snapshot tests */
export const openHostedDataApiPeer = (database: string): SnapshotPeer => {
	const { client, resourceArn, secretArn } = hostedDataApi();
	let transactionId: string | undefined;

	return {
		query: async (sql) => {
			const begin = /^begin\b\s*(.*)$/is.exec(sql);
			if (begin) {
				({ transactionId } = await client.send(
					new BeginTransactionCommand({ resourceArn, secretArn, database }),
				));
				if (begin[1]) await hostedDataApiStatement(`set transaction ${begin[1]}`, database, transactionId);
				return [];
			}
			if (/^commit\b/i.test(sql)) {
				const id = transactionId;
				transactionId = undefined;
				if (id) await client.send(new CommitTransactionCommand({ resourceArn, secretArn, transactionId: id }));
				return [];
			}
			return hostedDataApiStatement(sql, database, transactionId);
		},
		close: async () => {
			if (!transactionId) return;
			await client.send(new RollbackTransactionCommand({ resourceArn, secretArn, transactionId }));
		},
	};
};

export const prepareAwsDataApi = async (db: string) => {
	return { client: hostedDataApi().client, ...await prepareHostedDataApiDatabase(db), database: db };
};

/**
 * Setup queries on a real cluster, through the Data API: the cluster may not be reachable otherwise. Each statement
 * commits on its own, so `create database` works. Only for setup and `push`, whose statements have no params
 */
const realDataApiQuery = (database: string) => {
	requireEnv('AWS_DATA_API_RESOURCE_ARN');
	requireEnv('AWS_DATA_API_SECRET_ARN');

	const { resourceArn, secretArn, ...rdsConfig } = awsDataApiConfig;
	const client = new RDSDataClient(rdsConfig);

	return async (sql: string, params: any[] = []) => {
		if (params.length > 0) throw new Error('Setup queries on the real Data API take no params');
		const res = await client.send(
			new ExecuteStatementCommand({ resourceArn, secretArn, database, sql, formatRecordsAs: 'JSON' }),
		);
		return res.formattedRecords ? JSON.parse(res.formattedRecords) : [];
	};
};

/** {@link recreateDatabases} on a real cluster, from its `postgres` database */
export const recreateRealDataApiDatabases = async (dbs: string[]) => {
	const query = realDataApiQuery('postgres');
	for (const db of dbs) {
		await query(`drop database if exists ${db} with (force)`);
		await query(`create database ${db}`);
	}
};

/** {@link prepareDataApiDatabase} on a real cluster. No `endpoint`: the SDK uses the region's */
const prepareRealDataApiDatabase = async (db: string) => {
	const query = realDataApiQuery(db);

	const batch = async (statements: string[]) => {
		const results = [];
		for (const statement of statements) results.push(await query(statement));
		return [results] as any;
	};

	await query('drop schema if exists public, "mySchema" cascade');
	await query('create schema public');
	await query('create schema "mySchema"');

	return { endpoint: undefined, query, batch };
};

/** A second independent connection to the same database for transaction snapsot tests */
export interface SnapshotPeer {
	query: (sql: string) => Promise<any[]>;
	close: () => Promise<void>;
}

const openPeer = async (vendor: Vendor, database: string | undefined): Promise<SnapshotPeer | undefined> => {
	if (vendor === 'pglite' || vendor === 'postgres-pglite' || database === undefined) return undefined;
	if (vendor === 'aws-data-api' || vendor === 'aurora') {
		return openHostedDataApiPeer(database);
	}

	const hosted = vendor === 'neon-serverless' || vendor === 'netlify-db' || vendor === 'postgres-neon-ws'
		|| vendor === 'postgres-neon-http';
	const url = new URL(
		process.env[
			vendor === 'netlify-db'
				? 'NETLIFY_DB_URL'
				: vendor === 'neon-serverless' || vendor === 'postgres-neon-ws' || vendor === 'postgres-neon-http'
				? 'NEON_CONNECTION_STRING'
				: 'PG_CONNECTION_STRING'
		]!,
	);
	url.pathname = `/${database}`;

	if (hosted) {
		const pool = new NeonPool({ connectionString: url.toString(), max: 1 });
		const client = await pool.connect();
		return {
			query: async (sql) => (await client.query(sql)).rows,
			close: async () => {
				client.release();
				await pool.end();
			},
		};
	}

	const client = new ClientNodePostgres(url.toString());
	await client.connect();
	return {
		query: async (sql) => (await client.query(sql)).rows,
		close: () => client.end(),
	};
};

type Vendor =
	| 'aurora'
	| 'aws-data-api'
	| 'http'
	| 'postgres-neon-http'
	| 'postgres-neon-ws'
	| 'neon-http'
	| 'neon-serverless'
	| 'pglite'
	| 'postgres-pglite'
	| 'node-postgres'
	| 'postgres'
	| 'postgresjs'
	| 'proxy'
	| 'netlify-db';

export const providerForNeonHttp = async () => {
	const clients = await prepareSequentially(
		neonPoolDatabases(['db0', 'db1', 'db2', 'db3', 'db4'], process.env['NEON_CONNECTION_STRING']),
		prepareNeonHttpClient,
	);

	return createProvider(clients);
};

export const providerForNeonWs = async () => {
	const clients = await prepareSequentially(
		neonPoolDatabases(['db5', 'db6', 'db7', 'db8', 'db9'], process.env['NEON_CONNECTION_STRING']),
		prepareNeonWsClient,
	);

	return createProvider(clients);
};

// In-process databases: the names only count them, and a reopen is a new, empty database
export const provideForPglite = async () => {
	return createProvider(await prepareSequentially(['db0', 'db1', 'db2', 'db3', 'db4'], preparePglite));
};

export const provideForPostgresPglite = async () => {
	return createProvider(await prepareSequentially(['db0', 'db1', 'db2', 'db3', 'db4'], preparePostgresPglite));
};

export const provideForNodePostgres = async () => {
	const dbs = ['db0', 'db1', 'db2', 'db3', 'db4'].map(testDatabase);
	await recreateDatabases(dbs);

	return createProvider(await prepareSequentially(dbs, prepareNodePostgres));
};

export const provideForPostgres = async () => {
	const dbs = ['db0', 'db1', 'db2', 'db3', 'db4'].map(testDatabase);
	await recreateDatabases(dbs);

	return createProvider(await prepareSequentially(dbs, preparePostgres));
};

export const provideForPostgresNeonWs = async () => {
	const clients = await prepareSequentially(
		neonPoolDatabases(['db5', 'db6', 'db7', 'db8', 'db9'], process.env['NEON_CONNECTION_STRING']),
		preparePostgresNeonWsClient,
	);

	return createProvider(clients);
};

/** Shares db0-db4 with {@link providerForNeonHttp} - see {@link provideForPostgresNeonWs} */
export const provideForPostgresNeonHttp = async () => {
	const clients = await prepareSequentially(
		neonPoolDatabases(['db0', 'db1', 'db2', 'db3', 'db4'], process.env['NEON_CONNECTION_STRING']),
		preparePostgresNeonHttpClient,
	);

	return createProvider(clients);
};

export const provideForHttp = async () => {
	const dbs = ['db20', 'db21', 'db22', 'db23', 'db24'].map(testDatabase);
	await recreateDatabases(dbs);

	return createProvider(await prepareSequentially(dbs, prepareHttpClient));
};

export const provideForPostgresjs = async () => {
	const dbs = ['db0', 'db1', 'db2', 'db3', 'db4'].map(testDatabase);
	await recreateDatabases(dbs);

	return createProvider(await prepareSequentially(dbs, preparePostgresjs));
};

export const provideForProxy = async () => {
	const dbs = ['db0'].map(testDatabase);
	await recreateDatabases(dbs);

	return createProvider(await prepareSequentially(dbs, prepareProxy));
};

/**
 * db10-db14 are also in the pool of `effect-drizzle-postgres-neon-http.test.ts` (on NEON_CONNECTION_STRING): it runs in
 * the `test:neon` invocation after this provider's, so the two never run at the same time
 */
export const provideForNetlifyDb = async () => {
	const url = requireEnv('NETLIFY_DB_URL');

	// WebSocket constructor for Node.js < 22
	if (!neonConfig.webSocketConstructor && typeof WebSocket === 'undefined') {
		neonConfig.webSocketConstructor = ws;
	}

	const clients = await prepareSequentially(
		neonPoolDatabases(['db10', 'db11', 'db12', 'db13', 'db14'], process.env['NETLIFY_DB_URL']),
		prepareNetlifyDb,
	);

	return createProvider(clients);
};

/**
 * A test database's name on the Postgres server PG_CONNECTION_STRING names. CI runner instances share one long-lived
 * server, so .github/ci/run-shard.sh sets DRIZZLE_TEST_DB_PREFIX to one per instance and concurrent jobs never meet;
 * unset (local runs) the names are as written.
 */
export const testDatabase = (name: string) => `${process.env['DRIZZLE_TEST_DB_PREFIX'] ?? ''}${name}`;

/** Drops and creates the databases, so each run starts from empty ones whatever an earlier run left. */
export const recreateDatabases = async (dbs: string[]) => {
	const url = process.env['PG_CONNECTION_STRING'];
	if (!url) throw new Error();
	const client = new ClientNodePostgres({ connectionString: url });
	await client.connect();

	for (const db of dbs) {
		await client.query(`drop database if exists ${db} with (force)`);
		await client.query(`create database ${db};`);
	}
	await client.end();
};

export const provideForAurora = async () => {
	const dbs = ['db30', 'db31', 'db32', 'db33', 'db34'].map(testDatabase);
	await recreateHostedDataApiDatabases(dbs);

	return createProvider(await prepareSequentially(dbs, prepareAurora));
};

export const provideForAwsDataApi = async () => {
	const dbs = ['db35', 'db36', 'db37', 'db38', 'db39'].map(testDatabase);
	await recreateHostedDataApiDatabases(dbs);

	return createProvider(await prepareSequentially(dbs, prepareAwsDataApi));
};

type ProviderAurora = Awaited<ReturnType<typeof provideForAurora>>;
type ProviderAwsDataApi = Awaited<ReturnType<typeof provideForAwsDataApi>>;
type ProviderHttp = Awaited<ReturnType<typeof provideForHttp>>;
type ProviderPostgresNeonWs = Awaited<ReturnType<typeof provideForPostgresNeonWs>>;
type ProviderPostgresNeonHttp = Awaited<ReturnType<typeof provideForPostgresNeonHttp>>;
type ProviderNeonHttp = Awaited<ReturnType<typeof providerForNeonHttp>>;
type ProviderNeonWs = Awaited<ReturnType<typeof providerForNeonWs>>;
type ProvideForPglite = Awaited<ReturnType<typeof provideForPglite>>;
type ProvideForPostgresPglite = Awaited<ReturnType<typeof provideForPostgresPglite>>;
type ProvideForNodePostgres = Awaited<ReturnType<typeof provideForNodePostgres>>;
type ProvideForPostgres = Awaited<ReturnType<typeof provideForPostgres>>;
type ProvideForPostgresjs = Awaited<ReturnType<typeof provideForPostgresjs>>;
type ProvideForProxy = Awaited<ReturnType<typeof provideForProxy>>;
type ProvideForNetlifyDb = Awaited<ReturnType<typeof provideForNetlifyDb>>;

type Provider =
	| ProviderAurora
	| ProviderAwsDataApi
	| ProviderHttp
	| ProviderPostgresNeonWs
	| ProviderPostgresNeonHttp
	| ProviderNeonHttp
	| ProviderNeonWs
	| ProvideForPglite
	| ProvideForPostgresPglite
	| ProvideForNodePostgres
	| ProvideForPostgres
	| ProvideForPostgresjs
	| ProvideForProxy
	| ProvideForNetlifyDb;

export type PgTestFixtures = {
	provider: Provider;
	kit: {
		client: any;
		query: (sql: string, params?: any[]) => Promise<any[]>;
		batch: (statements: string[]) => Promise<any>;
		database: string | undefined;
	};
	peer: SnapshotPeer | undefined;
	client: any;
	db: PgAsyncDatabase<any, typeof relations>;
	push: (schema: any, params?: { log: 'statements' }) => Promise<void>;
	createDB: {
		<S extends PostgresSchema>(schema: S): PgAsyncDatabase<any, ReturnType<typeof defineRelations<S>>>;
		<S extends PostgresSchema, TConfig extends AnyRelationsBuilderConfig>(
			schema: S,
			cb: (helpers: RelationsBuilder<ExtractTablesFromSchema<S>>) => TConfig,
			useJitMappers?: boolean,
			paramsInErrors?: boolean,
		): PgAsyncDatabase<any, ExtractTablesWithRelations<TConfig, ExtractTablesFromSchema<S>>>;
	};
};

const testFor = (vendor: Vendor) => {
	return base.extend<PgTestFixtures>({
		provider: [
			// oxlint-disable-next-line no-empty-pattern
			async ({}, use) => {
				const provider = vendor === 'aurora'
					? await provideForAurora()
					: vendor === 'aws-data-api'
					? await provideForAwsDataApi()
					: vendor === 'http'
					? await provideForHttp()
					: vendor === 'postgres-neon-ws'
					? await provideForPostgresNeonWs()
					: vendor === 'postgres-neon-http'
					? await provideForPostgresNeonHttp()
					: vendor === 'neon-http'
					? await providerForNeonHttp()
					: vendor === 'neon-serverless'
					? await providerForNeonWs()
					: vendor === 'pglite'
					? await provideForPglite()
					: vendor === 'postgres-pglite'
					? await provideForPostgresPglite()
					: vendor === 'node-postgres'
					? await provideForNodePostgres()
					: vendor === 'postgres'
					? await provideForPostgres()
					: vendor === 'postgresjs'
					? await provideForPostgresjs()
					: vendor === 'proxy'
					? await provideForProxy()
					: vendor === 'netlify-db'
					? await provideForNetlifyDb()
					: '' as never;

				await use(provider);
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
				const peer = await openPeer(vendor, kit.database);
				await use(peer);
				await peer?.close();
			},
			{ scope: 'test' },
		],
		db: [
			async ({ kit }, use) => {
				if (vendor === 'proxy') {
					const serverSimulator = new ServerSimulator(kit.client);
					const proxyHandler = async (sql: string, params: any[], method: any) => {
						try {
							const response = await serverSimulator.query(sql, params, method);

							if (response.error !== undefined) {
								throw response.error;
							}

							return { rows: response.data };
						} catch (e: any) {
							console.error('Error from pg proxy server:', e.message);
							throw e;
						}
					};
					await use(drizzleProxy(proxyHandler, { relations, codecs: nodePgCodecs }));
					return;
				}

				const db = vendor === 'aurora'
					? drizzleAurora({ client: kit.client as any, relations })
					: vendor === 'aws-data-api'
					? drizzleAwsDataApi({
						client: kit.client as any,
						database: kit.database!,
						...awsDataApiArns(),
						relations,
					})
					: vendor === 'http'
					? drizzleHttp({ client: kit.client as any, relations })
					: vendor === 'postgres-neon-ws'
					? drizzlePostgresNeonWs({ client: kit.client as any, relations })
					: vendor === 'postgres-neon-http'
					? drizzlePostgresNeonHttp({ client: kit.client as any, relations })
					: vendor === 'neon-http'
					? drizzleNeonHttp({ client: kit.client as any, relations })
					: vendor === 'neon-serverless'
					? drizzleNeonWs({ client: kit.client as any, relations })
					: vendor === 'pglite'
					? drizzlePglite({ client: kit.client as any, relations })
					: vendor === 'postgres-pglite'
					? drizzlePostgresPglite({ client: kit.client as any, relations })
					: vendor === 'node-postgres'
					? drizzleNodePostgres({ client: kit.client as any, relations })
					: vendor === 'postgres'
					? drizzlePostgres({ client: kit.client as any, relations })
					: vendor === 'postgresjs'
					? drizzlePostgresjs({ client: kit.client as any, relations })
					: vendor === 'netlify-db'
					? drizzleNetlify({ client: kit.client as any, relations })
					: '' as never;

				await use(db);
			},
			{ scope: 'test' },
		],
		push: [
			async ({ kit }, use) => {
				const push = (
					schema: any,
					params?: { log: 'statements' },
				) => _push(kit.query, schema, params?.log);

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

					if (vendor === 'aurora') {
						return drizzleAurora({ client: kit.client as any, relations, paramsInErrors });
					}
					if (vendor === 'aws-data-api') {
						return drizzleAwsDataApi({
							client: kit.client as any,
							database: kit.database!,
							...awsDataApiArns(),
							relations,
							jit: useJitMappers,
							paramsInErrors,
						});
					}
					if (vendor === 'postgres-neon-ws') {
						return drizzlePostgresNeonWs({
							client: kit.client as any,
							relations,
							paramsInErrors,
						});
					}
					if (vendor === 'postgres-neon-http') {
						return drizzlePostgresNeonHttp({
							client: kit.client as any,
							relations,
							paramsInErrors,
						});
					}
					if (vendor === 'http') {
						return drizzleHttp({ client: kit.client as any, relations, paramsInErrors });
					}
					if (vendor === 'neon-http') {
						return drizzleNeonHttp({ client: kit.client, relations, jit: useJitMappers, paramsInErrors });
					}
					if (vendor === 'neon-serverless') {
						return drizzleNeonWs({ client: kit.client as any, relations, jit: useJitMappers, paramsInErrors });
					}
					if (vendor === 'pglite') {
						return drizzlePglite({ client: kit.client as any, relations, jit: useJitMappers, paramsInErrors });
					}
					if (vendor === 'postgres-pglite') {
						return drizzlePostgresPglite({
							client: kit.client as any,
							relations,
							paramsInErrors,
						});
					}
					if (vendor === 'node-postgres') {
						return drizzleNodePostgres({
							client: kit.client as any,
							relations,
							jit: useJitMappers,
							paramsInErrors,
						});
					}
					if (vendor === 'postgres') {
						return drizzlePostgres({ client: kit.client as any, relations, paramsInErrors });
					}
					if (vendor === 'postgresjs') {
						return drizzlePostgresjs({
							client: kit.client as any,
							relations,
							jit: useJitMappers,
							paramsInErrors,
						});
					}
					if (vendor === 'netlify-db') {
						return drizzleNetlify({ client: kit.client as any, relations, jit: useJitMappers, paramsInErrors });
					}

					if (vendor === 'proxy') {
						const serverSimulator = new ServerSimulator(kit.client);
						const proxyHandler = async (sql: string, params: any[], method: any) => {
							try {
								const response = await serverSimulator.query(sql, params, method);

								if (response.error !== undefined) {
									throw response.error;
								}

								return { rows: response.data };
							} catch (e: any) {
								console.error('Error from pg proxy server:', e.message);
								throw e;
							}
						};
						return drizzleProxy(proxyHandler, {
							relations,
							codecs: nodePgCodecs,
							jit: useJitMappers,
							paramsInErrors,
						});
					}
					throw new Error();
				};

				await use(createDB);
			},
			{ scope: 'test' },
		],
	});
};

export const neonHttpTest = testFor('neon-http').extend<{ neonhttp: NeonHttpDatabase }>({
	neonhttp: [
		async ({ kit }, use) => {
			const db = drizzleNeonHttp({ client: kit.client as NeonQueryFunction<false, false>, relations });
			await use(db);
		},
		{ scope: 'test' },
	],
});

export const neonWsTest = testFor('neon-serverless');
export const pgliteTest = testFor('pglite');
export const postgresPgliteTest = testFor('postgres-pglite');
export const nodePostgresTest = testFor('node-postgres');
export const postgresTest = testFor('postgres');
export const postgresHttpTest = testFor('http');
export const postgresAuroraTest = testFor('aurora');
export const awsDataApiTest = testFor('aws-data-api');
export const postgresNeonWsTest = testFor('postgres-neon-ws');
export const postgresNeonHttpTest = testFor('postgres-neon-http');
export const postgresjsTest = testFor('postgresjs');
export const netlifyDbTest = testFor('netlify-db');
export const proxyTest = testFor('proxy').extend<{ simulator: ServerSimulator }>({
	simulator: [
		async ({ client }, use) => {
			const simulator = new ServerSimulator(client);
			await use(simulator);
		},
		{ scope: 'test' },
	],
});

export type Test = ReturnType<typeof testFor>;
