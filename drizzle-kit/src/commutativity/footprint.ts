// The footprint node keys `self`, `name` and `exist`, the `StatementRule` that a dialect gives for one statement,
// and `footprintBuilder`, which turns these rules into the footprints that a snapshot stores. An idempotent
// statement also gets a short hash of its SQL.

import { createHash } from 'crypto';
import type { Footprint } from './engine';

// What a dialect gives for one statement. `target` is what the report and the JSON output of `check` show, from
// the outer name to the inner name. `idempotent` tells that the SQL of the statement can run twice.
export type StatementRule = Pick<Footprint, 'writes' | 'reads' | 'sharedWrites'> & {
	target: Footprint['statementTarget'];
	idempotent?: boolean;
};

// Each object has three nodes:
//   s|N  self       written by every structural statement on N. Two statements on the same object
//                   collide here (an add and a drop, two alters, and so on).
//   n|N  name       written by a create, a drop, a rename or a move of N. Read by the statements whose SQL
//                   names N, so a rename of N breaks them (for example `CREATE INDEX … ON (c)`).
//   e|N  existence  written by a create or a drop, because a rename keeps the object. Two more statements
//                   write it: a move of a table to another schema, and a DISABLE of row level security
//                   (see `move_table` and `alter_rls`). Read by the dependents that follow a rename and
//                   are destroyed by a drop (for example, `DROP INDEX ix` fails after a drop of its column
//                   and works after a rename of it).
// A write conflicts with a read or a write of the same node. An alter writes only `s|`, so a name reference
// (`n|`) does not conflict with an alter, and the two commute. A rename writes `n|` and not `e|`, so a
// cascade reference (`e|`) does not conflict with a rename.
export const self = (k: string, ...p: string[]) => `s|${k}|${p.join('.')}`;
export const name = (k: string, ...p: string[]) => `n|${k}|${p.join('.')}`;
export const exist = (k: string, ...p: string[]) => `e|${k}|${p.join('.')}`;

// Builds the footprints that a snapshot stores, one for each statement of its migration, from the statement and
// its SQL.
export const footprintBuilder =
	<TStatement extends { type: string }>(ruleOf: (statement: TStatement) => StatementRule) =>
	(grouped: { jsonStatement: TStatement; sqlStatements: string[] }[]): Footprint[] =>
		grouped.map(({ jsonStatement: statement, sqlStatements: sql }) => {
			const { target, idempotent, ...nodes } = ruleOf(statement);
			return {
				statementType: statement.type,
				statementTarget: target,
				...nodes,
				// 16 hex characters keep a snapshot short. Two different changes with one hash would pass `check` only
				// when both are idempotent statements of one kind on the same nodes.
				...(idempotent && { sqlHash: createHash('sha256').update(sql.join('\n')).digest('hex').slice(0, 16) }),
			};
		});
