import * as node from '../../commutativity/footprint';
import { footprintBuilder, type StatementRule } from '../../commutativity/footprint';
import type { Index } from './ddl';
import { namesIn, type ViewDependencies } from './grammar';
import type { JsonStatement } from './statements';

// The footprint rule of each mysql statement. MySQL has no schemas, so a node is keyed by the table and the name,
// and the schema part of every target is empty. Index names are unique in their table. Foreign key names and check
// names are unique in the database, each kind in its own namespace. Tables and views share the namespace `rel`. A
// table has one primary key node, because MySQL names every primary key PRIMARY.
// MySQL compares column, index and constraint names without case. Table names depend on `lower_case_table_names`,
// so every node holds its names in lower case, which reports a conflict for both settings.
const lower = (p: string[]) => p.map((it) => it.toLowerCase());
const self = (k: string, ...p: string[]) => node.self(k, ...lower(p));
const name = (k: string, ...p: string[]) => node.name(k, ...lower(p));
const exist = (k: string, ...p: string[]) => node.exist(k, ...lower(p));
const sharedNames = (k: string, p: string[]) => (k === 'tbl' || k === 'view' ? [name('rel', ...p)] : []);
const created = (k: string, ...p: string[]) => [self(k, ...p), name(k, ...p), exist(k, ...p), ...sharedNames(k, p)];
const endpoint = (k: string, ...p: string[]) => [self(k, ...p), name(k, ...p), ...sharedNames(k, p)];
const nref = name; // name reference (broken by a rename or a drop)
const eref = exist; // cascade reference (broken only by a drop)
const underTable = (table: string) => [nref('tbl', table)];
// A foreign key needs an index on its columns and on the columns that it references. MySQL refuses to drop an
// index that a foreign key uses. A drop of an index or of a primary key shares the write, because the other
// indexes of the same columns can still serve the foreign key.
const indexed = (table: string, columns: string[]) => exist('indexed', table, ...[...columns].sort());
// An index on (a, b) also serves a foreign key on (a), so an index stands for each prefix of its columns.
const prefixes = (columns: string[]) => columns.map((_, i) => columns.slice(0, i + 1));
const indexedPrefixes = (table: string, columns: string[]) => prefixes(columns).map((it) => indexed(table, it));
// The columns of an index before its first expression, because an expression cannot serve a foreign key.
const plainColumns = (columns: Index['columns']) => {
	const end = columns.findIndex((it) => it.isExpression);
	return columns.slice(0, end === -1 ? undefined : end).map((it) => it.value);
};
// When a foreign key has no index to use, MySQL creates one with the name of the foreign key. MySQL drops that
// index again when a new index or primary key can serve the foreign key, so a later DROP INDEX of it fails.
const autoIndex = (table: string, columns: string[]) => exist('autoindex', table, ...[...columns].sort());
const replacesAutoIndex = (table: string, columns: string[]) => prefixes(columns).map((it) => autoIndex(table, it));
// A foreign key needs columns of compatible types on both sides, so it reads the type of each column.
const columnType = (table: string, column: string) => self('coltype', table, column);
// The names in a text of `table`, such as a generated column or an index expression, read as columns of the
// table. A name that is not a column gives a node that no statement writes.
const textColumns = (table: string, text: string | null | undefined) =>
	text ? namesIn(text).map((it) => nref('col', table, it)) : [];
const viewReads = (dependencies: ViewDependencies) => [
	...dependencies.tables.flatMap(underTable),
	...dependencies.views.map((it) => nref('view', it)),
	...dependencies.columns.map((it) => nref('col', it.table, it.name)),
];

