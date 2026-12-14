import { expect, test } from 'vitest';
import { marker, markerSql, rows, runs } from './merge-pairs';
import { forkFlow } from './migration-flow';

// Verifies `check` and `generate` on a mysql migration folder that holds the merged migrations of two or more
// branches. For a row of `rows` with `merged`, `check` passes and `generate` writes a merge migration with one
// parent for each branch. That migration holds only the marker table, because the branches together already give
// `merged`. For a row without `merged`, `check` reports a conflict. Each row runs once with each branch as the first
// parent of the merge.

test.each(runs(rows.filter((it) => it.merged)))(
	'$name: the branches merge, with branch $first as the first parent',
	async (row) => {
		const { flow } = await forkFlow(row);
		const merged = `${row.merged}\n${marker}`;

		expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
		const { status, folder } = await flow.generate('main', merged);
		expect(status).toBe('ok');
		expect(flow.sql('main', folder)).toBe(markerSql);
		expect(flow.snapshot('main', folder).prevIds).toHaveLength(row.branches.length);
		expect(flow.leaves('main')).toStrictEqual([folder]);
		expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(merged));
	},
);

test.each(runs(rows.filter((it) => !it.merged)))(
	'$name: check reports a conflict, with branch $first as the first parent',
	async (row) => {
		const { flow } = await forkFlow(row);

		expect(await flow.check('main')).toMatchObject({ status: 'conflicts' });
	},
);
