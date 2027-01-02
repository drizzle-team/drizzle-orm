// The code scan's report as text that fits a reader: a person, or an LLM's context. A finding is a line or three:
// where, its kind, the round trips now and possible, and what is its own. What repeats across findings is said once,
// at the end: what each kind means and how to fix it, the questions several findings ask, the helpers that block
// several of them. `--explain <file:line>` gives one finding whole, with its code.
import type { CodeReport, UpgradeFinding } from './index';
import { type Action, type Finding, type Question, toText as fullText } from './roundtrips';

/** items a loop runs over, to put "per item" on one scale when ranking */
export const ITEMS = 10;
/** round-trip findings shown by default: the ones that save the most */
export const DEFAULT_LIMIT = 50;

/** What each kind of round-trip finding means and how to fix it: said once, under the findings */
export const KINDS: Record<string, { what: string; fix: string }> = {
	'roundtrip.driver': {
		what: "the db isn't made with drizzle's own Postgres driver, which the advice is written for",
		fix: 'switch to drizzle-orm/postgres: its db has db.pipeline, db.batch and db.bulkInsert',
	},
	'roundtrip.never-runs': {
		what: 'a query is built and never awaited: drizzle builders are lazy, so it never reaches the database',
		fix: 'await it, return it, or .execute() it',
	},
	'roundtrip.sequential': {
		what: "queries that don't use each other's results are awaited one after another: each waits a round trip for "
			+ 'the one before it',
		fix: 'send them together: await db.pipeline([q1, q2]) is one round trip on one connection, in order; '
			+ 'db.batch([...]) when they must all commit or none. A helper that awaits its own query cannot go in the '
			+ 'list: it returns the query instead (see Helpers)',
	},
	'roundtrip.sequential-in-transaction': {
		what: 'the same inside a transaction, which holds its locks across every round trip',
		fix: 'the independent queries go into one db.batch in place of the transaction: atomic too, one round trip',
	},
	'roundtrip.transaction-as-batch': {
		what: "a transaction whose statements don't use each other's results: the begin, each statement and the commit "
			+ 'are a round trip each',
		fix: 'db.batch([...]) runs them in one transaction, pipelined: one round trip',
	},
	'roundtrip.interactive-transaction': {
		what: "a transaction with JS checks between queries that wait on each other's results: every statement, the "
			+ 'begin and the commit are a round trip, the locks held across them',
		fix: 'move the logic into the database: one statement (a CTE) where the checks fit a where, or a procedure '
			+ 'called with db.call; either is one round trip',
	},
	'roundtrip.transaction-cte': {
		what: 'a transaction that fits one statement',
		fix: 'chain its parts in a CTE (db.$with): one round trip, atomic, no migration',
	},
	'roundtrip.transaction-procedure': {
		what: 'a transaction whose logic can run in the database',
		fix: 'procedure() in the schema, which drizzle-kit generate / push compiles to PL/pgSQL, called with db.call: '
			+ 'one round trip',
	},
	'roundtrip.dependent': {
		what: 'a statement only needs what the one before it returned',
		fix: 'one statement: the first as a CTE (db.$with(…).as(insert … returning)) that the second reads',
	},
	'roundtrip.check-then-act': {
		what: 'a read decides a write to the same rows: another writer can change them in between (a race)',
		fix: "put the check in the write's where (… and <what was checked> returning …: no row back means it changed) "
			+ 'or an on conflict clause; one round trip needs the computation in SQL, or a procedure (db.call)',
	},
	'roundtrip.write-then-read': {
		what: 'a read of the rows the write before it just changed',
		fix: '.returning() on the write gives them back in the same statement',
	},
	'roundtrip.loop': {
		what: 'queries inside a loop: a round trip per item',
		fix: 'await db.pipeline(items.map((item) => …)) is one round trip; one query over all the items '
			+ '(= any(keys), a join) is better where it fits',
	},
	'roundtrip.loop-insert': {
		what: 'an insert per item',
		fix: 'one db.insert(t).values(rows) for all of them; db.bulkInsert for many rows',
	},
	'roundtrip.loop-update': {
		what: 'an update per item',
		fix: 'db.bulkUpdate(t, rows, { by: t.key }): one call',
	},
	'roundtrip.loop-delete': {
		what: 'a delete per item',
		fix: 'one delete … where key = any(keys)',
	},
	'roundtrip.loop-chunked-insert': {
		what: 'an insert per chunk, each waiting for the one before it',
		fix: 'db.bulkInsert makes the chunks itself and pipelines them: one round trip',
	},
	'roundtrip.loop-invariant': {
		what: 'a read with the same inputs on every item',
		fix: 'read it once, before the loop',
	},
	'roundtrip.loop-sequential': {
		what: 'each item waits for the one before it: the loop carries state the next item reads (a greedy claim, a '
			+ 'running total)',
		fix: 'the order can stay in JS: read what all the items need up front in a few queries, decide in JS, write once',
	},
	'roundtrip.n-plus-one': {
		what: 'a query per item, each with a limit of its own',
		fix: 'one query, a lateral join over the keys (= any(keys) would put one limit on all of them)',
	},
};

