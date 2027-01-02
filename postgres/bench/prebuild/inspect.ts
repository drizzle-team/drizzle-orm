// Prints what the plugin does to one module: the report per query, then the rewritten code.
//   bun --preload ../precompile/preload.ts inspect.ts app/handlers.ts
import { transform as stripTypes } from 'esbuild';
import { resolve } from 'node:path';
import { transform } from './transform.ts';

const file = resolve(process.argv[2]!);
const { code: js } = await stripTypes(await Bun.file(file).text(), { loader: 'ts', format: 'esm', target: 'esnext' });
const { code, reports } = await transform(js, file);
for (const r of reports) {
	const versions = (r.versions && r.versions > 1 ? ` (${r.versions} versions)` : '')
		+ (r.late ? ' (late: mapper from the first build)' : '');
	console.error(`${r.line}: ${r.status}${versions}${r.reason ? ` — ${r.reason}` : ''}${r.sql ? `\n    ${r.sql}` : ''}`);
}
if (!process.argv.includes('--quiet')) console.log(code ?? '(unchanged)');
process.exit(0);
