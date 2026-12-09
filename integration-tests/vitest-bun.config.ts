import 'dotenv/config.js';
import tsconfigPaths from 'vite-tsconfig-paths';
// oxlint-disable-next-line extensions
import { defineConfig } from 'vitest/config';

/**
 * Vitest under the Bun runtime (`bun --bun vitest`, the `test:bun-vitest` script), for the Vitest suites on drivers that
 * only run in Bun: Bun SQL. `bun test` (`tests/bun/`) can't run them, they use `test.extend` fixtures
 */
export default defineConfig({
	test: {
		include: ['tests/bun-vitest/**/*.test.ts'],
		typecheck: {
			tsconfig: 'tsconfig.json',
		},
		testTimeout: 120000,
		hookTimeout: 60000,
		fileParallelism: false,
	},
	plugins: [tsconfigPaths()],
});
