import { basename, dirname } from 'path';
import { originUUID } from '../utils';
import type { ConflictTarget, NonCommutativityReport, UnifiedBranchConflict } from './types';

export type SnapshotHeader = {
	id: string;
	prevIds: string[];
};

export type ParsedSnapshotInput<TSnapshot extends SnapshotHeader = SnapshotHeader> = {
	path: string;
	snapshot: TSnapshot;
};

// What one statement writes, reads and shares, as lists of nodes, with the kind and the target of the statement
// for the report. Two footprints of two branches conflict when one writes a node that the other writes, shares or
// reads, or when one shares a node that the other reads. Two shared writes and two reads do not conflict. A shared
// write is for a fact that several objects guarantee: a drop of a unique constraint and a drop of a unique index
// on the same columns do not conflict, and either of them conflicts with a new foreign key that reads the
// uniqueness of those columns.
// `sqlHash` is set only for a statement whose SQL is idempotent. Two footprints with one
// `sqlHash` are the same change on two branches, and they do not conflict with each other.
// Nodes are opaque strings that the dialect builds; the engine only compares them.
export type Footprint = {
	statementType: string;
	statementTarget: [kind: string, firstNamePart: string, ...restNameParts: string[]];
	writes: string[];
	reads?: string[];
	sharedWrites?: string[];
	sqlHash?: string;
};

function leafIdsOf(nodes: Record<string, { prevIds: string[] }>): string[] {
	const parents = new Set(Object.values(nodes).flatMap((it) => it.prevIds));
	return Object.keys(nodes).filter((id) => !parents.has(id));
}

function ancestorsOf(
	nodes: Record<string, { prevIds: string[] }>,
	startId: string,
	cache: Map<string, Set<string>>,
): Set<string> {
	const cached = cache.get(startId);
	if (cached) return cached;

	const result = new Set<string>();
	const stack: string[] = [startId];
	while (stack.length) {
		const id = stack.pop()!;
		if (result.has(id)) continue;
		const node = nodes[id];
		// ORIGIN sentinel ids (and any id without a snapshot) are not real
		// ancestor nodes, so they never qualify as a composition base.
		if (!node) continue;
		result.add(id);
		for (const prev of node.prevIds) stack.push(prev);
	}

	cache.set(startId, result);
	return result;
}

/**
 * Lowest common ancestor of a set of leaves in the snapshot DAG.
 *
 * Returns the deepest node that is an ancestor (inclusive of itself) of every
 * leaf, i.e. the most recent point the open heads still share. Used as the merge
 * base so that segments already collapsed by a merge node below it are not
 * replayed. Returns `null` when the leaves share no real-node ancestor (their
 * only common ancestor is the ORIGIN sentinel), in which case the caller falls
 * back to the dry snapshot.
 *
 * For two leaves, this node is their fork point. `detectBranchConflicts` reports
 * it as the parent of a conflict, and it reports ORIGIN when the result is `null`.
 */
function lowestCommonAncestor(
	nodes: Record<string, { prevIds: string[] }>,
	leafIds: string[],
): string | null {
	const cache = new Map<string, Set<string>>();

	let common: Set<string> | null = null;
	for (const leafId of leafIds) {
		const ancestors = ancestorsOf(nodes, leafId, cache);
		if (common === null) {
			common = new Set(ancestors);
			continue;
		}
		for (const id of common) {
			if (!ancestors.has(id)) common.delete(id);
		}
		if (common.size === 0) return null;
	}
	if (!common || common.size === 0) return null;

	// The lowest common ancestor is the common ancestor whose own ancestor set
	// contains every other common ancestor (the deepest one). Prefer the
	// candidate reaching the most ancestors to break ties deterministically.
	let best: string | null = null;
	let bestSize = -1;
	for (const candidate of common) {
		const candidateAncestors = ancestorsOf(nodes, candidate, cache);
		const containsAllCommon = [...common].every((id) => candidateAncestors.has(id));
		if (containsAllCommon && candidateAncestors.size > bestSize) {
			best = candidate;
			bestSize = candidateAncestors.size;
		}
	}
	if (best !== null) return best;

	// Diamond history with no single deepest common ancestor: fall back to the
	// common ancestor closest to the leaves (largest ancestor set).
	for (const candidate of common) {
		const size = ancestorsOf(nodes, candidate, cache).size;
		if (size > bestSize) {
			best = candidate;
			bestSize = size;
		}
	}
	return best;
}

const isSameChange = (a: Footprint, b: Footprint) =>
	a.sqlHash !== undefined && a.statementType === b.statementType && a.sqlHash === b.sqlHash;

