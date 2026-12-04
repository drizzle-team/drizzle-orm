import { cockroachCommutativity } from '../dialects/cockroach/commutativity';
import { mysqlCommutativity } from '../dialects/mysql/commutativity';
import { postgresCommutativity } from '../dialects/postgres/commutativity';
import { sqliteCommutativity } from '../dialects/sqlite/commutativity';
import type { Dialect } from '../utils/schemaValidator';

export const commutativityDialects = {
	cockroach: cockroachCommutativity,
	postgresql: postgresCommutativity,
	mysql: mysqlCommutativity,
	sqlite: sqliteCommutativity,
	turso: sqliteCommutativity,
} as const;

const byDialect: Partial<Record<Dialect, (typeof commutativityDialects)[keyof typeof commutativityDialects]>> =
	commutativityDialects;

export const getCommutativityDialect = (dialect: Dialect) => byDialect[dialect];
