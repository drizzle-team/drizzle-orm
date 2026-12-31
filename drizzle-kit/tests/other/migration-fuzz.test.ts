// Generates seeded random migration histories for every dialect with the delta format. It checks that each
// snapshot reconstructs to the schema that wrote it, before and after `up`.

import type { Hint } from 'src/cli/hints';
import { deltaFormatDialects } from 'src/migrations/registry';
import { describe, expect, test } from 'vitest';
import { createFlow, type TestSchema } from './migration-flow';

// A seeded generator of migration histories. Each history is a chain of schemas that add and drop columns and
// add one index, and the test checks that every snapshot reconstructs to the schema that wrote it, before and
// after `up` converts the folder.
const generator = (seed: number) => {
	let state = seed;
	return () => (state = (state * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
};

const states = (seed: number, count: number): TestSchema[] => {
	const random = generator(seed);
	// `name` stays in every state, because a step that drops a column with an index asks for a hint. The index
	// appears at the second step, so the history adds it once and keeps it.
	const optional = ['email', 'a', 'b', 'c'];
	const out: TestSchema[] = [];
	let columns = new Set(['id', 'name']);
	for (let step = 0; step < count; step++) {
		const column = optional[Math.floor(random() * optional.length)];
		if (columns.has(column)) columns.delete(column);
		else columns.add(column);
		out.push({ columns: [...columns].sort(), ...(step > 0 ? { indexOn: 'name' } : {}) });
	}
	return out;
};

// Postgres asks whether the new index on a table that exists runs CONCURRENTLY. Cockroach asks nothing and
// ignores the hint.
const hints: Hint[] = [{
	type: 'concurrently',
	kind: 'create_index',
	entity: ['public', 'users', 'name_ix'],
	value: false,
}];

describe.each(deltaFormatDialects)('migration fuzz for %s', (dialect) => {
	for (const seed of [1, 2, 3, 4, 5]) {
		test(`history from seed ${seed} reconstructs every state`, async () => {
			const flow = createFlow(dialect);
			const history = states(seed, 6);
			const folders: string[] = [];
			for (const state of history) folders.push((await flow.generate('main', state, { hints })).folder);

			for (const [idx, folder] of folders.entries()) {
				expect(flow.state('main', folder), folder).toStrictEqual(await flow.schemaState(history[idx]));
			}
			expect(flow.leaves('main')).toStrictEqual([folders[folders.length - 1]]);
		});
	}

	test(`up rebuilds every state of a converted history`, async () => {
		const flow = createFlow(dialect);
		const history = states(11, 4);
		const folders: string[] = [];
		for (const state of history) folders.push((await flow.generate('main', state, { hints })).folder);
		const before = new Map(folders.map((folder) => [folder, flow.state('main', folder)]));

		flow.downgradeToOldFormat('main');
		await flow.up('main');

		for (const [folder, state] of before) {
			expect(flow.state('main', folder), folder).toStrictEqual(state);
		}
	});
});
