// Do `= any(${sql.param(ids)})` and `<> all(${sql.param(ids)})` return what inArray / notInArray return, on the real
// database? (A bare `${ids}` in sql`` would expand to a list again: sql.param keeps the array one parameter.)
//   bun --preload ../precompile/preload.ts probe-any.ts
import { inArray, notInArray, sql } from 'drizzle-orm';
import { db } from '../precompile/db.ts';
import { users } from '../precompile/schema.ts';

const key = (
	rows: Array<{ id: number }>,
) => (rows.length > 20 ? `${rows.length} rows` : JSON.stringify(rows.map((r) => r.id)));
let bad = 0;
for (const ids of [[3, 1, 2], [], [5, 5, 999999], [7], [1, null]] as number[][]) {
	const q = () => db.select({ id: users.id }).from(users).orderBy(users.id);
	const pairs = [
		['in', await q().where(inArray(users.id, ids)), await q().where(sql`${users.id} = any(${sql.param(ids)})`)],
		['not in', await q().where(notInArray(users.id, ids)), await q().where(sql`${users.id} <> all(${sql.param(ids)})`)],
	] as const;
	for (const [op, a, b] of pairs) {
		const same = key(a) === key(b);
		if (!same) bad++;
		console.log(
			`${op.padEnd(7)} ${JSON.stringify(ids).padEnd(16)} ${key(a).padEnd(12)} ${key(b).padEnd(12)} ${
				same ? 'same' : 'DIFFERENT'
			}`,
		);
	}
}
console.log(bad ? `${bad} different` : 'all same');
process.exit(0);
