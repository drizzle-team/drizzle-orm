import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { type Delta, delta } from 'src/dialects/dialect';
import { createDDL, fromEntities } from 'src/dialects/postgres/ddl';
import { type PostgresBaseSnapshot, type PostgresSnapshot, validateSnapshot } from 'src/dialects/postgres/snapshot';
import { latestVersion } from 'src/dialects/postgres/versions';
import { reconstruct, startingState } from 'src/migrations/reconstruct';
import { originUUID } from 'src/utils';
import { describe, expect, test } from 'vitest';
import { columnRow } from './migration-flow';

// Verifies `reconstruct` and `startingState` on snapshot histories that the tests build in memory, and
// `validateSnapshot` on base and diff snapshots. `reconstruct` applies the deltas of each diff snapshot from the
// base, and a merge applies the history of its other parents on top of its first parent, in folder-name order.
// The tests also cover the delta rules of a merge, a missing parent, and the time to reconstruct 1000
// snapshots. The validator must reject malformed deltas, footprints and entity rows.

const ddlOf = (table: string, columns: string[]) => {
	const ddl = createDDL();
	ddl.schemas.push({ name: 'public' });
	ddl.tables.push({ schema: 'public', name: table, isRlsEnabled: false });
	for (const name of columns) {
		ddl.columns.push({ schema: 'public', table, name, type: 'integer', notNull: false, dimensions: 0 });
	}
	return ddl;
};
const rows = (ddl: ReturnType<typeof createDDL>) => normalizeDDL(ddl.entities.list());
const column = (table: string, name: string) => ddlOf(table, [name]).columns.list()[0];
const columnKey = (table: string, name: string) => `columns\0${JSON.stringify(['public', table, name])}`;

const base = (id: string, ddl: ReturnType<typeof createDDL>): PostgresBaseSnapshot => ({
	type: 'base',
	version: latestVersion,
	dialect: 'postgres',
	id,
	prevIds: [originUUID],
	ddl: ddl.entities.list(),
	footprints: [],
});

const diff = (id: string, prevIds: string[], deltas: Delta[]): PostgresSnapshot => ({
	type: 'diff',
	version: latestVersion,
	dialect: 'postgres',
	id,
	prevIds,
	deltas,
	footprints: [],
});

const historyOf = (...snapshots: PostgresSnapshot[]) => new Map(snapshots.map((it) => [it.id, it]));