const ruleOf = (s: JsonStatement): StatementRule => {
	switch (s.type) {
		case 'create_table':
			return {
				target: ['table', '', s.table.name],
				writes: [...created('tbl', s.table.name), ...s.table.checks.map((it) => name('ck', it.name))],
			};
		case 'drop_table':
			return { target: ['table', '', s.table], writes: created('tbl', s.table) };
		case 'rename_table':
			return { target: ['table', '', s.from], writes: [...endpoint('tbl', s.from), ...endpoint('tbl', s.to)] };

		case 'add_column':
		case 'recreate_column': {
			const { table, name: column } = s.column;
			return {
				target: ['column', '', table, column],
				writes: [...created('col', table, column), ...(s.isPK ? created('pk', table) : [])],
				reads: [...underTable(table), ...textColumns(table, s.column.generated?.as)],
				// A second run drops the column and adds it again. A generated column computes its values again, but a
				// plain column loses them, and ADD fails when it adds a second primary key.
				idempotent: s.type === 'recreate_column' && !s.isPK && !!s.column.generated,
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
		// MODIFY COLUMN writes the whole column definition, so two changes of one column conflict even when they
		// change different properties.
		case 'alter_column': {
			const { table, name: column } = s.column;
			const addsPK = s.isPK && !s.wasPK;
			return {
				target: ['column', '', table, column],
				writes: [
					self('col', table, column),
					...(addsPK ? created('pk', table) : []),
					...(s.diff.type || s.diff.charSet || s.diff.collation ? [columnType(table, column)] : []),
				],
				reads: [...underTable(table), nref('col', table, column), ...textColumns(table, s.column.generated?.as)],
				sharedWrites: addsPK ? replacesAutoIndex(table, [column]) : [],
				idempotent: !addsPK,
			};
		}

		case 'create_index': {
			const { table, name: index, columns } = s.index;
			return {
				target: ['index', '', table, index],
				writes: created('idx', table, index),
				reads: [
					...underTable(table),
					...columns.flatMap((it) => it.isExpression ? textColumns(table, it.value) : [nref('col', table, it.value)]),
				],
				sharedWrites: replacesAutoIndex(table, plainColumns(columns)),
			};
		}
		case 'drop_index': {
			const { table, name: index, columns } = s.index;
			return {
				target: ['index', '', table, index],
				writes: created('idx', table, index),
				reads: [
					...underTable(table),
					...columns.filter((it) => !it.isExpression).map((it) => eref('col', table, it.value)),
				],
				sharedWrites: indexedPrefixes(table, plainColumns(columns)),
			};
		}

		case 'create_pk':
			return {
				target: ['table', '', s.pk.table],
				writes: created('pk', s.pk.table),
				reads: [...underTable(s.pk.table), ...s.pk.columns.map((c) => nref('col', s.pk.table, c))],
				sharedWrites: replacesAutoIndex(s.pk.table, s.pk.columns),
			};
		case 'drop_pk':
			return {
				target: ['table', '', s.pk.table],
				writes: created('pk', s.pk.table),
				reads: [...underTable(s.pk.table), ...s.pk.columns.map((c) => eref('col', s.pk.table, c))],
				sharedWrites: indexedPrefixes(s.pk.table, s.pk.columns),
			};

		case 'create_fk':
			return {
				target: ['table', '', s.fk.table],
				writes: [...created('fk', s.fk.name), name('idx', s.fk.table, s.fk.name)],
				reads: [
					...underTable(s.fk.table),
					...underTable(s.fk.tableTo),
					...s.fk.columns.map((c) => nref('col', s.fk.table, c)),
					...s.fk.columnsTo.map((c) => nref('col', s.fk.tableTo, c)),
					...s.fk.columns.map((c) => columnType(s.fk.table, c)),
					...s.fk.columnsTo.map((c) => columnType(s.fk.tableTo, c)),
					indexed(s.fk.table, s.fk.columns),
					indexed(s.fk.tableTo, s.fk.columnsTo),
				],
			};
		case 'create_check':
			return {
				target: ['table', '', s.check.table],
				writes: created('ck', s.check.name),
				reads: [...underTable(s.check.table), ...s.columns.map((c) => nref('col', s.check.table, c))],
			};
		// With `dropAutoIndex`, the SQL also drops the index that MySQL created for the foreign key.
		case 'drop_constraint':
			return {
				target: ['table', '', s.table],
				writes: [
					...created(s.kind === 'fk' ? 'fk' : 'ck', s.constraint),
					...(s.dropAutoIndex ? created('idx', s.table, s.constraint) : []),
				],
				reads: [
					...underTable(s.table),
					...s.columns.map((c) => eref('col', s.table, c)),
					...(s.dropAutoIndex ? [autoIndex(s.table, s.columns)] : []),
				],
			};

		// CREATE OR REPLACE VIEW and ALTER VIEW give the whole definition again, so they can run twice.
		case 'create_view':
			return {
				target: ['view', '', s.view.name],
				writes: s.replace ? [self('view', s.view.name)] : created('view', s.view.name),
				reads: viewReads(s.dependencies),
				idempotent: s.replace,
			};
		case 'alter_view':
			return {
				target: ['view', '', s.view.name],
				writes: [self('view', s.view.name)],
				reads: viewReads(s.dependencies),
				idempotent: true,
			};
		case 'drop_view':
			return { target: ['view', '', s.name], writes: created('view', s.name) };
		case 'rename_view':
			return { target: ['view', '', s.from], writes: [...endpoint('view', s.from), ...endpoint('view', s.to)] };

		default: {
			// Every statement type must have a case above.
			const unhandled: never = s;
			throw new Error(
				`The mysql footprint rules have no case for the statement type '${(unhandled as { type: string }).type}'.`,
			);
		}
	}
};

export const footprintsOf = footprintBuilder(ruleOf);
