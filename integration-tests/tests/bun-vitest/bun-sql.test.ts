import { migrate } from 'drizzle-orm/bun-sql/postgres/migrator';
import { drizzle as drizzleOrm045 } from 'orm045/bun-sql';
import { migrate as migrateOrm045 } from 'orm045/bun-sql/migrator';
import { tests as migratorTests } from '../pg/migrator';
import { bunSqlTest } from './instrumentation';

// The pg migrator suite, on Bun SQL
migratorTests(bunSqlTest, {
	migrate,
	migrateV0: (client, config) => migrateOrm045(drizzleOrm045({ client }), config),
});
