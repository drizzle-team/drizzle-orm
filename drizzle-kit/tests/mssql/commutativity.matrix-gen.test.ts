// Keeps the committed `mssql-commutativity-matrix.json` equal to the verdicts of the footprint rules for every
// pair of statements in `commutativity-catalog.ts`. Rewrite the file after a rule change:
//   UPDATE_MATRIX=1 pnpm vitest run tests/mssql/commutativity.matrix-gen.test.ts

import { join } from 'path';
import { test } from 'vitest';
import { expectCommittedMatrix, generateMatrix } from '../other/commutativity-matrix';
import { footprintsOfStatements, rows } from './commutativity-catalog';

test('committed matrix matches the rules', () => {
	expectCommittedMatrix(
		join(import.meta.dirname, 'mssql-commutativity-matrix.json'),
		'tests/mssql/commutativity.matrix-gen.test.ts',
		generateMatrix(rows(), footprintsOfStatements),
	);
});
