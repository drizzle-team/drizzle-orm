import chalk from 'chalk';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { object, string } from 'zod';
import { assertUnreachable, type Journal } from '../../utils';
import { type Dialect, dialect } from '../../utils/schemaValidator';
import { prepareFilenames } from '../../utils/utils-node';
import { loadModule } from '../../utils/utils-node';
import {
	ConfigFileNotFoundCliError,
	ConfigValidationCliError,
	MigrationSnapshotNotFoundCliError,
	MigrationSqlFilesConflictCliError,
	MissingDialectCliError,
	RequiredParamsCliError,
	UnsupportedCommandCliError,
} from '../errors';
import { type Hint, HintsHandler } from '../hints';
import type { CockroachCredentials } from '../validations/cockroach';
import {
	cockroachCredentials,
	warnOnConflictingCredentials as warnOnConflictingCredentialsCockroach,
} from '../validations/cockroach';
import { printConfigConnectionIssues as printCockroachIssues } from '../validations/cockroach';
import type { EntitiesFilterConfig } from '../validations/common';
import { pullParams, pushParams } from '../validations/common';
import type { Casing, CliConfig, Driver } from '../validations/common';
import { configCommonSchema, configMigrations, wrapParam } from '../validations/common';
import { studioCliParams, studioConfig } from '../validations/common';
import { duckdbCredentials, printConfigConnectionIssues as printIssuesDuckDb } from '../validations/duckdb';
import type { LibSQLCredentials } from '../validations/libsql';
import { libSQLCredentials, printConfigConnectionIssues as printIssuesLibSQL } from '../validations/libsql';
import { printConfigConnectionIssues as printMssqlIssues } from '../validations/mssql';
import type { MssqlCredentials } from '../validations/mssql';
import {
	mssqlCredentials,
	warnOnConflictingCredentials as warnOnConflictingCredentialsMssql,
} from '../validations/mssql';
import type { MysqlCredentials } from '../validations/mysql';
import {
	mysqlCredentials,
	printConfigConnectionIssues as printIssuesMysql,
	warnOnConflictingCredentials as warnOnConflictingCredentialsMysql,
} from '../validations/mysql';
import { outputs } from '../validations/outputs';
import type { PostgresCredentials } from '../validations/postgres';
import {
	postgresCredentials,
	printConfigConnectionIssues as printIssuesPg,
	warnOnConflictingCredentials as warnOnConflictingCredentialsPg,
} from '../validations/postgres';
import type { SingleStoreCredentials } from '../validations/singlestore';
import {
	printConfigConnectionIssues as printIssuesSingleStore,
	singlestoreCredentials,
	warnOnConflictingCredentials as warnOnConflictingCredentialsSingleStore,
} from '../validations/singlestore';
import type { SqliteCredentials } from '../validations/sqlite';
import { printConfigConnectionIssues as printIssuesSqlite, sqliteCredentials } from '../validations/sqlite';
import { error, humanLog } from '../views';
import { prepareSnapshotFolderName } from './generate-common';

export const prepareCheckParams = async (
	options: {
		config?: string;
		dialect?: Dialect;
		out?: string;
		schema?: string;
	},
	from: 'cli' | 'config',
): Promise<{ out: string; dialect: Dialect; schema?: string | string[] }> => {
	const config = from === 'config'
		? await drizzleConfigFromFile(options.config as string | undefined)
		: options;

	if (!config.dialect) {
		throw new MissingDialectCliError(
			[error('Please provide required params:'), wrapParam('dialect', config.dialect)].join('\n'),
		);
	}
	return { out: config.out || 'drizzle', dialect: config.dialect, ...(config.schema && { schema: config.schema }) };
};

export const prepareDropParams = async (
	options: {
		config?: string;
		out?: string;
		driver?: Driver;
		dialect?: Dialect;
	},
	from: 'cli' | 'config',
): Promise<{ out: string; bundle: boolean }> => {
	const config = from === 'config'
		? await drizzleConfigFromFile(options.config as string | undefined)
		: options;

	return { out: config.out || 'drizzle', bundle: config.driver === 'expo' };
};

export type CheckConfig = {
	out: string;
	dialect: Dialect;
	schema?: string | string[];
	ignoreConflicts: boolean | undefined;
};

type AnySchemaSource = { load(): Promise<unknown> };

