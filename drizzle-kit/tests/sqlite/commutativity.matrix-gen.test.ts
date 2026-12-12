// Keeps the committed `sqlite-commutativity-matrix.json` equal to the verdicts of the footprint rules for every
// pair of statements in `commutativity-catalog.ts`. Rewrite the file after a rule change:
//   UPDATE_MATRIX=1 pnpm vitest run tests/sqlite/commutativity.matrix-gen.test.ts

import { join } from 'path';
import { test } from 'vitest';
import { expectCommittedMatrix, generateMatrix } from '../other/commutativity-matrix';
import { footprintsOfStatements, rows } from './commutativity-catalog';

test('committed matrix matches the rules', () => {
	expectCommittedMatrix(
		join(import.meta.dirname, 'sqlite-commutativity-matrix.json'),
		'tests/sqlite/commutativity.matrix-gen.test.ts',
		generateMatrix(rows(), footprintsOfStatements),
	);
});