describe('reconstruct', () => {
	test('applies the deltas of every diff snapshot from the base', () => {
		const s0 = ddlOf('users', ['id']);
		const s1 = ddlOf('users', ['id', 'email']);
		const s2 = ddlOf('users', ['id', 'email', 'age']);
		const history = historyOf(base('a', s0), diff('b', ['a'], delta(s0, s1)), diff('c', ['b'], delta(s1, s2)));

		expect(rows(reconstruct(history, 'a', fromEntities))).toStrictEqual(rows(s0));
		expect(rows(reconstruct(history, 'b', fromEntities))).toStrictEqual(rows(s1));
		expect(rows(reconstruct(history, 'c', fromEntities))).toStrictEqual(rows(s2));
		// Reconstructing a again shows that the later calls did not change the rows of the base snapshot.
		expect(rows(reconstruct(history, 'a', fromEntities))).toStrictEqual(rows(s0));
	});

	test('a merge applies the rest of its history on top of its first parent', () => {
		const s0 = ddlOf('users', ['id']);
		const left = ddlOf('users', ['id', 'left']);
		const right = ddlOf('users', ['id', 'right']);
		const combined = ddlOf('users', ['id', 'left', 'right']);
		const merged = ddlOf('users', ['id', 'left', 'right', 'own']);
		const history = historyOf(
			base('a', s0),
			diff('b', ['a'], delta(s0, left)),
			diff('c', ['a'], delta(s0, right)),
			diff('d', ['c', 'b'], delta(combined, merged)),
		);

		expect(rows(startingState(history, ['c', 'b'], fromEntities))).toStrictEqual(rows(combined));
		expect(rows(reconstruct(history, 'd', fromEntities))).toStrictEqual(rows(merged));
	});

	test('a merge applies a nested merge with only its own deltas', () => {
		const history = historyOf(
			base('a', ddlOf('users', ['id'])),
			diff('b', ['a'], [{ op: 'create', row: column('users', 'x') }]),
			diff('c', ['a'], [{ op: 'create', row: column('users', 'y') }]),
			diff('d', ['c', 'b'], [{ op: 'create', row: column('users', 'm') }]),
			diff('e', ['a'], [{ op: 'create', row: column('users', 'z') }]),
			diff('f', ['e', 'd'], [{ op: 'create', row: column('users', 'n') }]),
		);

		expect(rows(reconstruct(history, 'f', fromEntities))).toStrictEqual(
			rows(ddlOf('users', ['id', 'z', 'x', 'y', 'm', 'n'])),
		);
	});

	test('a merge applies the rest of its history in folder-name order', () => {
		const history = historyOf(
			base('a', ddlOf('users', ['id'])),
			diff('b', ['a'], [{ op: 'alter', key: columnKey('users', 'id'), set: { type: 'text' } }]),
			diff('c', ['a'], [{ op: 'alter', key: columnKey('users', 'id'), set: { type: 'bigint' } }]),
			diff('d', ['a'], [{ op: 'create', row: column('users', 'z') }]),
			diff('e', ['d', 'c', 'b'], []),
		);

		expect(reconstruct(history, 'e', fromEntities).columns.one({ name: 'id' })?.type).toBe('bigint');
	});

	test('the combined state skips a drop, an alter or a rename of a missing entity', () => {
		const history = historyOf(
			base('a', ddlOf('users', ['id', 'email', 'phone'])),
			diff('b', ['a'], [
				{ op: 'alter', key: columnKey('users', 'email'), set: { notNull: true } },
				{ op: 'drop', key: columnKey('users', 'email') },
				{ op: 'rename', key: columnKey('users', 'phone'), set: { name: 'mobile' } },
			]),
			diff('c', ['a'], [
				{ op: 'drop', key: columnKey('users', 'email') },
				{ op: 'drop', key: columnKey('users', 'phone') },
			]),
			diff('d', ['c', 'b'], []),
		);

		expect(rows(reconstruct(history, 'd', fromEntities))).toStrictEqual(rows(ddlOf('users', ['id'])));
	});

	test('in the combined state an equal create does nothing, and a different create or a rename onto a taken key throws', () => {
		const equal = { op: 'create', row: column('users', 'x') } as const;
		const different = { op: 'create', row: { ...column('users', 'x'), type: 'text' } } as const;
		const renamed = { op: 'rename', key: columnKey('users', 'id'), set: { name: 'key' } } as const;
		const historyWith = (deltas: Delta[]) =>
			historyOf(
				base('a', ddlOf('users', ['id'])),
				diff('b', ['a'], deltas),
				diff('c', ['a'], [
					{ op: 'create', row: column('users', 'x') },
					{ op: 'create', row: { ...column('users', 'key'), notNull: true } },
				]),
				diff('d', ['c', 'b'], []),
			);
		const expected = ddlOf('users', ['id', 'key', 'x']);
		expected.columns.update({ set: { notNull: true }, where: { name: 'key' } });

		expect(rows(startingState(historyWith([equal]), ['c', 'b'], fromEntities))).toStrictEqual(rows(expected));
		expect(() => startingState(historyWith([different]), ['c', 'b'], fromEntities)).toThrow(
			'The create delta adds columns ["public","users","x"], and another entity of columns with other values '
				+ 'already has this key.',
		);
		expect(() => startingState(historyWith([equal, renamed]), ['c', 'b'], fromEntities)).toThrow(
			'The rename delta moves columns ["public","users","id"] to ["public","users","key"], and another row of '
				+ 'columns already has the key ["public","users","key"]',
		);
	});

	// Branch b renames column x, and branch c renames column z and the primary key `t_pk`. Each column
	// rename reaches the column list of the key through the edges, so the key gets both new column names
	// with either first parent.
	test('a merge applies the renames of the other branches to the entities that it has at that moment', () => {
		const start = ddlOf('t', ['x', 'z']);
		start.pks.push({ schema: 'public', table: 't', name: 't_pk', nameExplicit: true, columns: ['x', 'z'] });
		const columnRename = (from: string, to: string): Delta => ({
			op: 'rename',
			key: columnKey('t', from),
			set: { name: to },
		});
		const history = historyOf(
			base('a', start),
			diff('b', ['a'], [columnRename('x', 'y')]),
			diff('c', ['a'], [
				columnRename('z', 'w'),
				{ op: 'rename', key: 'pks\0["public","t","t_pk"]', set: { name: 't_pk2' } },
			]),
		);

		for (const prevIds of [['c', 'b'], ['b', 'c']]) {
			const state = startingState(history, prevIds, fromEntities);
			expect(state.pks.list()).toMatchObject([{ name: 't_pk2', columns: ['y', 'w'] }]);
			expect(state.columns.list().map((it) => it.name).sort()).toStrictEqual(['w', 'y']);
		}
	});

	// Branch c, the first parent, drops `users`. The deltas of branch b then name a table and a column that the
	// state does not hold.
	test('a merge skips a delta whose entity is missing', () => {
		const start = ddlOf('users', ['id']);
		start.tables.push({ schema: 'public', name: 'posts', isRlsEnabled: false });
		const history = historyOf(
			base('a', start),
			diff('b', ['a'], [
				{ op: 'rename', key: 'tables\0["public","users"]', set: { name: 'accounts' } },
				{ op: 'alter', key: columnKey('accounts', 'id'), set: { notNull: true } },
				{ op: 'drop', key: columnKey('accounts', 'id') },
			]),
			diff('c', ['a'], [
				{ op: 'drop', key: columnKey('users', 'id') },
				{ op: 'drop', key: 'tables\0["public","users"]' },
			]),
		);

		const state = startingState(history, ['c', 'b'], fromEntities);
		expect(state.tables.list().map((it) => it.name)).toStrictEqual(['posts']);
		expect(state.columns.list()).toStrictEqual([]);
	});

	test('a missing parent throws', () => {
		const history = historyOf(diff('b', ['a'], []));

		expect(() => reconstruct(history, 'b', fromEntities)).toThrow(
			'Cannot reconstruct snapshot a: it is not in the migrations folder.',
		);
	});

	test('a drop of a missing entity is skipped outside a merge too', () => {
		const s0 = ddlOf('users', ['id']);
		const s1 = ddlOf('users', ['id', 'email']);
		const history = historyOf(base('a', s0), diff('b', ['a'], delta(s1, s0)));

		expect(rows(reconstruct(history, 'b', fromEntities))).toStrictEqual(rows(s0));
	});

	// One snapshot in 20 holds a column or table rename, and the others create or alter a column. A rename reads
	// every entity of the state, and the other deltas do not.
	test('reconstructs the last of 1000 snapshots over 5500 entities in under one second', () => {
		const tables = new Map<string, { name: string; notNull: boolean }[]>();
		for (let idx = 0; idx < 500; idx++) {
			tables.set(
				`t${idx}`,
				['id', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'].map((name) => ({ name, notNull: false })),
			);
		}
		const state = () => [
			{ entityType: 'schemas' as const, name: 'public' },
			...[...tables].flatMap(([table, columns]) => [
				{
					entityType: 'tables' as const,
					schema: 'public',
					name: table,
					isRlsEnabled: false,
				},
				...columns.map((it) => columnRow(table, it.name, 'integer', it.notNull)),
			]),
		];

		const first: PostgresBaseSnapshot = {
			type: 'base',
			version: latestVersion,
			dialect: 'postgres',
			id: 's0',
			prevIds: [originUUID],
			ddl: state(),
			footprints: [],
		};
		expect(first.ddl).toHaveLength(5501);
		const history = historyOf(first);
		for (let idx = 1; idx < 1000; idx++) {
			const table = [...tables.keys()][idx % tables.size];
			const columns = tables.get(table)!;
			const deltas: Delta[] = [];
			if (idx % 40 === 10) {
				deltas.push({ op: 'rename', key: columnKey(table, columns[2].name), set: { name: `renamed${idx}` } });
				columns[2].name = `renamed${idx}`;
			} else if (idx % 40 === 30) {
				const renamed = `${table}_${idx}`;
				deltas.push({ op: 'rename', key: `tables\0${JSON.stringify(['public', table])}`, set: { name: renamed } });
				tables.delete(table);
				tables.set(renamed, columns);
			} else if (idx % 2 === 0) {
				columns.push({ name: `added${idx}`, notNull: false });
				deltas.push({ op: 'create', row: columnRow(table, `added${idx}`) });
			} else {
				columns[1].notNull = !columns[1].notNull;
				deltas.push({ op: 'alter', key: columnKey(table, columns[1].name), set: { notNull: columns[1].notNull } });
			}
			history.set(`s${idx}`, diff(`s${idx}`, [`s${idx - 1}`], deltas));
		}

		// CPU time of this process, not the wall clock: reconstruct runs synchronously, and on a CI machine shared by
		// many jobs the wall clock also counts the time spent waiting for a CPU (1.6 s against 1 s of budget).
		const started = process.cpuUsage();
		const reconstructed = reconstruct(history, 's999', fromEntities);
		const { user, system } = process.cpuUsage(started);
		const elapsed = (user + system) / 1000;

		expect(normalizeDDL(reconstructed.entities.list())).toStrictEqual(normalizeDDL(state()));
		console.info(`Reconstructed the last of 1000 snapshots in ${elapsed.toFixed(1)} ms of CPU time`);
		expect(elapsed).toBeLessThan(1000);
	});
});

describe('validateSnapshot', () => {
	const valid = (it: object) => validateSnapshot(it).status === 'valid';
	const users = ddlOf('users', ['id']);

	test('accepts base and diff snapshots', () => {
		const deltas: Delta[] = [
			{ op: 'create', row: users.columns.list()[0] },
			{ op: 'drop', key: 'columns\0["public","users","id"]' },
			{ op: 'alter', key: 'columns\0["public","users","id"]', set: { notNull: true } },
			{ op: 'rename', key: 'tables\0["public","users"]', set: { name: 'accounts' } },
		];

		expect(valid(base('a', users))).toBe(true);
		expect(valid(diff('c', ['b'], deltas))).toBe(true);
	});

	test('rejects malformed deltas', () => {
		const withDelta = (it: unknown) => ({ ...diff('b', ['a'], []), deltas: [it] });

		expect(valid(withDelta({ op: 'paint', key: 'tables\0["public","users"]' }))).toBe(false);
		expect(valid(withDelta({ op: 'drop', key: 42 }))).toBe(false);
		expect(valid(withDelta({ op: 'drop', key: 'tables["public","users"]' }))).toBe(false);
		expect(valid(withDelta({ op: 'drop', key: 'widgets\0["public","users"]' }))).toBe(false);
		expect(valid(withDelta({ op: 'create', row: { entityType: 'tables', schema: 'public' } }))).toBe(false);
		expect(valid(withDelta({ op: 'alter', key: 'tables\0["public","users"]', set: { color: 'red' } }))).toBe(false);
		expect(valid(withDelta({ op: 'rename', key: 'tables\0["public","users"]' }))).toBe(false);
	});

	test('rejects a snapshot without footprints, and a footprint with a missing or an unknown field', () => {
		const { footprints: _, ...withoutFootprints } = base('a', users);
		const withFootprint = (it: unknown) => ({ ...diff('b', ['a'], []), footprints: [it] });
		const setDefault = {
			statementType: 'alter_column',
			statementTarget: ['column', 'public', 'users', 'id'],
			writes: ['s|colprop|public.users.id.default'],
			reads: ['n|tbl|public.users'],
			sqlHash: '3f9a1c0e7b2d4a55',
		};
		const { writes: _writes, ...withoutWrites } = setDefault;

		expect(valid(withoutFootprints)).toBe(false);
		expect(valid({ ...diff('b', ['a'], []), footprints: undefined })).toBe(false);
		expect(valid(withFootprint(setDefault))).toBe(true);
		expect(valid(withFootprint(withoutWrites))).toBe(false);
		expect(valid(withFootprint({ ...setDefault, statementTarget: [] }))).toBe(false);
		expect(valid(withFootprint({ ...setDefault, statementTarget: ['column'] }))).toBe(false);
		expect(valid(withFootprint({ ...setDefault, reads: 'n|tbl|public.users' }))).toBe(false);
		expect(valid(withFootprint({ ...setDefault, reason: 'a default' }))).toBe(false);
		expect(valid(withFootprint('alter_column'))).toBe(false);
	});

	test('rejects a base with an invalid entity', () => {
		expect(valid({ ...base('a', users), ddl: [{ entityType: 'tables', name: 1 }] })).toBe(false);
	});

	// Format 9 had `concurrently` in every row of an index, and format 10 dropped it. So a snapshot of the latest
	// format with `concurrently` is malformed, and `up` must drop it from the rows and the deltas of format 9.
	test('rejects concurrently in the rows and the deltas of indexes', () => {
		const indexed = ddlOf('users', ['id']);
		indexed.indexes.push({
			schema: 'public',
			table: 'users',
			name: 'users_id_idx',
			nameExplicit: true,
			columns: [{ value: 'id', isExpression: false, asc: true, nullsFirst: false, opclass: null, sql: null }],
			isUnique: false,
			where: null,
			with: '',
			method: 'btree',
		});
		const index = indexed.indexes.list()[0];
		const key = 'indexes\0["public","users_id_idx"]';
		const withConcurrently = indexed.entities.list().map((it) =>
			it.entityType === 'indexes' ? { ...it, concurrently: false } : it
		);

		expect(valid(base('a', indexed))).toBe(true);
		expect(valid({ ...base('a', indexed), ddl: withConcurrently })).toBe(false);
		expect(valid(diff('b', ['a'], [{ op: 'create', row: index }]))).toBe(true);
		expect(valid(diff('b', ['a'], [{ op: 'create', row: { ...index, concurrently: true } }]))).toBe(false);
		expect(valid(diff('b', ['a'], [{ op: 'alter', key, set: { where: 'true' } }]))).toBe(true);
		expect(valid(diff('b', ['a'], [{ op: 'alter', key, set: { concurrently: true } }]))).toBe(false);
	});

	// `file` builds each snapshot with `JSON.parse`, because only `JSON.parse` makes a key `__proto__` an own
	// field of the row, as a snapshot file on disk does.
	test('rejects a base with an entity whose type or field is a name that every object inherits', () => {
		const file = (entity: string) =>
			JSON.parse(
				`{"type":"base","version":"${latestVersion}","dialect":"postgres","id":"a","prevIds":["${originUUID}"],"ddl":[${entity}],`
					+ '"footprints":[]}',
			);
		const table = '"entityType":"tables","schema":"public","name":"users","isRlsEnabled":false';

		expect(valid(file(`{${table}}`))).toBe(true);
		expect(valid(file('{"entityType":"constructor"}'))).toBe(false);
		expect(valid(file('{"entityType":"__proto__"}'))).toBe(false);
		expect(valid(file(`{${table},"constructor":null}`))).toBe(false);
		expect(valid(file(`{${table},"__proto__":{}}`))).toBe(false);
	});

	test('rejects a base with an entity type that is not a string', () => {
		const file = (entity: string) =>
			JSON.parse(
				`{"type":"base","version":"${latestVersion}","dialect":"postgres","id":"a","prevIds":["${originUUID}"],"ddl":[${entity}],`
					+ '"footprints":[]}',
			);

		expect(valid(file('{"entityType":["tables"],"schema":"public","name":"users","isRlsEnabled":false}'))).toBe(false);
	});
});
