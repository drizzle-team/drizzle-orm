// Rebuilds the state of any migration from base and diff snapshots. `applyDeltas` applies deltas to a state,
// `reconstruct` gives the state after one snapshot, `startingState` gives the combined state of several parents
// and `stateWalk` gives the states in folder-name order. `KeyCollisionError` reports a delta that gives one key
// to two entities.

import { type DDL, type Delta, findRow, isEqual, parseEntityKey, type Row } from '../dialects/dialect';
import { originUUID } from '../utils';

type State = Pick<DDL, 'entities' | 'key' | '_'>;

// A snapshot as reconstruct reads it. A base snapshot holds the full state of its migration, and a diff snapshot
// holds the deltas that turn the combined state of its parents into the state of its migration.
export type MigrationSnapshot =
	| { id: string; prevIds: string[]; type: 'base'; ddl: Row[] }
	| { id: string; prevIds: string[]; type: 'diff'; deltas: Delta[] };

// Thrown by `applyDeltas` when a delta gives one key to two different entities. `applySnapshot` sets
// `snapshotId`, so that a command can name the migration folder of the delta.
export class KeyCollisionError extends Error {
	snapshotId?: string;

	constructor(message: string) {
		super(`${message} Two migrations gave one name to two different entities.`);
	}
}

// Builds the error for an alter or a rename that `update` refused with `CONFLICT`. `update` restored the
// state, so the state still holds the renamed entity under its old key.
const renameCollision = (state: State, delta: { op: string; key: string; set: Row }) => {
	const [entityType, from] = parseEntityKey(delta.key);
	const to = state.key(entityType, { ...findRow(state, delta.key), ...delta.set });
	return new KeyCollisionError(
		`The ${delta.op} delta moves ${entityType} ${from} to ${to}, and another row of ${entityType} already has the key ${to}.`,
	);
};

// Applies `deltas` to `state` in place. A rename also moves the dependent entities through the edges, and a
// drop removes only its own entity. A drop, an alter or a rename of a missing entity does nothing, and so does
// a create of an equal entity. A merge needs these rules, and they hold outside a merge too. A create with
// other values, or an alter or a rename onto a taken key, throws a `KeyCollisionError`.
export const applyDeltas = <T extends State>(state: T, deltas: Delta[]): T => {
	for (const delta of deltas) {
		if (delta.op === 'create') {
			const { status, data: stored } = state.entities.push(delta.row);
			if (status === 'OK') continue;
			// `stored` holds every field of its entity type, so a field that the delta omits counts as null.
			if (Object.keys(stored).every((field) => isEqual(stored[field], delta.row[field] ?? null))) continue;
			const entityType = stored.entityType;
			throw new KeyCollisionError(
				`The create delta adds ${entityType} ${state.key(entityType, stored)}, and another entity of ${entityType} `
					+ 'with other values already has this key.',
			);
		} else if (delta.op === 'drop') {
			state.entities.delete(delta.key);
		} else {
			const { status } = state.entities.update({ set: delta.set, where: delta.key });
			if (status === 'CONFLICT') throw renameCollision(state, delta);
		}
	}
	return state;
};

// Every snapshot of a migrations folder by id. The map must iterate in folder-name order.
export type SnapshotMap = ReadonlyMap<string, MigrationSnapshot>;

const lookup = (snapshots: SnapshotMap, id: string): MigrationSnapshot => {
	const snapshot = snapshots.get(id);
	if (snapshot) return snapshot;
	throw new Error(
		`Cannot reconstruct snapshot ${id}: it is not in the migrations folder. Check the snapshot id, or restore the migration folder from git.`,
	);
};

// Collects `ids` and all their ancestors. The walk stops at the ids in `known`.
const historyOf = (snapshots: SnapshotMap, ids: string[], known = new Set<string>()): Set<string> => {
	const found = new Set<string>();
	const stack = [...ids];
	while (stack.length) {
		const id = stack.pop()!;
		if (id === originUUID || found.has(id) || known.has(id)) continue;
		found.add(id);
		stack.push(...lookup(snapshots, id).prevIds);
	}
	return found;
};

