// `// drizzle-ignore <kind>#<hash> -- <why>`: a finding someone looked at and decided to leave. The hash is of the
// code the finding is about, so when that code changes the finding comes back and is asked again.
//
//   // drizzle-ignore sequential#7f3a9c -- the audit row must follow the insert
//   const user = await userOf(db, id);
//
// The comment goes on the line above the finding's first step (the place the report prints), or at the end of that
// line. The hash covers the finding's kind, its round trips now and possible (so a helper that starts running another
// query, or returns its query, changes it), and the whole statement at each of its steps with whitespace and comments
// taken out: reformatting the code keeps it, moving the code keeps it, changing a query changes it.
import { createHash } from 'node:crypto';
import { type N, type Source, walkAll } from './ast';
import type { Finding } from './roundtrips';

export type Ignore = {
	/** where the comment is: file:line */
	at: string;
	/** the finding's place it is for: file:line */
	target: string;
	rule: string;
	hash?: string;
	reason?: string;
	/** the comment as written */
	text: string;
};

export type IgnoreProblem = {
	at: string;
	text: string;
	problem: 'changed' | 'unused' | 'no-hash' | 'no-reason';
	/** for `changed`: the finding's hash now, to put in the comment when the finding is still to be left */
	hash?: string;
};

/** the kind as a comment names it: sequential for roundtrip.sequential */
export const kindOf = (rule: string) => rule.replace(/^roundtrip\./, '');

const DIRECTIVE = /(\/\/|\/\*)\s*drizzle-ignore\b(.*?)(?:\*\/)?\s*$/;

/** the drizzle-ignore comments of the sources */
export function readIgnores(sources: Source[]): Ignore[] {
	const out: Ignore[] = [];
	for (const src of sources) {
		if (!src.text.includes('drizzle-ignore')) continue;
		const lines = src.text.split('\n');
		lines.forEach((line, i) => {
			const m = DIRECTIVE.exec(line);
			if (!m) return;
			const before = line.slice(0, m.index).trim();
			// at the end of a line of code: that line; on a line of its own: the next line that isn't a comment
			let target = i;
			if (!before) {
				target = i + 1;
				while (target < lines.length && /^\s*(\/\/|\/\*|\*|$)/.test(lines[target]!)) target++;
			}
			const [spec = '', ...why] = m[2]!.trim().split(/\s+--\s*|^--\s*/);
			const [kind, hash] = spec.trim().split('#');
			const reason = why.join(' -- ').trim();
			out.push({
				at: `${src.file}:${i + 1}`,
				target: `${src.file}:${target + 1}`,
				rule: `roundtrip.${kind?.replace(/^roundtrip\./, '') ?? ''}`,
				...(hash && { hash }),
				...(reason && { reason }),
				text: line.slice(m.index).trim(),
			});
		});
	}
	return out;
}

/** the outermost statement that starts on each line, by file: what a step's hash reads */
function statementsOf(src: Source): Map<number, string> {
	const out = new Map<number, { start: number; end: number }>();
	walkAll(src.ast, (n: N) => {
		if (!/Statement$|Declaration$/.test(n.type) || n.type === 'BlockStatement') return;
		const line = src.lineAt(n.start);
		const had = out.get(line);
		if (!had || n.end - n.start > had.end - had.start) out.set(line, { start: n.start, end: n.end });
	});
	return new Map([...out].map(([line, s]) => [line, src.text.slice(s.start, s.end)]));
}

/** code as the hash reads it: no comments, no whitespace */
const bare = (code: string) =>
	code.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/(^|[^:])\/\/[^\n]*/g, '$1').replaceAll(/\s+/g, '');

/** Sets each finding's `hash`: 6 hex digits of its kind, round trips and the code of its steps */
export function fingerprint(findings: Finding[], sources: Source[]): void {
	const byFile = new Map(sources.map((s) => [s.file, s]));
	const statements = new Map<string, Map<number, string>>();
	const codeAt = (place: string): string => {
		const i = place.lastIndexOf(':');
		const src = byFile.get(place.slice(0, i));
		const line = Number(place.slice(i + 1));
		if (!src || !Number.isInteger(line)) return place;
		let st = statements.get(src.file);
		if (!st) statements.set(src.file, st = statementsOf(src));
		return st.get(line) ?? src.text.split('\n')[line - 1] ?? '';
	};
	for (const f of findings) {
		const places = f.steps.map((s) => s.split(/\s/, 1)[0]!);
		const text = [f.rule, f.trips.now, f.trips.possible, ...(places.length ? places : [f.at]).map(codeAt)]
			.map(bare)
			.join('\n');
		f.hash = createHash('sha1').update(text).digest('hex').slice(0, 6);
	}
}

/**
 * The findings the comments leave, and the comments that no longer hold: the finding's code changed (it is reported
 * again), there is no such finding at their line, or they miss the hash or the reason
 */
export function applyIgnores(findings: Finding[], ignores: Ignore[]): {
	kept: Finding[];
	ignored: Array<{ finding: Finding; reason: string }>;
	problems: IgnoreProblem[];
} {
	const ignored = new Map<Finding, string>();
	const problems: IgnoreProblem[] = [];
	for (const ig of ignores) {
		const here = findings.filter((f) => f.at === ig.target && f.rule === ig.rule);
		if (!ig.hash || !ig.reason) {
			problems.push({
				at: ig.at,
				text: ig.text,
				problem: ig.hash ? 'no-reason' : 'no-hash',
				...(here[0]?.hash && { hash: here[0].hash }),
			});
			continue;
		}
		const same = here.find((f) => f.hash === ig.hash);
		if (same) {
			ignored.set(same, ig.reason);
			continue;
		}
		const changed = here.find((f) => !ignored.has(f));
		if (changed) {
			changed.ignoredAs = ig.hash;
			problems.push({ at: ig.at, text: ig.text, problem: 'changed', ...(changed.hash && { hash: changed.hash }) });
		} else problems.push({ at: ig.at, text: ig.text, problem: 'unused' });
	}
	return {
		kept: findings.filter((f) => !ignored.has(f)),
		ignored: [...ignored].map(([finding, reason]) => ({ finding, reason })),
		problems,
	};
}