export type GenerateConfig<S extends AnySchemaSource = AnySchemaSource> = {
	dialect: Dialect;
	filenames: string[];
	schemaSource: S;
	out: string;
	breakpoints: boolean;
	name?: string;
	custom: boolean;
	bundle: boolean;
	driver?: Driver;
	ignoreConflicts?: boolean;
	fixConflicts?: boolean;
	explain: boolean;
	hints: HintsHandler;
	/** Ask whether each index statement runs CONCURRENTLY */
	pro?: boolean;
};

export type ExportConfig = {
	dialect: Dialect;
	sql: boolean;
	filenames: string[];
	output: 'text' | 'json';
};

export const prepareGenerateConfig = async (
	options: {
		config?: string;
		schema?: string;
		out?: string;
		breakpoints?: boolean;
		custom?: boolean;
		name?: string;
		dialect?: Dialect;
		driver?: Driver;
		ignoreConflicts?: boolean;
		fixConflicts?: boolean;
		explain?: boolean;
		// `string` arrives only from the CLI `--hints` flag; the SDK passes a raw `Hint[]`.
		hints?: string | Hint[];
		hintsFile?: string;
		pro?: boolean;
	},
	from: 'config' | 'cli',
): Promise<GenerateConfig> => {
	const config = from === 'config' ? await drizzleConfigFromFile(options.config) : options;
	const hints = await HintsHandler.fromCli(options);

	const { schema, out, breakpoints, dialect, driver } = config;

	if (!schema || !dialect) {
		throw new RequiredParamsCliError(
			['dialect', 'schema'],
			[
				error('Please provide required params:'),
				wrapParam('dialect', dialect),
				wrapParam('schema', schema),
			].join('\n'),
		);
	}

	const fileNames = prepareFilenames(schema);

	const { SchemaSource } = dialect === 'sqlite' || dialect === 'turso'
		? await import('../../dialects/sqlite/drizzle')
		: await import('../../dialects/postgres/drizzle');

	return {
		dialect: dialect,
		name: options.name,
		custom: options.custom || false,
		breakpoints: breakpoints ?? true,
		filenames: fileNames,
		schemaSource: SchemaSource.fromFilenames(fileNames),
		out: out || 'drizzle',
		bundle: driver === 'expo' || driver === 'durable-sqlite',
		driver,
		ignoreConflicts: options.ignoreConflicts !== undefined && options.ignoreConflicts,
		fixConflicts: options.fixConflicts !== undefined && options.fixConflicts,
		explain: options.explain ?? false,
		hints,
		...(options.pro && { pro: options.pro }),
	};
};

export const prepareExportConfig = async (
	options: {
		config?: string;
		schema?: string;
		dialect?: Dialect;
		sql?: boolean;
	},
	from: 'config' | 'cli',
): Promise<Omit<ExportConfig, 'output'>> => {
	const config = from === 'config'
		? await drizzleConfigFromFile(options.config, true)
		: options;

	const { schema, dialect } = config;
	const sql = options.sql ?? (config as { sql?: boolean }).sql ?? true;

	if (!schema || !dialect) {
		throw new RequiredParamsCliError(
			['dialect', 'schema'],
			[
				error('Please provide required params:'),
				wrapParam('dialect', dialect),
				wrapParam('schema', schema),
			].join('\n'),
		);
	}

	const fileNames = prepareFilenames(schema);
	return {
		dialect: dialect,
		sql: sql,
		filenames: fileNames,
	};
};

export const flattenDatabaseCredentials = (config: any) => {
	if ('dbCredentials' in config) {
		const { dbCredentials, ...rest } = config;
		return {
			...rest,
			...dbCredentials,
		};
	}
	return config;
};

const flattenPull = (config: any) => {
	if ('dbCredentials' in config) {
		const { dbCredentials, introspect, ...rest } = config;
		return {
			...rest,
			...dbCredentials,
			casing: introspect?.casing,
		};
	}
	return config;
};

