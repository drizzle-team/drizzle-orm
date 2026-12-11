import * as node from '../../commutativity/footprint';
import { footprintBuilder, type StatementRule } from '../../commutativity/footprint';
import type { ForeignKey, Index, TableFull } from './ddl';
import { namesIn, type ViewDependencies } from './grammar';
import type { JsonStatement } from './statements';

// The footprint rule of each sqlite statement. SQLite has no schemas, so the schema part of every target is
// empty. Tables, views and indexes share one namespace, `rel`. A primary key, a unique constraint, a foreign key
// and a check exist only inside the definition of their table, so they have no nodes of their own: the statement
// that changes one of them recreates the table.
// SQLite compares names without case, so every node holds its names in lower case.
const lower = (p: string[]) => p.map((it) => it.toLowerCase());
const self = (k: string, ...p: string[]) => node.self(k, ...lower(p));
const name = (k: string, ...p: string[]) => node.name(k, ...lower(p));
const exist = (k: string, ...p: string[]) => node.exist(k, ...lower(p));
const created = (k: string, ...p: string[]) => [self(k, ...p), name(k, ...p), exist(k, ...p), ...shared(k, p)];
const endpoint = (k: string, ...p: string[]) => [self(k, ...p), name(k, ...p), ...shared(k, p)];
const shared = (k: string, p: string[]) => (k === 'col' ? [] : [name('rel', ...p)]);
const nref = name; // name reference (broken by a rename or a drop)
const eref = exist; // cascade reference (broken only by a drop)
const underTable = (table: string) => [nref('tbl', table)];
// The names in a text of `table`, such as a generated column, an index expression or a check, read as columns of
// the table. A name that is not a column gives a node that no statement writes.
const textColumns = (table: string, text: string | null | undefined) =>
	text ? namesIn(text).map((it) => nref('col', table, it)) : [];
// SQLite does not check the target of a foreign key when it creates the key. A later rename of the target changes
// the text of the key, so the two orders end at different schemas. A recreate of the target keeps its name and
// leaves the key as it is, so the key reads the relation name, which a recreate does not write.
const fkReads = (fks: (ForeignKey | null)[]) =>
	fks.flatMap((fk) =>
		fk
			? [
				nref('rel', fk.tableTo),
				...fk.columnsTo.map((c) => nref('col', fk.tableTo, c)),
				uniqueKey(fk.tableTo, fk.columnsTo),
			]
			: []
	);
// A foreign key needs a primary key, a unique constraint or a unique index on the columns that it references.
// Without one, SQLite refuses every write to the table of the key. A drop of such a key shares the write, because
// another key on the same columns can still serve the foreign key.
const uniqueKey = (table: string, columns: string[]) => exist('unique', table, ...[...columns].sort());
const indexColumns = (index: Index) => index.columns.map((it) => it.value);
const uniqueKeysOf = (table: TableFull) =>
	[
		...(table.pk ? [table.pk.columns] : []),
		...table.uniques.map((it) => it.columns),
		...table.indexes.filter((it) => it.isUnique && !it.where && it.columns.every((c) => !c.isExpression)).map(
			indexColumns,
		),
	].map((columns) => uniqueKey(table.name, columns));
const tableReads = (table: TableFull) => [
	...fkReads(table.fks),
	...table.columns.flatMap((it) => textColumns(table.name, it.generated?.as)),
	...table.checks.flatMap((it) => textColumns(table.name, it.value)),
];
const viewReads = (dependencies: ViewDependencies) => [
	...dependencies.tables.flatMap(underTable),
	...dependencies.views.map((it) => nref('view', it)),
	...dependencies.columns.map((it) => nref('col', it.table, it.name)),
];

