// The build step: loads the app's query modules with no database, records the shape of every query prepared
// while they load, and writes the module of row builders for those shapes.
//   bun --preload ./preload.ts gen.ts <out.ts> <query module>...
import { PostgresSession } from 'drizzle-orm/postgres';
import { resolve } from 'node:path';
import { precompiledMappersModule, shapeMapperSource } from '../../src/precompile.ts';

// --typed: declare the builders' parameter types; --check: no @ts-nocheck
const flags = new Set(process.argv.filter((a) => a.startsWith('--')));
const [out, ...modules] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!out || !modules.length) throw new Error('usage: gen.ts <out.ts> <query module>...');

const sources: string[] = [];
const skipped: string[] = [];
const proto = PostgresSession.prototype as unknown as { prepareQuery: (...a: unknown[]) => unknown };
const prepareQuery = proto.prepareQuery;
proto.prepareQuery = function(this: unknown, ...a: unknown[]) {
	const [query, mode, , , shape] = a as [{ sql: string }, string, unknown, unknown, object | undefined];
	if (shape && (mode === 'objects' || mode === 'arrays')) {
		const source = shapeMapperSource(shape as never, mode === 'objects' ? 'object' : 'array');
		if (source) sources.push(source);
		else skipped.push(query.sql);
	}
	return prepareQuery.apply(this, a);
};

for (const m of modules) await import(resolve(m));

// the shim counts uses, so the bench can show which mapper ran; a real build imports the driver
await Bun.write(
	out,
	// generated code: the builders keep the parameters the driver passes every one of them
	'/* oxlint-disable */\n'
		+ precompiledMappersModule(sources, './register-shim.ts', {
			typed: flags.has('--typed'),
			check: flags.has('--check'),
		}),
);
console.error(`gen: ${new Set(sources).size} row builders -> ${out}; ${skipped.length} shapes left to run time`);
process.exit(0);
