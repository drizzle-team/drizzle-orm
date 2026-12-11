// Orders the renames and schema moves of objects so that no statement takes a name that another object still
// holds. `renamesAndMoves` builds the statements of each object with its `NameStep`, and `orderByFreedNames`
// orders them. Renames that take each other's names in a circle throw `UnsupportedSchemaChangeError`.

import { UnsupportedSchemaChangeError } from '../../cli/cli-error';

// The names that a statement frees and takes in a namespace where two objects cannot have one name. `after`
// is the statement that must run first, when both statements change one object.
export type NameStep<T> = { frees: string[]; takes: string[]; after?: T };

type Point = { schema: string; name: string };

export const relationName = (schema: string, name: string) => `"${schema}"."${name}"`;

const nameOf = (point: Point) => relationName(point.schema, point.name);

// Builds the renames and the moves of the objects that get a new name, a new schema or both, and records
// their steps. An object that gets both passes through a middle name: its new name in its old schema when the
// rename runs first, or its old name in its new schema when the move runs first. `namesBefore` has the names that
// are taken when these statements run, and `namesAfter` has the names at the end. The usual order changes only
// when its middle name is in both sets and the other middle name is in neither.
export const renamesAndMoves = <E extends { from: Point; to: Point }, T>(
	list: E[],
	{ usualOrder, namesBefore, namesAfter }: {
		usualOrder: 'rename-first' | 'move-first';
		namesBefore: Set<string>;
		namesAfter: Set<string>;
	},
	steps: Map<T, NameStep<T>>,
	rename: (it: E, from: Point, to: Point) => T,
	move: (it: E, from: Point, to: Point) => T,
): [renames: T[], moves: T[]] => {
	const usualMovesFirst = usualOrder === 'move-first';
	const renames: T[] = [];
	const moves: T[] = [];
	for (const it of list) {
		const { from, to } = it;
		if (from.name === to.name || from.schema === to.schema) {
			const statement = from.name === to.name ? move(it, from, to) : rename(it, from, to);
			(from.name === to.name ? moves : renames).push(statement);
			steps.set(statement, { frees: [nameOf(from)], takes: [nameOf(to)] });
			continue;
		}

		const renameMiddle = { schema: from.schema, name: to.name };
		const moveMiddle = { schema: to.schema, name: from.name };
		const [usualMiddle, otherMiddle] = usualMovesFirst ? [moveMiddle, renameMiddle] : [renameMiddle, moveMiddle];
		const [usualName, otherName] = [nameOf(usualMiddle), nameOf(otherMiddle)];
		const isUsualHeld = namesBefore.has(usualName) && namesAfter.has(usualName);
		const movesFirst = usualMovesFirst
			!== (isUsualHeld && !namesBefore.has(otherName) && !namesAfter.has(otherName));
		const middle = movesFirst ? moveMiddle : renameMiddle;
		const renameStatement = movesFirst ? rename(it, middle, to) : rename(it, from, middle);
		const moveStatement = movesFirst ? move(it, from, middle) : move(it, middle, to);
		const [first, second] = movesFirst ? [moveStatement, renameStatement] : [renameStatement, moveStatement];
		steps.set(first, { frees: [nameOf(from)], takes: [nameOf(middle)] });
		steps.set(second, { frees: [nameOf(middle)], takes: [nameOf(to)], after: first });
		renames.push(renameStatement);
		moves.push(moveStatement);
	}
	return [renames, moves];
};

// Delays each statement of `steps` until every statement that frees a name it takes has run. Other statements
// keep their order. Throws when statements wait for each other in a circle, for example when two objects swap
// their names.
export const orderByFreedNames = <T>(statements: T[], steps: Map<T, NameStep<T>>): T[] => {
	const stepStatements = statements.filter((it) => steps.has(it));
	const done = new Set<T>();
	const isReady = (statement: T) => {
		const step = steps.get(statement);
		if (!step) return true;
		return stepStatements.every((other) => {
			if (other === statement || done.has(other)) return true;
			const otherStep = steps.get(other)!;
			if (step.after === other) return false;
			return otherStep.after === statement || !step.takes.some((name) => otherStep.frees.includes(name));
		});
	};

	const ordered: T[] = [];
	const pending: T[] = [];
	const emit = (statement: T) => {
		ordered.push(statement);
		done.add(statement);
	};
	for (const statement of statements) {
		if (!isReady(statement)) {
			pending.push(statement);
			continue;
		}
		emit(statement);
		for (let idx = pending.findIndex(isReady); idx !== -1; idx = pending.findIndex(isReady)) {
			emit(pending.splice(idx, 1)[0]!);
		}
	}

	if (pending.length > 0) {
		const names = [...new Set(pending.flatMap((it) => steps.get(it)!.takes))].sort();
		throw new UnsupportedSchemaChangeError({ kind: 'rename_cycle', names });
	}
	return ordered;
};
