// Round trips the code makes one after another when it needn't: read from the code, which a database can't see
// (it gets the queries one at a time and never knows the second one was ready all along).
//
// Per function, each block's statements in order: a statement that awaits a query (or a call of a function that
// does, in this module or another) is a step. A step depends on an earlier one when it reads a variable the earlier
// one's result flowed into. From that:
//   - steps that don't depend on each other wait for each other anyway: batch, pipeline or Promise.all;
//   - a step that only needs what the previous one returned: one statement (a data-modifying CTE);
//   - a read whose result decides a write to the same table: one conditional statement (and, outside a
//     transaction, a race);
//   - a query per item of a loop: one statement for all items, or a pipeline;
//   - a builder that is never awaited, returned or executed: drizzle builders are lazy, so it never runs.
// Where the choice depends on what the code means (atomic or not), the finding asks.
import { parse } from 'acorn';
import { simple } from 'acorn-walk';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// deno-lint-ignore no-explicit-any
type N = any;
export type Module = { path: string; file: string; js: string; lineOf: (line: number) => number };

export type Action = { rule: string; code: string; note?: string };
export type Answer = { answer: string; because?: string; do: Action[]; then?: Question[] };
export type Question = { id: string; ask: string; answers: Answer[] };
export type Finding = {
	rule: string;
	at: string; // file:line of the first step
	steps: string[]; // file:line and the query, per step
	/** round trips now, and with the steps that don't depend on each other overlapped */
	trips: { now: string; possible: string };
	why: string;
	do?: Action[];
	question?: Question;
};

type Kind =
	| 'select'
	| 'insert'
	| 'update'
	| 'delete'
	| 'execute'
	| 'count'
	| 'relational'
	| 'multi'
	| 'bulk'
	| 'transaction'
	| 'call';
type Trips = { n: number; perItem: number };
type Step = {
	node: N;
	line: number;
	trips: Trips;
	kinds: Set<Kind>;
	reads: Set<string>;
	writes: Set<string>;
	queries: N[]; // builder expressions, for code sketches
	calls: string[]; // helper calls
	helpers: Array<{ node: N; name: string; mod: Module }>; // the functions those calls reach
	uses: Set<string>;
	defs: Set<string>;
	deps: Set<number>;
	conditional: boolean; // the step is an if: what it runs depends on its test
	loop: boolean;
	tx: boolean; // a whole transaction
};

const ENTRY = new Set([
	'select',
	'selectDistinct',
	'selectDistinctOn',
	'insert',
	'update',
	'delete',
	'execute',
	'$count',
	'findFirst',
	'findMany',
	'batch',
	'pipeline',
	'parallel',
	'bulkInsert',
	'bulkUpdate',
	'transaction',
]);
const LOOPS = new Set(['ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement', 'DoWhileStatement']);
const isFn = (n: N) => /Function/.test(n?.type ?? '');
const fmt = (t: Trips) => (t.perItem ? `${t.n ? `${t.n} + ` : ''}${t.perItem} per item` : `${t.n}`);
const add = (a: Trips, b: Trips): Trips => ({ n: a.n + b.n, perItem: a.perItem + b.perItem });

/** Walk `n` without entering nested functions (their awaits are theirs) */
function walk(n: N, visit: (n: N, parent: N | undefined) => boolean | void, parent?: N): void {
	if (!n || typeof n.type !== 'string') return;
	if (visit(n, parent) === false) return;
	for (const k of Object.keys(n)) {
		if (k === 'loc' || k === 'start' || k === 'end') continue;
		const v = n[k];
		if (Array.isArray(v)) {
			for (const c of v) if (c && typeof c.type === 'string' && !isFn(c)) walk(c, visit, n);
		} else if (v && typeof v.type === 'string' && !isFn(v)) walk(v, visit, n);
	}
}