export const preparePushConfig = async (
	options: Record<string, unknown>,
	from: 'cli' | 'config',
): Promise<
	(
		| {
			dialect: 'mysql';
			credentials: MysqlCredentials;
		}
		| {
			dialect: 'postgresql';
			credentials: PostgresCredentials;
		}
		| {
			dialect: 'sqlite';
			credentials: SqliteCredentials;
		}
		| {
			dialect: 'turso';
			credentials: LibSQLCredentials;
		}
		| {
			dialect: 'singlestore';
			credentials: SingleStoreCredentials;
		}
		| {
			dialect: 'mssql';
			credentials: MssqlCredentials;
		}
		| {
			dialect: 'cockroach';
			credentials: CockroachCredentials;
		}
	) & {
		verbose: boolean;
		force: boolean;
		explain: boolean;
		hints: HintsHandler;
		filters: EntitiesFilterConfig;
		migrations: {
			table: string;
			schema: string;
		};
		filenames: string[];
	}
> => {
	const hints = await HintsHandler.fromCli({
		hints: options.hints as string | Hint[] | undefined,
		hintsFile: options.hintsFile as string | undefined,
	});
	const raw = flattenDatabaseCredentials(
		from === 'config'
			? await drizzleConfigFromFile(options.config as string | undefined)
			: options,
	);

	raw.verbose ||= options.verbose; // if provided in cli to debug

	const parsed = pushParams.safeParse(raw);

	if (parsed.error) {
		throw new RequiredParamsCliError(
			['dialect', 'schema'],
			[
				error('Please provide required params:'),
				wrapParam('dialect', raw.dialect),
				wrapParam('schema', raw.schema),
			].join('\n'),
		);
	}

	const config = parsed.data;

	const schemaFiles = prepareFilenames(config.schema);
	humanLog(chalk.gray(`Reading schema files:\n${schemaFiles.join('\n')}\n`));

	const filters = {
		tables: config.tablesFilter,
		schemas: config.schemaFilter,
		entities: config.entities,
		extensions: config.extensionsFilters,
	} as const;

	if (config.dialect === 'postgresql') {
		warnOnConflictingCredentialsPg(config);
		const parsed = postgresCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'postgresql',
				explain: (options.explain as boolean) ?? false,
				hints,
				verbose: config.verbose ?? false,
				force: (options.force as boolean) ?? false,
				credentials: parsed.data,
				filters,
				migrations: config.migrations,
				filenames: schemaFiles,
			};
		}
		printIssuesPg(config);
	}

	if (config.dialect === 'mysql') {
		warnOnConflictingCredentialsMysql(config);
		const parsed = mysqlCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'mysql',
				verbose: config.verbose ?? false,
				force: (options.force as boolean) ?? false,
				credentials: parsed.data,
				filters,
				explain: (options.explain as boolean) ?? false,
				hints,
				migrations: config.migrations,
				filenames: schemaFiles,
			};
		}
		printIssuesMysql(config);
	}

	if (config.dialect === 'singlestore') {
		warnOnConflictingCredentialsSingleStore(config);
		const parsed = singlestoreCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'singlestore',
				verbose: config.verbose ?? false,
				force: (options.force as boolean) ?? false,
				credentials: parsed.data,
				filters,
				explain: (options.explain as boolean) ?? false,
				hints,
				migrations: config.migrations,
				filenames: schemaFiles,
			};
		}
		printIssuesSingleStore(config);
	}

	if (config.dialect === 'sqlite') {
		const parsed = sqliteCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'sqlite',
				verbose: config.verbose ?? false,
				force: (options.force as boolean) ?? false,
				credentials: parsed.data,
				filters,
				explain: (options.explain as boolean) ?? false,
				hints,
				migrations: config.migrations,
				filenames: schemaFiles,
			};
		}
		printIssuesSqlite(config, 'push');
	}

	if (config.dialect === 'turso') {
		const parsed = libSQLCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'turso',
				verbose: config.verbose ?? false,
				force: (options.force as boolean) ?? false,
				credentials: parsed.data,
				filters,
				explain: (options.explain as boolean) ?? false,
				hints,
				migrations: config.migrations,
				filenames: schemaFiles,
			};
		}
		printIssuesLibSQL(config, 'push');
	}

	if (config.dialect === 'mssql') {
		warnOnConflictingCredentialsMssql(config);
		const parsed = mssqlCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'mssql',
				verbose: config.verbose ?? false,
				force: (options.force as boolean) ?? false,
				credentials: parsed.data,
				filters,
				explain: (options.explain as boolean) ?? false,
				hints,
				migrations: config.migrations,
				filenames: schemaFiles,
			};
		}
		printMssqlIssues(config);
	}

	if (config.dialect === 'cockroach') {
		warnOnConflictingCredentialsCockroach(config);
		const parsed = cockroachCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'cockroach',
				verbose: config.verbose ?? false,
				force: (options.force as boolean) ?? false,
				credentials: parsed.data,
				filters,
				explain: (options.explain as boolean) ?? false,
				hints,
				migrations: config.migrations,
				filenames: schemaFiles,
			};
		}
		printCockroachIssues(config);
	}

	if (config.dialect === 'duckdb') {
		throw new UnsupportedCommandCliError('push', error(`You can't use 'push' command with DuckDb dialect`), {
			dialect: 'DuckDb',
		});
	}

	throw new Error(`Unexpected dialect: ${config.dialect}`);
};

