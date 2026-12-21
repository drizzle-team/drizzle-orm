import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { insertMultiple, saveBinarySync } from 'zbsearch';
import {
	createDocsDb,
	docsDialects,
	type DocsPage,
	type DocsPagesFile,
	type DocsSection,
	INDEX_FILE,
	PAGES_FILE,
	toSearchText,
} from './search';

const RECORD_FILE = '_kit-docs.json';

const walk = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return walk(path);
		return entry.name.endsWith('.mdx') ? [path] : [];
	});

const parseFrontmatter = (src: string): { fields: Record<string, string>; body: string } => {
	const match = src.match(/^---\n([\s\S]*?)\n---\n?/);
	if (!match) return { fields: {}, body: src };
	const fields: Record<string, string> = {};
	for (const line of match[1]!.split('\n')) {
		const field = line.match(/^(\w+):\s*(.*)$/);
		if (field) fields[field[1]!] = field[2]!.replace(/^["']|["']$/g, '');
	}
	return { fields, body: src.slice(match[0].length) };
};

// `<Npm>` and `<Npx>` hold one command per line, without the `npm i` or `npx` that the docs site adds.
const expandCommands = (src: string): string =>
	src.replace(/<(Npm|Npx)>([\s\S]*?)<\/\1>/g, (_, tag: string, body: string) => {
		const prefix = tag === 'Npm' ? 'npm i' : 'npx';
		const commands = body.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => `${prefix} ${line}`);
		return ['\n```bash', ...commands, '```\n'].join('\n');
	});

// Puts the attributes of a partial's tag in place of `{props.lib}` and `{props.lib ? ` ${props.lib}` : ''}`.
const fillProps = (partial: string, tag: string): string =>
	partial.replace(/\{props\.(\w+)(\s*\?[^}]*\}[^}]*)?\}/g, (_, name: string, optional?: string) => {
		const value = tag.match(new RegExp(`\\b${name}=(['"])(.*?)\\1`))?.[2] ?? '';
		return optional && value ? ` ${value}` : value;
	});

// Inlines `@mdx/*.mdx` partials and removes imports and JSX tags. Prose and code fences stay as they are.
const cleanMdx = (src: string, partialsDir: string, depth = 0): string => {
	src = expandCommands(src.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<script[\s\S]*?<\/script>/g, ''));
	const partials = new Map<string, string>();
	for (const match of src.matchAll(/^import\s+(\w+)\s+from\s+['"]@mdx\/([^'"]+\.mdx)['"];?\s*$/gm)) {
		const file = join(partialsDir, match[2]!);
		if (depth < 3 && existsSync(file)) {
			partials.set(match[1]!, cleanMdx(parseFrontmatter(readFileSync(file, 'utf8')).body, partialsDir, depth + 1));
		}
	}
	const out: string[] = [];
	let inFence = false;
	let inTag = false;
	for (let line of src.split('\n')) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			out.push(line.replace(/^\s+/, ''));
			continue;
		}
		if (inFence) {
			out.push(line);
			continue;
		}
		if (/^import\s.+from\s/.test(line) || /^export\s+const\s/.test(line)) continue;
		if (inTag) {
			if (!line.includes('>')) continue;
			inTag = false;
			line = line.slice(line.indexOf('>') + 1);
		}
		const selfClosing = line.match(/^\s*<(\w+)\b[^>]*\/>\s*$/);
		if (selfClosing && partials.has(selfClosing[1]!)) {
			out.push(fillProps(partials.get(selfClosing[1]!)!, line));
			continue;
		}
		// An opening tag that continues on the next lines.
		if (/^\s*<[A-Za-z][\w.]*\b[^>]*$/.test(line)) {
			inTag = true;
			continue;
		}
		out.push(line.replace(/<\/?(?:[A-Z][\w.]*|li|ul|ol|div|span|br|p)\b[^>]*\/?>/g, '').replace(/^\s+$/, ''));
	}
	return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
};

