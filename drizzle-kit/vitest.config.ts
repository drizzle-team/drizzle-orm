import tsconfigPaths from 'vite-tsconfig-paths';
import { defineConfig } from 'vitest/config';

// With PG_VERSION, only the postgres test files named *.versions.test.ts run, against the server of that version
// (see tests/postgres/README.md). No such file exists today, so CI runs the postgres tests on PGlite only.
const versionedPostgresTests = ['tests/postgres/**/*.versions.test.ts'];

// CI runs the commutativity suite in its own shard (kit:postgres:commutativity), beside kit:postgres.
// .github/ci/run-shard.sh sets KIT_POSTGRES_SUITE for those shards. Without it (local runs), the postgres suite is
// complete.
const commutativityTests = ['tests/postgres/commutativity*.test.ts'];
const postgresSuite = process.env['KIT_POSTGRES_SUITE'];

// npm_lifecycle_event names the package.json script that pnpm runs.
const isLocalPGliteRun = !process.env['CI'] && process.env['npm_lifecycle_event'] === 'test:postgres'
	&& !process.env['PG_VERSION'];

export default defineConfig({
	test: {
		include: process.env['PG_VERSION'] && postgresSuite !== 'commutativity' ? versionedPostgresTests : [
			'tests/**/*.test.ts',
			'tests/**/*.test-d.ts',
			// Need to test it first before pushing changes
			// 'tests/singlestore-schemas.test.ts',
			// 'tests/singlestore-views.test.ts',
			// 'tests/push/singlestore-push.test.ts',
			// 'tests/push/singlestore.test.ts',
		],

		// This one was excluded because we need to modify an API for SingleStore-generated columns.
		// It’s in the backlog.
		exclude: [
			// 'tests/mssql/**/*.test.ts',
			// 'tests/cockroach/**/*.test.ts',
			'tests/**/singlestore-generated.test.ts',
			'tests/singlestore/**/*.test.ts',
			'tests/gel/**/*.test.ts',
			// 'tests/cockroach/',
			...(postgresSuite === 'main' ? commutativityTests : []),
		],

		typecheck: {
			tsconfig: 'tsconfig.json',
		},
		testTimeout: 100000,
		hookTimeout: 100000,
		maxConcurrency: 5,
		// Test files run side by side only where each file has a database of its own: PGlite in-process, a database per
		// worker (PostGIS), or a server per worker (several ;-separated COCKROACH_CONNECTION_STRINGs, as cockroach-many
		// serves). Not with one shared server: the setups drop and recreate a database named drizzle, and drop every
		// role. KIT_FILE_PARALLELISM=1 or 0 turns it on or off, and KIT_MAX_WORKERS sets the number of workers.
		// On CI, files run one after another unless KIT_FILE_PARALLELISM=1, with at most 2 workers. kit:cockroach sets
		// it, because its DDL mostly waits on CockroachDB. kit:postgres sets it on GitHub-hosted runners only: PGlite is
		// CPU work, and on the self-hosted machine, whose CPUs the jobs of every runner instance keep busy, its workers
		// only competed.
		// Locally, only the test:postgres script on PGlite runs files side by side by default, with at most 3 workers,
		// because memory limits a 16 GiB machine. On such a Mac, cockroach-many in parallel was no faster than one server.
		fileParallelism: process.env['KIT_FILE_PARALLELISM']
			? process.env['KIT_FILE_PARALLELISM'] === '1'
			: isLocalPGliteRun,
		maxWorkers: process.env['KIT_MAX_WORKERS']
			? Number(process.env['KIT_MAX_WORKERS'])
			: process.env['CI']
			? 2
			: isLocalPGliteRun
			? 3
			: undefined,
	},
	plugins: [tsconfigPaths()],
});
