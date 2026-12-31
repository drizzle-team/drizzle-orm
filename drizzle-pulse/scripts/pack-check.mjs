#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const packageDir = join(scriptDir, '..');
const manifestPath = join(packageDir, 'package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

// The same pack that the publish workflow runs. It writes package.tgz to the package folder.
const tarballPath = join(packageDir, 'package.tgz');
const result = spawnSync('node', ['../scripts/pack.mjs'], { cwd: packageDir, encoding: 'utf8' });

if (result.status !== 0) {
	console.error('pack-check: the pack failed');
	console.error(result.stderr);
	process.exit(1);
}

const packedPaths = spawnSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' }).stdout
	.split('\n')
	.filter((path) => path !== '' && !path.endsWith('/'))
	.map((path) => path.replace(/^package\//, ''));
const packedManifest = JSON.parse(
	spawnSync('tar', ['-xOf', tarballPath, 'package/package.json'], { encoding: 'utf8' }).stdout,
);

const errors = [];

const allowedPrefixes = ['dist/'];
const allowedExact = new Set(['package.json', 'LICENSE', 'README.md']);
const disallowedPaths = packedPaths.filter(
	(path) => !allowedExact.has(path) && !allowedPrefixes.some((prefix) => path.startsWith(prefix)),
);
if (disallowedPaths.length > 0) {
	errors.push(`Packed paths outside the allowlist: ${disallowedPaths.join(', ')}`);
}

const mapPaths = packedPaths.filter((path) => path.endsWith('.map'));
if (mapPaths.length > 0) {
	errors.push(`Packed .map files: ${mapPaths.join(', ')}`);
}

const packedSet = new Set(packedPaths);

const requiredExact = ['package.json', 'LICENSE', 'README.md'];
const missingRequired = requiredExact.filter((path) => !packedSet.has(path));
if (missingRequired.length > 0) {
	errors.push(`Required files missing from the packed tarball: ${missingRequired.join(', ')}`);
}

const missingEntrypointFiles = [];
for (const target of Object.values(manifest.exports ?? {})) {
	if (typeof target !== 'object' || target === null) continue;
	for (const key of ['types', 'default']) {
		const value = target[key];
		if (typeof value !== 'string') continue;
		const stripped = value.startsWith('./') ? value.slice(2) : value;
		if (!packedSet.has(stripped)) {
			missingEntrypointFiles.push(stripped);
		}
	}
}
if (missingEntrypointFiles.length > 0) {
	errors.push(
		`Exports map targets missing from the packed tarball: ${missingEntrypointFiles.join(', ')}`,
	);
}

const depFields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const catalogOrWorkspaceLeaks = [];
for (const field of depFields) {
	const deps = packedManifest[field];
	if (!deps) continue;
	for (const [name, range] of Object.entries(deps)) {
		if (
			typeof range === 'string'
			&& (range.startsWith('catalog:') || range.startsWith('workspace:'))
		) {
			catalogOrWorkspaceLeaks.push(`${field}.${name}=${range}`);
		}
	}
}
if (catalogOrWorkspaceLeaks.length > 0) {
	errors.push(
		`catalog:/workspace: leaks in the packed manifest: ${catalogOrWorkspaceLeaks.join(', ')}`,
	);
}

// Catches stale compiled output from since-deleted src files (a bare `tsc` prepack
// doesn't clean dist/, so deleted modules can keep shipping).
const orphanedDistFiles = [];
for (const path of packedPaths) {
	if (!path.startsWith('dist/') || !path.endsWith('.js')) continue;
	const srcPath = join(packageDir, `src/${path.slice('dist/'.length, -'.js'.length)}.ts`);
	if (!existsSync(srcPath)) {
		orphanedDistFiles.push(path);
	}
}
if (orphanedDistFiles.length > 0) {
	errors.push(`Packed dist files with no corresponding src file: ${orphanedDistFiles.join(', ')}`);
}

if (errors.length > 0) {
	console.error('pack-check: FAILED');
	for (const error of errors) {
		console.error(`- ${error}`);
	}
	process.exit(1);
}

console.log('pack-check: PASSED');
console.log(`Packed file list (${packedPaths.length} entries):`);
for (const path of packedPaths) {
	console.log(`  ${path}`);
}
