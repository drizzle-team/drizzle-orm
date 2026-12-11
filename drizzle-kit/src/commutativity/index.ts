import { mysqlCommutativity } from '../dialects/mysql/commutativity';
import { sqliteCommutativity } from '../dialects/sqlite/commutativity';
import type { Dialect } from '../utils/schemaValidator';

const byDialect: Partial<Record<Dialect, typeof mysqlCommutativity | typeof sqliteCommutativity>> = {
	mysql: mysqlCommutativity,
	sqlite: sqliteCommutativity,
	turso: sqliteCommutativity,
};

export const getCommutativityDialect = (dialect: Dialect) => byDialect[dialect];