export const preparePullConfig = async (
	options: Record<string, unknown>,
	from: 'cli' | 'config',
): Promise<
	(
		| {
			dialect: 'mysql';
			credentials: MysqlCredentials;
		}
		| {
			dialect: 'postgresql';
			credentials: PostgresCredentials;
		}
		| {
			dialect: 'sqlite';
			credentials: SqliteCredentials;
		}
		| {
			dialect: 'turso';
			credentials: LibSQLCredentials;
		}
		| {
			dialect: 'singlestore';
			credentials: SingleStoreCredentials;
		}
		| {
			dialect: 'mssql';
			credentials: MssqlCredentials;
		}
		| {
			dialect: 'cockroach';
			credentials: CockroachCredentials;
		}
	) & {
		out: string;
		breakpoints: boolean;
		casing: Casing;
		filters: EntitiesFilterConfig;
		init: boolean;
		migrations: {
			table: string;
			schema: string;
		};
	}
> => {
	const raw = flattenPull(
		from === 'config'
			? await drizzleConfigFromFile(options.config as string | undefined)
			: options,
	);
	const parsed = pullParams.safeParse(raw);

	if (parsed.error) {
		throw new RequiredParamsCliError(
			['dialect'],
			[
				error('Please provide required params:'),
				wrapParam('dialect', raw.dialect),
			].join('\n'),
		);
	}

	const config = parsed.data;
	const dialect = config.dialect;

	const migrations = config.migrations;

	const filters = {
		tables: config.tablesFilter,
		schemas: config.schemaFilter,
		entities: config.entities,
		extensions: config.extensionsFilters,
	} as const;

	if (dialect === 'postgresql') {
		warnOnConflictingCredentialsPg(config);
		const parsed = postgresCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'postgresql',
				out: config.out,
				breakpoints: config.breakpoints,
				casing: config.casing,
				credentials: parsed.data,
				filters,
				init: !!options.init,
				migrations,
			};
		}
		printIssuesPg(config);
	}

	if (dialect === 'mysql') {
		warnOnConflictingCredentialsMysql(config);
		const parsed = mysqlCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'mysql',
				out: config.out,
				breakpoints: config.breakpoints,
				casing: config.casing,
				credentials: parsed.data,
				filters,
				init: !!options.init,
				migrations,
			};
		}
		printIssuesMysql(config);
	}

	if (dialect === 'singlestore') {
		warnOnConflictingCredentialsSingleStore(config);
		const parsed = singlestoreCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'singlestore',
				out: config.out,
				breakpoints: config.breakpoints,
				casing: config.casing,
				credentials: parsed.data,
				filters,
				init: !!options.init,
				migrations,
			};
		}
		printIssuesSingleStore(config);
	}

	if (dialect === 'sqlite') {
		const parsed = sqliteCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect: 'sqlite',
				out: config.out,
				breakpoints: config.breakpoints,
				casing: config.casing,
				credentials: parsed.data,
				filters,
				init: !!options.init,
				migrations,
			};
		}
		printIssuesSqlite(config, 'pull');
	}

	if (dialect === 'turso') {
		const parsed = libSQLCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect,
				out: config.out,
				breakpoints: config.breakpoints,
				casing: config.casing,
				credentials: parsed.data,
				filters,
				init: !!options.init,
				migrations,
			};
		}
		printIssuesLibSQL(config, 'pull');
	}

	if (dialect === 'mssql') {
		warnOnConflictingCredentialsMssql(config);
		const parsed = mssqlCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect,
				out: config.out,
				breakpoints: config.breakpoints,
				casing: config.casing,
				credentials: parsed.data,
				filters,
				init: !!options.init,
				migrations,
			};
		}
		printMssqlIssues(config);
	}

	if (dialect === 'cockroach') {
		warnOnConflictingCredentialsCockroach(config);
		const parsed = cockroachCredentials.safeParse(config);
		if (parsed.success) {
			return {
				dialect,
				out: config.out,
				breakpoints: config.breakpoints,
				casing: config.casing,
				credentials: parsed.data,
				filters,
				init: !!options.init,
				migrations,
			};
		}
		printCockroachIssues(config);
	}

	if (dialect === 'duckdb') {
		throw new UnsupportedCommandCliError('pull', error(`You can't use 'pull' command with DuckDb dialect`), {
			dialect: 'DuckDb',
		});
	}

	throw new Error(`Unexpected dialect: ${dialect}`);
};