const slug = (text: string) => text.toLowerCase().replace(/`/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const kindOf = (id: string): string => {
	const top = id.split('/')[0]!;
	if (top === 'latest-releases') return 'release';
	if (top === 'guides' || top === 'tutorials' || top === 'get-started') return top.replace(/s$/, '');
	return 'reference';
};

interface DocsRecord {
	ship?: Record<string, unknown>;
	omit?: Record<string, string[]>;
}

// Reads `_kit-docs.json` of the docs folder: the record of the pages that ship in the index, and of the dialects each
// page is for. `ship` maps a path to "all" or to a list of dialects, and `omit` lists paths under a reason. A path
// that ends with `/` is a folder. A page gets the entry of its own path, or else of the longest folder path above
// it. Returns the dialects of each page that ships.
const readRecord = (contentDir: string, ids: string[]): Map<string, string[]> => {
	const file = join(contentDir, RECORD_FILE);
	if (!existsSync(file)) {
		throw new Error(`The docs folder has no record of the pages to ship: '${file}' does not exist.`);
	}
	const record: DocsRecord = JSON.parse(readFileSync(file, 'utf8'));
	const problems: string[] = [];
	// An omitted path has no dialects.
	const entries = new Map<string, string[] | undefined>();
	const add = (path: string, dialects?: string[]) => {
		if (entries.has(path)) problems.push(`The entry '${path}' is listed twice.`);
		entries.set(path, dialects);
	};
	for (const [path, value] of Object.entries(record.ship ?? {})) {
		const isList = Array.isArray(value) && value.length > 0
			&& value.every((dialect) => (docsDialects as readonly string[]).includes(dialect))
			&& new Set(value).size === value.length;
		if (value !== 'all' && !isList) {
			problems.push(
				`The entry '${path}' needs "all" or a list of ${docsDialects.join(', ')}. It has ${JSON.stringify(value)}.`,
			);
		}
		add(path, value === 'all' ? ['any'] : value as string[]);
	}
	for (const paths of Object.values(record.omit ?? {})) {
		for (const path of paths) add(path);
	}

	const entryOf = (id: string): string | undefined => {
		if (entries.has(id)) return id;
		const parts = id.split('/');
		for (let depth = parts.length - 1; depth > 0; depth--) {
			const folder = `${parts.slice(0, depth).join('/')}/`;
			if (entries.has(folder)) return folder;
		}
		return undefined;
	};
	const used = new Set<string>();
	const shipped = new Map<string, string[]>();
	for (const id of ids) {
		const entry = entryOf(id);
		if (entry === undefined) {
			problems.push(`The page '${id}' has no entry.`);
			continue;
		}
		used.add(entry);
		const dialects = entries.get(entry);
		if (dialects) shipped.set(id, dialects);
	}
	for (const path of entries.keys()) {
		if (!used.has(path)) problems.push(`The entry '${path}' matches no page.`);
	}
	if (problems.length) {
		throw new Error(
			`The docs record '${file}' does not match the docs pages. Fix it in drizzle-team/drizzle-orm-docs, where `
				+ `'pnpm build' runs the same check.\n${problems.map((problem) => `- ${problem}`).join('\n')}`,
		);
	}
	return shipped;
};

// Splits a page at `##`, `###` and `####` headings. Repeated headings get `-1`, `-2` anchor suffixes, as on GitHub.
const splitSections = (title: string, markdown: string): DocsSection[] => {
	const sections: DocsSection[] = [];
	const used = new Map<string, number>();
	let current = { anchor: '', heading: title, level: 1, lines: [] as string[] };
	let inFence = false;
	const flush = () => {
		const text = current.lines.join('\n').trim();
		if (text) sections.push({ anchor: current.anchor, heading: current.heading, level: current.level, markdown: text });
	};
	for (const line of markdown.split('\n')) {
		if (line.startsWith('```')) inFence = !inFence;
		// The docs use `## ---` as a divider.
		if (!inFence && /^#+\s+-+\s*$/.test(line)) continue;
		const heading = inFence ? null : line.match(/^(#{2,4})\s+(.+)$/);
		if (!heading) {
			current.lines.push(line);
			continue;
		}
		flush();
		// An empty anchor marks the intro, so a heading with no letters or digits gets one.
		const base = slug(heading[2]!) || 'section';
		const count = used.get(base) ?? 0;
		used.set(base, count + 1);
		current = {
			anchor: count ? `${base}-${count}` : base,
			heading: heading[2]!.replace(/`/g, ''),
			level: heading[1]!.length,
			lines: [line],
		};
	}
	flush();
	return sections;
};

const toPlainText = (markdown: string): string =>
	markdown.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|`/g, '').replace(/\\([<>*_])/g, '$1');

const firstParagraph = (markdown: string): string => {
	let inFence = false;
	for (const line of markdown.split('\n')) {
		if (line.startsWith('```')) {
			inFence = !inFence;
			continue;
		}
		const text = line.trim();
		// Skips headings, lists, tables, markup and bare package lists such as `drizzle-orm@rc drizzle-kit@rc`.
		const isPackageList = /^[\w@/.-]+(\s+[\w@/.-]+)*$/.test(text) && text.includes('@');
		if (inFence || !text || /^(?:[#>|{<[!]|[-*+]\s)/.test(text) || !/\s/.test(text) || isPackageList) continue;
		const plain = toPlainText(text);
		return plain.length > 160 ? `${plain.slice(0, 157)}...` : plain;
	}
	return '';
};

const docsCommitOf = (docsRepo: string): string => {
	try {
		return execFileSync('git', ['-C', docsRepo, 'rev-parse', 'HEAD'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
	} catch {
		return 'unknown';
	}
};

// Builds the docs index from a checkout of drizzle-team/drizzle-orm-docs and writes its two files into `outDir`.
// The record of the docs folder decides which pages ship and which dialects each page is for.
export const writeDocsIndex = async (docsRepo: string, outDir: string) => {
	const contentDir = join(docsRepo, 'src', 'content', 'docs');
	const partialsDir = join(docsRepo, 'src', 'mdx');
	if (!existsSync(contentDir)) throw new Error(`The docs folder '${contentDir}' does not exist.`);

	const pages: DocsPage[] = [];
	const documents: Record<string, unknown>[] = [];
	const idOf = (file: string) => relative(contentDir, file).replace(/\.mdx$/, '').split(sep).join('/');
	const files = walk(contentDir).sort();
	const shipped = readRecord(contentDir, files.map(idOf));
	for (const file of files) {
		const id = idOf(file);
		const dialects = shipped.get(id);
		if (!dialects) continue;
		const { fields, body } = parseFrontmatter(readFileSync(file, 'utf8'));
		const markdown = cleanMdx(body, partialsDir);
		if (markdown.length < 40) continue;
		const title = toPlainText(fields['title'] || markdown.match(/^#\s+(.+)$/m)?.[1] || id);
		const description = fields['description'] || firstParagraph(markdown.replace(/^#\s+.+$/m, ''));
		const kind = kindOf(id);
		const sections = splitSections(title, markdown);
		pages.push({ id, title, description, kind, dialects, sections });
		for (const section of sections) {
			documents.push({
				id: `${id}#${section.anchor}`,
				page: id,
				kind,
				dialects,
				title: toSearchText(title),
				heading: toSearchText(section.heading),
				body: toSearchText(section.markdown),
			});
		}
	}

	const db = createDocsDb();
	await insertMultiple(db, documents as never, 500);
	const pagesFile: DocsPagesFile = { docsCommit: docsCommitOf(docsRepo), pages };
	const index = gzipSync(saveBinarySync(db));
	const pagesData = gzipSync(JSON.stringify(pagesFile));
	mkdirSync(outDir, { recursive: true });
	writeFileSync(join(outDir, INDEX_FILE), index);
	writeFileSync(join(outDir, PAGES_FILE), pagesData);
	return {
		pages: pages.length,
		omitted: files.length - shipped.size,
		sections: documents.length,
		bytes: index.length + pagesData.length,
	};
};