function patternNames(p: N): string[] {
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

export function analyze(modules: Module[]): Finding[] {
	type Fn = { node: N; mod: ParsedModule; name: string };
	type ParsedModule = Module & {
		ast: N;
		fns: Map<string, Fn>;
		imports: Map<string, { path: string; name: string }>;
		prepared: Set<string>; // module constants holding a .prepare()d query
		tables: Set<string>; // imported names, for telling a table from a local
	};
	const byPath = new Map<string, ParsedModule>();
	const resolveImport = (from: string, src: string): string | undefined => {
		if (!src.startsWith('.')) return undefined;
		const base = resolve(dirname(from), src);
		return [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`].find((p) =>
			byPath.has(p) || existsSync(p)
		);
	};

	for (const m of modules) {
		let ast: N;
		try {
			ast = parse(m.js, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
		} catch {
			continue;
		}
		byPath.set(m.path, { ...m, ast, fns: new Map(), imports: new Map(), prepared: new Set(), tables: new Set() });
	}
	for (const mod of byPath.values()) {
		for (const st of mod.ast.body) {
			if (st.type === 'ImportDeclaration') {
				const path = resolveImport(mod.path, st.source.value);
				for (const s of st.specifiers) {
					mod.tables.add(s.local.name);
					if (path) mod.imports.set(s.local.name, { path, name: s.imported?.name ?? 'default' });
				}
				continue;
			}
			const decl = st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration' ? st.declaration : st;
			if (decl?.type === 'FunctionDeclaration' && decl.id) {
				mod.fns.set(decl.id.name, { node: decl, mod, name: decl.id.name });
			}
			if (decl?.type === 'VariableDeclaration') {
				for (const d of decl.declarations) {
					if (d.id.type !== 'Identifier' || !d.init) continue;
					if (isFn(d.init)) mod.fns.set(d.id.name, { node: d.init, mod, name: d.id.name });
					else if (/\.prepare\(/.test(m(mod, d.init))) mod.prepared.add(d.id.name);
				}
			}
		}
	}
	function m(mod: Module, n: N) {
		return mod.js.slice(n.start, n.end);
	}

	/** A drizzle query expression: what it does and to which tables, or undefined */
	const queryOf = (mod: ParsedModule, n: N): { kind: Kind; reads: string[]; writes: string[] } | undefined => {
		// .then/.catch/.finally run the query as await does
		while (
			n?.type === 'CallExpression' && n.callee.type === 'MemberExpression'
			&& ['then', 'catch', 'finally'].includes(n.callee.property.name)
		) n = n.callee.object;
		const calls: Array<{ name: string; node: N }> = [];
		let cur = n;
		while (cur?.type === 'CallExpression' && cur.callee.type === 'MemberExpression' && !cur.callee.computed) {
			calls.unshift({ name: cur.callee.property.name, node: cur });
			cur = cur.callee.object;
		}
		if (!calls.length) return undefined;
		const names = calls.map((c) => c.name);
		const [base] = calls;
		const arg0 = base!.node.arguments[0];
		const text = (x: N) => (x ? m(mod, x) : '?');
		// a .prepare()d query held in a module constant, run with .execute(values)
		if (cur?.type === 'Identifier' && mod.prepared.has(cur.name) && names[0] === 'execute') {
			return { kind: 'select', reads: [cur.name], writes: [] };
		}
		if (!ENTRY.has(base!.name)) return undefined;
		const from = calls.find((c) => c.name === 'from')?.node.arguments[0];
		switch (base!.name) {
			case 'select':
			case 'selectDistinct':
			case 'selectDistinctOn':
				return from ? { kind: 'select', reads: [text(from)], writes: [] } : undefined;
			case 'insert':
				return names.includes('values') || names.includes('select')
					? { kind: 'insert', reads: [], writes: [text(arg0)] }
					: undefined;
			case 'update':
				return names.includes('set') ? { kind: 'update', reads: [], writes: [text(arg0)] } : undefined;
			case 'delete':
				// Map#delete and alike take a key: a table is an import, and a delete query usually has a where
				return arg0 && (names.includes('where') || (arg0.type === 'Identifier' && mod.tables.has(arg0.name)))
					? { kind: 'delete', reads: [], writes: [text(arg0)] }
					: undefined;
			case 'execute':
				return calls.length === 1 && (arg0?.type === 'TaggedTemplateExpression' || arg0?.type === 'Literal')
					? { kind: 'execute', reads: ['?'], writes: ['?'] }
					: undefined;
			case '$count':
				return arg0 ? { kind: 'count', reads: [text(arg0)], writes: [] } : undefined;
			case 'findFirst':
			case 'findMany': {
				const q = cur?.type === 'MemberExpression' && cur.object.type === 'MemberExpression'
					&& cur.object.property.name === 'query';
				return q ? { kind: 'relational', reads: [cur.property.name], writes: [] } : undefined;
			}
			case 'batch':
			case 'pipeline':
			case 'parallel':
				return arg0?.type === 'ArrayExpression' ? { kind: 'multi', reads: [], writes: [] } : undefined;
			case 'bulkInsert':
			case 'bulkUpdate':
				return { kind: 'bulk', reads: [], writes: [text(arg0)] };
			case 'transaction':
				return isFn(arg0) ? { kind: 'transaction', reads: [], writes: [] } : undefined;
		}
		return undefined;
	};

	/** the function a call reaches: a local one or an import's, by name */
	const fnOf = (mod: ParsedModule, callee: N): Fn | undefined => {
		if (callee?.type !== 'Identifier') return undefined;
		const local = mod.fns.get(callee.name);
		if (local) return local;
		const imp = mod.imports.get(callee.name);
		return imp ? byPath.get(imp.path)?.fns.get(imp.name) : undefined;
	};

	/** Whether a function's whole body returns one query (`return await q`, `return q`, `async () => q`): returning
	 *  the query itself makes its calls fit db.batch / db.pipeline / db.parallel */
	const returnsQuery = (fn: { node: N; mod: Module }): boolean => {
		const body = fn.node.body;
		const ret = body.type !== 'BlockStatement'
			? body
			: body.body.length === 1 && body.body[0].type === 'ReturnStatement'
			? body.body[0].argument
			: undefined;
		const q = ret?.type === 'AwaitExpression' ? ret.argument : ret;
		const kind = q && queryOf(fn.mod as ParsedModule, q)?.kind;
		return !!kind && !['multi', 'bulk', 'transaction'].includes(kind);
	};

	const findings: Finding[] = [];
	const summaries = new Map<N, Trips>();
	const analyzed = new Set<N>();

	/** The round trips a call of `fn` makes: its steps', in sequence */
	const summary = (fn: Fn): Trips => {
		const known = summaries.get(fn.node);
		if (known) return known;
		summaries.set(fn.node, { n: 0, perItem: 0 }); // recursion: count it once
		const t = analyzeFunction(fn.node, fn.mod, false, true);
		summaries.set(fn.node, t);
		return t;
	};

	const analyzeFunction = (fn: N, mod: ParsedModule, inTx: boolean, quiet = false): Trips => {
		const report = !quiet && !analyzed.has(fn);
		if (report) analyzed.add(fn);
		if (fn.body.type !== 'BlockStatement') {
			// `async () => query` or `async () => helper()`: awaited by the caller
			if (queryOf(mod, fn.body)) return { n: 1, perItem: 0 };
			const callee = fn.body.type === 'CallExpression' ? fnOf(mod, fn.body.callee) : undefined;
			return callee ? summary(callee) : { n: 0, perItem: 0 };
		}
		return block(fn.body.body, mod, inTx, fn.async, report ? findings : []).trips;
	};

	/** The steps of a statement list, its findings, and its round trips in sequence */
	const block = (
		stmts: N[],
		mod: ParsedModule,
		inTx: boolean,
		isAsync: boolean,
		out: Finding[],
	): { trips: Trips; steps: Step[] } => {
		const steps: Step[] = [];
		const taint = new Map<string, Set<number>>(); // variable -> the steps its value came from
		const guards = new Set<number>(); // steps an early exit tested: everything after depends on them
		let total: Trips = { n: 0, perItem: 0 };

		// try blocks and bare blocks run in line: their statements are this sequence's
		const flat: N[] = [];
		const flatten = (s: N) => {
			if (s.type === 'BlockStatement') s.body.forEach(flatten);
			else if (s.type === 'TryStatement') {
				s.block.body.forEach(flatten);
				if (s.finalizer) s.finalizer.body.forEach(flatten);
			} else flat.push(s);
		};
		stmts.forEach(flatten);

		for (const s of flat) {
			const step: Step = {
				node: s,
				line: mod.lineOf(s.loc.start.line),
				trips: { n: 0, perItem: 0 },
				kinds: new Set(),
				reads: new Set(),
				writes: new Set(),
				queries: [],
				calls: [],
				helpers: [],
				uses: new Set(),
				defs: new Set(),
				deps: new Set(),
				conditional: false,
				loop: false,
				tx: false,
			};
			const absorb = (q: { kind: Kind; reads: string[]; writes: string[] }, node: N, trips: Trips) => {
				step.kinds.add(q.kind);
				q.reads.forEach((r) => step.reads.add(r));
				q.writes.forEach((w) => step.writes.add(w));
				step.queries.push(node);
				step.trips = add(step.trips, trips);
			};

			if (LOOPS.has(s.type)) {
				const body = s.body.type === 'BlockStatement' ? s.body.body : [s.body];
				const inner = block(body, mod, inTx, isAsync, out);
				if (inner.trips.n || inner.trips.perItem) {
					step.loop = true;
					step.trips = { n: 0, perItem: inner.trips.n + inner.trips.perItem };
					for (const st of inner.steps) {
						st.kinds.forEach((k) => step.kinds.add(k));
						st.reads.forEach((r) => step.reads.add(r));
						st.writes.forEach((w) => step.writes.add(w));
						step.queries.push(...st.queries);
						step.calls.push(...st.calls);
					}
					out.push(loopFinding(mod, s, step, inner.steps));
				}
			} else if (s.type === 'IfStatement') {
				const branch = (
					b: N,
				) => (b ? block(b.type === 'BlockStatement' ? b.body : [b], mod, inTx, isAsync, out) : undefined);
				const [c, a] = [branch(s.consequent), branch(s.alternate)];
				for (const r of [c, a]) {
					if (!r) continue;
					for (const st of r.steps) {
						st.kinds.forEach((k) => step.kinds.add(k));
						st.reads.forEach((x) => step.reads.add(x));
						st.writes.forEach((x) => step.writes.add(x));
						step.queries.push(...st.queries);
					}
				}
				const tc = c?.trips ?? { n: 0, perItem: 0 };
				const ta = a?.trips ?? { n: 0, perItem: 0 };
				step.trips = tc.n + tc.perItem >= ta.n + ta.perItem ? tc : ta;
				step.conditional = true;
			} else {
				// the awaits of this statement, in source order; and a returned query, which the caller awaits
				walk(s, (n) => {
					const arg = n.type === 'AwaitExpression'
						? n.argument
						: n.type === 'ReturnStatement' && isAsync && n.argument?.type === 'CallExpression'
						? n.argument // `return q` from an async function: the caller awaits it
						: undefined;
					if (arg) {
						const q = queryOf(mod, arg);
						if (q?.kind === 'transaction') {
							const cb = (() => {
								let c = arg;
								while (c.callee.property.name !== 'transaction') c = c.callee.object;
								return c.arguments[0];
							})();
							const inner = analyzeFunction(cb, mod, true);
							step.tx = true;
							absorb(q, arg, { n: inner.n + 1, perItem: inner.perItem }); // + commit
							return false;
						}
						if (q) {
							absorb(q, arg, { n: 1, perItem: 0 });
							return false;
						}
						// Promise.all([...]): its queries run together, one round trip
						if (
							arg?.type === 'CallExpression' && arg.callee.type === 'MemberExpression'
							&& arg.callee.object.name === 'Promise' && arg.arguments[0]?.type === 'ArrayExpression'
						) {
							step.trips = add(step.trips, { n: 1, perItem: 0 });
							step.kinds.add('multi');
							return false;
						}
						const fn = arg?.type === 'CallExpression' ? fnOf(mod, arg.callee) : undefined;
						if (fn) {
							const t = summary(fn);
							if (t.n || t.perItem) {
								step.kinds.add('call');
								step.calls.push(m(mod, arg));
								step.helpers.push(fn);
								step.queries.push(arg);
								step.trips = add(step.trips, t);
							}
							return false;
						}
					}
					// a builder as a statement of its own: never awaited, so never run
					if (n.type === 'ExpressionStatement') {
						const q = queryOf(mod, n.expression);
						if (q && !['multi', 'bulk', 'transaction'].includes(q.kind) && !/\.execute\(/.test(m(mod, n.expression))) {
							out.push({
								rule: 'roundtrip.never-runs',
								at: `${mod.file}:${mod.lineOf(n.loc.start.line)}`,
								steps: [`${mod.file}:${mod.lineOf(n.loc.start.line)}  ${short(m(mod, n.expression))}`],
								trips: { now: '0', possible: '0' },
								why:
									'drizzle builders are lazy: nothing runs until the builder is awaited, returned from an async function '
									+ 'or .execute()d, so this query never reaches the database',
								do: [{ rule: 'roundtrip.never-runs', code: `await ${short(m(mod, n.expression))}` }],
							});
						}
					}
				});
			}

			// what the step reads and declares
			simple(s, {
				Identifier: (i: N) => void step.uses.add(i.name),
				VariableDeclarator: (d: N) => patternNames(d.id).forEach((x) => step.defs.add(x)),
				AssignmentExpression: (a: N) => patternNames(a.left).forEach((x) => step.defs.add(x)),
			});
			for (const d of step.defs) step.uses.delete(d);
			const from = new Set<number>();
			for (const u of step.uses) taint.get(u)?.forEach((i) => from.add(i));

			const isStep = step.trips.n > 0 || step.trips.perItem > 0;
			// `if (!row) return …`: whether the rest runs at all depends on what the test read
			if (!isStep && s.type === 'IfStatement') {
				let exits = false;
				walk(
					s,
					(n) =>
						void (['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement'].includes(n.type)
							&& (exits = true)),
				);
				if (exits) from.forEach((i) => guards.add(i));
			}
			if (isStep) {
				step.deps = new Set([...from, ...guards]);
				const me = steps.length;
				steps.push(step);
				for (const d of step.defs) taint.set(d, new Set([...from, me]));
				total = add(total, step.trips);
			} else {
				for (const d of step.defs) taint.set(d, from);
			}
		}

		if (steps.length >= 2) out.push(...sequenceFindings(mod, steps, inTx, flat));
		return { trips: total, steps };
	};

	/** The calls of a builder chain in order: db.insert(t).values(v).returning(r) gives insert, values, returning */
	const chainOf = (n: N): Array<{ name: string; node: N }> => {
		const calls: Array<{ name: string; node: N }> = [];
		let cur = n?.type === 'AwaitExpression' ? n.argument : n;
		while (cur?.type === 'CallExpression' && cur.callee.type === 'MemberExpression' && !cur.callee.computed) {
			calls.unshift({ name: cur.callee.property.name, node: cur });
			cur = cur.callee.object;
		}
		return calls;
	};

	/** How many rows a query gives back, read from its code: an insert of one object, one (none with
	 *  onConflictDoNothing); a filter on `id` or limit(1), none or one (the analyzer has no schema, so a key is a
	 *  column named id); anything else, many */
	type Rows = 'one' | 'maybe' | 'many';
	const rowsOf = (mod: ParsedModule, s: Step): Rows => {
		if (s.kinds.has('count')) return 'one';
		const calls = chainOf(s.queries[0]);
		const names = calls.map((c) => c.name);
		const arg = (name: string) => calls.find((c) => c.name === name)?.node.arguments[0];
		if (names[0] === 'insert') {
			const v = arg('values');
			const single = v?.type === 'ObjectExpression' || (v?.type === 'ArrayExpression' && v.elements.length === 1);
			return !single ? 'many' : names.includes('onConflictDoNothing') ? 'maybe' : 'one';
		}
		const limit = arg('limit');
		if (limit && m(mod, limit) === '1') return 'maybe';
		const where = arg('where');
		const byKey = where?.type === 'CallExpression' && where.callee.type === 'Identifier' && where.callee.name === 'eq'
			&& m(mod, where.arguments[0]).endsWith('.id');
		return byKey ? 'maybe' : 'many';
	};

	/**
	 * Inside one transaction run in the database (db.batch, a procedure), an update of a row that inserts reference (a
	 * counter, a balance on the parent) goes before those inserts. Each insert's foreign-key check share-locks the
	 * parent row until the commit; an update after it then works around every other session's share lock (multixacts),
	 * and calls on that row slow down. Measured, 16 sessions on one row: 3.9k calls/s insert first, 26.5k update first,
	 * 4.6 multixacts a call against none (bench/prebuild/tx-cost-lab.ts). The analyzer has no schema, so it moves any
	 * update that uses no insert's result and writes another table before the first such insert.
	 */
	const updatesFirst = (steps: Step[]): { order: Step[]; moved: Array<{ update: Step; before: Step }> } => {
		const order = [...steps];
		const moved: Array<{ update: Step; before: Step }> = [];
		for (const u of steps) {
			if (!u.kinds.has('update') || u.conditional) continue;
			const k = order.indexOf(u);
			const first = order.slice(0, k).find((i) =>
				i.kinds.has('insert') && !u.deps.has(steps.indexOf(i)) && ![...u.writes].some((t) => i.writes.has(t))
			);
			if (!first) continue;
			order.splice(k, 1);
			order.splice(order.indexOf(first), 0, u);
			moved.push({ update: u, before: first });
		}
		return { order, moved };
	};
	const movedNote = (mod: ParsedModule, moved: Array<{ update: Step; before: Step }>) =>
		moved.map(({ update, before }) =>
			`the update at ${mod.file}:${update.line} goes before the insert at ${mod.file}:${before.line}: when the insert `
			+ "references the row it updates (a counter on the parent), the insert's foreign-key check share-locks that row "
			+ "and the update would then wait on every other session's lock (measured, 16 sessions on one row: 26.5k calls/s "
			+ 'update first, 3.9k insert first)'
		).join('. ');

	/**
	 * A transaction's queries as one statement of data-modifying CTEs, written out: each query but the last becomes a
	 * $with part, and what a query read of an earlier result (`u.id`) reads that part instead:
	 *   - into an insert's values, from a part that returns exactly one row: (select id from q1), a subquery in
	 *     .values(), so plain values stay plain and anything but one row fails loudly;
	 *   - from a part that returns none or many rows, or after a check on a part: insert … select … from that part,
	 *     one row per row it returns, none when it returns none;
	 *   - anywhere else (a where): the subquery, or inArray(…, select … from the part) when it returns many.
	 * Parts that would miss rows an earlier part wrote (`conflicting`) are left out, with what to fold where.
	 */
	const cteStatement = (
		mod: ParsedModule,
		steps: Step[],
		conflicting: Map<number, number>,
		logic: N[],
		used: Set<string> = new Set(), // variables the code reads after the queries
	): Action => {
		const lineOf = (n: N) => `${mod.file}:${mod.lineOf(n.loc.start.line)}`;
		const kept = steps.map((_, i) => i).filter((i) => !conflicting.has(i));
		const final = kept[kept.length - 1]!;
		// a statement gives back its last query's rows: when the code uses an earlier part's rows and not the last's,
		// every query becomes a part, and the statement ends selecting that part
		const usedRows = (i: number) => [...steps[i]!.defs].some((d) => used.has(d));
		const readBack = usedRows(final) ? undefined : kept.find((i) => i !== final && usedRows(i));
		const cte = new Map<number, string>();
		(readBack === undefined ? kept.slice(0, -1) : kept).forEach((i, k) => cte.set(i, `q${k + 1}`));
		const owner = new Map<string, number>(); // a variable holding a step's rows → the step
		steps.forEach((s, i) => s.defs.forEach((d) => owner.set(d, i)));
		const rows = steps.map((s) => rowsOf(mod, s));

		type Ref = { node: N; parent: N; from: number; col: string };
		const refsOf = (i: number): Ref[] => {
			const out: Ref[] = [];
			walk(steps[i]!.queries[0], (n, parent) => {
				if (n.type !== 'MemberExpression' || n.computed || n.object.type !== 'Identifier') return;
				const d = owner.get(n.object.name);
				if (d === undefined || d >= i) return;
				out.push({ node: n, parent, from: d, col: n.property.name });
				return false;
			});
			return out;
		};
		// a select whose rows a check (if … throw) tests before this step: the step runs only when the check passes
		const guardsOf = (i: number): number[] =>
			steps.flatMap((e, d) => {
				if (d >= i || !e.kinds.has('select') || !cte.has(d)) return [];
				const checked = logic.some((l) => {
					if (l.start < e.node.end || l.start > steps[i]!.node.start) return false;
					let uses = false;
					walk(l, (n) => void (n.type === 'Identifier' && e.defs.has(n.name) && (uses = true)));
					return uses;
				});
				return checked ? [d] : [];
			});
		// a constant written in the code goes in as SQL (a number, a boolean, null: nothing to escape); any other value
		// is bound as a parameter
		const literal = (v: N) =>
			v.type === 'Literal' && (typeof v.value === 'number' || typeof v.value === 'boolean' || v.value === null);
		const sub = (d: number, col: string) => `sql\`(select \${${cte.get(d)}.${col}} from \${${cte.get(d)}})\``;

		const refs = steps.map((_, i) => refsOf(i));
		const cols = new Map<number, Set<string>>(); // the columns later parts read of each part
		for (const r of refs.flat()) cols.set(r.from, new Set([...(cols.get(r.from) ?? []), r.col]));

		const render = (i: number): { code: string; notes: string[] } => {
			const s = steps[i]!;
			const q = s.queries[0];
			const calls = chainOf(q);
			const edits: Array<{ start: number; end: number; text: string }> = [];
			const notes: string[] = [];
			const mine = refs[i]!.filter((r) => cte.has(r.from));
			for (const r of refs[i]!.filter((r) => !cte.has(r.from))) {
				notes.push(`${m(mod, r.node)} comes from ${lineOf(steps[r.from]!.node)}, which is left out below`);
			}
			const guards = guardsOf(i).filter((d) => !mine.some((r) => r.from === d));
			const values = calls.find((c) => c.name === 'values')?.node;
			// the part the rows come from: a check, or a part that may return no row or many
			const sources = [...new Set([...guards, ...mine.filter((r) => rows[r.from] !== 'one').map((r) => r.from)])];
			if (calls[0]?.name === 'insert' && values?.arguments[0]?.type === 'ObjectExpression' && sources.length === 1) {
				const from = sources[0]!;
				const fields = values.arguments[0].properties.map((p: N) => {
					const key = m(mod, p.key);
					const v = p.shorthand ? p.key : p.value;
					const ref = mine.find((r) => r.node === v);
					if (ref) return `${key}: ${ref.from === from ? `${cte.get(from)}.${ref.col}` : sub(ref.from, ref.col)}`;
					return `${key}: sql\`${literal(v) ? String(v.value) : `\${${m(mod, v)}}`}\``;
				});
				edits.push({
					start: values.callee.object.end,
					end: values.end,
					text: `.select((qb) => qb.select({ ${fields.join(', ')} }).from(${cte.get(from)}))`,
				});
				notes.push(
					guards.includes(from)
						? `no row from ${cte.get(from)} (the check failed): nothing is written, so throw when nothing comes back`
						: rows[from] === 'maybe'
						? `${cte.get(from)} may return no row: then nothing is written, so check what comes back`
						: `one row for each row ${cte.get(from)} returns`,
				);
			} else {
				for (const r of mine) {
					const many = rows[r.from] === 'many';
					const isEq = r.parent?.type === 'CallExpression' && r.parent.callee.type === 'Identifier'
						&& r.parent.callee.name === 'eq' && r.parent.arguments[1] === r.node;
					if (many && isEq) {
						edits.push({
							start: r.parent.start,
							end: r.parent.end,
							text: `inArray(${m(mod, r.parent.arguments[0])}, db.select({ ${r.col}: ${
								cte.get(r.from)
							}.${r.col} }).from(${cte.get(r.from)}))`,
						});
					} else {
						edits.push({ start: r.node.start, end: r.node.end, text: sub(r.from, r.col) });
						if (many) notes.push(`${cte.get(r.from)} may return many rows: the subquery fails then`);
					}
				}
				for (const d of guards) {
					notes.push(
						`only when ${cte.get(d)} has a row (the check): add exists(db.select().from(${cte.get(d)})) to the where`,
					);
				}
			}
			// a write whose rows a later part reads returns them
			const wanted = cols.get(i);
			if (
				wanted && !calls.some((c) => c.name === 'returning')
				&& (s.kinds.has('insert') || s.kinds.has('update') || s.kinds.has('delete'))
			) {
				const table = m(mod, calls[0]!.node.arguments[0]);
				edits.push({
					start: q.end,
					end: q.end,
					text: `.returning({ ${[...wanted].map((c) => `${c}: ${table}.${c}`).join(', ')} })`,
				});
			}
			// a check on this part: a filter in the statement
			for (const l of logic) {
				let uses = false;
				walk(l, (n) => void (n.type === 'Identifier' && s.defs.has(n.name) && (uses = true)));
				if (uses && l.start > s.node.end) {
					notes.push(`the check at ${lineOf(l)}, as a filter: add its condition to the where`);
				}
			}
			let code = '';
			let pos = q.start;
			for (const e of edits.sort((a, b) => a.start - b.start)) {
				code += mod.js.slice(pos, e.start) + e.text;
				pos = e.end;
			}
			code += mod.js.slice(pos, q.end);
			code = code.replaceAll(/\/\* @__PURE__ \*\/\s*/g, '').replaceAll(/\s+/g, ' ').replace(/^\w+\./, '');
			return { code, notes };
		};

		const lines: string[] = [];
		for (const i of kept) {
			const { code, notes } = render(i);
			const comment = notes.length ? `  // ${notes.join('; ')}` : '';
			lines.push(
				cte.has(i)
					? `const ${cte.get(i)} = db.$with('${cte.get(i)}').as(db.${code});${comment}`
					: `const result = await db${cte.size ? `.with(${[...cte.values()].join(', ')})` : ''}.${code};${comment}`,
			);
		}
		if (readBack !== undefined) {
			const names = [...steps[readBack]!.defs].filter((d) => used.has(d)).join(', ');
			lines.push(
				`const result = await db.with(${[...cte.values()].join(', ')}).select().from(${cte.get(readBack)});`
					+ `  // ${names}: the rows the code uses, from ${cte.get(readBack)}`,
			);
		}
		for (const [i, j] of conflicting) {
			lines.push(
				`// ${lineOf(steps[i]!.node)} ${short(m(mod, steps[i]!.node), 60)}: left out, as it would not see the rows `
					+ `${lineOf(steps[j]!.node)} writes. Fold it into that ${j === final ? 'query' : `part (${cte.get(j)})`}, `
					+ 'or compute it from what that part returns',
			);
		}
		return {
			rule: 'roundtrip.transaction-cte',
			code: lines.join('\n'),
			note: 'in place of the transaction: one statement, so one round trip, atomic, and no migration. Each part '
				+ 'sees the database from before the statement and reads earlier parts only through their returning '
				+ 'columns; every part runs, and no row may be changed by two parts. Foreign-key checks run at the end of '
				+ 'the statement, after every part, so an update of a row the inserts reference (a counter, a balance) '
				+ 'never waits behind them',
		};
	};

	/** `flat`: every statement of the block, the steps among them */
	const sequenceFindings = (mod: ParsedModule, steps: Step[], inTx: boolean, flat: N[]): Finding[] => {
		const out: Finding[] = [];
		const at = (s: Step) => `${mod.file}:${s.line}`;
		const label = (s: Step) => `${at(s)}  ${short(m(mod, s.node))}`;
		// the longest chain of steps that need each other: what overlapping can't remove
		const depth: number[] = [];
		steps.forEach((s, i) => {
			depth[i] = s.trips.n + Math.max(0, ...[...s.deps].map((d) => depth[d]!));
		});
		const now = steps.reduce((a, s) => add(a, s.trips), { n: 0, perItem: 0 });
		const possible = Math.max(...depth);
		// the statements between the queries: work outside the database (awaited), and logic (checks, branches)
		const others = flat.filter((s) => !steps.some((st) => st.node === s));
		const outside = others.filter((s) => {
			let awaits = false;
			walk(s, (n) => void (n.type === 'AwaitExpression' && (awaits = true)));
			return awaits;
		});
		const logic = [
			...others.filter((s) => ['IfStatement', 'ThrowStatement', 'SwitchStatement'].includes(s.type)),
			...steps.filter((s) => s.conditional).map((s) => s.node),
		];
		const lineOfNode = (s: N) => `${mod.file}:${mod.lineOf(s.loc.start.line)}`;

		// an interactive transaction whose queries wait on each other's results: each wait is a round trip with the
		// transaction's locks held. In the database, the whole body is one round trip.
		if (inTx && steps.length >= 3 && steps.some((s) => s.deps.size)) {
			const withCommit = fmt(add(now, { n: 1, perItem: 0 }));
			const dependent = steps.filter((s) => s.deps.size).length;
			const f: Finding = {
				rule: 'roundtrip.interactive-transaction', // its actions: one statement (transaction-cte), or a procedure
				at: at(steps[0]!),
				steps: flat.map((s) => `${lineOfNode(s)}  ${short(m(mod, s))}`),
				trips: { now: withCommit, possible: '1' },
				why: `an interactive transaction of ${steps.length} queries, ${dependent} of them waiting on earlier results`
					+ (logic.length ? ', with checks in JS between them' : '')
					+ `: ${withCommit} round trips with the commit, its locks held across all of them`,
			};
			// the procedure is written by the user (or an LLM) in drizzle's procedure DSL, in the schema: drizzle-kit compiles
			// it to PL/pgSQL and migrates it with the tables. The advice names the API and what to port, and writes no SQL.
			// the statements in the order to port them: updates of rows that inserts reference first
			const { moved } = updatesFirst(steps);
			const portOrder = [...flat];
			for (const { update, before } of moved) {
				portOrder.splice(portOrder.indexOf(update.node), 1);
				portOrder.splice(portOrder.indexOf(before.node), 0, update.node);
			}
			const procedure: Action[] = [
				{
					rule: 'roundtrip.transaction-procedure',
					code: `// in the schema, next to the tables (import { procedure, PgError } from 'drizzle-orm/pg-core')\n`
						+ `export const <name> = procedure('<name>', { <arg>: 'int' | 'bigint' | 'numeric' | 'text' | 'boolean' }, ({ args, sql }) => {\n`
						+ portOrder.map((s) =>
							`\t// port ${lineOfNode(s)}  ${short(m(mod, s), 90)}`
							+ (moved.some((x) => x.update.node === s) ? '  (moved first: see the note)' : '')
						).join('\n')
						+ '\n});',
					note: 'the body is never run in JS: drizzle-kit generate / push compiles it to PL/pgSQL and puts it in a '
						+ 'migration, from the schema like the tables. Each query becomes a sql`…` statement (columns and tables '
						+ 'interpolate; a row it reads: .one(), or .maybeOne() and .found for a check), a throw becomes throw new '
						+ 'PgError(code, message), and the result a flat record. Values the JS computes outside those types '
						+ '(dates, uuids) come from SQL instead: now(), gen_random_uuid(). Where a check reads a row a later write '
						+ 'depends on, read it with for update'
						+ (moved.length ? `. Order: ${movedNote(mod, moved)}` : ''),
				},
				{
					rule: 'roundtrip.transaction-procedure',
					code: 'const result = await db.call(<name>, { … });',
					note: 'in place of the transaction: one round trip. The call runs as one statement, so it is atomic',
				},
			];
			const logicQuestion: Question = {
				id: `${at(steps[0]!)}.procedure`,
				ask: `Can this logic run in the database? ${
					logic.map((s) => `${lineOfNode(s)}: ${short(m(mod, s), 70)}`).join('; ')
				}`,
				answers: [
					{ answer: 'yes', because: 'a procedure runs the whole transaction in one round trip', do: procedure },
					{
						answer: 'no (it needs JS: a library, another service, app state)',
						because: 'then the transaction stays: the checks need the results back in JS'
							+ (steps.some((s, i) => s.kinds.has('update') && i < steps.length - 1)
								? '. Keep its updates as late as it allows, right before the commit: from an update to the commit its '
									+ 'rows stay locked, a round trip per query in between, and every other call writing them waits that long '
									+ '(measured, 16 sessions on one row at a 2 ms round trip: 406 calls/s with the lock held for one round trip)'
								: ''),
						do: [],
					},
				],
			};

			// One statement: a statement is atomic on its own, and data-modifying CTEs pass values from part to part through
			// returning. It takes plain queries only, each run once, none of them inside a branch.
			const CTE_KINDS = new Set<Kind>(['select', 'insert', 'update', 'delete', 'count']);
			const oneStatement = steps.every((s) =>
				!s.conditional && !s.loop && !s.tx && s.trips.n === 1 && s.queries.length === 1
				&& [...s.kinds].every((k) => CTE_KINDS.has(k))
			);
			if (outside.length) {
				f.why += `. It also awaits work outside the database (${outside.map(lineOfNode).join(', ')}), `
					+ 'which neither one statement nor a procedure can do, and which holds the locks for as long as it takes';
				f.do = [{
					rule: 'roundtrip.transaction-procedure',
					code: 'take that work out of the transaction: read what it needs first, call it, then open the transaction '
						+ 'for the writes (or after the commit, if it may run on committed data)',
					note: "what is left is a transaction of queries alone: one db.batch if they don't wait on each other, else "
						+ 'one statement or one procedure',
				}];
			} else if (oneStatement) {
				// what one statement can't do as the transaction does: every part sees the database from before the statement,
				// so a part reading or writing a table an earlier part wrote misses those rows; and a check can only filter
				const conflicts: string[] = [];
				const conflicting = new Map<number, number>(); // step → the earlier step whose writes it would miss
				steps.forEach((s, i) => {
					for (const [j, e] of steps.slice(0, i).entries()) {
						const tables = [...e.writes].filter((t) => s.reads.has(t) || s.writes.has(t));
						if (!tables.length) continue;
						conflicting.set(i, j);
						conflicts.push(
							`${at(s)} ${s.writes.has(tables[0]!) ? 'writes' : 'reads'} ${tables.join(', ')}, which ${at(steps[j]!)} `
								+ 'writes: in one statement it would not see those rows. Fold it into that write (set the values '
								+ 'there), or use what that part returns',
						);
						break;
					}
				});
				// a statement gives back the last query's rows alone: what the code uses from an earlier part (returns it, passes
				// it on) must be selected by the last query
				const used = new Set<string>();
				for (const o of others) {
					if (logic.includes(o)) continue; // a check becomes a filter: its values stay in the statement
					simple(o, { Identifier: (i: N) => void used.add(i.name) });
				}
				const lost = steps.slice(0, -1).flatMap((s, i) => {
					const names = [...s.defs].filter((d) => used.has(d));
					return names.length
						? [
							`${at(s)} gives ${names.join(', ')}, which the code uses after the queries: only the last query's rows `
							+ `come back from one statement, so have it select ${names.length > 1 ? 'them' : 'it'} from q${i + 1}`,
						]
						: [];
				});
				const checks = logic.map((l) =>
					`${lineOfNode(l)} ${
						short(m(mod, l), 60).replace(/;$/, '')
					}: make it a filter on the query it checks (… where <the condition>), `
					+ 'and throw in the app when no row comes back: nothing was written then'
				);
				const statement = cteStatement(mod, steps, conflicting, logic, used);
				const issues = [...checks, ...conflicts, ...lost];
				if (!issues.length) {
					f.do = [statement];
				} else {
					f.question = {
						id: `${at(steps[0]!)}.one-statement`,
						ask: `Can these change, so the transaction fits one statement? ${
							issues.map((x, i) => `(${i + 1}) ${x}`).join(' ')
						}`,
						answers: [
							{
								answer: 'yes',
								because: 'one statement with CTEs: one round trip, atomic, nothing to migrate',
								do: [statement],
							},
							logic.length
								? { answer: 'no', do: [], then: [logicQuestion] }
								: {
									answer: 'no',
									because: 'a procedure runs its statements in turn, each seeing the ones before: one round trip',
									do: procedure,
								},
						],
					};
				}
			} else if (logic.length) {
				f.question = logicQuestion;
			} else {
				f.do = procedure;
			}
			out.push(f);
			return out; // the pairwise findings below are parts of this one
		}

		// a write, then a read of the table it wrote: `returning` gives the written rows back in the same statement
		const [w, r] = steps;
		if (
			steps.length === 2 && w!.trips.n === 1 && r!.trips.n === 1 && !w!.conditional && !r!.conditional
			&& (w!.kinds.has('update') || w!.kinds.has('insert')) && r!.kinds.has('select') && r!.kinds.size === 1
			&& [...w!.writes].some((t) => r!.reads.has(t)) && !/returning/.test(m(mod, w!.node))
		) {
			out.push({
				rule: 'roundtrip.write-then-read',
				at: at(w!),
				steps: steps.map(label),
				trips: { now: '2', possible: '1' },
				why: `the read is of the table the write just changed: when it reads the rows written, ${'`'}returning${'`'} `
					+ 'gives them back in the same statement, and nothing can change them in between',
				do: [{
					rule: 'roundtrip.write-then-read',
					code: `${m(mod, w!.queries[0]).replaceAll(/\s+/g, ' ')}.returning()`,
					note: 'when the read filters the same rows as the write; else, the pipeline below',
				}],
			});
		}

		// steps waiting for others they don't need
		if (now.n > possible && steps.every((s) => !s.loop)) {
			const independent = steps.filter((s) => !s.deps.size);
			// db.batch/pipeline/parallel take queries, not promises: a helper qualifies when it returns one query, once it
			// returns the query itself instead of awaiting it
			const helpers = [...new Set(independent.flatMap((s) => s.helpers))];
			const blocking = helpers.filter((h) => !returnsQuery(h));
			const builders = !blocking.length && steps.every((s) => !s.kinds.has('multi') && !s.conditional && !s.tx);
			// a write before a read or write of the same table: they must stay in order
			const ordered = steps.some((s, i) =>
				[...s.writes].some((t) => steps.slice(i + 1).some((o) => o.reads.has(t) || o.writes.has(t)))
			);
			// the queries as written, on one line each: code to paste, not to read
			const list = independent.map((s) =>
				s.queries.map((q) => m(mod, q.type === 'AwaitExpression' ? q.argument : q).replaceAll(/\s+/g, ' ')).join(', ')
			).join(',\n\t');
			const n = independent.length;
			const names = (prefix: string) => `[${independent.map((_, i) => `${prefix}${i + 1}`).join(', ')}]`;
			// the helpers, rewritten to return their query: whichever method is picked
			const prep: Action[] = helpers.map((h) => ({
				rule: 'roundtrip.helper-returns-query',
				code: m(h.mod, h.node).replace(/^async\s+/, '').replaceAll(/return\s+await\s+/g, 'return ').replaceAll(
					/\n\s*/g,
					' ',
				),
				note: `${h.mod.file}:${h.mod.lineOf(h.node.loc.start.line)}: return the query, not its result, so the call `
					+ 'can go into db.batch / db.pipeline / db.parallel (callers that await it get the same rows)',
			}));
			// db.pipeline is right wherever the code runs: one connection, one round trip. db.parallel pays only with
			// connections already open and to spare, and queries heavy enough for the server to gain by running them at once
			const pipelineNote = 'settled results: check each status. '
				+ (ordered
					? 'Keep db.pipeline here: it runs them in this order, which db.parallel would not.'
					: `On a long-running server with a pool of open connections to spare, db.parallel can be faster when the queries `
						+ `are heavy (scans, aggregates: a millisecond or more each), as the server runs them at once (measured, 3 `
						+ `queries of 6.6 ms: 11.6 ms against 21.7). It trades database load for that: one request keeps ${n} backends `
						+ `busy instead of one, on the cores every other request needs, so under load the gain shrinks (66 against 77 ms `
						+ `at 16 requests at once) while the pressure stays. For lookups it gains nothing: the same time with ${n} `
						+ `connections instead of one. In a serverless function, or with a small pool, it can only wait for connections.`)
				+ ' Behind a transaction pooler (PgBouncer, Supavisor, a Neon -pooler host) db.pipeline sends one query per round '
				+ 'trip, as each is its own transaction there; db.batch still sends them in one.';
			const f: Finding = {
				rule: inTx ? 'roundtrip.sequential-in-transaction' : 'roundtrip.sequential',
				at: at(steps[0]!),
				steps: steps.map(label),
				trips: { now: fmt(now), possible: String(possible) },
				why: `${independent.length} of these don't use each other's results but wait for each other: `
					+ `${fmt(now)} round trips where ${possible} would do`
					+ (inTx ? ', with the transaction (and its locks) held across all of them' : ''),
			};
			if (inTx) {
				if (builders && independent.length === steps.length && !outside.length) {
					// nothing but independent queries: db.batch is this transaction, pipelined
					f.rule = 'roundtrip.transaction-as-batch';
					f.trips.now = fmt(add(now, { n: 1, perItem: 0 })); // with the commit, which the batch's one round trip includes
					// the batch is one transaction in the database: updates of rows that inserts reference go first
					const { order, moved } = updatesFirst(steps);
					const batchList = order.map((s) =>
						s.queries.map((q) => m(mod, q.type === 'AwaitExpression' ? q.argument : q).replaceAll(/\s+/g, ' ')).join(
							', ',
						)
					).join(',\n\t');
					f.do = [...prep, {
						rule: 'roundtrip.transaction-as-batch',
						code: `const ${
							moved.length ? `[${order.map((s) => `r${steps.indexOf(s) + 1}`).join(', ')}]` : names('r')
						} = await db.batch([\n\t${
							batchList.replaceAll(
								/\b\w+\.(?=(select|selectDistinct|insert|update|delete|\$count|execute|query)\b)/g,
								'db.',
							)
						},\n]);`,
						note:
							`in place of the transaction: db.batch runs them in one transaction, pipelined: one round trip, where `
							+ `these ${steps.length} statements and the commit take ${
								steps.length + 1
							}. It pipelines behind a transaction pooler too`
							+ (moved.length
								? `. Order: ${movedNote(mod, moved)}; they don't use each other's results, so the order is free`
								: ''),
					}];
				} else {
					f.do = [{
						rule: 'roundtrip.sequential-in-transaction',
						code: outside.length
							? `move the work outside the database (${outside.map(lineOfNode).join(', ')}) before the transaction, `
								+ 'then the queries can go into one db.batch in its place'
							: `inline the queries of ${
								blocking.map((h) => h.name).join(', ') || 'the helpers'
							}, so they can go into one `
								+ 'db.batch in place of the transaction',
					}];
				}
			} else if (builders) {
				if (prep.length) f.do = prep; // whatever the answer below
				f.question = {
					id: `${at(steps[0]!)}.atomic`,
					ask: 'Must these succeed or fail together?',
					answers: [
						{
							answer: 'yes',
							because:
								'db.batch runs them in one transaction on one connection, pipelined: one round trip, all or none',
							do: [{ rule: 'roundtrip.sequential', code: `const ${names('r')} = await db.batch([\n\t${list},\n]);` }],
						},
						{
							answer: 'no',
							because:
								'db.pipeline sends them on one connection, in this order, each committing on its own: one round trip',
							do: [{
								rule: 'roundtrip.sequential',
								code: `const ${names('s')} = await db.pipeline([\n\t${list},\n]);`,
								note: pipelineNote,
							}],
						},
					],
				};
			} else {
				f.why += `. ${
					blocking.map((h) => h.name).join(', ')
				} make${blocking.length > 1 ? '' : 's'} more than one query, so `
					+ "the calls can't go into db.batch / db.pipeline / db.parallel as they are";
				f.do = [{
					rule: 'roundtrip.sequential',
					code: `inline the queries of ${
						blocking.map((h) => h.name).join(', ')
					} here, or give each a variant that returns its `
						+ 'queries, then pass them to db.batch / db.pipeline / db.parallel',
				}];
			}
			out.push(f);
		}

		// a step that needs an earlier one's result
		for (const s of steps) {
			for (const i of s.deps) {
				const r = steps[i]!;
				const same = [...r.reads].filter((t) => s.writes.has(t));
				if (r.kinds.has('select') && same.length && (s.conditional || s.kinds.has('update') || s.kinds.has('insert'))) {
					out.push({
						rule: 'roundtrip.check-then-act',
						at: at(r),
						steps: [label(r), label(s)],
						trips: { now: String(r.trips.n + s.trips.n), possible: '1' },
						why: `the result of a read of ${same.join(', ')} decides a write to it: `
							+ (inTx && /\.for\(/.test(m(mod, r.node))
								? 'the select locks the row, and holds the lock across both round trips'
								: inTx
								? "the transaction doesn't make this safe: a plain select takes no lock, so at read committed another "
									+ "writer can change or delete the row between them (unless the select has .for('update'))"
								: 'another writer can change or delete the row between them (a race)'),
						do: [
							{
								rule: 'roundtrip.check-then-act',
								code: "update … where <the condition> returning …   (no row returned: it didn't match)",
								note: 'update-if-exists: one statement, atomic',
							},
							{
								rule: 'roundtrip.check-then-act',
								code: 'insert … on conflict (<key>) do update set …   (drizzle: .onConflictDoUpdate({ target, set }))',
								note: 'update or insert: one statement, atomic',
							},
						],
					});
				} else if (
					(r.kinds.has('insert') || r.kinds.has('update')) && s.trips.n === 1 && !s.conditional && !s.kinds.has('call')
					&& /returning/.test(m(mod, r.node))
				) {
					// a CTE's parts all run on the snapshot from before the statement: the second can't see the rows the first
					// wrote, only what it returned. When it reads or writes that table, one statement would miss them.
					const touched = [...s.reads, ...s.writes].filter((t) => r.writes.has(t));
					const callProcedure: Action = {
						rule: 'roundtrip.dependent',
						code:
							"// in the schema: export const <name> = procedure('<name>', { … }, ({ args, sql }) => { <both statements> });\n"
							+ 'const result = await db.call(<name>, { … });',
						note:
							'drizzle-kit compiles the procedure to PL/pgSQL and migrates it with the schema; one round trip, atomic',
					};
					out.push({
						rule: 'roundtrip.dependent',
						at: at(r),
						steps: [label(r), label(s)],
						trips: { now: String(r.trips.n + s.trips.n), possible: '1' },
						why: 'the second statement only needs what the first one returned',
						...touched.length && {
							why: `the second statement needs what the first returned, and ${
								touched.length > 1
									? 'reads or writes tables'
									: `${s.writes.has(touched[0]!) ? 'writes' : 'reads'} ${touched[0]}`
							} `
								+ 'the first wrote: one statement of CTEs would not see those rows (its parts share the snapshot from before it), '
								+ 'so only a procedure joins them',
							do: [callProcedure],
						},
					} as Finding);
					if (touched.length) continue;
					out[out.length - 1]!.question = {
						id: `${at(r)}.dependent`,
						ask: 'Does anything run between them besides passing the returned values on (a check, another service)?',
						answers: [
							{
								answer: 'no',
								because: 'a data-modifying CTE runs both in one statement, atomically: one round trip',
								do: [{
									...cteStatement(mod, [r, s], new Map(), []),
									rule: 'roundtrip.dependent',
									note: 'SQL: with q1 as (insert … returning id) <second statement> … (select id from q1). One row '
										+ 'from q1: a subquery in .values(), which fails loudly on any other count; none or many: '
										+ 'insert … select … from q1, a row per row',
								}],
							},
							{
								answer: 'yes',
								because: 'logic between the statements needs the result in JS, unless it moves into a procedure',
								do: [callProcedure],
							},
						],
					};
				}
			}
		}
		return out;
	};

	const loopFinding = (mod: ParsedModule, loop: N, step: Step, inner: Step[]): Finding => {
		const at = `${mod.file}:${mod.lineOf(loop.loc.start.line)}`;
		const kinds = step.kinds;
		const only = (k: Kind) => kinds.size === 1 && kinds.has(k);
		const steps = inner.map((s) => `${mod.file}:${s.line}  ${short(m(mod, s.node))}`);
		const base = {
			at,
			steps,
			trips: { now: `${fmt(step.trips)}`, possible: inner.length > 1 ? String(inner.length) : '1' },
		};
		if (only('insert')) {
			return {
				...base,
				rule: 'roundtrip.loop-insert',
				why: 'an insert per item: one round trip and one statement each',
				question: {
					id: `${at}.rows`,
					ask: 'How many items does a call usually have?',
					answers: [
						{
							answer: 'up to a few thousand',
							do: [{
								rule: 'roundtrip.loop-insert',
								code: 'await db.insert(<table>).values(items.map((item) => ({ … })));',
								note: 'one statement',
							}],
						},
						{
							answer: 'more',
							do: [{
								rule: 'roundtrip.loop-insert',
								code: 'await db.bulkInsert(<table>, items.map((item) => ({ … })));',
								note: 'the bulk path, for large sets',
							}],
						},
					],
				},
			};
		}
		if (only('update')) {
			return {
				...base,
				rule: 'roundtrip.loop-update',
				why: 'an update per item',
				do: [{
					rule: 'roundtrip.loop-update',
					code: 'await db.bulkUpdate(<table>, rows, { by: <table>.<key> });',
					note: 'one call for all rows',
				}],
			};
		}
		if (only('delete')) {
			return {
				...base,
				rule: 'roundtrip.loop-delete',
				why: 'a delete per item',
				do: [{
					rule: 'roundtrip.loop-delete',
					code: 'await db.delete(<table>).where(sql`${<table>.<key>} = any(${sql.param(keys)})`);',
				}],
			};
		}
		if ([...kinds].every((k) => k === 'select' || k === 'relational' || k === 'count')) {
			return {
				...base,
				rule: 'roundtrip.n-plus-one',
				why: `a query per item (N+1)${inner.length > 1 ? `, ${inner.length} of them in a row` : ''}`,
				do: [
					{
						rule: 'roundtrip.n-plus-one',
						code:
							'const rows = await db.select().from(<table>).where(sql`${<table>.<key>} = any(${sql.param(keys)})`);',
						note: inner.length > 1
							? 'one such query per level: the first for every item, the next keyed by what the first returned '
								+ `(here ${inner.length} queries in all, whatever the item count), then match the rows in JS. `
								+ 'A join would not do: it returns a flat row per pair, not each item with its own list'
							: 'all items in one query, then match the rows to the items in JS',
					},
				],
			};
		}
		return {
			...base,
			rule: 'roundtrip.loop',
			why: 'queries per item, one round trip each',
			do: [{
				rule: 'roundtrip.loop',
				code: 'await db.pipeline(items.map((item) => <the query>));',
				note: 'one round trip; each commits on its own',
			}],
		};
	};

	for (const mod of byPath.values()) {
		const fns = new Set<N>();
		simple(mod.ast, { Function: (f: N) => void fns.add(f) });
		for (const f of fns) {
			// a transaction callback is analyzed from its transaction() call, as one
			if (isTxCallback(mod.ast, f)) continue;
			analyzeFunction(f, mod, false);
		}
	}
	return findings.sort((a, b) => a.at.localeCompare(b.at, undefined, { numeric: true }));
}

function isTxCallback(ast: N, f: N): boolean {
	let found = false;
	simple(ast, {
		CallExpression: (c: N) => {
			if (c.arguments[0] === f && c.callee.type === 'MemberExpression' && c.callee.property.name === 'transaction') {
				found = true;
			}
		},
	});
	return found;
}

function short(s: string, max = 90): string {
	const one = s.replaceAll(/\s+/g, ' ');
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

export function toText(fs: Finding[]): string {
	const out: string[] = [];
	for (const f of fs) {
		out.push(`${f.at}  [${f.rule}]  ${f.trips.now} round trip(s), ${f.trips.possible} needed`);
		out.push(`  ${f.why}`);
		for (const s of f.steps) out.push(`    ${s}`);
		for (const a of f.do ?? []) out.push(...action(a, '  '));
		if (f.question) out.push(...question(f.question, '  '));
		out.push('');
	}
	return out.join('\n');
}

function question(q: Question, pad: string): string[] {
	const out = [`${pad}? ${q.ask}`];
	q.answers.forEach((ans, i) => {
		const last = i === q.answers.length - 1;
		const inner = `${pad}  ${last ? ' ' : '│'}  `;
		out.push(`${pad}  ${last ? '└' : '├'}─ ${ans.answer}${ans.because ? ` — ${ans.because}` : ''}`);
		for (const a of ans.do) out.push(...action(a, inner));
		for (const t of ans.then ?? []) out.push(...question(t, inner));
	});
	return out;
}

function action(a: Action, pad: string): string[] {
	const lines = a.code.split('\n').map((l, i) => `${pad}${i ? '  ' : '+ '}${l}`);
	if (a.note) lines.push(`${pad}  (${a.note})`);
	return lines;
}