export const prepareStudioConfig = async (options: Record<string, unknown>) => {
	const params = studioCliParams.parse(options);
	const config = await drizzleConfigFromFile(params.config);
	const result = studioConfig.safeParse(config);
	if (!result.success) {
		if (!('dialect' in config)) {
			humanLog(outputs.studio.noDialect());
		}
		process.exit(1);
	}

	if (config.driver === 'pglite') {
		if (!('dbCredentials' in config) && !('client' in config)) {
			humanLog(outputs.studio.noClientAndCredentials());
			process.exit(1);
		}
	} else if (!('dbCredentials' in config)) {
		humanLog(outputs.studio.noCredentials());
		process.exit(1);
	}
	const { host, port } = params;
	const { dialect, schema } = result.data;
	const flattened = flattenDatabaseCredentials(config);

	if (dialect === 'postgresql') {
		warnOnConflictingCredentialsPg(flattened as Record<string, unknown>);
		const parsed = postgresCredentials.safeParse(flattened);
		if (!parsed.success) {
			printIssuesPg(flattened as Record<string, unknown>);
			process.exit(1);
		}
		const credentials = parsed.data;
		return {
			dialect,
			schema,
			host,
			port,
			credentials,
		};
	}

	if (dialect === 'mysql') {
		warnOnConflictingCredentialsMysql(flattened as Record<string, unknown>);
		const parsed = mysqlCredentials.safeParse(flattened);
		if (!parsed.success) {
			printIssuesMysql(flattened as Record<string, unknown>);
			process.exit(1);
		}
		const credentials = parsed.data;
		return {
			dialect,
			schema,
			host,
			port,
			credentials,
		};
	}

	if (dialect === 'singlestore') {
		warnOnConflictingCredentialsSingleStore(flattened as Record<string, unknown>);
		const parsed = singlestoreCredentials.safeParse(flattened);
		if (!parsed.success) {
			printIssuesSingleStore(flattened as Record<string, unknown>);
			process.exit(1);
		}
		const credentials = parsed.data;
		return {
			dialect,
			schema,
			host,
			port,
			credentials,
		};
	}

	if (dialect === 'sqlite') {
		const parsed = sqliteCredentials.safeParse(flattened);
		if (!parsed.success) {
			printIssuesSqlite(flattened as Record<string, unknown>, 'studio');
			process.exit(1);
		}
		const credentials = parsed.data;
		return {
			dialect,
			schema,
			host,
			port,
			credentials,
		};
	}

	if (dialect === 'turso') {
		const parsed = libSQLCredentials.safeParse(flattened);
		if (!parsed.success) {
			printIssuesLibSQL(flattened as Record<string, unknown>, 'studio');
			process.exit(1);
		}
		const credentials = parsed.data;
		return {
			dialect,
			schema,
			host,
			port,
			credentials,
		};
	}

	if (dialect === 'cockroach') {
		warnOnConflictingCredentialsCockroach(flattened as Record<string, unknown>);
		const parsed = cockroachCredentials.safeParse(flattened);
		if (!parsed.success) {
			printCockroachIssues(flattened as Record<string, unknown>);
			process.exit(1);
		}
		const credentials = parsed.data;
		return {
			dialect,
			schema,
			host,
			port,
			credentials,
		};
	}

	if (dialect === 'mssql') {
		throw new Error(`You can't use 'studio' command with MsSql dialect yet`);
	}

	if (dialect === 'duckdb') {
		const parsed = duckdbCredentials.safeParse(flattened);
		if (!parsed.success) {
			printIssuesDuckDb(flattened as Record<string, unknown>);
			process.exit(1);
		}
		const credentials = parsed.data;
		return {
			dialect,
			schema,
			host,
			port,
			credentials,
		};
	}

	assertUnreachable(dialect);
};

