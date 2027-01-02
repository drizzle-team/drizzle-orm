// Build time: loads the module the transform generates to evaluate a module's queries, with jiti, which reads
// TypeScript and the project's tsconfig paths. drizzle-orm, its driver and drizzle-kit's evaluator load natively,
// once per build: the
// evaluator patches drizzle's session class, and the app's tables must be made of the same classes. The app's own
// modules load fresh on every evaluation, so a build in watch mode never reads a stale schema.
//
// `cloudflare:*` modules exist only in workerd: the build gets stubs, enough for a module that imports them to load.
// A module that still can't load (an import only the bundler resolves, `$env/…`, `virtual:…`) leaves its queries
// as they were.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadParser, type N, parseSource } from '../scan/ast';
import { type Loader, PARSER_MISSING } from './transform';

const NATIVE = ['drizzle-orm', '@drizzle-team/postgres', 'drizzle-kit'];

// a base class a stubbed module's classes (DurableObject, WorkerEntrypoint) can be extended from
function Stub() {}
const env = new Proxy({}, { get: () => undefined });
const unavailable = () => {
	throw new Error('not available while the build evaluates queries');
};
const CLOUDFLARE: Record<string, unknown> = {
	'cloudflare:workers': {
		env,
		DurableObject: Stub,
		WorkerEntrypoint: Stub,
		WorkflowEntrypoint: Stub,
		RpcStub: Stub,
		RpcTarget: Stub,
		waitUntil: () => {},
	},
	'cloudflare:sockets': { connect: unavailable },
	'cloudflare:email': { EmailMessage: Stub },
	'cloudflare:workflows': { NonRetryableError: Error },
};

type Jiti = {
	evalModule(source: string, options: { filename: string; async: true }): Promise<unknown>;
	esmResolve(id: string, options: { parentURL: string; try: true }): string | undefined;
};

/** `root`: where the project's tsconfig.json is looked for, upwards; `alias`: the bundler's import aliases */
export async function jitiLoader(root: string, alias: Record<string, string> = {}): Promise<Loader> {
	const { createJiti } = await import('jiti') as unknown as { createJiti: (id: string, options: object) => Jiti };
	const jiti = createJiti(join(root, 'index.ts'), {
		tsconfigPaths: true,
		alias,
		moduleCache: false,
		nativeModules: NATIVE,
		virtualModules: CLOUDFLARE,
		interopDefault: false,
	});
	const parse = await loadParser();
	if (!parse) throw new Error(PARSER_MISSING);

	// the app files a generated module reads, followed through their static imports
	const filesOf = (source: string, file: string): string[] => {
		const seen = new Set<string>();
		const visit = (text: string, from: string) => {
			const parsed = parseSource(parse, from, root, text);
			if (!parsed) return;
			const parentURL = pathToFileURL(from).href;
			for (const spec of importsOf(parsed.ast)) {
				// node:fs, cloudflare:workers; drizzle itself, also when it is linked from outside node_modules
				if (/^[a-z]+:/.test(spec) || /^(drizzle-orm|drizzle-kit|@drizzle-team\/postgres)(\/|$)/.test(spec)) continue;
				const url = jiti.esmResolve(spec, { parentURL, try: true });
				if (!url?.startsWith('file:')) continue;
				const path = fileURLToPath(url);
				if (/[\\/]node_modules[\\/]/.test(path) || seen.has(path) || !/\.[cm]?[jt]sx?$/.test(path)) continue;
				seen.add(path);
				try {
					visit(readFileSync(path, 'utf8'), path);
				} catch {}
			}
		};
		visit(source, file);
		return [...seen];
	};

	return {
		async load(source, file) {
			const exports = await jiti.evalModule(source, { filename: file, async: true }) as Record<string, unknown>;
			return { exports, files: filesOf(source, file) };
		},
	};
}

/** the specifiers of a module's runtime imports and re-exports */
function importsOf(ast: N): string[] {
	const out: string[] = [];
	for (const st of ast.body) {
		if (
			(st.type === 'ImportDeclaration' && (st.specifiers.length || !st.importKind || st.importKind === 'value'))
			|| ((st.type === 'ExportNamedDeclaration' || st.type === 'ExportAllDeclaration') && st.source
				&& st.exportKind !== 'type')
		) out.push(st.source.value);
	}
	return out;
}
