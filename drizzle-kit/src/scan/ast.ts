// The app's source files as ESTree, for `check`'s code scan. oxc-parser reads TypeScript; the tree is then made to
// look like plain JS (`x as T`, `x!`, `x satisfies T` and parentheses unwrapped, type-only statements dropped), so
// the rules read one shape. Offsets stay those of the original text, which code snippets are cut from.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';

// biome-ignore lint/suspicious/noExplicitAny: ESTree nodes, read by their `type`
export type N = any;

export type Source = {
	/** absolute path */
	path: string;
	/** path relative to the scan root, for the report */
	file: string;
	text: string;
	ast: N;
	/** the 1-based line of an offset */
	lineAt(offset: number): number;
	/** the 1-based column of an offset */
	columnAt(offset: number): number;
	/** outside the folder scanned, read for what the scanned code imports from it: no findings of its own */
	context?: boolean;
};

/** The specifiers a module imports or re-exports from, leaving out type-only ones */
export function specifiersOf(src: Source): string[] {
	const out: string[] = [];
	for (const st of src.ast.body) {
		const from = st.type === 'ImportDeclaration' || st.type === 'ExportAllDeclaration'
				|| st.type === 'ExportNamedDeclaration'
			? st.source?.value
			: undefined;
		if (typeof from !== 'string' || st.importKind === 'type' || st.exportKind === 'type') continue;
		// `import './x'` runs it for its effects, and `import { type A }` (its type names dropped) brings no values
		if (st.type === 'ImportDeclaration' && !st.specifiers.length) continue;
		out.push(from);
	}
	return out;
}

type ParseSync = (filename: string, text: string, options?: Record<string, unknown>) => {
	program: N;
	errors: unknown[];
};

let parser: ParseSync | undefined;
/** oxc-parser is an optional peer dependency: undefined when the project doesn't have it */
export async function loadParser(): Promise<ParseSync | undefined> {
	if (parser) return parser;
	try {
		parser = (await import('oxc-parser')).parseSync as ParseSync;
	} catch {
		return undefined;
	}
	return parser;
}

const WRAPPERS = new Set([
	'TSAsExpression',
	'TSSatisfiesExpression',
	'TSNonNullExpression',
	'TSTypeAssertion',
	'TSInstantiationExpression',
	'ParenthesizedExpression',
]);
/** keys that hold types, not code */
const TYPE_KEYS = new Set([
	'typeAnnotation',
	'returnType',
	'typeParameters',
	'typeArguments',
	'superTypeArguments',
	'implements',
	'decorators',
]);
const isTypeOnly = (n: N) =>
	typeof n?.type === 'string' && n.type.startsWith('TS') && !WRAPPERS.has(n.type)
	&& /Declaration$|^TSExportAssignment$|^TSNamespaceExportDeclaration$/.test(n.type);

function unwrap(n: N): N {
	while (n && WRAPPERS.has(n.type)) n = n.expression;
	return n;
}

function normalize(n: N): void {
	for (const k of Object.keys(n)) {
		if (TYPE_KEYS.has(k)) {
			// the types go; what a number's annotation said stays, as `numberTyped` (a `: number` parameter or const)
			const t = k === 'typeAnnotation' ? n[k]?.typeAnnotation?.type : undefined;
			if (t === 'TSNumberKeyword' || t === 'TSBigIntKeyword') n.numberTyped = true;
			// where a function's return type is, for a rewrite that changes what it returns
			if (k === 'returnType' && n[k]) n.returnSpan = { start: n[k].start, end: n[k].end };
			n[k] = null;
			continue;
		}
		const v = n[k];
		if (Array.isArray(v)) {
			const out: N[] = [];
			for (const c of v) {
				if (c && typeof c.type === 'string') {
					if (isTypeOnly(c)) continue;
					const u = unwrap(c);
					normalize(u);
					out.push(u);
				} else out.push(c);
			}
			n[k] = out;
		} else if (v && typeof v === 'object' && typeof v.type === 'string') {
			if (isTypeOnly(v)) {
				n[k] = null;
				continue;
			}
			const u = unwrap(v);
			normalize(u);
			n[k] = u;
		}
	}
	// `import type` and `export type` carry no runtime binding
	if (n.type === 'ImportDeclaration' && n.importKind === 'type') n.specifiers = [];
	if (n.type === 'ImportDeclaration') n.specifiers = n.specifiers.filter((s: N) => s.importKind !== 'type');
}

function lineStarts(text: string): number[] {
	const starts = [0];
	for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
	return starts;
}