const ruleOf = (s: JsonStatement): StatementRule => {
	switch (s.type) {
		case 'create_table':
			return { target: ['table', '', s.table.name], writes: created('tbl', s.table.name), reads: tableReads(s.table) };
		case 'drop_table':
			return { target: ['table', '', s.tableName], writes: created('tbl', s.tableName) };
		case 'rename_table':
			return { target: ['table', '', s.from], writes: [...endpoint('tbl', s.from), ...endpoint('tbl', s.to)] };
		// The SQL creates the table again under a temporary name, copies the rows, drops the old table and renames
		// the new one. The drop also drops every index of the table, and the rename fails while a view reads the
		// table. So the statement conflicts with every statement on the table and with every view that reads it.
		// A column that the recreate removes is dropped, so a foreign key of another table to it conflicts.
		// The SQL copies only the columns that the table had before the change and that were not generated. So a
		// second run resets the values of every other plain column, and the statement can run twice only when it
		// has no such column.
		case 'recreate_table': {
			const table = s.to.name;
			const removed = s.from.columns.filter((it) => !s.to.columns.some((column) => column.name === it.name));
			const isCopied = (name: string) => s.from.columns.some((it) => it.name === name && !it.generated);
			const losesValues = s.to.columns.some((it) => !it.generated && !isCopied(it.name));
			const keptKeys = new Set(uniqueKeysOf(s.to));
			return {
				target: ['table', '', table],
				writes: [
					self('tbl', table),
					name('tbl', table),
					exist('tbl', table),
					name('rel', `__new_${table}`),
					...removed.flatMap((it) => created('col', table, it.name)),
				],
				reads: tableReads(s.to),
				sharedWrites: uniqueKeysOf(s.from).filter((it) => !keptKeys.has(it)),
				idempotent: !losesValues,
			};
		}

		case 'add_column':
		case 'recreate_column': {
			const { table, name: column } = s.column;
			return {
				target: ['column', '', table, column],
				writes: created('col', table, column),
				reads: [...underTable(table), ...textColumns(table, s.column.generated?.as), ...fkReads([s.fk])],
				// DROP COLUMN and ADD COLUMN give the same column on a second run.
				idempotent: s.type === 'recreate_column',
			};
		}
		case 'drop_column':
			return {
				target: ['column', '', s.column.table, s.column.name],
				writes: created('col', s.column.table, s.column.name),
				reads: underTable(s.column.table),
			};
		case 'rename_column':
			return {
				target: ['column', '', s.table, s.from],
				writes: [...endpoint('col', s.table, s.from), ...endpoint('col', s.table, s.to)],
				reads: underTable(s.table),
			};

		case 'create_index': {
			const { table, name: index, columns, where } = s.index;
			return {
				target: ['index', '', table, index],
				writes: created('idx', index),
				reads: [
					...underTable(table),
					...columns.flatMap((it) => it.isExpression ? textColumns(table, it.value) : [nref('col', table, it.value)]),
					...textColumns(table, where),
				],
			};
		}
		// DROP INDEX names only the index, so SQLite runs it after a rename of the table. The snapshot stores the drop
		// under the table name, so the drop still reads that name, and a rename of the table conflicts with it. A
		// rename of a column does not change what the snapshot stores, so the drop only needs the column to exist.
		case 'drop_index': {
			const { table, name: index, columns } = s.index;
			return {
				target: ['index', '', table, index],
				writes: created('idx', index),
				reads: [
					...underTable(table),
					...columns.filter((it) => !it.isExpression).map((it) => eref('col', table, it.value)),
				],
				sharedWrites: s.index.isUnique ? [uniqueKey(table, indexColumns(s.index))] : [],
			};
		}

		case 'create_view':
			return {
				target: ['view', '', s.view.name],
				writes: created('view', s.view.name),
				reads: viewReads(s.dependencies),
			};
		case 'drop_view':
			return { target: ['view', '', s.view.name], writes: created('view', s.view.name) };
		case 'rename_view':
			return {
				target: ['view', '', s.from.name],
				writes: [...endpoint('view', s.from.name), ...endpoint('view', s.to.name)],
			};

		default: {
			// Every statement type must have a case above.
			const unhandled: never = s;
			throw new Error(
				`The sqlite footprint rules have no case for the statement type '${(unhandled as { type: string }).type}'.`,
			);
		}
	}
};

export const footprintsOf = footprintBuilder(ruleOf);
