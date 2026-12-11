// Runs every pair of single schema changes of a dialect as two git branches that fork at one base and merge.
// When check passes a pair, the merge must be correct for each choice of first parent: every migration of the
// merged folder runs on a database in folder-name order, the database matches the combined state that generate
// starts from, and both choices give the same combined state. A dialect supplies the changes, a flow that
// generates migrations, and a database to run them on.

import { readFileSync, rmSync, writeFileSync } from 'fs';
import { basename } from 'path';
import type { Hint } from 'src/cli/hints';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import type { DeltaFormat } from 'src/migrations/delta-format';
import { combinedState, readMigrations, type State } from 'src/migrations/history';
import { expect } from 'vitest';
import type { CheckResult } from './migration-flow';

export type Change<TSchema> = { name: string; schema: TSchema; hints?: Hint[] };

export type MatrixFlow<TSchema> = {
	dirOf: (branch: string) => string;
	branch: (name: string, from?: string) => void;
	folders: (branch: string) => string[];
	sql: (branch: string, folder: string) => string;
	check: (branch: string) => Promise<CheckResult>;
	merge: (target: string, ...sources: string[]) => void;
	generate: (branch: string, schema: TSchema, options: { hints?: Hint[] }) => Promise<{ folder: string }>;
};

// An empty database. `exec` throws the error of the database.
export type MatrixDatabase<TState> = {
	exec: (statement: string) => unknown;
	// The statements of a diff from the database to `state`. No statements means that they match.
	diffStatements: (state: TState) => Promise<string[]>;
	close: () => unknown;
};

export type MatrixDialect<TSchema, TState extends State> = {
	format: DeltaFormat<TState>;
	base: TSchema;
	changes: Change<TSchema>[];
	createFlow: () => MatrixFlow<TSchema>;
	openDatabase: () => MatrixDatabase<TState>;
};

export type Verdict = 'conflict' | 'merges';

export type MatrixResult = {
	// The verdict of check for each pair, keyed by `pairKey`.
	verdicts: Record<string, Verdict>;
	// The problems of each change alone and of each pair that check passes, keyed by the change name or the pair key.
	failures: Record<string, string[]>;
};

export const pairKey = (a: string, b: string) => `${a} x ${b}`;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0];

// Generates every change twice on branches of their own: once in the early round and once in the late round.
// The flow clock moves forward on each generate, so every late folder sorts after every early folder. A run of
// the pair (A, B) with A as the first parent merges the early folder of B and the late folder of A.
export const runMergeMatrix = async <TSchema, TState extends State>(
	{ format, base, changes, createFlow, openDatabase }: MatrixDialect<TSchema, TState>,
): Promise<MatrixResult> => {
	const flow = createFlow();
	await flow.generate('main', base, {});
	for (const round of ['early', 'late']) {
		for (const [idx, { schema, hints }] of changes.entries()) {
			flow.branch(`${round}-${idx}`, 'main');
			await flow.generate(`${round}-${idx}`, schema, { hints });
		}
	}

	const verdicts: Record<string, Verdict> = {};
	const failures: Record<string, string[]> = {};
	const fail = (key: string, line: string) => (failures[key] ??= []).push(line);
	let runs = 0;

	// Merges the branches into a new branch and checks it. When check passes, it runs the migrations on a new
	// database and returns the combined state and the problems of the run.
	const run = async (sources: string[]) => {
		const name = `run-${runs++}`;
		flow.branch(name, 'main');
		flow.merge(name, ...sources);
		const problems: string[] = [];
		const db = openDatabase();
		try {
			const checked = await flow.check(name);
			if (checked.status === 'conflicts') return { conflict: true, problems };
			const state = combinedState(readMigrations(flow.dirOf(name), format), format);
			for (const folder of flow.folders(name)) {
				for (const statement of flow.sql(name, folder).split('--> statement-breakpoint')) {
					if (!statement.trim()) continue;
					try {
						await db.exec(statement);
					} catch (e) {
						problems.push(`migration ${folder} fails at \`${statement.trim()}\`: ${message(e)}`);
						return { conflict: false, problems };
					}
				}
			}
			const statements = await db.diffStatements(state);
			if (statements.length > 0) {
				problems.push(`the database differs from the combined state: ${statements.join(' ')}`);
			}
			return { conflict: false, problems, state: normalizeDDL(state.entities.list()) };
		} catch (e) {
			problems.push(`the run throws: ${message(e)}`);
			return { conflict: false, problems };
		} finally {
			await db.close();
			rmSync(flow.dirOf(name), { recursive: true, force: true });
		}
	};

	for (const [idx, change] of changes.entries()) {
		for (const problem of (await run([`early-${idx}`])).problems) fail(change.name, `${change.name} alone: ${problem}`);
	}

	for (let i = 0; i < changes.length; i++) {
		for (let j = i; j < changes.length; j++) {
			const key = pairKey(changes[i].name, changes[j].name);
			// The late branch gives the first parent. For a pair of one change both choices are the same run.
			const firstA = await run([`early-${j}`, `late-${i}`]);
			const firstB = i === j ? firstA : await run([`early-${i}`, `late-${j}`]);
			verdicts[key] = firstA.conflict && firstB.conflict ? 'conflict' : 'merges';
			if (firstA.conflict !== firstB.conflict) {
				fail(
					key,
					`${key}: check reports a conflict only with branch ${firstA.conflict ? 'a' : 'b'} as the first parent`,
				);
				continue;
			}
			for (const problem of firstA.problems) fail(key, `${key} (first parent a): ${problem}`);
			if (i !== j) { for (const problem of firstB.problems) fail(key, `${key} (first parent b): ${problem}`); }
			if (firstA.state && firstB.state && JSON.stringify(firstA.state) !== JSON.stringify(firstB.state)) {
				fail(key, `${key}: the combined state depends on the first parent`);
			}
		}
	}
	return { verdicts, failures };
};

// Asserts that every failure has a known exception, and that every known exception still fails. A key of
// `knownExceptions` is a change name or a pair key, and its value is the reason.
export const expectKnownFailures = (
	{ failures }: MatrixResult,
	knownExceptions: Record<string, string>,
) => {
	const unexpected = Object.entries(failures).filter(([key]) => !knownExceptions[key]).flatMap(([, lines]) => lines);
	expect.soft(unexpected, 'changes and pairs that fail').toEqual([]);
	const stale = Object.keys(knownExceptions).filter((key) => !failures[key]);
	expect.soft(stale, 'known exceptions that pass now').toEqual([]);
};

// Keeps the committed verdict file at `path` equal to `verdicts`. With UPDATE_MATRIX set, the file is rewritten
// first. `testFile` is the test that calls this, for the rewrite command.
export const expectCommittedVerdicts = (path: string, testFile: string, { verdicts }: MatrixResult) => {
	// The tab indent matches the layout that dprint keeps, so a formatter run does not change the file.
	if (process.env.UPDATE_MATRIX) writeFileSync(path, JSON.stringify(verdicts, null, '\t') + '\n');
	expect.soft(
		verdicts,
		`The verdicts of check changed. Review the diff, then rewrite ${basename(path)} with `
			+ `UPDATE_MATRIX=1 pnpm vitest run ${testFile}`,
	).toEqual(JSON.parse(readFileSync(path, 'utf8')));
};
