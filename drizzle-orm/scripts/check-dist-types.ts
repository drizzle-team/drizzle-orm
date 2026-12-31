import { globSync } from 'glob';
import ts from 'typescript';

// Diagnostics are requested per file of `dist` rather than by running `tsc` - that would also check declarations of every dependency
const files = globSync('dist/**/*.d.ts', { ignore: 'dist/**/node_modules/**', absolute: true }).sort();
if (!files.length) {
	console.error('No declarations in `dist` - build the package first');
	process.exit(1);
}

const program = ts.createProgram(files, {
	target: ts.ScriptTarget.ESNext,
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	lib: ['lib.es2022.d.ts'],
	// Globals and modules of the runtimes that drivers are made for, `bun-types` includes `@types/node`
	types: ['bun-types', '@cloudflare/workers-types'],
	strict: true,
	noEmit: true,
	skipLibCheck: false,
});

// Options diagnostics include `types` that failed to resolve
const diagnostics: ts.Diagnostic[] = [...program.getOptionsDiagnostics()];
for (const file of files) {
	const sourceFile = program.getSourceFile(file);
	if (!sourceFile) throw new Error(`${file} is missing from the program`);

	diagnostics.push(...program.getSyntacticDiagnostics(sourceFile), ...program.getSemanticDiagnostics(sourceFile));
}

if (diagnostics.length) {
	console.error(ts.formatDiagnostics(diagnostics, {
		getCanonicalFileName: (fileName) => fileName,
		getCurrentDirectory: () => process.cwd(),
		getNewLine: () => '\n',
	}));
	console.error(`Found ${diagnostics.length} error(s) in declarations of \`dist\``);
	process.exit(1);
}

console.log(`Checked ${files.length} declaration files, no errors`);
