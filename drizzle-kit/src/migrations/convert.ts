// `convertMigrations` converts the old full-state snapshots of a migrations folder to base and diff snapshots.
// The file also holds the rename resolvers built from old rename strings or from rename deltas, and
// `UnsupportedMergeError`.

import type { Footprint } from '../commutativity/engine';
import type { Resolver } from '../dialects/common';
import { type DDL, type Delta, delta, findRow, parseEntityKey, type Row } from '../dialects/dialect';
import { originUUID } from '../utils';
import { mockResolver } from '../utils/mocks';
import type { DeltaSnapshot } from './delta-format';
import { applyDeltas, KeyCollisionError, type MigrationSnapshot, stateWalk } from './reconstruct';

type State = Pick<DDL, 'entities' | 'key' | '_'>;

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

const isDeltaFormat = (snapshot: OldSnapshot<unknown>): snapshot is MigrationSnapshot & { version: string } =>
	snapshot.type !== undefined;

export type ConversionDialect<
	TVersion extends string,
	TDialect extends string,
	TEntities extends Record<string, Row>,
	TGrouped,
> = {
	version: TVersion;
	dialect: TDialect;
	fromEntities: (entities: TEntities[keyof TEntities][]) => DDL<TEntities>;
	// Gives the rows of an old snapshot with the generated names that `state` holds, when the two can differ.
	// Without it, the conversion writes the rows as they are.
	normalizeRows?: (rows: TEntities[keyof TEntities][], state: DDL<TEntities>) => TEntities[keyof TEntities][];
	// Runs the diff of the dialect. `keepGeneratedNames` is the option of the same name of a diff that has it.
	diff: (
		from: DDL<TEntities>,
		to: DDL<TEntities>,
		resolverOf: RenameResolverOf,
		keepGeneratedNames: boolean,
	) => Promise<{ deltas: Delta[]; groupedStatements: TGrouped[] }>;
	footprintsOf: (grouped: TGrouped[]) => Footprint[];
};

// Thrown when the branches of an old merge gave one name to two different entities. The combined state of such
// a merge cannot be reconstructed.
export class UnsupportedMergeError extends Error {
	constructor(readonly folder: string, cause: KeyCollisionError) {
		super(`the merge in migration ${folder} cannot be reconstructed. ${cause.message}`, { cause });
	}
}

// Converts the snapshots of a migrations folder to the delta format. `files` must be in folder-name order.
// Every converted snapshot is built from the states of the snapshots that come before it, so a merge starts
// from the combined state of its parents.
export const convertMigrations = async <
	TVersion extends string,
	TDialect extends string,
	TEntities extends Record<string, Row>,
	TGrouped,
>(
	files: { folder: string; snapshot: OldSnapshot<TEntities[keyof TEntities]> }[],
	description: ConversionDialect<TVersion, TDialect, TEntities, TGrouped>,
): Promise<(DeltaSnapshot<TEntities[keyof TEntities], TVersion, TDialect> | MigrationSnapshot)[]> => {
	type TState = DDL<TEntities>;
	type TSnapshot = DeltaSnapshot<TEntities[keyof TEntities], TVersion, TDialect>;
	const storedRows = (rows: TEntities[keyof TEntities][], state: TState) =>
		description.normalizeRows?.(rows, state) ?? rows;
	// Builds the footprints of a converted snapshot from its starting state and its deltas. The rename deltas
	// become the rename decisions. `keepGeneratedNames` is false, so a drop and a create of a constraint stay two
	// footprints, as in the SQL that drizzle-kit wrote for the migration. `diff` changes both states that it
	// gets, so `from` and `to` are separate clones of `start`.
	const footprintsOfDeltas = async (start: TState, deltas: Delta[]) => {
		const from = start.clone();
		const to = start.clone();
		const { groupedStatements } = await description.diff(from, to, renameResolverFromDeltas(to, deltas), false);
		return description.footprintsOf(groupedStatements);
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
	const converted = new Map<string, TSnapshot | MigrationSnapshot>();
	const walk = stateWalk(
		converted,
		files.map((it) => prevIdsOf(it.snapshot)[0] ?? originUUID),
		description.fromEntities,
	);
	for (const { snapshot } of files) {
		if (isDeltaFormat(snapshot)) {
			converted.set(snapshot.id, snapshot);
			walk.next(snapshot);
			continue;
		}
		const header = { version: description.version, dialect: description.dialect, id: snapshot.id } as const;
		const prevIds = prevIdsOf(snapshot);
		if (prevIds.length === 0) {
			const state = description.fromEntities(snapshot.ddl);
			const creates: Delta[] = state.entities.list().map((row) => ({ op: 'create', row }));
			const base: TSnapshot = {
				type: 'base',
				...header,
				prevIds: [originUUID],
				footprints: await footprintsOfDeltas(description.fromEntities([]), creates),
				ddl: state.entities.list(),
			};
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
		const to = description.fromEntities(structuredClone(snapshot.ddl));
		const resolver = renameResolverFromStrings(snapshot.renames ?? []);
		const { deltas } = await description.diff(from, to, () => resolver, true);
		// The diff keeps the names of the starting state. The extra deltas restore the names that the file
		// stores, because the two can differ after a table rename or in a merge.
		deltas.push(...delta(to, description.fromEntities(storedRows(snapshot.ddl, to))));
		const diff: TSnapshot = {
			type: 'diff',
			...header,
			prevIds,
			footprints: await footprintsOfDeltas(start, deltas),
			deltas,
		};
		converted.set(snapshot.id, diff);
		walk.finish(diff, start);
	}
	return files.map((it) => converted.get(it.snapshot.id)!);
};