// Returns a footprint of one branch and a footprint of the other branch that conflict, or undefined. A write or
// a shared write of one branch conflicts with a write or a read of the same node on the other branch, so the
// search runs in both directions to cover every case in `Footprint`.
export const findConflict = (a: Footprint[], b: Footprint[]) => {
	const firstConflict = (from: Footprint[], to: Footprint[]) => {
		const touching = new Map<string, Footprint[]>();
		for (const footprint of to) {
			for (const node of [...footprint.writes, ...(footprint.reads ?? [])]) {
				const list = touching.get(node);
				if (list) list.push(footprint);
				else touching.set(node, [footprint]);
			}
		}
		for (const footprint of from) {
			for (const node of [...footprint.writes, ...(footprint.sharedWrites ?? [])]) {
				const others = touching.get(node) ?? [];
				for (let idx = others.length - 1; idx >= 0; idx--) {
					if (!isSameChange(footprint, others[idx])) return { left: footprint, right: others[idx] };
				}
			}
		}
	};
	return firstConflict(a, b) ?? firstConflict(b, a);
};

// Turns a stored target into the target of the report. The last name is the name of the target, and the names
// before it are its schema and its table.
export const conflictTargetOf = ([kind, ...names]: Footprint['statementTarget']): ConflictTarget => {
	const name = names[names.length - 1];
	if (names.length === 3) return { kind, schema: names[0], table: names[1], name };
	if (names.length === 2) return { kind, schema: names[0], name };
	return { kind, name };
};

// Gives the description of a footprint for the report of `check`. A constraint, a policy and a privilege target
// their table, so only a statement type that ends in `_table` names a statement on the table itself.
export const describeFootprint = ({ statementType: action, statementTarget }: Footprint) => {
	const target = conflictTargetOf(statementTarget);
	const { kind, name } = target;
	let description = `${action} on ${name} table`;
	if (kind === 'role' || kind === 'schema') {
		description = `${action}: ${name} ${kind}`;
	} else if (kind === 'index' || kind === 'column') {
		description = `${action}: ${name} on ${target.table} table`;
	} else if (['enum', 'sequence', 'view'].includes(kind) || (kind === 'table' && action.endsWith('_table'))) {
		// A dialect without schemas, such as mysql, stores an empty schema part.
		description = target.schema === ''
			? `${action}: ${name} ${kind}`
			: `${action}: ${name} in ${target.schema || 'schema'} schema`;
	}
	return { description, target, action };
};

// Finds the conflicts between every pair of leaves of a folder with the delta format. The branch of a leaf is the
// part of its history that the other leaf does not have. Every footprint of the branch counts, so a change that a
// later snapshot of the same branch reverts still conflicts.
export const detectBranchConflicts = (
	snapshots: ParsedSnapshotInput<SnapshotHeader & { footprints: Footprint[] }>[],
): NonCommutativityReport => {
	const nodes: Record<string, { prevIds: string[]; folderPath: string; footprints: Footprint[] }> = {};
	const sources = new Map<Footprint, string>();
	for (const { path, snapshot } of snapshots) {
		nodes[snapshot.id] = { prevIds: snapshot.prevIds, folderPath: dirname(path), footprints: snapshot.footprints };
	}
	for (const [id, node] of Object.entries(nodes)) {
		for (const footprint of node.footprints) sources.set(footprint, id);
	}

	const histories = new Map<string, Set<string>>();
	const conflicts: UnifiedBranchConflict[] = [];
	const leafIds = leafIdsOf(nodes);
	for (let i = 0; i < leafIds.length; i++) {
		for (let j = i + 1; j < leafIds.length; j++) {
			const [x, y] = [leafIds[i], leafIds[j]];
			const historyX = ancestorsOf(nodes, x, histories);
			const historyY = ancestorsOf(nodes, y, histories);
			// `branchX` and `branchY` keep the key order of `nodes`, which is folder-name order. A child sorts
			// after its parent, so each branch lists its snapshots in the order that migrate runs them.
			const branchX = Object.keys(nodes).filter((id) => historyX.has(id) && !historyY.has(id));
			const branchY = Object.keys(nodes).filter((id) => historyY.has(id) && !historyX.has(id));

			const found = findConflict(
				branchX.flatMap((id) => nodes[id].footprints),
				branchY.flatMap((id) => nodes[id].footprints),
			);
			if (!found) continue;

			// `found.left` can come from either branch. Its snapshot in `sources` tells which one.
			const [footprintX, footprintY] = historyX.has(sources.get(found.left)!)
				? [found.left, found.right]
				: [found.right, found.left];
			const describeLeafBranch = (branch: string[], footprint: Footprint) => {
				const sourceId = sources.get(footprint)!;
				const source = { id: sourceId, path: nodes[sourceId].folderPath };
				const { description, target, action } = describeFootprint(footprint);
				return {
					chain: branch.map((id) => ({ id, path: nodes[id].folderPath })),
					statementDescription: `${description} (${basename(source.path)})`,
					target,
					action,
					source,
				};
			};
			const forkId = lowestCommonAncestor(nodes, [x, y]);
			conflicts.push({
				parentId: forkId ?? originUUID,
				parentPath: forkId ? nodes[forkId].folderPath : undefined,
				branchA: describeLeafBranch(branchX, footprintX),
				branchB: describeLeafBranch(branchY, footprintY),
			});
		}
	}
	return { conflicts, leafNodes: leafIds };
};
