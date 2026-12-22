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

const MANIFEST_DIR = '_kit-docs';
const OMIT_FILE = 'omit.json';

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

// Reads the manifests in `_kit-docs` of the docs folder. `<dialect>.json` is the list of the pages that ship for a
// dialect, and `omit.json` lists the pages that ship for no dialect, under a reason. A path that ends with `/` is a
// folder and covers every page below it. Returns the dialects of each page that ships: the dialects whose manifests
// list it, or `any` when they all do. The manifest of a dialect that this build does not know adds no pages.
const readManifests = (contentDir: string, ids: string[]): Map<string, string[]> => {
	const dir = join(contentDir, MANIFEST_DIR);
	if (!existsSync(dir)) {
		throw new Error(`The docs folder has no manifests of the pages to ship: '${dir}' does not exist.`);
	}
	const problems: string[] = [];
	// The manifests that list each page.
	const listedIn = new Map<string, string[]>();
	const files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
	for (const file of files) {
		const content: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
		const paths: unknown = file === OMIT_FILE ? Object.values(content as Record<string, string[]>).flat() : content;
		if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) {
			problems.push(`${file} needs a list of paths.`);
			continue;
		}
		for (const [at, path] of (paths as string[]).entries()) {
			if (paths.indexOf(path) !== at) problems.push(`The entry '${path}' is twice in ${file}.`);
			const covered = ids.filter((id) => path.endsWith('/') ? id.startsWith(path) : id === path);
			if (!covered.length) problems.push(`The entry '${path}' of ${file} matches no page.`);
			for (const id of covered) {
				const listed = listedIn.get(id) ?? [];
				if (!listed.includes(file)) listedIn.set(id, [...listed, file]);
			}
		}
	}
	for (const dialect of docsDialects) {
		if (!files.includes(`${dialect}.json`)) problems.push(`The manifest ${dialect}.json does not exist.`);
	}

	const shipped = new Map<string, string[]>();
	for (const id of ids) {
		const listed = listedIn.get(id);
		if (!listed) {
			problems.push(`The page '${id}' is in no manifest.`);
			continue;
		}
		if (listed.includes(OMIT_FILE)) {
			if (listed.length > 1) problems.push(`The page '${id}' is in ${listed.join(' and ')}.`);
			continue;
		}
		const dialects = docsDialects.filter((dialect) => listed.includes(`${dialect}.json`));
		if (dialects.length) shipped.set(id, dialects.length === docsDialects.length ? ['any'] : dialects);
	}
	if (problems.length) {
		throw new Error(
			`The docs manifests in '${dir}' do not match the docs pages. Fix them in drizzle-team/drizzle-orm-docs, where `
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
// The manifests of the docs folder decide which pages ship for each dialect.
export const writeDocsIndex = async (docsRepo: string, outDir: string) => {
	const contentDir = join(docsRepo, 'src', 'content', 'docs');
	const partialsDir = join(docsRepo, 'src', 'mdx');
	if (!existsSync(contentDir)) throw new Error(`The docs folder '${contentDir}' does not exist.`);

	const pages: DocsPage[] = [];
	const documents: Record<string, unknown>[] = [];
	const idOf = (file: string) => relative(contentDir, file).replace(/\.mdx$/, '').split(sep).join('/');
	const files = walk(contentDir).sort();
	const shipped = readManifests(contentDir, files.map(idOf));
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
