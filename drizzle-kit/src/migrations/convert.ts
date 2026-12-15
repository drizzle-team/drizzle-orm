// `convertMigrations` converts the old full-state snapshots of a migrations folder to base and diff snapshots,
// and checks that each converted state equals its old snapshot. The file also holds the rename resolvers built
// from old rename strings or from rename deltas, `UnsupportedMergeError` and `StateMismatchError`.

import type { Resolver } from '../dialects/common';
import { normalizeDDL } from '../dialects/ddl-canonical';
import { type DDL, type Delta, delta, findRow, parseEntityKey, type Row } from '../dialects/dialect';
import { originUUID } from '../utils';
import { mockResolver } from '../utils/mocks';
import { baseSnapshot, type DeltaFormat, type DeltaSnapshot, diffSnapshot } from './delta-format';
import type { State } from './history';
import { applyDeltas, KeyCollisionError, type MigrationSnapshot, stateWalk } from './reconstruct';

type NamedEntity = { name: string; table?: string; schema?: string };

const nameOf = (row: Row) => [row.schema, row.table, row.name].filter(Boolean).join('.');

// Gives the resolver that `convertMigrations` passes to the diff for every entity type, because an old rename
// string does not say which entity type it renames. Each call keeps the strings whose old name is in `deleted`
// and whose new name is in `created`, because `mockResolver` throws when it finds the old name without the new
// one.
export const renameResolverFromStrings = (renames: string[]) =>
<T extends NamedEntity>(
	it: Parameters<Resolver<T>>[0],
): ReturnType<Resolver<T>> => {
	const deleted = new Set(it.deleted.map(nameOf));
	const created = new Set(it.created.map(nameOf));
	const own = renames.filter((rename) => {
		const [from, to] = rename.split('->');
		return deleted.has(from) && created.has(to);
	});
	return mockResolver<T>(new Set(own))(it);
};

// The resolver type that a dialect's diff takes for each entity type of an old snapshot.
export type RenameResolver = <T extends NamedEntity>(it: Parameters<Resolver<T>>[0]) => ReturnType<Resolver<T>>;

// The entity types whose rows a diff can rename.
export type RenamedEntityType =
	| 'schemas'
	| 'enums'
	| 'sequences'
	| 'policies'
	| 'roles'
	| 'tables'
	| 'columns'
	| 'views'
	| 'uniques'
	| 'indexes'
	| 'checks'
	| 'pks'
	| 'fks';

// Gives the resolver of an entity type, for example `columns`.
export type RenameResolverOf = (type: RenamedEntityType) => RenameResolver;

// Turns the rename deltas of an old migration into rename decisions for a diff, one set per entity type, so
// that a column rename never matches an index or a table. It applies `deltas` to `state` in place.
export const renameResolverFromDeltas = (state: State, deltas: Delta[]): RenameResolverOf => {
	const renames = new Map<string, Set<string>>();
	for (const it of deltas) {
		if (it.op === 'rename') {
			const [type] = parseEntityKey(it.key);
			const row = findRow(state, it.key);
			if (row) {
				renames.set(
					type,
					(renames.get(type) ?? new Set()).add(
						`${nameOf(row)}->${nameOf({ ...row, ...it.set })}`,
					),
				);
			}
		}
		applyDeltas(state, [it]);
	}
	return (type) => <T extends NamedEntity>(it: Parameters<Resolver<T>>[0]) =>
		mockResolver<T>(renames.get(type) ?? new Set())(it);
};

// An old snapshot that `convertMigrations` reads: the full state, the parents and the renames of its migration.
// A snapshot of the delta format has a `type`, and `convertMigrations` keeps it as it is, whatever its version.
export type OldSnapshot<TRow> =
	| { id: string; prevIds: string[]; version: string; type?: undefined; ddl: TRow[]; renames?: string[] }
	| (MigrationSnapshot & { version: string });

const isDeltaFormat = <T extends OldSnapshot<unknown>>(snapshot: T): snapshot is Extract<T, MigrationSnapshot> =>
	snapshot.type !== undefined;

// Thrown when the branches of an old merge gave one name to two different entities. The combined state of such
// a merge cannot be reconstructed.
export class UnsupportedMergeError extends Error {
	constructor(readonly folder: string, cause: KeyCollisionError) {
		super(`the merge in migration ${folder} cannot be reconstructed. ${cause.message}`, { cause });
	}
}

// Thrown when the state after a converted snapshot differs from the state that its old snapshot holds.
// `entity` names the first entity that differs.
export class StateMismatchError extends Error {
	constructor(readonly folder: string, readonly entity: string) {
		super(`the state of migration ${folder} differs from its old snapshot at ${entity}`);
	}
}

const entityName = (json: string) => {
	const row = JSON.parse(json);
	return `${row.entityType} ${nameOf(row)}`;
};

// Gives the name of the first entity that differs between two states, or undefined when they are equal.
const stateDifference = (expected: Pick<DDL, 'entities'>, reconstructed: Pick<DDL, 'entities'>) => {
	const [a, b] = [normalizeDDL(expected.entities.list()), normalizeDDL(reconstructed.entities.list())];
	const [inA, inB] = [new Set(a), new Set(b)];
	const differing = a.find((it) => !inB.has(it)) ?? b.find((it) => !inA.has(it));
	return differing === undefined ? undefined : entityName(differing);
};

