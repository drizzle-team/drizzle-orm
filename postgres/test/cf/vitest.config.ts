// Runs the CF tests inside REAL workerd (via @cloudflare/vitest-plugin / Miniflare), so
// cloudflare:sockets, nodejs_compat (Buffer/node:crypto/node:stream), and Duplex.from are exercised
// exactly as they'd behave on Cloudflare — not simulated on Node.
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	// scope to this dir so we don't glob the repo's bun:test suites
	root: fileURLToPath(new URL('.', import.meta.url)),
	plugins: [
		cloudflareTest({
			// read compatibility_date / compatibility_flags from the sibling wrangler config
			wrangler: { configPath: './wrangler.jsonc' },
			// workerd's process.env comes from bindings, not the host shell — inject the (optional) Neon URLs
			// so the serverless-driver tests can reach a real endpoint from inside workerd. Empty => those
			// tests skip. Pass at run time: NEON_WS_URL=… NEON_HTTP_URL=… vitest run --config …
			miniflare: {
				bindings: {
					NEON_WS_URL: process.env.NEON_WS_URL ?? '',
					NEON_HTTP_URL: process.env.NEON_HTTP_URL ?? '',
				},
			},
		}),
	],
	test: {
		include: ['**/*.test.ts'],
	},
});
