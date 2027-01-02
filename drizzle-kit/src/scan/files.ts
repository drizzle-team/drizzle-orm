// The files `check` scans: the app's own JS and TS under a folder, without dependencies, build output, generated
// migrations or dot folders.
import { type Dirent, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const SOURCE = /\.(?:[mc]?[jt]s|[jt]sx)$/;
const SKIP_DIRS = new Set([
	'node_modules',
	'dist',
	'build',
	'out',
	'coverage',
	'target',
	'vendor',
	'.next',
	'.nuxt',
	'.output',
	'.svelte-kit',
	'.turbo',
	'.vercel',
	'.wrangler',
]);
/** files larger than this are generated or bundled, not written */
const MAX_BYTES = 1_000_000;
export const MAX_FILES = 20_000;

/** Source files under `root`, sorted; `exclude` holds absolute folders to leave out (the migrations folder) */
export function sourceFiles(root: string, exclude: string[] = []): { files: string[]; truncated: boolean } {
	const skip = new Set(exclude.map((e) => resolve(e)));
	const files: string[] = [];
	let truncated = false;
	const visit = (dir: string) => {
		if (truncated) return;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
		for (const e of entries) {
			const path = join(dir, e.name);
			if (e.isDirectory()) {
				if (e.name.startsWith('.') || SKIP_DIRS.has(e.name) || skip.has(path)) continue;
				visit(path);
			} else if (e.isFile() && SOURCE.test(e.name) && !/\.d\.[mc]?ts$|\.min\.js$/.test(e.name)) {
				try {
					if (statSync(path).size > MAX_BYTES) continue;
				} catch {
					continue;
				}
				if (files.length >= MAX_FILES) {
					truncated = true;
					return;
				}
				files.push(path);
			}
		}
	};
	visit(resolve(root));
	return { files, truncated };
}