// Converts the snapshots of a migrations folder to the delta format. `files` must be in folder-name order.
// Every converted snapshot is built from the states of the snapshots that come before it, so a merge starts
// from the combined state of its parents.
export const convertMigrations = async <
	TEntities extends Record<string, Row>,
	TVersion extends string,
	TDialect extends string,
	TOld extends OldSnapshot<Row>,
>(
	files: { folder: string; snapshot: TOld }[],
	format: DeltaFormat<DDL<TEntities>> & { version: TVersion; snapshotDialect: TDialect },
): Promise<(DeltaSnapshot<TEntities[keyof TEntities], TVersion, TDialect> | Extract<TOld, MigrationSnapshot>)[]> => {
	type TState = DDL<TEntities>;
	type TSnapshot = DeltaSnapshot<TEntities[keyof TEntities], TVersion, TDialect>;
	const storedRows = (rows: Row[], state: TState) => format.up.normalizeRows?.(rows, state) ?? rows;
	// Builds the footprints of a converted snapshot from its starting state and its deltas. The rename deltas
	// become the rename decisions. `keepGeneratedNames` is false, so in a dialect whose diff reads the flag, a
	// drop and a create of a constraint stay two footprints, as in the SQL that drizzle-kit wrote for the
	// migration. `diff` changes both states that it gets, so `from` and `to` are separate clones of `start`.
	const footprintsOfDeltas = async (start: TState, deltas: Delta[]) => {
		const from = start.clone();
		const to = start.clone();
		const { groupedStatements } = await format.diff(
			from,
			to,
			renameResolverFromDeltas(to, deltas),
			{ keepGeneratedNames: false },
		);
		return format.footprintsOf(groupedStatements);
	};

	// Only an old snapshot needs the states of the snapshots before it, so a folder without one is not replayed.
	const kept = files.map((it) => it.snapshot).filter(isDeltaFormat);
	if (kept.length === files.length) return kept;

	const folderOf = new Map(files.map((it) => [it.snapshot.id, it.folder]));
	// `prevIds` puts the parent with the newest folder name first, as generate does for a merge.
	const prevIdsOf = (snapshot: OldSnapshot<unknown>) =>
		isDeltaFormat(snapshot)
			? snapshot.prevIds
			: snapshot.prevIds.filter((id) => id && id !== originUUID).sort((a, b) =>
				folderOf.get(a)! > folderOf.get(b)! ? -1 : 1
			);
	// The walk replays the snapshots of a merge in the order of this map, so it gets every snapshot in folder order.
	const snapshots = new Map<string, MigrationSnapshot>();
	const converted = new Map<string, TSnapshot>();
	const walk = stateWalk(
		snapshots,
		files.map((it) => prevIdsOf(it.snapshot)[0] ?? originUUID),
		format.fromEntities,
	);
	for (const { snapshot } of files) {
		if (snapshot.type !== undefined) {
			snapshots.set(snapshot.id, snapshot);
			walk.next(snapshot);
			continue;
		}
		const prevIds = prevIdsOf(snapshot);
		if (prevIds.length === 0) {
			const state = format.fromEntities(snapshot.ddl);
			const creates: Delta[] = state.entities.list().map((row) => ({ op: 'create', row }));
			const footprints = await footprintsOfDeltas(format.fromEntities([]), creates);
			const base = baseSnapshot(format, snapshot.id, [originUUID], footprints, state.entities.list());
			snapshots.set(snapshot.id, base);
			converted.set(snapshot.id, base);
			walk.next(base);
			continue;
		}
		let start: TState;
		try {
			start = walk.start(prevIds);
		} catch (e) {
			if (e instanceof KeyCollisionError) throw new UnsupportedMergeError(folderOf.get(snapshot.id)!, e);
			throw e;
		}
		// `diff` changes both states that it gets, so `from` and `to` must not share rows with `start` or with
		// `snapshot.ddl`.
		const from = start.clone();
		const to = format.fromEntities(structuredClone(snapshot.ddl));
		const resolver = renameResolverFromStrings(snapshot.renames ?? []);
		const { deltas } = await format.diff(from, to, () => resolver);
		// The diff keeps the names of the starting state. The extra deltas restore the names that the file
		// stores, because the two can differ after a table rename or in a merge.
		deltas.push(...delta(to, format.fromEntities(storedRows(snapshot.ddl, to))));
		const diff = diffSnapshot(format, snapshot.id, prevIds, await footprintsOfDeltas(start, deltas), deltas);
		snapshots.set(snapshot.id, diff);
		converted.set(snapshot.id, diff);
		const state = walk.finish(diff, start);
		const entity = stateDifference(
			format.fromEntities(storedRows(snapshot.ddl, state)),
			state,
		);
		if (entity !== undefined) throw new StateMismatchError(folderOf.get(snapshot.id)!, entity);
	}
	return files.map(({ snapshot }) => (isDeltaFormat(snapshot) ? snapshot : converted.get(snapshot.id)!));
};
