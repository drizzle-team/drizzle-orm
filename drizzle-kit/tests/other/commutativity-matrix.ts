// The matrix-gen test of a dialect uses these helpers. `generateMatrix` builds the conflict matrix, and
// `expectCommittedMatrix` compares the matrix with the committed matrix file.

import { readFileSync, writeFileSync } from 'fs';
import { basename } from 'path';
import type { Footprint } from 'src/commutativity/engine';
import { expect } from 'vitest';

const KINDNAME: Record<string, string> = {
	sch: 'schema',
	tbl: 'table',
	col: 'column',
	idx: 'index',
	pk: 'primary key of',
	uq: 'unique constraint',
	ck: 'check constraint',
	fk: 'foreign key',
	pol: 'policy',
	rls: 'row-level security on',
	enum: 'enum',
	seq: 'sequence',
	view: 'view',
	role: 'role',
	priv: 'privilege on',
	colprop: 'property of column',
	ukey: 'unique key on',
	rel: 'relation name',
	type: 'type name',
	con: 'constraint name',
};
const pretty = (k: string): string => {
	const [, kind, path] = k.split('|');
	return `${KINDNAME[kind] ?? kind} ${path}`;
};
// how a statement that WRITES a resource affects it (for the reason sentence)
const verb = (type: string): string =>
	type.startsWith('rename')
		? 'renames'
		: type.startsWith('move')
		? 'moves'
		: type.startsWith('drop')
		? 'drops'
		: (type.startsWith('create') || type.startsWith('add'))
		? 'creates'
		: 'changes';

// Builds the conflict matrix of a statement catalog from the footprint rules of a dialect. `family` and
// `reasons` are for the visualizer page.
export const generateMatrix = <TStatement>(
	catalog: Record<string, { statement: TStatement; isCreate?: boolean; family?: string }>,
	footprintsOfStatements: (statements: TStatement[]) => Footprint[],
	rules: { findConflict: (a: Footprint[], b: Footprint[]) => unknown },
) => {
	const TYPES = Object.keys(catalog);
	// The node lists of the footprint of a statement, for the impossible marks and the reason sentences.
	const nodeSets = (statement: TStatement) => {
		const [{ writes, reads = [], sharedWrites = [] }] = footprintsOfStatements([statement]);
		return {
			writes: new Set<string>(writes),
			reads: new Set<string>(reads),
			sharedWrites: new Set<string>(sharedWrites),
		};
	};
	const conflict = (a: TStatement, b: TStatement) =>
		!!rules.findConflict(footprintsOfStatements([a]), footprintsOfStatements([b]));

	const stmts = TYPES.map((type) => catalog[type].statement);
	const sets = stmts.map(nodeSets);

	// `matrix` and `impossible` hold one string of 0 and 1 for each row.
	const matrix: string[] = [];
	const impossible: string[] = [];
	const reasons: Record<string, string[]> = {};

	// `impossibleWhy` finds the pairs that cannot come from one fork point: one statement creates a node, and
	// the other statement needs that node to exist already. The rules still report such a pair as a conflict.
	const isCreate = (i: number) => !!catalog[TYPES[i]].isCreate;
	const creates = (i: number) => (isCreate(i) ? [...sets[i].writes] : []);
	const assumesExists = (i: number) => {
		const s = new Set(sets[i].reads);
		if (!isCreate(i)) { for (const k of sets[i].writes) s.add(k); }
		return s;
	};
	const impossibleWhy = (i: number, j: number): string | null => {
		for (const k of creates(i)) {
			if (assumesExists(j).has(k)) {
				return `<b>${TYPES[i]}</b> creates <code>${pretty(k)}</code>, which <b>${
					TYPES[j]
				}</b> assumes already exists, so they can't come from the same fork point.`;
			}
		}
		for (const k of creates(j)) {
			if (assumesExists(i).has(k)) {
				return `<b>${TYPES[j]}</b> creates <code>${pretty(k)}</code>, which <b>${
					TYPES[i]
				}</b> assumes already exists, so they can't come from the same fork point.`;
			}
		}
		return null;
	};

	// `why` gives the reason sentences of a cell for the visualizer page, one for each shared node. A node can
	// appear in several node lists, so `seen` removes repeated sentences.
	const why = (i: number, j: number): string[] => {
		const A = sets[i], B = sets[j], out: string[] = [], seen = new Set<string>();
		for (const k of new Set([...A.writes, ...B.writes, ...A.sharedWrites, ...B.sharedWrites])) {
			const res = `<code>${pretty(k)}</code>`;
			const aw = A.writes.has(k), bw = B.writes.has(k), ar = A.reads.has(k), br = B.reads.has(k);
			let sentence: string | null = null;
			if (aw && bw) sentence = `<b>${TYPES[i]}</b> and <b>${TYPES[j]}</b> both change ${res}`;
			else if ((aw || A.sharedWrites.has(k)) && br) {
				sentence = `<b>${TYPES[i]}</b> ${verb(TYPES[i])} ${res}, which <b>${TYPES[j]}</b> references`;
			} else if ((bw || B.sharedWrites.has(k)) && ar) {
				sentence = `<b>${TYPES[j]}</b> ${verb(TYPES[j])} ${res}, which <b>${TYPES[i]}</b> references`;
			}
			if (sentence && !seen.has(sentence)) {
				seen.add(sentence);
				out.push(sentence);
			}
		}
		return out;
	};

	for (let i = 0; i < TYPES.length; i++) {
		const row: number[] = [];
		const irow: number[] = [];
		for (let j = 0; j < TYPES.length; j++) {
			const c = conflict(stmts[i], stmts[j]);
			row.push(c ? 1 : 0);
			let imp = 0;
			if (c && i !== j) {
				const impWhy = impossibleWhy(i, j);
				if (impWhy) {
					imp = 1;
					reasons[`${i},${j}`] = [impWhy];
				} else reasons[`${i},${j}`] = why(i, j);
			}
			irow.push(imp);
		}
		matrix.push(row.join(''));
		impossible.push(irow.join(''));
	}

	const family = Object.fromEntries(TYPES.map((type) => [type, catalog[type].family]));
	return { types: TYPES, family, matrix, impossible, reasons };
};

// Keeps the committed matrix file at `path` equal to `types`, `matrix` and `impossible` of `generated`.
// `family` and `reasons` stay out of the file, because only the visualizer page reads them. With UPDATE_MATRIX
// set, the file is rewritten first. `testFile` is the test that calls this, for the rewrite command.
export const expectCommittedMatrix = (
	path: string,
	testFile: string,
	{ types, matrix, impossible }: ReturnType<typeof generateMatrix>,
) => {
	const fresh = { types, matrix, impossible };
	// The tab indent matches the layout that dprint keeps, so a formatter run does not change the file.
	if (process.env.UPDATE_MATRIX) writeFileSync(path, JSON.stringify(fresh, null, '\t') + '\n');

	const committed = JSON.parse(readFileSync(path, 'utf8'));
	expect(
		fresh,
		`The commutativity rules changed. Review the matrix diff, then rewrite ${basename(path)} with `
			+ `UPDATE_MATRIX=1 pnpm vitest run ${testFile}`,
	).toEqual(committed);
};