/** round trips at `items` items a loop: "4 + 1 per item" is 14 at 10; "—" is 0 */
export function tripsAt(s: string, items = ITEMS): number {
	let m = /^(\d+) \+ (\d+) per (?:item|chunk)$/.exec(s);
	if (m) return Number(m[1]) + Number(m[2]) * items;
	m = /^(\d+) per (?:item|chunk)$/.exec(s);
	if (m) return Number(m[1]) * items;
	m = /^(\d+)$/.exec(s);
	return m ? Number(m[1]) : 0;
}

export const saving = (f: Finding): number => tripsAt(f.trips.now) - tripsAt(f.trips.possible);

/**
 * first: the wrong driver (all the advice waits on it) and queries that never run (bugs), then the ones left by a
 * drizzle-ignore whose code changed since (someone decided on them once: they are asked again); then by what they save
 */
const FIRST = ['roundtrip.driver', 'roundtrip.never-runs'];
export function ranked(fs: Finding[]): Finding[] {
	const first = (f: Finding) => {
		const i = FIRST.indexOf(f.rule);
		return i >= 0 ? i : f.ignoredAs ? FIRST.length : FIRST.length + 1;
	};
	return [...fs].sort((a, b) =>
		first(a) - first(b) || saving(b) - saving(a) || tripsAt(b.trips.now) - tripsAt(a.trips.now)
		|| a.at.localeCompare(b.at, 'en')
	);
}

/** `--limit`: a count, or all */
export function parseLimit(v: string | undefined): number {
	if (v === undefined) return DEFAULT_LIMIT;
	if (v === 'all') return Infinity;
	const n = Number(v);
	if (!Number.isInteger(n) || n < 1) throw new Error(`--limit takes a positive whole number or all, not ${v}`);
	return n;
}

function actionsOf(f: Finding): Action[] {
	const out = [...(f.do ?? [])];
	const walk = (q: Question) => {
		for (const a of q.answers) {
			out.push(...a.do);
			for (const t of a.then ?? []) walk(t);
		}
	};
	if (f.question) walk(f.question);
	return out;
}

const kind = (rule: string) => rule.replace(/^roundtrip\./, '');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** a question's label: its id past the finding's place (…/users.ts:86.failure → failure) */
const label = (q: Question) => q.id.slice(q.id.lastIndexOf('.') + 1);

type Helper = { id: string; at: string; name: string; findings: Finding[] };

/** the helpers that await their own query, by what returning the query instead would unblock */
export function helpersOf(fs: Finding[]): Helper[] {
	const by = new Map<string, { at: string; name: string; findings: Set<Finding> }>();
	for (const f of fs) {
		for (const a of actionsOf(f)) {
			if (a.rule !== 'roundtrip.helper-returns-query' || !a.at) continue;
			const h = by.get(a.at) ?? { at: a.at, name: a.name ?? '', findings: new Set() };
			h.findings.add(f);
			by.set(a.at, h);
		}
	}
	const total = (h: { findings: Set<Finding> }) => [...h.findings].reduce((s, f) => s + saving(f), 0);
	return [...by.values()]
		.sort((a, b) => b.findings.size - a.findings.size || total(b) - total(a) || a.at.localeCompare(b.at, 'en'))
		.map((h, i) => ({ id: `H${i + 1}`, at: h.at, name: h.name, findings: [...h.findings] }));
}

