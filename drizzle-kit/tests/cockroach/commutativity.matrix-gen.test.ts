import { join } from 'path';
import { cockroachCommutativity } from 'src/dialects/cockroach/commutativity';
import { expect, test } from 'vitest';
import { expectCommittedMatrix, generateMatrix } from '../postgres/commutativity-matrix';
import { footprintsOfStatements, rows } from './commutativity-catalog';

// Keeps the committed `cockroach-commutativity-matrix.json` equal to the verdicts of the footprint rules for
// every pair of statements in `commutativity-catalog.ts`. Rewrite the file after a rule change:
//   UPDATE_MATRIX=1 pnpm vitest run tests/cockroach/commutativity.matrix-gen.test.ts
const matrixPath = join(import.meta.dirname, 'cockroach-commutativity-matrix.json');

const TYPES = Object.keys(rows());

test('committed matrix matches the rules', () => {
	expectCommittedMatrix(
		matrixPath,
		'tests/cockroach/commutativity.matrix-gen.test.ts',
		generateMatrix(rows(), footprintsOfStatements, cockroachCommutativity),
	);
});

test('the catalog has a row for every statement type of the union that the diff can write', async () => {
	// A statement type that the diff writes must have a row, because the matrix would otherwise miss a conflict
	// that a real folder can produce. The type in `withoutConvertor` is not written by the diff.
	const { diff } = await import('./mocks');
	const { sql } = await import('drizzle-orm');
	const { check, cockroachTable, index, int4, text } = await import('drizzle-orm/cockroach-core');

	const users = cockroachTable('users', { id: int4('id').primaryKey(), name: text('name') }, (t) => [
		index('ix').on(t.name),
		check('ck', sql`${t.name} <> ''`),
	]);
	const changed = cockroachTable('users', { id: int4('id').primaryKey(), name: text('name2') }, (t) => [
		index('ix2').on(t.name),
	]);
	const { statements } = await diff({ users }, { users: changed }, ['public.users.name->public.users.name2']);

	const seen = new Set<string>();
	for (const statement of statements) {
		seen.add(statement.type === 'rename_constraint' ? `rename_constraint:${statement.entityType}` : statement.type);
	}
	expect([...seen].filter((type) => !TYPES.includes(type))).toStrictEqual([]);
});
