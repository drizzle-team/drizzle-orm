// What each entry of the package may load besides its own files: the rules scripts/pack-check.mjs applies to the
// shipped dist, per export condition, and test/unit/entry-imports.test.ts to the sources. An entry loads no other
// runtime's transport and no optional library;
// PGlite comes in as the caller's instance, never as an import.

/** The externals no entry loads: any package but `effect`, the Effect entries' peer */
const isPackage = (spec) => !spec.startsWith('node:') && !spec.startsWith('cloudflare:') && !spec.startsWith('.');

// entries that run where there is no Node API: a browser, an edge runtime
const NO_NODE = new Set([
	'./http',
	'./neon-http',
	'./aurora',
	'./effect/http',
	'./effect/neon-http',
	'./effect/aurora',
	'./json',
	'./brand',
	'./geometry',
	'./buffer-polyfill',
]);
// entries with a transport of their own, or none: they dial with no socket API of a runtime
const NO_SOCKETS = new Set(['./core', './effect/core', './neon-ws', './effect/neon-ws', './pglite', './effect/pglite']);

/**
 * Why `entry` (an export key, e.g. './effect/http') may not import `spec` under `condition` ('node', 'workerd',
 * 'deno', 'bun' or 'default'), or undefined when it may.
 */
export function forbiddenImport(entry, condition, spec) {
	if (isPackage(spec)) {
		if (spec === 'effect' || spec.startsWith('effect/')) {
			return entry.startsWith('./effect') ? undefined : 'only the effect entries load effect';
		}
		return 'no entry loads a package';
	}
	if (NO_NODE.has(entry) && (spec.startsWith('node:') || spec.startsWith('cloudflare:'))) {
		return 'the entry runs where there is no Node or Workers API';
	}
	const socket = spec === 'node:net' || spec === 'node:tls';
	if (NO_SOCKETS.has(entry) && (socket || spec.startsWith('cloudflare:'))) {
		return 'the entry dials with no runtime socket API';
	}
	if (condition === 'workerd' && socket) return 'Workers have no node:net or node:tls';
	if ((condition === 'node' || condition === 'bun' || condition === 'deno') && spec.startsWith('cloudflare:')) {
		return 'cloudflare:sockets exists only on Workers';
	}
	if (condition === 'deno' && socket) return 'the deno entries dial with Deno.connect';
	return undefined;
}
