// Packaging gauntlet for @drizzle/postgres: packs the tree exactly as found
// and runs four independent validators against that one tarball. Consumes
// dist/ as-is and never builds — tsdown's clean:true would regenerate any
// file removed from dist/, which would make a deleted-file check untestable.
//   node scripts/verify-publish.mjs   (or: bun run verify:publish)
import { execFileSync } from 'node:child_process';
import path from 'node:path';

// The same pack that the publish workflow runs. It writes package.tgz to the package folder.
execFileSync('node', ['../scripts/pack.mjs'], { stdio: 'inherit' });
const tgz = path.join(process.cwd(), 'package.tgz');

const bin = (name) => path.join(process.cwd(), 'node_modules', '.bin', name);

const validators = [
	['publint', bin('publint'), [tgz, '--strict']],
	['attw', bin('attw'), [tgz, '--profile', 'esm-only']],
	['pack-check', 'node', ['scripts/pack-check.mjs', tgz]],
	['smoke-pack', 'node', ['scripts/smoke-pack.mjs', tgz]],
];

let failed = false;
for (const [name, cmd, args] of validators) {
	try {
		execFileSync(cmd, args, { stdio: 'inherit' });
	} catch {
		console.error(`verify:publish — ${name} failed`);
		failed = true;
	}
}

process.exit(failed ? 1 : 0);
