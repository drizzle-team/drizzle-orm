import { drizzle } from 'drizzle-orm/postgres';

// the test cluster from `bun run test:setup`; the pool connects on the first query, so the build can import this
export const db = drizzle({
	connection: {
		path: '/tmp/postgres_sock/.s.PGSQL.54329',
		user: 'postgres',
		database: 'testdb',
		password: '',
		max: 1,
	},
});
