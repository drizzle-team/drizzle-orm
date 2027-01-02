// bun build.ts <entry.ts> <outfile> [--aot] — compiles an executable with the repo-paths plugin
// (the CLI has no --plugin flag, so plugins need Bun.build)
import { paths } from './paths.ts';

const [entry, outfile] = process.argv.slice(2);
const aot = process.argv.includes('--aot');
try {
	await Bun.build({ entrypoints: [entry!], plugins: [paths], compile: { outfile: outfile!, aot } } as never);
} catch (e) {
	for (const x of (e as AggregateError).errors ?? [e]) console.error(String((x as Error).message ?? x));
	process.exit(1);
}
