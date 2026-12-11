import { exist, footprintBuilder, name, self, type StatementRule } from '../../commutativity/footprint';
import type { Dependencies } from '../grammar';
import type { Column, ForeignKey, Index } from './ddl';
import { namesIn } from './grammar';
import type { JsonStatement, RecreateIdentityColumn } from './statements';

// The footprint rule of each mssql statement. Nodes are keyed by schema and name. Tables, views and the primary
// key, foreign key, unique, check and default constraints share the namespace `obj` of their schema. Index names
// are unique in their table, and the `idx` nodes of a table are its index namespace. A primary key and a unique
// constraint create an index with their name, so they also take a name there. Column names are unique in their
// table. A table has one primary key node, and a column has one default node.
const sharedNames = (k: string, p: string[]): string[] => {
	switch (k) {
		case 'tbl':
		case 'view':
			return [name('obj', p[0], p[1])];
		case 'uq':
			return [name('obj', p[0], p[2]), name('idx', ...p)];
		case 'ck':
		case 'fk':
			return [name('obj', p[0], p[2])];
		default:
			return [];
	}
};
const pkNames = (
	schema: string,
	table: string,
	pk: string,
) => [name('obj', schema, pk), name('idx', schema, table, pk)];
const created = (k: string, ...p: string[]) => [self(k, ...p), name(k, ...p), exist(k, ...p), ...sharedNames(k, p)];
const endpoint = (k: string, ...p: string[]) => [self(k, ...p), name(k, ...p), ...sharedNames(k, p)];
const nref = name; // name reference (broken by a rename or a drop)
const eref = exist; // cascade reference (broken only by a drop)
const underTable = (schema: string, table: string) => [nref('tbl', schema, table), nref('sch', schema)];
// SQL Server refuses a type change, a drop and a rename of a column that an index, a constraint, a computed
// column or a schema-bound view uses. `alter_column` writes `self('col')`, so these dependents read it.
const binds = (schema: string, table: string, column: string) => [
	nref('col', schema, table, column),
	self('col', schema, table, column),
];
// The names in a text of a table, such as a check, a computed column or the WHERE of an index, read as columns of
// the table. A name that is not a column gives a node that no statement writes.
const textColumns = (schema: string, table: string, ...texts: (string | null | undefined)[]) =>
	texts.flatMap(namesIn).flatMap((it) => binds(schema, table, it));
// A foreign key needs a primary key, a unique constraint or a unique index on the columns that it references.
// Only a drop of such a guarantee writes the node, and two drops share the write. The columns are sorted in lower
// case, so that the order does not depend on the case of the names.
const uniqueness = (schema: string, table: string, columns: string[]) =>
	exist('uniqueness', schema, table, ...columns.map((it) => it.toLowerCase()).sort());
const plainColumns = (index: Index) => index.columns.filter((it) => !it.isExpression).map((it) => it.value);
const indexUniqueness = (index: Index) =>
	index.isUnique && !index.where && index.columns.every((it) => !it.isExpression)
		? [uniqueness(index.schema, index.table, plainColumns(index))]
		: [];
const fkReads = (fk: ForeignKey) => [...underTable(fk.schema, fk.table), ...underTable(fk.schemaTo, fk.tableTo)];
const viewReads = (dependencies: Dependencies, isSchemaBound: boolean | null) => [
	...dependencies.tables.flatMap((it) => underTable(it.schema, it.name)),
	...dependencies.views.flatMap((it) => [nref('view', it.schema, it.name), nref('sch', it.schema)]),
	...dependencies.columns.flatMap((it) =>
		isSchemaBound ? binds(it.schema, it.table, it.name) : [nref('col', it.schema, it.table, it.name)]
	),
];
const columnOf = (column: Pick<Column, 'schema' | 'table' | 'name'>): StatementRule['target'] => [
	'column',
	column.schema,
	column.table,
	column.name,
];
const tableOf = (child: { schema: string; table: string }): StatementRule['target'] => [
	'table',
	child.schema,
	child.table,
];

// `recreate_identity_column` drops and creates every constraint in its lists, as if each had its own statement.
const constraintWrites = (it: RecreateIdentityColumn['constraintsToCreate'][number]): string[] => {
	switch (it.entityType) {
		case 'checks':
			return endpoint('ck', it.schema, it.table, it.name);
		case 'uniques':
			return endpoint('uq', it.schema, it.table, it.name);
		case 'fks':
			return endpoint('fk', it.schema, it.table, it.name);
		case 'pks':
			return [self('pk', it.schema, it.table), ...pkNames(it.schema, it.table, it.name)];
		case 'defaults':
			return [self('df', it.schema, it.table, it.column), name('obj', it.schema, it.name)];
		case 'indexes':
			return endpoint('idx', it.schema, it.table, it.name);
	}
};

