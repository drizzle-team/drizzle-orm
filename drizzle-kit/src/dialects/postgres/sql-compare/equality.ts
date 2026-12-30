import type { AstNode } from 'open-grammar/postgres/query';

/** What a field of a node can hold. */
type FieldValue = AstNode | string | number | boolean | null | readonly FieldValue[];

/** The two nodes that hold the compared values, and the field of both nodes that holds them. */
export interface Place {
	readonly left: AstNode;
	readonly right: AstNode;
	readonly field: string;
}

/**
 * The function compares two nodes. The place is null for the two whole trees. A null result means that the kind and the
 * fields of the nodes give the answer.
 */
export type NodeComparison = (left: AstNode, right: AstNode, place: Place | null) => boolean | null;

/** True for the fields `start` and `end`, which hold the position of a node in the text. */
const isPosition = (field: string): boolean => field === 'start' || field === 'end';

/** The fields of a node with their values, by field name. */
const fieldsOf = (node: AstNode): Map<string, FieldValue> => new Map(Object.entries(node));

/**
 * True if the two values have the same content. The positions of the nodes do not count. The function asks `compareNodes`
 * about each pair of nodes first. Without `compareNodes`, every other difference counts.
 */
export function isSameTree(
	left: FieldValue,
	right: FieldValue,
	compareNodes?: NodeComparison,
	place: Place | null = null,
): boolean {
	if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return left === right;
	if ('kind' in left && 'kind' in right) {
		const result = compareNodes?.(left, right, place) ?? null;
		if (result !== null) return result;
		if (left.kind !== right.kind) return false;
		const rightFields = fieldsOf(right);
		return [...fieldsOf(left)].every(([field, value]) =>
			isPosition(field) || isSameTree(value, rightFields.get(field) ?? null, compareNodes, { left, right, field })
		);
	}
	if ('kind' in left || 'kind' in right) return false;
	return left.length === right.length
		&& left.every((item, index) => isSameTree(item, right[index], compareNodes, place));
}
