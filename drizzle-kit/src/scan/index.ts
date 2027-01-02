// `check`'s code scan: reads the app's source and reports, without changing anything,
//   - upgrade: where 0.x code needs a change for v1, and what to write (every dialect);
//   - roundtrips: queries that wait for each other when they needn't, and what to run instead (PostgreSQL);
//   - indexes: what the queries search by against the schema's keys and indexes, as questions about the data (PostgreSQL,
//     with the schema in the config);
//   - queries: single queries worth a second look (sql.raw with a variable; inArray over an array column).
import { resolve } from 'node:path';
import type { Dialect } from '../utils/schemaValidator';
import { prepareFilenames } from '../utils/utils-node';
import { loadParser, parseSource, type Source, specifiersOf } from './ast';
import { MAX_FILES, sourceFiles } from './files';
import { type Advice, advise, toText as indexText } from './indexes';
import { loadSchemaTables, type QueryHint, readQueries, type SchemaTables } from './queries';
import { createResolver, type Resolve } from './resolve';
import { analyze, type Finding as RoundtripFinding, toText as roundtripText } from './roundtrips';
import { UPGRADE_NOTES, type UpgradeFinding, upgradeFindings } from './upgrade';

export type { Advice, QueryHint, RoundtripFinding, UpgradeFinding };

export type CodeReport = {
	/** the folder scanned */
	root: string;
	files: number;
	upgrade: UpgradeFinding[];
	/** upgrade changes with no place in the code: given when `upgrade` has a finding */
	upgradeNotes?: string[];
	roundtrips: RoundtripFinding[];
	indexes?: Advice;
	queries: QueryHint[];
	/** what the scan left out, and why */
	notes: string[];
};

export const PARSER_MISSING = "The code scan needs the 'oxc-parser' package: npm i -D oxc-parser";

export async function scanCode(opts: {
	root: string;
	dialect: Dialect;
	schema?: string | string[];
	out?: string;
}): Promise<CodeReport> {
	const root = resolve(opts.root);
	const report: CodeReport = { root, files: 0, upgrade: [], roundtrips: [], queries: [], notes: [] };
	const parse = await loadParser();
	if (!parse) {
		report.notes.push(PARSER_MISSING);
		return report;
	}
	const { files, truncated } = sourceFiles(root, opts.out ? [resolve(opts.out)] : []);
	if (truncated) {
		report.notes.push(`Only the first ${MAX_FILES} files were scanned: pass --code <folder> to scan one part`);
	}
	const sources: Source[] = [];
	let failed = 0;
	for (const f of files) {
		const s = parseSource(parse, f, root);
		if (s) sources.push(s);
		else failed++;
	}
	report.files = sources.length;
	if (failed) report.notes.push(`${failed} file(s) did not parse and were skipped`);

	report.upgrade = upgradeFindings(sources, opts.dialect, root);
	if (report.upgrade.length) report.upgradeNotes = UPGRADE_NOTES;

	// what the code imports from outside the folder (tsconfig paths, the workspace's packages): read for the
	// functions it calls there, and not reported
	const resolveImport = createResolver();
	const context = importedFrom(sources, resolveImport, (path) => {
		const s = parseSource(parse, path, root);
		if (s) s.context = true;
		return s;
	});
	if (context.sources.length) {
		report.notes.push(
			`${context.sources.length} file(s) outside the folder were read for what the code imports from them; their own `
				+ `findings are not reported: scan their folder for those${
					context.truncated ? ` (only the first ${MAX_CONTEXT}: the rest were left out)` : ''
				}`,
		);
	}

	const pg = opts.dialect === 'postgresql';
	if (pg) report.roundtrips = analyze([...sources, ...context.sources], resolveImport);

	let schema: SchemaTables | undefined;
	if (pg && opts.schema) {
		try {
			schema = await loadSchemaTables(prepareFilenames(opts.schema));
		} catch (e) {
			report.notes.push(
				`The schema did not load, so indexes and array columns were not checked: ${(e as Error).message}`,
			);
		}
	} else if (pg) {
		report.notes.push('No schema in the config: indexes and array columns were not checked');
	} else {
		report.notes.push('Round trips and indexes are checked for PostgreSQL only');
	}
	const { usages, hints } = readQueries(sources, schema, resolveImport);
	report.queries = hints.sort((a, b) => a.file.localeCompare(b.file, 'en') || a.line - b.line);
	if (schema) {
		const advice = advise(usages, schema.all);
		if (advice.tables.length || advice.notes.length) report.indexes = advice;
	}
	return report;
}

