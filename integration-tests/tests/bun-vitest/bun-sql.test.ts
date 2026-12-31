import { migrate } from 'drizzle-orm/bun-sql/postgres/migrator';
import { drizzle as drizzleOrm045 } from 'orm045/bun-sql';
import { migrate as migrateOrm045 } from 'orm045/bun-sql/migrator';
import { drizzle as drizzleOrmRc6 } from 'ormRc6/bun-sql/postgres';
import { migrate as migrateOrmRc6 } from 'ormRc6/bun-sql/postgres/migrator';
import { tests as migratorTests } from '../pg/migrator';
import { bunSqlTest } from './instrumentation';

// The pg migrator suite, on Bun SQL
migratorTests(bunSqlTest, {
	migrate,
	migrateV0: (client, config) => migrateOrm045(drizzleOrm045({ client }), config),
	migrateV1: (client, config) => migrateOrmRc6(drizzleOrmRc6({ client }), config),
});