export const migrateConfig = object({
	dialect,
	out: string().optional().default('drizzle'),
	migrations: configMigrations,
});

export const prepareMigrateConfig = async (configPath: string | undefined) => {
	const config = await drizzleConfigFromFile(configPath);
	const parsed = migrateConfig.safeParse(config);
	if (parsed.error) {
		throw new RequiredParamsCliError(
			['dialect'],
			[
				error('Please provide required params:'),
				wrapParam('dialect', config.dialect),
			].join('\n'),
		);
	}

	const { dialect, out } = parsed.data;
	const { schema, table } = parsed.data.migrations || {};
	const flattened = flattenDatabaseCredentials(config);

	if (dialect === 'postgresql') {
		warnOnConflictingCredentialsPg(flattened as Record<string, unknown>);
		const parsed = postgresCredentials.safeParse(flattened);
		if (!parsed.success) {
			return printIssuesPg(flattened as Record<string, unknown>);
		}
		const credentials = parsed.data;
		return {
			dialect,
			out,
			credentials,
			schema,
			table,
		};
	}

	if (dialect === 'mysql') {
		warnOnConflictingCredentialsMysql(flattened as Record<string, unknown>);
		const parsed = mysqlCredentials.safeParse(flattened);
		if (!parsed.success) {
			return printIssuesMysql(flattened as Record<string, unknown>);
		}
		const credentials = parsed.data;
		return {
			dialect,
			out,
			credentials,
			schema,
			table,
		};
	}

	if (dialect === 'singlestore') {
		warnOnConflictingCredentialsSingleStore(flattened as Record<string, unknown>);
		const parsed = singlestoreCredentials.safeParse(flattened);
		if (!parsed.success) {
			return printIssuesSingleStore(flattened as Record<string, unknown>);
		}
		const credentials = parsed.data;
		return {
			dialect,
			out,
			credentials,
			schema,
			table,
		};
	}

	if (dialect === 'sqlite') {
		const parsed = sqliteCredentials.safeParse(flattened);
		if (!parsed.success) {
			return printIssuesSqlite(flattened as Record<string, unknown>, 'migrate');
		}
		const credentials = parsed.data;
		return {
			dialect,
			out,
			credentials,
			schema,
			table,
		};
	}
	if (dialect === 'turso') {
		const parsed = libSQLCredentials.safeParse(flattened);
		if (!parsed.success) {
			return printIssuesLibSQL(flattened as Record<string, unknown>, 'migrate');
		}
		const credentials = parsed.data;
		return {
			dialect,
			out,
			credentials,
			schema,
			table,
		};
	}

	if (dialect === 'mssql') {
		warnOnConflictingCredentialsMssql(flattened as Record<string, unknown>);
		const parsed = mssqlCredentials.safeParse(flattened);
		if (!parsed.success) {
			return printMssqlIssues(flattened as Record<string, unknown>);
		}
		const credentials = parsed.data;
		return {
			dialect,
			out,
			credentials,
			schema,
			table,
		};
	}

	if (dialect === 'cockroach') {
		warnOnConflictingCredentialsCockroach(flattened as Record<string, unknown>);
		const parsed = cockroachCredentials.safeParse(flattened);
		if (!parsed.success) {
			return printCockroachIssues(flattened as Record<string, unknown>);
		}
		const credentials = parsed.data;
		return {
			dialect,
			out,
			credentials,
			schema,
			table,
		};
	}

	if (dialect === 'duckdb') {
		throw new UnsupportedCommandCliError('migrate', error(`You can't use 'migrate' command with DuckDb dialect`), {
			dialect: 'DuckDb',
		});
	}

	assertUnreachable(dialect);
};