/** files read from outside the folder, at most */
export const MAX_CONTEXT = 5_000;
const SOURCE_FILE = /\.(?:[mc]?[jt]s|[jt]sx)$/;

/** The files `sources` import from outside themselves, and what those import, transitively; none under node_modules */
export function importedFrom(
	sources: Source[],
	resolveImport: Resolve,
	read: (path: string) => Source | undefined,
): { sources: Source[]; truncated: boolean } {
	const known = new Set(sources.map((s) => s.path));
	const out: Source[] = [];
	const queue = [...sources];
	let truncated = false;
	while (queue.length) {
		const src = queue.pop()!;
		for (const spec of specifiersOf(src)) {
			const path = resolveImport(src.path, spec);
			if (!path || known.has(path) || !SOURCE_FILE.test(path) || /[/\\]node_modules[/\\]/.test(path)) continue;
			known.add(path);
			if (out.length >= MAX_CONTEXT) {
				truncated = true;
				continue;
			}
			const s = read(path);
			if (!s) continue;
			out.push(s);
			queue.push(s);
		}
	}
	return { sources: out, truncated };
}

export const hasFindings = (r: CodeReport): boolean =>
	r.upgrade.length > 0 || r.roundtrips.length > 0 || r.queries.length > 0 || (r.indexes?.tables.length ?? 0) > 0;

const NOTES_SHOWN = 20;

/** The report as text, by section */
export function codeText(r: CodeReport): string {
	const out: string[] = [];
	if (r.upgrade.length) {
		const breaking = r.upgrade.filter((f) => f.breaking).length;
		out.push(`Upgrade to drizzle v1: ${r.upgrade.length} place(s), ${breaking} of them break on v1`, '');
		for (const f of r.upgrade) {
			const tags = [f.breaking ? 'breaks' : 'deprecated', ...(f.exact ? [] : ['check it'])].join(', ');
			out.push(`  ${f.file}:${f.line}:${f.column}  [${f.rule}]  (${tags})`);
			out.push(`    now:   ${f.found}`);
			out.push(`    write: ${f.instruction}`);
			out.push(`    docs:  ${f.docs}`);
		}
		out.push('', '  Also:', ...(r.upgradeNotes ?? []).map((n) => `  - ${n}`), '');
	}
	if (r.roundtrips.length) {
		out.push(`Round trips: ${r.roundtrips.length} finding(s)`, '');
		out.push(...roundtripText(r.roundtrips).split('\n').map((l) => (l ? `  ${l}` : l)));
	}
	if (r.indexes?.tables.length) {
		out.push(`Indexes: ${r.indexes.tables.length} table(s)`, '');
		const shown = { ...r.indexes, notes: r.indexes.notes.slice(0, NOTES_SHOWN) };
		out.push(...indexText(shown).split('\n').map((l) => (l ? `  ${l}` : l)));
		if (r.indexes.notes.length > NOTES_SHOWN) {
			out.push(`  … and ${r.indexes.notes.length - NOTES_SHOWN} more (--output json lists them all)`);
		}
		out.push('');
	}
	if (r.queries.length) {
		out.push(`Queries: ${r.queries.length} to look at`, '');
		for (const q of r.queries) {
			out.push(`  ${q.file}:${q.line}:${q.column}  [${q.rule}]`);
			out.push(`    now:   ${q.found}`);
			out.push(`    ${q.instruction}`);
		}
		out.push('');
	}
	out.push(`Scanned ${r.files} file(s) under ${r.root}.`);
	for (const n of r.notes) out.push(`  ${n}`);
	return out.join('\n');
}