const ruleOf = (s: JsonStatement): StatementRule => {
	switch (s.type) {
		case 'create_schema':
		case 'drop_schema':
			return { target: ['schema', s.name], writes: created('sch', s.name) };
		case 'rename_schema':
			return {
				target: ['schema', s.from.name],
				writes: [...endpoint('sch', s.from.name), ...endpoint('sch', s.to.name)],
			};

		// The SQL of a new table holds its primary key, unique, check and default constraints.
		case 'create_table': {
			const { schema, name: table, pk, uniques, checks, defaults } = s.table;
			return {
				target: ['table', schema, table],
				writes: [
					...created('tbl', schema, table),
					...[...(pk ? [pk] : []), ...uniques, ...checks, ...defaults].map((it) => name('obj', schema, it.name)),
				],
				reads: [nref('sch', schema)],
			};
		}
		case 'drop_table':
			return {
				target: ['table', s.table.schema, s.table.name],
				writes: created('tbl', s.table.schema, s.table.name),
				reads: [nref('sch', s.table.schema)],
			};
		case 'rename_table':
			return {
				target: ['table', s.schema, s.from],
				writes: [...endpoint('tbl', s.schema, s.from), ...endpoint('tbl', s.schema, s.to)],
				reads: [nref('sch', s.schema)],
			};
		// The constraints move with the table, so their names leave one schema namespace and join the other. The
		// indexes stay in the namespace of the table.
		case 'move_table':
			return {
				target: ['table', s.from, s.name],
				writes: [
					...endpoint('tbl', s.from, s.name),
					...endpoint('tbl', s.to, s.name),
					exist('tbl', s.from, s.name),
					exist('tbl', s.to, s.name),
					...s.constraintNames.flatMap((it) => [name('obj', s.from, it), name('obj', s.to, it)]),
				],
				reads: [nref('sch', s.from), nref('sch', s.to)],
			};

		case 'add_column': {
			const { schema, table, name: column } = s.column;
			const columnDefault = s.defaults.find((it) => it.schema === schema && it.table === table && it.column === column);
			return {
				target: columnOf(s.column),
				writes: [
					...created('col', schema, table, column),
					...(columnDefault
						? [...created('df', schema, table, column), name('obj', schema, columnDefault.name)]
						: []),
				],
				reads: [...underTable(schema, table), ...textColumns(schema, table, s.column.generated?.as)],
			};
		}
		case 'drop_column':
			return {
				target: columnOf(s.column),
				writes: created('col', s.column.schema, s.column.table, s.column.name),
				reads: underTable(s.column.schema, s.column.table),
			};
		case 'rename_column':
			return {
				target: columnOf(s.from),
				writes: [
					...endpoint('col', s.from.schema, s.from.table, s.from.name),
					...endpoint('col', s.to.schema, s.to.table, s.to.name),
				],
				reads: underTable(s.from.schema, s.from.table),
			};
		// ALTER COLUMN writes the whole column definition, so two changes of one column conflict even when they
		// change different properties. SQL Server refuses a type change of a column that has a default constraint,
		// so the statement writes the default node of the column. That also covers a nullability change, which
		// SQL Server accepts.
		case 'alter_column': {
			const { schema, table, name: column } = s.diff.$right;
			return {
				target: columnOf(s.diff.$right),
				writes: [self('col', schema, table, column), self('df', schema, table, column)],
				reads: [...underTable(schema, table), nref('col', schema, table, column)],
				idempotent: true,
			};
		}
		// A second run drops the column and adds it again. A computed column computes its values again, but a plain
		// column loses them.
		case 'recreate_column': {
			const { schema, table, name: column, generated } = s.diff.$right;
			return {
				target: columnOf(s.diff.$right),
				writes: [...created('col', schema, table, column), self('df', schema, table, column)],
				reads: [...underTable(schema, table), ...textColumns(schema, table, generated?.as)],
				idempotent: !!generated,
			};
		}
		// The SQL renames the column to `__old_<column>`, adds it again, copies the values and drops the old column.
		// A second run would copy the values again, so the statement is not idempotent.
		case 'recreate_identity_column': {
			const { schema, table, name: column } = s.column;
			const constraints = [...s.constraintsToDelete, ...s.constraintsToCreate];
			return {
				target: columnOf(s.column),
				writes: [
					...created('col', schema, table, column),
					name('col', schema, table, `__old_${column}`),
					self('df', schema, table, column),
					...constraints.flatMap(constraintWrites),
				],
				reads: [
					...underTable(schema, table),
					...constraints.flatMap((it) => (it.entityType === 'fks' ? fkReads(it) : [])),
				],
			};
		}

		case 'create_index': {
			const { schema, table, name: index, columns, where } = s.index;
			return {
				target: ['index', schema, table, index],
				writes: created('idx', schema, table, index),
				reads: [
					...underTable(schema, table),
					...columns.flatMap((it) =>
						it.isExpression ? textColumns(schema, table, it.value) : binds(schema, table, it.value)
					),
					...textColumns(schema, table, where),
				],
			};
		}
		case 'drop_index': {
			const { schema, table, name: index } = s.index;
			return {
				target: ['index', schema, table, index],
				writes: created('idx', schema, table, index),
				reads: [...underTable(schema, table), ...plainColumns(s.index).map((it) => eref('col', schema, table, it))],
				sharedWrites: indexUniqueness(s.index),
			};
		}
		case 'rename_index': {
			const { schema, table } = s.from;
			return {
				target: ['index', schema, table, s.from.name],
				writes: [...endpoint('idx', schema, table, s.from.name), ...endpoint('idx', schema, table, s.to.name)],
				reads: [...underTable(schema, table), ...plainColumns(s.from).map((it) => eref('col', schema, table, it))],
			};
		}

		case 'create_pk':
		case 'drop_pk': {
			const { schema, table, columns } = s.pk;
			const isCreate = s.type === 'create_pk';
			return {
				target: tableOf(s.pk),
				writes: [...created('pk', schema, table), ...pkNames(schema, table, s.pk.name)],
				reads: [
					...underTable(schema, table),
					...columns.flatMap((it) => (isCreate ? binds(schema, table, it) : [eref('col', schema, table, it)])),
				],
				sharedWrites: isCreate ? [] : [uniqueness(schema, table, columns)],
			};
		}
		// The SQL of every constraint rename names only the schema and the constraint. The rules still read the
		// table name, because the key of the rename delta holds the table.
		case 'rename_pk': {
			const { schema, table } = s.from;
			return {
				target: tableOf(s.from),
				writes: [
					...endpoint('pk', schema, table),
					...pkNames(schema, table, s.from.name),
					...pkNames(schema, table, s.to.name),
				],
				reads: [...underTable(schema, table), ...s.from.columns.map((it) => eref('col', schema, table, it))],
			};
		}

		// SQL Server refuses to drop a table that a foreign key references, and the SQL names the referenced table.
		case 'create_fk': {
			const { schema, table, schemaTo, tableTo } = s.fk;
			return {
				target: tableOf(s.fk),
				writes: created('fk', schema, table, s.fk.name),
				reads: [
					...fkReads(s.fk),
					...s.fk.columns.flatMap((it) => binds(schema, table, it)),
					...s.fk.columnsTo.flatMap((it) => binds(schemaTo, tableTo, it)),
					uniqueness(schemaTo, tableTo, s.fk.columnsTo),
				],
			};
		}
		case 'drop_fk':
			return {
				target: tableOf(s.fk),
				writes: created('fk', s.fk.schema, s.fk.table, s.fk.name),
				reads: [
					...underTable(s.fk.schema, s.fk.table),
					...s.fk.columns.map((it) => eref('col', s.fk.schema, s.fk.table, it)),
				],
			};
		case 'rename_fk': {
			const { schema, table } = s.from;
			return {
				target: tableOf(s.from),
				writes: [...endpoint('fk', schema, table, s.from.name), ...endpoint('fk', schema, table, s.to.name)],
				reads: [...underTable(schema, table), ...s.from.columns.map((it) => eref('col', schema, table, it))],
			};
		}

		case 'add_unique':
			return {
				target: tableOf(s.unique),
				writes: created('uq', s.unique.schema, s.unique.table, s.unique.name),
				reads: [
					...underTable(s.unique.schema, s.unique.table),
					...s.unique.columns.flatMap((it) => binds(s.unique.schema, s.unique.table, it)),
				],
			};
		case 'drop_unique':
			return {
				target: tableOf(s.unique),
				writes: created('uq', s.unique.schema, s.unique.table, s.unique.name),
				reads: [
					...underTable(s.unique.schema, s.unique.table),
					...s.unique.columns.map((it) => eref('col', s.unique.schema, s.unique.table, it)),
				],
				sharedWrites: [uniqueness(s.unique.schema, s.unique.table, s.unique.columns)],
			};
		case 'rename_unique': {
			const { schema, table } = s.from;
			return {
				target: tableOf(s.from),
				writes: [...endpoint('uq', schema, table, s.from.name), ...endpoint('uq', schema, table, s.to.name)],
				reads: [...underTable(schema, table), ...s.from.columns.map((it) => eref('col', schema, table, it))],
			};
		}

		case 'add_check':
		case 'create_check':
			return {
				target: tableOf(s.check),
				writes: created('ck', s.check.schema, s.check.table, s.check.name),
				reads: [
					...underTable(s.check.schema, s.check.table),
					...textColumns(s.check.schema, s.check.table, s.check.value),
				],
			};
		case 'drop_check':
			return {
				target: tableOf(s.check),
				writes: created('ck', s.check.schema, s.check.table, s.check.name),
				reads: [
					...underTable(s.check.schema, s.check.table),
					...namesIn(s.check.value).map((it) => eref('col', s.check.schema, s.check.table, it)),
				],
			};
		case 'rename_check': {
			const { schema, table } = s.from;
			return {
				target: tableOf(s.from),
				writes: [...endpoint('ck', schema, table, s.from.name), ...endpoint('ck', schema, table, s.to.name)],
				reads: underTable(schema, table),
			};
		}
		// The statement does not tell the kind of the constraint, so it writes only the names that every kind
		// takes.
		case 'drop_constraint':
			return {
				target: tableOf(s),
				writes: [name('obj', s.schema, s.constraint), name('idx', s.schema, s.table, s.constraint)],
				reads: underTable(s.schema, s.table),
			};

		case 'create_default':
		case 'drop_default': {
			const { schema, table, column } = s.default;
			return {
				target: columnOf({ schema, table, name: column }),
				writes: [...created('df', schema, table, column), name('obj', schema, s.default.name)],
				reads: [
					...underTable(schema, table),
					s.type === 'create_default' ? nref('col', schema, table, column) : eref('col', schema, table, column),
				],
			};
		}
		// DROP CONSTRAINT of the old name and ADD CONSTRAINT of the new name run again only when the names are equal.
		case 'recreate_default': {
			const { schema, table, column } = s.to;
			return {
				target: columnOf({ schema, table, name: column }),
				writes: [self('df', schema, table, column), name('obj', schema, s.from.name), name('obj', schema, s.to.name)],
				reads: [...underTable(schema, table), nref('col', schema, table, column)],
				idempotent: s.from.name === s.to.name,
			};
		}

		// A plain view checks the names that it uses only when it is created or altered, and a schema-bound view
		// also refuses a change of the columns that it uses.
		case 'create_view':
			return {
				target: ['view', s.view.schema, s.view.name],
				writes: created('view', s.view.schema, s.view.name),
				reads: [nref('sch', s.view.schema), ...viewReads(s.dependencies, s.view.schemaBinding)],
			};
		case 'alter_view':
			return {
				target: ['view', s.view.schema, s.view.name],
				writes: [self('view', s.view.schema, s.view.name)],
				reads: [nref('sch', s.view.schema), ...viewReads(s.dependencies, s.view.schemaBinding)],
				idempotent: true,
			};
		case 'drop_view':
			return {
				target: ['view', s.view.schema, s.view.name],
				writes: created('view', s.view.schema, s.view.name),
				reads: [nref('sch', s.view.schema)],
			};
		case 'rename_view':
			return {
				target: ['view', s.from.schema, s.from.name],
				writes: [...endpoint('view', s.from.schema, s.from.name), ...endpoint('view', s.to.schema, s.to.name)],
				reads: [nref('sch', s.from.schema)],
			};
		case 'move_view':
			return {
				target: ['view', s.fromSchema, s.view.name],
				writes: [...endpoint('view', s.fromSchema, s.view.name), ...endpoint('view', s.toSchema, s.view.name)],
				reads: [nref('sch', s.fromSchema), nref('sch', s.toSchema)],
			};

		default: {
			// Every statement type must have a case above.
			const unhandled: never = s;
			throw new Error(
				`The mssql footprint rules have no case for the statement type '${(unhandled as { type: string }).type}'.`,
			);
		}
	}
};

// The default collation of SQL Server compares names without case, so the nodes do too. With a case-sensitive
// collation this only adds conflicts.
const foldCase = (rule: StatementRule): StatementRule => {
	const folded = { ...rule };
	for (const key of ['writes', 'reads', 'sharedWrites'] as const) {
		if (rule[key]) folded[key] = rule[key].map((it) => it.toLowerCase());
	}
	return folded;
};

export const footprintsOf = footprintBuilder((s: JsonStatement) => foldCase(ruleOf(s)));