// Applies the deltas of `snapshot`. A `KeyCollisionError` gets the snapshot id, so that a command can name the
// migration folder.
const applySnapshot = <T extends State>(state: T, snapshot: MigrationSnapshot) => {
	if (snapshot.type !== 'diff') return;
	try {
		applyDeltas(state, snapshot.deltas);
	} catch (e) {
		if (e instanceof KeyCollisionError) e.snapshotId = snapshot.id;
		throw e;
	}
};

// Turns the state of the first parent into the combined state of a merge. It applies the deltas of each
// snapshot that only the other parents reach, in the order of `snapshots`. Every such snapshot is a diff
// snapshot, because the base snapshot is in the history of the first parent.
const applyOtherParents = <T extends State>(state: T, snapshots: SnapshotMap, prevIds: string[]) => {
	const [first, ...others] = prevIds;
	const rest = historyOf(snapshots, others, historyOf(snapshots, [first]));
	for (const [id, snapshot] of snapshots) {
		if (rest.has(id) && snapshot.type === 'diff') applySnapshot(state, snapshot);
	}
};

// Gives the state after snapshot `id`. `snapshots` must iterate in folder-name order, because a merge applies
// the snapshots of its other branches in that order.
export const reconstruct = <T extends State>(
	snapshots: SnapshotMap,
	id: string,
	fromEntities: (entities: Row[]) => T,
): T => {
	// `diffs` collects the diff snapshots on the path of first parents from `id` back to the base snapshot.
	const diffs: MigrationSnapshot[] = [];
	let snapshot = lookup(snapshots, id);
	while (snapshot.type === 'diff') {
		diffs.push(snapshot);
		snapshot = lookup(snapshots, snapshot.prevIds[0]);
	}
	const state = fromEntities(snapshot.ddl);
	for (const it of diffs.reverse()) {
		if (it.prevIds.length > 1) applyOtherParents(state, snapshots, it.prevIds);
		applySnapshot(state, it);
	}
	return state;
};

// Gives the states of the snapshots of a folder to a caller that walks them in folder-name order, and gives
// the same states as `reconstruct` and `startingState`. A snapshot must come after all of its parents.
// `firstParents` holds the first parent of every snapshot of the walk: a stored state is dropped when the last
// snapshot that starts from it has started.
export const stateWalk = <T extends State & { clone: () => T }>(
	snapshots: SnapshotMap,
	firstParents: Iterable<string>,
	fromEntities: (entities: Row[]) => T,
) => {
	const waiting = new Map<string, number>();
	for (const id of firstParents) waiting.set(id, (waiting.get(id) ?? 0) + 1);
	const states = new Map<string, T>();

	// Gives the state that a snapshot with the parents `prevIds` starts from, as a new object.
	const start = (prevIds: string[]): T => {
		const [first = originUUID] = prevIds;
		if (first === originUUID) return fromEntities([]);
		const parent = states.get(first);
		if (!parent) {
			lookup(snapshots, first);
			throw new Error(`Cannot start from snapshot ${first}: the walk did not reach it yet.`);
		}
		const left = waiting.get(first)! - 1;
		waiting.set(first, left);
		if (left === 0) states.delete(first);
		const state = parent.clone();
		if (prevIds.length > 1) applyOtherParents(state, snapshots, prevIds);
		return state;
	};

	// Applies the deltas of `snapshot` to `state`, its starting state, and keeps the result for its children.
	const finish = (snapshot: MigrationSnapshot, state: T): T => {
		applySnapshot(state, snapshot);
		if (waiting.get(snapshot.id)) states.set(snapshot.id, state);
		return state;
	};

	// Gives the state after `snapshot`.
	const next = (snapshot: MigrationSnapshot): T =>
		finish(snapshot, snapshot.type === 'base' ? fromEntities(snapshot.ddl) : start(snapshot.prevIds));

	return { start, finish, next };
};

// Gives the state that a new snapshot with the parents `prevIds` starts from. For several parents it is the
// combined state of the merge. `snapshots` must iterate in folder-name order, as for `reconstruct`.
export const startingState = <T extends State>(
	snapshots: SnapshotMap,
	prevIds: string[],
	fromEntities: (entities: Row[]) => T,
): T => {
	if ((prevIds[0] ?? originUUID) === originUUID) return fromEntities([]);
	const state = reconstruct(snapshots, prevIds[0], fromEntities);
	if (prevIds.length > 1) applyOtherParents(state, snapshots, prevIds);
	return state;
};