export function parseSource(parse: ParseSync, path: string, root: string, text?: string): Source | undefined {
	let src: string;
	try {
		src = text ?? readFileSync(path, 'utf8');
	} catch {
		return undefined;
	}
	let program: N;
	try {
		const r = parse(path, src, { preserveParens: false });
		if (r.errors.length) return undefined;
		program = r.program;
	} catch {
		return undefined;
	}
	normalize(program);
	const starts = lineStarts(src);
	const lineAt = (offset: number) => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid]! <= offset) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};
	return {
		path,
		file: relative(root, path) || path,
		text: src,
		ast: program,
		lineAt,
		columnAt: (offset) => offset - starts[lineAt(offset) - 1]! + 1,
	};
}

export const isFn = (n: N): boolean => /Function/.test(n?.type ?? '');

/** The children of a node that are code: not a non-computed member name or property key */
function children(n: N, enterFunctions: boolean): N[] {
	const out: N[] = [];
	for (const k of Object.keys(n)) {
		if (k === 'start' || k === 'end' || k === 'parent') continue;
		if (!n.computed && k === 'property' && n.type === 'MemberExpression') continue;
		if (!n.computed && k === 'key' && /Property|MethodDefinition|PropertyDefinition/.test(n.type)) continue;
		if (k === 'label') continue;
		const v = n[k];
		if (Array.isArray(v)) {
			for (const c of v) if (c && typeof c.type === 'string' && (enterFunctions || !isFn(c))) out.push(c);
		} else if (v && typeof v.type === 'string' && (enterFunctions || !isFn(v))) out.push(v);
	}
	return out;
}

/** Walk `n` without entering nested functions (their awaits are theirs). `visit` returning false skips the children. */
export function walk(n: N, visit: (n: N, parent: N | undefined) => boolean | void, parent?: N): void {
	if (!n || typeof n.type !== 'string') return;
	if (visit(n, parent) === false) return;
	for (const c of children(n, false)) walk(c, visit, n);
}

/** Walk `n` and everything under it, nested functions included */
export function walkAll(n: N, visit: (n: N, parent: N | undefined) => boolean | void, parent?: N): void {
	if (!n || typeof n.type !== 'string') return;
	if (visit(n, parent) === false) return;
	for (const c of children(n, true)) walkAll(c, visit, n);
}

/** Walk `n` and everything under it with its ancestors (the last one is the node itself). The array is one stack
 *  for the whole walk: read it during the visit, copy it to keep it. */
export function walkAncestors(n: N, visit: (n: N, ancestors: N[]) => void, ancestors: N[] = []): void {
	if (!n || typeof n.type !== 'string') return;
	ancestors.push(n);
	visit(n, ancestors);
	for (const c of children(n, true)) walkAncestors(c, visit, ancestors);
	ancestors.pop();
}

export function patternNames(p: N): string[] {
	switch (p?.type) {
		case 'Identifier':
			return [p.name];
		case 'ObjectPattern':
			return p.properties.flatMap((q: N) => patternNames(q.type === 'RestElement' ? q.argument : q.value));
		case 'ArrayPattern':
			return p.elements.flatMap((e: N) => (e ? patternNames(e) : []));
		case 'RestElement':
			return patternNames(p.argument);
		case 'AssignmentPattern':
			return patternNames(p.left);
		default:
			return [];
	}
}

/** The calls of a builder chain in order: db.insert(t).values(v).returning(r) gives insert, values, returning */
export function chainOf(n: N): { calls: Array<{ name: string; node: N }>; root: N } {
	const calls: Array<{ name: string; node: N }> = [];
	let cur = n?.type === 'AwaitExpression' ? n.argument : n;
	while (
		cur?.type === 'CallExpression' && cur.callee.type === 'MemberExpression' && !cur.callee.computed
		&& cur.callee.property.type === 'Identifier'
	) {
		calls.unshift({ name: cur.callee.property.name, node: cur });
		cur = cur.callee.object;
	}
	return { calls, root: cur };
}

/** A property name as written: `a`, `'a'` */
export const keyName = (p: N): string | undefined =>
	p?.type === 'Property' && !p.computed
		? p.key.type === 'Identifier' ? p.key.name : typeof p.key.value === 'string' ? p.key.value : undefined
		: undefined;

export function short(s: string, max = 90): string {
	const one = s.replaceAll(/\s+/g, ' ');
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Imports of a module: local name → where from */
export type Imports = Map<string, { source: string; imported: string }>;
export function importsOf(src: Source): Imports {
	const out: Imports = new Map();
	for (const st of src.ast.body) {
		if (st.type !== 'ImportDeclaration') continue;
		for (const s of st.specifiers) {
			const imported = s.type === 'ImportNamespaceSpecifier'
				? '*'
				: s.type === 'ImportDefaultSpecifier'
				? 'default'
				: s.imported.type === 'Identifier'
				? s.imported.name
				: s.imported.value;
			out.set(s.local.name, { source: st.source.value, imported });
		}
	}
	return out;
}
