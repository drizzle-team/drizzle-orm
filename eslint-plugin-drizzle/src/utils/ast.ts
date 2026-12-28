import type { TSESTree } from '@typescript-eslint/utils';

export const resolveMemberExpressionPath = (node: TSESTree.MemberExpression) => {
	let objectExpression = node.object;
	let fullName = '';

	const addToFullName = (name: string) => {
		const prefix = fullName ? '.' : '';
		fullName = `${name}${prefix}${fullName}`;
	};

	while (objectExpression) {
		if (objectExpression.type === 'MemberExpression') {
			if (objectExpression.property.type === 'Identifier') {
				addToFullName(objectExpression.property.name);
			}
			objectExpression = objectExpression.object;
		} else if (objectExpression.type === 'CallExpression' && objectExpression.callee.type === 'Identifier') {
			addToFullName(`${objectExpression.callee.name}(...)`);
			break;
		} else if (objectExpression.type === 'CallExpression' && objectExpression.callee.type === 'MemberExpression') {
			if (objectExpression.callee.property.type === 'Identifier') {
				addToFullName(`${objectExpression.callee.property.name}(...)`);
			}
			objectExpression = objectExpression.callee.object;
		} else if (objectExpression.type === 'Identifier') {
			addToFullName(objectExpression.name);
			break;
		} else if (objectExpression.type === 'ThisExpression') {
			addToFullName('this');
			break;
		} else {
			break;
		}
	}

	return fullName;
};

/**
 * Checks whether a `MemberExpression` like `db.delete` (or `db.update(...).set`) is
 * followed by a `.where()` call anywhere further up its call chain, e.g.
 * `db.delete(users).where(...)` or `db.update(t).set({...}).from(...).where(...)`.
 */
export const isFollowedByWhere = (node: TSESTree.MemberExpression): boolean => {
	let member = node;
	while (true) {
		const call: TSESTree.Node | undefined = member.parent;
		// Ascend only through a call of this member, not a call that receives
		// the query as an argument.
		if (!call || call.type !== 'CallExpression' || call.callee !== member) {
			return false;
		}
		if (
			(!member.computed && member.property.type === 'Identifier' && member.property.name === 'where')
			|| (member.computed && member.property.type === 'Literal' && member.property.value === 'where')
		) {
			return true;
		}
		const next: TSESTree.Node | undefined = call.parent;
		// A member must access the returned query object, not use it as its
		// computed property key.
		if (!next || next.type !== 'MemberExpression' || next.object !== call) {
			return false;
		}
		member = next;
	}
};