export const drizzleConfigFromFile = async (
	configPath?: string,
	isExport?: boolean,
): Promise<CliConfig> => {
	const prefix = process.env.TEST_CONFIG_PATH_PREFIX || '';

	const defaultTsConfigExists = existsSync(
		resolve(join(prefix, 'drizzle.config.ts')),
	);
	const defaultJsConfigExists = existsSync(
		resolve(join(prefix, 'drizzle.config.js')),
	);
	// const defaultJsonConfigExists = existsSync(
	// 	join(resolve('drizzle.config.json')),
	// );

	const defaultConfigPath = defaultTsConfigExists
		? 'drizzle.config.ts'
		: defaultJsConfigExists
		? 'drizzle.config.js'
		: 'drizzle.config.json';

	if (!configPath && !isExport) {
		humanLog(
			chalk.gray(
				`No config path provided, using default '${defaultConfigPath}'`,
			),
		);
	}

	const path: string = resolve(join(prefix, configPath ?? defaultConfigPath));

	if (!existsSync(path)) {
		throw new ConfigFileNotFoundCliError(path);
	}

	if (!isExport) humanLog(`Reading config file '${path}'`);

	const content = await loadModule<any>(path, { defaultExport: true });

	// --- get response and then check by each dialect independently
	const res = configCommonSchema.safeParse(content);
	if (!res.success) {
		throw new ConfigValidationCliError(res.error.message, res.error.issues as never, { cause: res.error });
	}

	return res.data;
};

// The planned move of one journal entry into its migration folder. `sqlPath` is not set when the entry has
// no SQL file.
export type FoldersV3Move = { tag: string; folder: string; snapshotPath: string; sqlPath?: string };

// Plans the moves from a journal folder (the drizzle-kit 0.x layout) to the folder layout, so that a caller can
// check the snapshots before `applyFoldersV3` changes any file. Returns null when `out` has no journal.
export const planFoldersV3 = (out: string): FoldersV3Move[] | null => {
	const metaPath = join(out, 'meta');
	const journalPath = join(metaPath, '_journal.json');
	if (!existsSync(metaPath) || !existsSync(journalPath)) return null;

	const journal: Journal = JSON.parse(readFileSync(journalPath).toString());
	const sqlFiles = readdirSync(out);
	return journal.entries.map((entry) => {
		const [snapshotPrefix, ...rest] = entry.tag.split('_');
		const folder = `${prepareSnapshotFolderName(entry.when)}_${rest.join('_')}`;
		const snapshotPath = join(metaPath, `${snapshotPrefix}_snapshot.json`);
		// drizzle-kit writes `snapshotPath` for every journal entry, so a missing file means that the folder was
		// changed by hand.
		if (!existsSync(snapshotPath)) throw new MigrationSnapshotNotFoundCliError(snapshotPath);

		const sqlPath = join(out, `${entry.tag}.sql`);
		if (existsSync(sqlPath)) return { tag: entry.tag, folder, snapshotPath, sqlPath };
		// When `entry.tag` names no SQL file, for example after a rename by hand, the SQL file is found by
		// `snapshotPrefix`.
		const sqlFileNames = sqlFiles.filter((file) => file.startsWith(`${snapshotPrefix}_`) && file.endsWith('.sql'));
		if (sqlFileNames.length > 1) throw new MigrationSqlFilesConflictCliError(snapshotPrefix);
		return { tag: entry.tag, folder, snapshotPath, ...(sqlFileNames[0] && { sqlPath: join(out, sqlFileNames[0]) }) };
	});
};

// Moves each entry of `moves` into its migration folder, then deletes the `meta` folder with the journal.
// An entry without an SQL file gets no folder.
export const applyFoldersV3 = (out: string, moves: FoldersV3Move[]) => {
	for (const { folder, snapshotPath, sqlPath } of moves) {
		if (!sqlPath) continue;
		mkdirSync(join(out, folder));
		writeFileSync(join(out, folder, 'snapshot.json'), readFileSync(snapshotPath));
		writeFileSync(join(out, folder, 'migration.sql'), readFileSync(sqlPath));
		unlinkSync(sqlPath);
	}
	rmSync(join(out, 'meta'), { recursive: true, force: true });
};

export const migrateToFoldersV3 = (out: string) => {
	const moves = planFoldersV3(out);
	if (!moves) return false;
	applyFoldersV3(out, moves);
	return true;
};