/** where a step is: "file:line  the code" → file:line */
const placeOf = (step: string) => step.split(/\s/, 1)[0]!;

function stepsLine(f: Finding): string {
	const file = f.at.slice(0, f.at.lastIndexOf(':'));
	const places = f.steps.map(placeOf).map((p) => (p.startsWith(`${file}:`) ? p.slice(file.length + 1) : p));
	const shown = places.slice(0, 8);
	return `${shown.join(' ')}${places.length > shown.length ? ` +${places.length - shown.length}` : ''}`;
}

/** the part of `why` that is the finding's own: up to its first colon */
function brief(why: string): string {
	const i = why.indexOf(': ');
	return clip(i > 20 ? why.slice(0, i) : why, 120);
}

function roundtripsText(
	all: Finding[],
	limit: number,
	{ ignored = [], ignoreProblems: problems = [] }: Pick<CodeReport, 'ignored' | 'ignoreProblems'> = {},
): string[] {
	const fs = ranked(all);
	const shown = fs.slice(0, limit);
	const helpers = helpersOf(all);
	const helperIds = new Map(helpers.map((h) => [h.at, h.id]));
	// a question asked in the same words by several findings is written out once, under the findings
	const asked = new Map<string, number>();
	for (const f of all) if (f.question) asked.set(f.question.ask, (asked.get(f.question.ask) ?? 0) + 1);
	// a label per shared question: two that differ get failure, failure-2
	const labels = new Map<string, string>();
	for (const f of ranked(all)) {
		const q = f.question;
		if (!q || (asked.get(q.ask) ?? 0) < 2 || labels.has(q.ask)) continue;
		const base = label(q);
		const taken = new Set(labels.values());
		let name = base;
		for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
		labels.set(q.ask, name);
	}

	const now = all.reduce((s, f) => s + tripsAt(f.trips.now), 0);
	const possible = all.reduce((s, f) => s + tripsAt(f.trips.possible), 0);
	const out: string[] = [
		`Round trips: ${all.length} finding(s), ${now} round trips where ${possible} would do, at ${ITEMS} items a loop `
		+ '(findings can share queries)',
	];
	if (shown.length < fs.length) {
		out.push(`  The ${shown.length} that save the most; --limit=all lists all ${fs.length}`);
	}
	if (ignored.length) out.push(`  ${ignored.length} more left by a drizzle-ignore comment, not counted here`);
	out.push(
		`  Each line: where, kind#hash, round trips now → possible. --explain <file:line> gives one whole, with its code.`,
		`  To leave one, put above its line: // drizzle-ignore <kind#hash> -- <why it stays>`,
		'',
	);

	for (const f of shown) {
		out.push(`  ${f.at}  ${kind(f.rule)}${f.hash ? `#${f.hash}` : ''}  ${f.trips.now} → ${f.trips.possible}`);
		if (f.ignoredAs) out.push(`    left as #${f.ignoredAs}, and the code changed since: look again`);
		const extra: string[] = [];
		if (f.steps.length > 1) extra.push(`steps ${stepsLine(f)}`);
		const hs = [...new Set(actionsOf(f).map((a) => a.at && helperIds.get(a.at)).filter(Boolean))];
		if (hs.length) extra.push(`helpers ${hs.join(' ')}`);
		if (f.question) {
			extra.push(
				labels.has(f.question.ask) ? `? ${labels.get(f.question.ask)}` : `? ${clip(f.question.ask, 110)}`,
			);
		}
		out.push(`    ${brief(f.why)}`);
		if (extra.length) out.push(`    ${extra.join(' · ')}`);
	}
	if (shown.length < fs.length) out.push(`  … ${fs.length - shown.length} more: --limit=all`);
	out.push('');

	if (problems.length) {
		const what = {
			changed: (h?: string) => `the code changed since: look again, and if it stays, make it #${h}`,
			unused: () => 'no such finding on the next line: take it out',
			'no-hash': (h?: string) => `names no hash, so a change can't bring the finding back${h ? `: add #${h}` : ''}`,
			'no-reason': () => 'says no reason: add -- <why it stays>',
		};
		out.push('  drizzle-ignore comments to fix:');
		for (const p of problems) out.push(`    ${p.at}  ${clip(p.text, 80)}`, `      ${what[p.problem](p.hash)}`);
		out.push('');
	}

	// the helpers the lines above name, and any that blocks more than one finding
	const shownSet = new Set(shown);
	const listed = helpers.filter((h) => h.findings.length > 1 || h.findings.some((f) => shownSet.has(f)));
	if (listed.length) {
		out.push(
			'  Helpers: these await their own query, so their callers cannot put the call in db.pipeline / db.batch. '
				+ 'Return the query instead (callers that await it get the same rows). By the findings each unblocks:',
		);
		for (const h of listed) {
			out.push(`    ${h.id}  ${h.at}  ${h.name}  ${h.findings.length} finding(s)`);
		}
		if (listed.length < helpers.length) out.push(`    … ${helpers.length - listed.length} more: --limit=all`);
		out.push('');
	}

	const questions = new Map<string, Question[]>();
	for (const f of shown) {
		if (f.question && (asked.get(f.question.ask) ?? 0) > 1) {
			questions.set(f.question.ask, [...(questions.get(f.question.ask) ?? []), f.question]);
		}
	}
	if (questions.size) {
		out.push("  Questions several findings ask; the answer picks the fix (each answer's code: --explain):");
		for (const [ask, qs] of questions) {
			out.push(`    ${labels.get(ask)}: ${ask}`);
			const answers = new Set(
				qs.flatMap((q) => q.answers.map((a) => `${a.answer}${a.because ? ` — ${a.because}` : ''}`)),
			);
			for (const a of answers) out.push(`      - ${a}`);
		}
		out.push('');
	}

	const kinds = [...new Set(shown.map((f) => f.rule))].filter((r) => KINDS[r]);
	if (kinds.length) {
		out.push('  Kinds:');
		for (const r of kinds) {
			out.push(`    ${kind(r)}: ${KINDS[r]!.what}.`, `      fix: ${KINDS[r]!.fix}`);
		}
		out.push('');
	}
	return out;
}

const commonPrefix = (a: string, b: string) => {
	let i = 0;
	while (i < a.length && i < b.length && a[i] === b[i]) i++;
	return a.slice(0, i);
};
const commonSuffix = (a: string, b: string) => {
	let i = 0;
	while (i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
	return i ? a.slice(-i) : '';
};

type Template<T> = { prefix: string; suffix: string; items: T[]; min: number };

/**
 * Texts that differ in one part (a table's name) as one template: the shared text once, then each item's own part.
 * Texts join a template when what they share with it is most of them
 */
export function byTemplate<T>(items: T[], text: (t: T) => string): Template<T>[] {
	const out: Template<T>[] = [];
	for (const item of items) {
		const s = text(item);
		let joined = false;
		for (const g of out) {
			const min = Math.min(g.min, s.length);
			const prefix = commonPrefix(g.prefix, s);
			let suffix = commonSuffix(g.suffix, s);
			if (prefix.length + suffix.length > min) suffix = suffix.slice(prefix.length + suffix.length - min);
			if (prefix.length + suffix.length < 0.6 * Math.max(s.length, g.prefix.length)) continue;
			Object.assign(g, { prefix, suffix, min });
			g.items.push(item);
			joined = true;
			break;
		}
		if (!joined) out.push({ prefix: s, suffix: s, items: [item], min: s.length });
	}
	for (const g of out) {
		if (g.items.length === 1) continue;
		// the part that differs is whole words: `({ transactions` and `({ trackerEntries` share `({ `, not `({ t`
		while (/\w/.test(g.prefix.at(-1) ?? '')) g.prefix = g.prefix.slice(0, -1);
		while (/\w/.test(g.suffix[0] ?? '')) g.suffix = g.suffix.slice(1);
	}
	return out;
}

/** a template's text, with `<…>` where its items differ */
const templateText = <T>(g: Template<T>, text: (t: T) => string) =>
	g.items.every((i) => text(i) === text(g.items[0]!)) ? text(g.items[0]!) : `${g.prefix}<…>${g.suffix}`;

/** the v1 upgrade steps, grouped by the change to make: each change once, then its places */
function upgradeText(fs: UpgradeFinding[], notes: string[]): string[] {
	const breaking = fs.filter((f) => f.breaking).length;
	const byRule = new Map<string, UpgradeFinding[]>();
	for (const f of fs) byRule.set(`${f.rule}\n${f.docs}`, [...(byRule.get(`${f.rule}\n${f.docs}`) ?? []), f]);
	const groups = [...byRule.values()].flatMap((g) => byTemplate(g, (f) => f.instruction));
	const out = [
		`Upgrade to drizzle v1: ${fs.length} place(s), ${breaking} of them break on v1, ${groups.length} change(s) to make`,
		'',
	];
	for (const g of groups.sort((a, b) => b.items.length - a.items.length)) {
		const f = g.items[0]!;
		const instruction = templateText(g, (i) => i.instruction);
		out.push(`  [${f.rule}]  ${g.items.length} place(s)${f.breaking ? '' : ', deprecated'}`);
		out.push(`    write: ${instruction}`, `    docs:  ${f.docs}`);
		for (const p of g.items) {
			const own = instruction.includes('<…>')
				? p.instruction.slice(g.prefix.length, p.instruction.length - g.suffix.length)
				: '';
			const found = clip(p.found, 90);
			out.push(
				`    ${p.file}:${p.line}:${p.column}  ${own && !found.includes(own) ? `<${own}>  ` : ''}${found}${
					p.exact ? '' : '  (check it)'
				}`,
			);
		}
	}
	out.push('', '  Also:', ...notes.map((n) => `  - ${n}`), '');
	return out;
}

/** `--explain`: everything the scan has for a place (file:line), or for every finding in a file */
export function explainText(r: CodeReport, place: string): string {
	const at = (p: string) => p === place || p.startsWith(`${place}:`);
	const rts = r.roundtrips.filter((f) =>
		at(f.at) || f.steps.some((s) => at(placeOf(s))) || actionsOf(f).some((a) => a.at && at(a.at))
	);
	const ups = r.upgrade.filter((f) => at(`${f.file}:${f.line}`));
	const qs = r.queries.filter((q) => at(`${q.file}:${q.line}`));
	if (!rts.length && !ups.length && !qs.length) return `Nothing found at ${place}.`;
	const out: string[] = [];
	if (rts.length) {
		out.push(`Round trips at ${place}: ${rts.length}`, '');
		for (const f of ranked(rts)) {
			const lines = fullText([f]).split('\n').map((l) => (l ? `  ${l}` : l));
			// the last line is blank: the comment to leave it goes before it
			if (f.hash) {
				lines.splice(
					-1,
					0,
					`    to leave it, above ${f.at}: // drizzle-ignore ${kind(f.rule)}#${f.hash} -- <why it stays>`,
				);
			}
			out.push(...lines);
		}
	}
	for (const f of ups) {
		out.push(`  ${f.file}:${f.line}:${f.column}  [${f.rule}]`, `    now:   ${f.found}`, `    write: ${f.instruction}`);
		out.push(`    docs:  ${f.docs}`, '');
	}
	for (const q of qs) {
		out.push(`  ${q.file}:${q.line}:${q.column}  [${q.rule}]`, `    now:   ${q.found}`, `    ${q.instruction}`, '');
	}
	return out.join('\n');
}

export { roundtripsText, upgradeText };
