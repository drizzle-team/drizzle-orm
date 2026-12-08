import { mysqlCommutativity } from '../dialects/mysql/commutativity';
import { postgresCommutativity } from '../dialects/postgres/commutativity';
import { sqliteCommutativity } from '../dialects/sqlite/commutativity';
import type { Dialect } from '../utils/schemaValidator';

const byDialect: Partial<
	Record<Dialect, typeof postgresCommutativity | typeof mysqlCommutativity | typeof sqliteCommutativity>
> = {
	postgresql: postgresCommutativity,
	mysql: mysqlCommutativity,
	sqlite: sqliteCommutativity,
	turso: sqliteCommutativity,
};

export const getCommutativityDialect = (dialect: Dialect) => byDialect[dialect];
