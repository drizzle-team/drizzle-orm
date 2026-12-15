// Preloaded for every test file (bunfig.toml). In `bun test --parallel=N` each worker process runs its files against
// a database of its own on the one server, as drizzle's suites do (@drizzle/test-utils workerDatabaseName): files in
// different workers then can't see or drop each other's tables. The worker's database is made from scratch once per
// run, seeded as test/setup-pg.sh seeds testdb. A serial run, or a remote target, keeps using the base database.
import { connect } from '../../src/index.ts';
import { BASE_DATABASE, FIXTURES, REMOTE, TEST_CONFIG, TEST_DATABASE, WORKER_ID } from './db.ts';

// The run's id: every worker of one `bun test` is a child of it. With --parallel each file runs in a fresh global, so
// this preload runs again for every file of a worker; the database's comment tells the first file from the rest.
const RUN = `drizzle test run ${process.ppid}`;

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

async function prepareWorkerDatabase(): Promise<void> {
	const admin = await connect({ ...TEST_CONFIG, database: BASE_DATABASE });
	try {
		const comment = await admin.query(
			`select shobj_description(oid, 'pg_database') from pg_database where datname = $1`,
			[TEST_DATABASE],
			{ mode: 'array' },
		);
		if ((comment.rows[0] as unknown[] | undefined)?.[0] === RUN) return;
		await admin.query(`drop database if exists ${ident(TEST_DATABASE)} with (force)`);
		await admin.query(`create database ${ident(TEST_DATABASE)}`);
	} finally {
		await admin.end();
	}
	const db = await connect({ ...TEST_CONFIG, database: TEST_DATABASE });
	try {
		for (const statement of FIXTURES) await db.query(statement);
		// last, so a worker that died while seeding makes the next file start over
		await db.query(`comment on database ${ident(TEST_DATABASE)} is ${literal(RUN)}`);
	} finally {
		await db.end();
	}
}

if (WORKER_ID !== undefined && !REMOTE) {
	// Without a server the integration tests fail on their own; the unit tests don't need one.
	await prepareWorkerDatabase().catch((e: unknown) => {
		console.warn(`test/helpers/worker-db.ts: could not prepare ${TEST_DATABASE}: ${(e as Error).message}`);
	});
}
