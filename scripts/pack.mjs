#!/usr/bin/env node
// Packs a published package with `npm pack` and writes the tarball to `package.tgz` in the current directory:
//   node ../scripts/pack.mjs [directory of the package.json to pack, default "."]
// `npm pack` keeps `catalog:` and `workspace:` ranges, and they do not resolve outside this monorepo. So the
// manifest is rewritten for the time of the pack and restored after it:
// - `devDependencies` lose every `catalog:` and `workspace:` entry;
// - a `catalog:` range in another dependency section becomes the range from pnpm-workspace.yaml;
// - a `workspace:` range in another dependency section is an error.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const packDirectory = resolve(process.argv[2] ?? '.');
const manifestPath = join(packDirectory, 'package.json');
const originalManifest = readFileSync(manifestPath, 'utf8');

// Reads the default catalog only, one `name: range` pair per line. That is the whole format this repository uses.
function readCatalog() {
	const workspaceFile = readFileSync(join(import.meta.dirname, '..', 'pnpm-workspace.yaml'), 'utf8');
	const lines = workspaceFile.split('\n');
	const catalog = {};
	for (const line of lines.slice(lines.indexOf('catalog:') + 1)) {
		const pair = line.match(/^ {2}'?([^':]+)'?: '?([^']+)'?$/);
		if (!pair) break;
		catalog[pair[1]] = pair[2];
	}
	return catalog;
}

function cleanManifest(manifest) {
	const isLocalRange = (range) => range.startsWith('catalog:') || range.startsWith('workspace:');
	if (manifest.devDependencies) {
		manifest.devDependencies = Object.fromEntries(
			Object.entries(manifest.devDependencies).filter(([, range]) => !isLocalRange(range)),
		);
	}

	const catalog = readCatalog();
	for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
		for (const [name, range] of Object.entries(manifest[section] ?? {})) {
			if (range.startsWith('workspace:')) {
				throw new Error(
					`${manifest.name}: ${section}.${name} is "${range}". Replace it with a version range, because npm cannot resolve it.`,
				);
			}
			if (!range.startsWith('catalog:')) continue;
			if (range !== 'catalog:' || !catalog[name]) {
				throw new Error(
					`${manifest.name}: ${section}.${name} is "${range}", and the default catalog of pnpm-workspace.yaml has no such entry.`,
				);
			}
			manifest[section][name] = catalog[name];
		}
	}
	return manifest;
}

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'drizzle-pack-'));
try {
	writeFileSync(manifestPath, `${JSON.stringify(cleanManifest(JSON.parse(originalManifest)), null, 2)}\n`);
	execFileSync('npm', ['pack', '--pack-destination', temporaryDirectory], { cwd: packDirectory, stdio: 'inherit' });
	const [tarball] = readdirSync(temporaryDirectory);
	copyFileSync(join(temporaryDirectory, tarball), 'package.tgz');
} finally {
	writeFileSync(manifestPath, originalManifest);
	rmSync(temporaryDirectory, { recursive: true, force: true });
}
