// The footprint rules that postgres and cockroach share. `familyRule` gives the target, the nodes and the
// idempotence of each statement type. A `FamilyProfile` sets what differs between dialects, such as the scope of
// index names.

import { exist, name, self, type StatementRule } from '../../commutativity/footprint';
import type { JsonStatement as CockroachStatement } from '../cockroach/statements';
import { privilegeTypes } from '../postgres/ddl';
import { isSerialType } from '../postgres/grammar';
import type { JsonStatement as PostgresStatement } from '../postgres/statements';

// A statement of postgres or cockroach. The rules read a field that only one dialect has through an `in` check.
type FamilyStatement = PostgresStatement | CockroachStatement;

type FamilyProfile = {
	// The namespace of an index name. With 'schema', the index name shares the namespace of the tables of its
	// schema, and DROP INDEX and RENAME INDEX name only the index. With 'table', the index name shares the
	// namespace of the constraints of its table, and DROP INDEX and RENAME INDEX name the table too.
	indexScope: 'schema' | 'table';
	// Keywords that a policy can list in place of a role. No schema can rename or drop them.
	builtinPolicyRoles: string[];
};

type ColumnLike = { schema: string; table: string; name: string; typeSchema: string | null; type: string };
type IndexColumnLike = { value: string; isExpression: boolean };
type IndexLike = {
	schema: string;
	table: string;
	isUnique: boolean;
	where: string | null;
	columns: IndexColumnLike[];
};
type PolicyLike = { roles: string[] };

// Builds the rule of a dialect: the target, the nodes and the idempotence of each statement. Node identity mirrors
// the DDL's own `schema:table:name:entityType` key, so children and cross-references line up with the nodes that
// a drop removes. A constraint, a policy and a privilege show their table as the target.
export const familyRule = (profile: FamilyProfile) => {
	// Returns the names that an object also writes in a shared namespace, so that two objects of different
	// kinds with one name conflict. In a schema, `rel` holds tables, views and sequences, and `type` holds
	// tables, views and enums. In a table, `con` holds constraints. When index names are unique in a schema, an
	// index name joins `rel`. When they are unique in a table, the index nodes `idx` of the table are its index
	// namespace, and a unique index also holds a constraint name (`uniqueIndexNames`). A primary key or a unique
	// constraint also has an index with its name. `p` of an index is its `indexPath`, and `p` of a constraint is
	// the schema, the table and the name.
	const sharedNames = (k: string, p: string[]): string[] => {
		switch (k) {
			case 'tbl':
			case 'view':
				return [name('rel', ...p), name('type', ...p)];
			case 'seq':
				return [name('rel', ...p)];
			case 'idx':
				return profile.indexScope === 'schema' ? [name('rel', ...p)] : [];
			case 'enum':
				return [name('type', ...p)];
			case 'uq':
				return profile.indexScope === 'schema' ? [name('con', ...p), name('rel', p[0], p[2])] : [name('con', ...p)];
			case 'ck':
			case 'fk':
				return [name('con', ...p)];
			default:
				return [];
		}
	};
	// Returns the shared names of a primary key. A table has one primary key, so the `pk` node holds no name.
	// The names come from `uq`, which has the same namespaces. When index names are unique in a table, the
	// primary key also takes a name in the index namespace of its table.
	const pkNames = (schema: string, table: string, pk: string) => [
		...sharedNames('uq', [schema, table, pk]),
		...(profile.indexScope === 'table' ? [name('idx', schema, table, pk)] : []),
	];
	// Returns the constraint name that a unique index holds when index names are unique in a table. Cockroach
	// refuses a check, a foreign key or a primary key with the name of a unique index of the same table, and it
	// accepts them with the name of a non-unique index.
	const uniqueIndexNames = (isUnique: boolean, path: string[]) =>
		isUnique && profile.indexScope === 'table' ? [name('con', ...path)] : [];
	const created = (k: string, ...p: string[]) => [
		self(k, ...p),
		name(k, ...p),
		exist(k, ...p),
		...sharedNames(k, p),
	]; // create/drop
	const endpoint = (k: string, ...p: string[]) => [self(k, ...p), name(k, ...p), ...sharedNames(k, p)]; // one endpoint of a rename/move
	const altered = (k: string, ...p: string[]) => [self(k, ...p)];
	const nref = name; // name reference (broken by rename OR drop)
	const eref = exist; // cascade reference (broken only by drop)
	const underTable = (schema: string, table: string) => [nref('tbl', schema, table), nref('sch', schema)];
	// Returns what DROP INDEX and ALTER INDEX read of the table of the index. When the dialect names only the
	// index in that SQL, a rename of the table does not break them, so the read is cascade-only (`eref`). When
	// the dialect always names the table too (cockroach: `"s"."t"@"i"`), a rename of the table breaks the SQL
	// exactly like a drop, so the read is name-sensitive (`nref`) as well.
	const indexHome = (schema: string, table: string) =>
		profile.indexScope === 'table'
			? [nref('tbl', schema, table), nref('sch', schema)]
			: [eref('tbl', schema, table), nref('sch', schema)];
	// Returns the path that identifies an index: with the table when the dialect scopes index names to the
	// table, without it when the dialect scopes them to the schema.
	const indexPath = (schema: string, table: string, indexName: string) =>
		profile.indexScope === 'table' ? [schema, table, indexName] : [schema, indexName];
	const colEnum = (column: Pick<ColumnLike, 'typeSchema' | 'type'>): string[] =>
		column.typeSchema && column.typeSchema !== 'pg_catalog' && column.type
			? [nref('enum', column.typeSchema, column.type)]
			: [];
	const idxCols = (cols: IndexColumnLike[], ref: (c: string) => string) =>
		cols.filter((c) => !c.isExpression).map((c) => ref(c.value));
	// Returns the node for the uniqueness of a set of columns, with the columns in any order. A foreign key reads
	// it on the columns that it references, because the dialect requires a primary key, a unique constraint or a
	// unique index there. Only a drop of such a guarantee writes the node, because an add cannot break a foreign
	// key. Two drops share the write, because each one alone leaves the uniqueness to the other guarantees.
	// The rules cannot count the guarantees, so a drop conflicts with a new foreign key on another branch even
	// when another guarantee of the same columns remains.
	const uniqueness = (schema: string, table: string, columns: string[]) =>
		exist('uniqueness', schema, table, ...[...columns].sort());
	const indexUniqueness = (index: Pick<IndexLike, 'schema' | 'table' | 'isUnique' | 'where' | 'columns'>) =>
		index.isUnique && !index.where && index.columns.every((c) => !c.isExpression)
			? [uniqueness(index.schema, index.table, index.columns.map((c) => c.value))]
			: [];
	const policyRoles = (policy: Pick<PolicyLike, 'roles'>) =>
		policy.roles.filter((role) => !profile.builtinPolicyRoles.includes(role)).map((role) => nref('role', role));
	const tableOf = (child: { schema: string; table: string }): StatementRule['target'] => [
		'table',
		child.schema,
		child.table,
	];
	const columnOf = (column: Pick<ColumnLike, 'schema' | 'table' | 'name'>): StatementRule['target'] => [
		'column',
		column.schema,
		column.table,
		column.name,
	];

	const ruleOf = (s: FamilyStatement): StatementRule => {
		switch (s.type) {
			// ---- tables ----
			case 'create_table':
				return {
					target: ['table', s.table.schema, s.table.name],
					writes: [
						...created('tbl', s.table.schema, s.table.name),
						...(s.table.pk && profile.indexScope === 'schema' ? [name('rel', s.table.schema, s.table.pk.name)] : []),
						// A dialect without a `uniques` entity turns a unique column into a unique index instead, so
						// its table carries no `uniques` list.
						...('uniques' in s.table ? s.table.uniques.map((unique) => name('rel', s.table.schema, unique.name)) : []),
					],
					reads: [nref('sch', s.table.schema), ...s.table.columns.flatMap(colEnum)],
				};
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
			// The indexes move with the table, so the statement writes `exist` in both schemas. With the schema scope,
			// the index names also leave one schema namespace and join the other. With the table scope, the index
			// names stay in the namespace of the table, so cockroach's `move_table` has no `indexNames`.
			case 'move_table': {
				const indexNames = 'indexNames' in s ? s.indexNames : [];
				return {
					target: ['table', s.from, s.name],
					writes: [
						...endpoint('tbl', s.from, s.name),
						...endpoint('tbl', s.to, s.name),
						exist('tbl', s.from, s.name),
						exist('tbl', s.to, s.name),
						...indexNames.flatMap((index) => [name('rel', s.from, index), name('rel', s.to, index)]),
					],
					reads: [nref('sch', s.from), nref('sch', s.to)],
				};
			}
			case 'alter_rls':
				// In either order, a DISABLE and a new policy of another branch leave the policy without effect. So
				// when `isRlsEnabled` is false, the statement writes the `rls` node that `create_policy` reads.
				return {
					target: ['table', s.schema, s.name],
					writes: [...altered('rls', s.schema, s.name), ...(s.isRlsEnabled ? [] : [exist('rls', s.schema, s.name)])],
					reads: underTable(s.schema, s.name),
					idempotent: true,
				};

			// ---- columns ----
			case 'add_column':
				return {
					target: columnOf(s.column),
					writes: created('col', s.column.schema, s.column.table, s.column.name),
					reads: [...underTable(s.column.schema, s.column.table), ...colEnum(s.column)],
				};
			case 'drop_column':
				return {
					target: columnOf(s.column),
					writes: created('col', s.column.schema, s.column.table, s.column.name),
					reads: underTable(s.column.schema, s.column.table),
				};
			case 'alter_column': {
				// `properties` lists each property that the SQL changes or needs. Each property is a node of its
				// own, so changes of different properties do not conflict. A change of the type rewrites the
				// default. An identity needs NOT NULL and no default, and a generated column takes no default.
				// The column keeps its name and its existence, so the statement reads only the name with `nref`.
				const d = s.diff;
				const properties = new Set<string>();
				if (d.notNull) properties.add('notNull');
				if (d.default) properties.add('default');
				if (d.type || d.typeSchema || d.dimensions) properties.add('type').add('default');
				if (d.generated) properties.add('generated').add('default');
				if (d.identity) properties.add('identity').add('default').add('notNull');
				const column = [s.to.schema, s.to.table, s.to.name] as const;
				// The SQL fails on the second run for a change of `identity`, for DROP EXPRESSION (`generated`), and,
				// in a dialect with a serial type, when the column gets or loses its serial sequence. A change between
				// two serial types keeps the sequence. For a change between a scalar type and an array type, the user
				// writes the conversion in the USING clause, so the second run might fail.
				const dropsSequence = 'wasSerial' in s && s.wasSerial && !isSerialType(s.to.type);
				const becomesSerial = 'toSerial' in s && s.toSerial;
				const isArrayConversion = !!d.dimensions && (d.dimensions.from === 0 || d.dimensions.to === 0);
				return {
					target: columnOf(s.to),
					writes: [...properties].flatMap((property) => altered('colprop', ...column, property)),
					reads: [
						...underTable(s.to.schema, s.to.table),
						nref('col', ...column),
						// Only SET DATA TYPE and SET DEFAULT name the enum in SQL, so only they need `colEnum`.
						...(d.default || properties.has('type') ? colEnum(s.to) : []),
					],
					idempotent: !dropsSequence && !becomesSerial && !d.generated && !d.identity && !isArrayConversion,
				};
			}
			// Cockroach writes SET NOT NULL and DROP NOT NULL as statements of their own. They change the same
			// `notNull` node as an `alter_column`, so they conflict with the same changes of another branch.
			case 'alter_add_column_not_null':
			case 'alter_drop_column_not_null':
				return {
					target: ['column', s.schema, s.table, s.column],
					writes: altered('colprop', s.schema, s.table, s.column, 'notNull'),
					reads: [...underTable(s.schema, s.table), nref('col', s.schema, s.table, s.column)],
					idempotent: true,
				};
			case 'recreate_column': // DROP + re-ADD the column: destroys & re-establishes it (cascading its
			// indexes/constraints), so it writes existence like a create/drop, not just `self` like an alter
			{
				const column = s.diff.$right;
				return {
					target: columnOf(column),
					writes: created('col', column.schema, column.table, column.name),
					reads: [...underTable(column.schema, column.table), ...colEnum(column)],
					idempotent: true,
				};
			}
			case 'rename_column':
				return {
					target: columnOf(s.from),
					writes: [
						...endpoint('col', s.from.schema, s.from.table, s.from.name),
						...endpoint('col', s.to.schema, s.to.table, s.to.name),
					],
					reads: underTable(s.from.schema, s.from.table),
				};

			// ---- indexes ----
			case 'create_index': { // DDL hardcodes the columns -> NAME refs (break on rename)
				const path = indexPath(s.index.schema, s.index.table, s.index.name);
				return {
					target: ['index', s.index.schema, s.index.table, s.index.name],
					writes: [...created('idx', ...path), ...uniqueIndexNames(s.index.isUnique, path)],
					reads: [
						...underTable(s.index.schema, s.index.table),
						...idxCols(s.index.columns, (c) => nref('col', s.index.schema, s.index.table, c)),
					],
				};
			}
			// A dialect that names only the index in DROP INDEX reads the existence of the table and of the columns
			// with `indexHome` and `eref`. A dialect that always names the table too reads its name instead, through
			// the same `indexHome`.
			case 'drop_index': {
				const key = indexUniqueness(s.index);
				const path = indexPath(s.index.schema, s.index.table, s.index.name);
				return {
					target: ['index', s.index.schema, s.index.table, s.index.name],
					writes: [...created('idx', ...path), ...uniqueIndexNames(s.index.isUnique, path)],
					reads: [
						// `key` holds the name of the table. If another branch renames the table and adds a
						// foreign key to it, the key of that foreign key has the new name and does not match.
						// So a drop of a unique index reads the table name with `underTable`.
						...(key.length > 0 ? underTable : indexHome)(s.index.schema, s.index.table),
						...idxCols(s.index.columns, (c) => eref('col', s.index.schema, s.index.table, c)),
					],
					sharedWrites: key,
				};
			}
			case 'recreate_index': {
				const index = 'index' in s ? s.index : s.diff.$right;
				const path = indexPath(index.schema, index.table, index.name);
				return {
					target: ['index', index.schema, index.table, index.name],
					// A change of uniqueness drops the constraint name of the old index or adds one for the new index.
					writes: [
						...created('idx', ...path),
						...uniqueIndexNames(s.diff.$left.isUnique || index.isUnique, path),
					],
					reads: [
						...underTable(index.schema, index.table),
						...idxCols(index.columns, (c) => nref('col', index.schema, index.table, c)),
					],
					sharedWrites: indexUniqueness(s.diff.$left),
					idempotent: true,
				};
			}
			// A rename of the index works after a rename of its table or columns and fails after a drop of them.
			// So the statement reads their existence with `indexHome` and `eref`.
			case 'rename_index':
				return {
					target: ['index', s.schema, s.table, s.from],
					writes: [
						...endpoint('idx', ...indexPath(s.schema, s.table, s.from)),
						...endpoint('idx', ...indexPath(s.schema, s.table, s.to)),
						...('isUnique' in s ? uniqueIndexNames(s.isUnique, indexPath(s.schema, s.table, s.from)) : []),
						...('isUnique' in s ? uniqueIndexNames(s.isUnique, indexPath(s.schema, s.table, s.to)) : []),
					],
					reads: [...indexHome(s.schema, s.table), ...s.columns.map((c) => eref('col', s.schema, s.table, c))],
				};

			// ---- primary keys ----
			case 'add_pk': // `ADD PRIMARY KEY (c)` hardcodes columns -> NAME refs
				return {
					target: tableOf(s.pk),
					writes: [...created('pk', s.pk.schema, s.pk.table), ...pkNames(s.pk.schema, s.pk.table, s.pk.name)],
					reads: [
						...underTable(s.pk.schema, s.pk.table),
						...s.pk.columns.map((c) => nref('col', s.pk.schema, s.pk.table, c)),
					],
				};
			case 'drop_pk': // cascaded by column drop -> EXISTENCE refs
				return {
					target: tableOf(s.pk),
					writes: [...created('pk', s.pk.schema, s.pk.table), ...pkNames(s.pk.schema, s.pk.table, s.pk.name)],
					reads: [
						...underTable(s.pk.schema, s.pk.table),
						...s.pk.columns.map((c) => eref('col', s.pk.schema, s.pk.table, c)),
					],
					sharedWrites: [uniqueness(s.pk.schema, s.pk.table, s.pk.columns)],
				};
			case 'alter_pk':
				return {
					target: tableOf(s.pk),
					writes: altered('pk', s.pk.schema, s.pk.table),
					reads: [
						...underTable(s.pk.schema, s.pk.table),
						...s.pk.columns.map((c) => nref('col', s.pk.schema, s.pk.table, c)),
					],
					sharedWrites: [uniqueness(s.pk.schema, s.pk.table, s.diff.columns?.from ?? s.pk.columns)],
					// When the old primary key is already deleted, the SQL has no DROP CONSTRAINT, and the second ADD
					// PRIMARY KEY fails. Cockroach's `alter_pk` carries no `deleted` flag, so it is never dropped first
					// and stays idempotent.
					idempotent: !('deleted' in s && s.deleted),
				};
			// Cockroach writes a primary key change that ALTER cannot do as a drop of the old key and an add of the
			// new one.
			case 'recreate_pk': {
				const { left, right } = s;
				return {
					target: tableOf(right),
					writes: [
						...altered('pk', right.schema, right.table),
						...pkNames(right.schema, right.table, left.name),
						...pkNames(right.schema, right.table, right.name),
					],
					reads: [
						...underTable(right.schema, right.table),
						...right.columns.map((c) => nref('col', right.schema, right.table, c)),
					],
					sharedWrites: [uniqueness(right.schema, right.table, left.columns)],
					idempotent: true,
				};
			}
			// ---- foreign keys ----
			case 'create_fk':
			case 'recreate_fk':
				return {
					target: tableOf(s.fk),
					writes: created('fk', s.fk.schema, s.fk.table, s.fk.name),
					reads: [
						...underTable(s.fk.schema, s.fk.table),
						nref('tbl', s.fk.schemaTo, s.fk.tableTo),
						nref('sch', s.fk.schemaTo),
						...s.fk.columns.map((c) => nref('col', s.fk.schema, s.fk.table, c)),
						...s.fk.columnsTo.map((c) => nref('col', s.fk.schemaTo, s.fk.tableTo, c)),
						uniqueness(s.fk.schemaTo, s.fk.tableTo, s.fk.columnsTo),
					],
					idempotent: s.type === 'recreate_fk',
				};
			case 'drop_fk':
				return {
					target: tableOf(s.fk),
					writes: created('fk', s.fk.schema, s.fk.table, s.fk.name),
					reads: [
						...underTable(s.fk.schema, s.fk.table),
						...s.fk.columns.map((c) => eref('col', s.fk.schema, s.fk.table, c)),
					],
				};

			// ---- unique constraints (postgres only: a dialect without a `uniques` entity turns these into a
			// unique index, handled by the index cases above) ----
			case 'add_unique':
				return {
					target: tableOf(s.unique),
					writes: created('uq', s.unique.schema, s.unique.table, s.unique.name),
					reads: [
						...underTable(s.unique.schema, s.unique.table),
						...s.unique.columns.map((c) => nref('col', s.unique.schema, s.unique.table, c)),
					],
				};
			case 'drop_unique':
				return {
					target: tableOf(s.unique),
					writes: created('uq', s.unique.schema, s.unique.table, s.unique.name),
					reads: [
						...underTable(s.unique.schema, s.unique.table),
						...s.unique.columns.map((c) => eref('col', s.unique.schema, s.unique.table, c)),
					],
					sharedWrites: [uniqueness(s.unique.schema, s.unique.table, s.unique.columns)],
				};
			case 'alter_unique': { // recreated as DROP $left + ADD $right: name-ref the new cols, existence-ref the old
				const { $left: from, $right: to } = s.diff;
				return {
					target: tableOf(to),
					writes: altered('uq', to.schema, to.table, to.name),
					reads: [
						...underTable(to.schema, to.table),
						...to.columns.map((c) => nref('col', to.schema, to.table, c)),
						...from.columns.map((c) => eref('col', to.schema, to.table, c)),
					],
					sharedWrites: [uniqueness(to.schema, to.table, from.columns)],
					idempotent: true,
				};
			}

			// ---- check constraints (the columns come from the CHECK expression) ----
			case 'add_check': // `ADD CHECK (c > 0)` hardcodes the columns -> NAME refs
				return {
					target: tableOf(s.check),
					writes: created('ck', s.check.schema, s.check.table, s.check.name),
					reads: [
						...underTable(s.check.schema, s.check.table),
						...s.columns.map((c) => nref('col', s.check.schema, s.check.table, c)),
					],
				};
			case 'drop_check': // cascaded by a column drop -> EXISTENCE refs
				return {
					target: tableOf(s.check),
					writes: created('ck', s.check.schema, s.check.table, s.check.name),
					reads: [
						...underTable(s.check.schema, s.check.table),
						...s.columns.map((c) => eref('col', s.check.schema, s.check.table, c)),
					],
				};
			case 'alter_check': { // recreated as DROP old + ADD new: name-ref new expr cols, existence-ref old
				const check = s.diff.$right;
				return {
					target: tableOf(check),
					writes: altered('ck', check.schema, check.table, check.name),
					reads: [
						...underTable(check.schema, check.table),
						...s.newColumns.map((c) => nref('col', check.schema, check.table, c)),
						...s.oldColumns.map((c) => eref('col', check.schema, check.table, c)),
					],
					idempotent: true,
				};
			}

			case 'rename_constraint': { // RENAME CONSTRAINT follows a column rename but is cascaded by a column drop -> EXISTENCE refs
				const target = tableOf(s);
				const reads = [...underTable(s.schema, s.table), ...s.columns.map((c) => eref('col', s.schema, s.table, c))];
				const named = (k: string) => ({
					target,
					writes: [...endpoint(k, s.schema, s.table, s.from), ...endpoint(k, s.schema, s.table, s.to)],
					reads,
				});
				const kind = s.entityType;
				switch (kind) {
					case 'pks': // `pkNames` writes the old and the new name, because the `pk` node holds no name
						return {
							target,
							writes: [
								...endpoint('pk', s.schema, s.table),
								...pkNames(s.schema, s.table, s.from),
								...pkNames(s.schema, s.table, s.to),
							],
							reads,
						};
					case 'uniques':
						return named('uq');
					case 'checks':
						return named('ck');
					case 'fks':
						return named('fk');
					default: {
						const unhandled: never = kind;
						throw new Error(`rename_constraint has the unknown constraint kind '${unhandled}'`);
					}
				}
			}

			// ---- enums (schema-scoped) ----
			case 'create_enum':
			case 'drop_enum':
				return {
					target: ['enum', s.enum.schema, s.enum.name],
					writes: created('enum', s.enum.schema, s.enum.name),
					reads: [nref('sch', s.enum.schema)],
				};
			case 'rename_enum':
				return {
					target: ['enum', s.schema, s.from],
					writes: [...endpoint('enum', s.schema, s.from), ...endpoint('enum', s.schema, s.to)],
					reads: [nref('sch', s.schema)],
				};
			case 'alter_enum':
				return {
					target: ['enum', s.to.schema, s.to.name],
					writes: altered('enum', s.to.schema, s.to.name),
					reads: [nref('sch', s.to.schema)],
				};
			case 'recreate_enum': // DROP TYPE + CREATE TYPE, and an ALTER TABLE for every column of the type
				return {
					target: ['enum', s.to.schema, s.to.name],
					writes: [
						...created('enum', s.to.schema, s.to.name),
						// The SQL ends with SET DATA TYPE for each column in `s.columns`, which would undo a
						// type change of another branch. A type change rewrites the default, so the statement
						// writes both `type` and `default`.
						...s.columns.flatMap((c) =>
							['type', 'default'].flatMap((property) => altered('colprop', c.schema, c.table, c.name, property))
						),
					],
					reads: [
						nref('sch', s.to.schema),
						...s.columns.flatMap((c) => [...underTable(c.schema, c.table), nref('col', c.schema, c.table, c.name)]),
					],
					idempotent: true,
				};
			case 'move_enum': {
				const from = { schema: s.from.schema ?? '', name: s.from.name };
				const to = { schema: s.to.schema ?? '', name: s.to.name };
				return {
					target: ['enum', from.schema, from.name],
					writes: [...endpoint('enum', from.schema, from.name), ...endpoint('enum', to.schema, to.name)],
					reads: [nref('sch', from.schema), nref('sch', to.schema)],
				};
			}

			// ---- sequences (schema-scoped) ----
			case 'create_sequence':
			case 'drop_sequence':
			case 'alter_sequence':
				return {
					target: ['sequence', s.sequence.schema, s.sequence.name],
					writes: [
						...(s.type === 'alter_sequence' ? altered : created)('seq', s.sequence.schema, s.sequence.name),
						// Only CREATE SEQUENCE checks the type names. A later CREATE TYPE, a rename or a move can
						// still give a sequence and a type one name.
						...(s.type === 'create_sequence' ? [name('type', s.sequence.schema, s.sequence.name)] : []),
					],
					reads: [nref('sch', s.sequence.schema)],
					idempotent: s.type === 'alter_sequence',
				};
			case 'rename_sequence':
				return {
					target: ['sequence', s.from.schema, s.from.name],
					writes: [...endpoint('seq', s.from.schema, s.from.name), ...endpoint('seq', s.to.schema, s.to.name)],
					reads: [nref('sch', s.from.schema)],
				};
			case 'move_sequence': {
				const from = { schema: s.from.schema ?? '', name: s.from.name };
				const to = { schema: s.to.schema ?? '', name: s.to.name };
				return {
					target: ['sequence', from.schema, from.name],
					writes: [...endpoint('seq', from.schema, from.name), ...endpoint('seq', to.schema, to.name)],
					reads: [nref('sch', from.schema), nref('sch', to.schema)],
				};
			}

			// ---- views (schema-scoped) ----
			case 'create_view':
				return {
					target: ['view', s.view.schema, s.view.name],
					writes: created('view', s.view.schema, s.view.name),
					// Postgres refuses a type change of a column that a view reads.
					reads: [
						nref('sch', s.view.schema),
						...s.dependencies.columns.map((it) => self('colprop', it.schema, it.table, it.name, 'type')),
					],
				};
			case 'drop_view':
			case 'alter_view':
				return {
					target: ['view', s.view.schema, s.view.name],
					writes: (s.type === 'alter_view' ? altered : created)('view', s.view.schema, s.view.name),
					reads: [nref('sch', s.view.schema)],
					idempotent: s.type === 'alter_view',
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

			// ---- procedures (schema-scoped; PL/pgSQL binds tables at run time, so no table reads) ----
			case 'create_procedure':
			case 'drop_procedure':
				return {
					target: ['procedure', s.procedure.schema, s.procedure.name],
					writes: created('proc', s.procedure.schema, s.procedure.name),
					reads: [nref('sch', s.procedure.schema)],
				};

			// ---- schemas (top level) ----
			case 'create_schema':
			case 'drop_schema':
				return { target: ['schema', s.name], writes: created('sch', s.name) };
			case 'rename_schema':
				return {
					target: ['schema', s.from.name],
					writes: [...endpoint('sch', s.from.name), ...endpoint('sch', s.to.name)],
				};

			// ---- policies (children of the table) ----
			case 'create_policy': // the SQL names the roles of the policy, so `policyRoles` reads their names
				return {
					target: tableOf(s.policy),
					writes: created('pol', s.policy.schema, s.policy.table, s.policy.name),
					reads: [
						...underTable(s.policy.schema, s.policy.table),
						...policyRoles(s.policy),
						// A policy has no effect on a table without row level security, so it reads that `rls` exists.
						eref('rls', s.policy.schema, s.policy.table),
					],
				};
			case 'alter_policy':
			case 'recreate_policy':
				return {
					target: tableOf(s.policy),
					writes: altered('pol', s.policy.schema, s.policy.table, s.policy.name),
					reads: [...underTable(s.policy.schema, s.policy.table), ...policyRoles(s.policy)],
					idempotent: true,
				};
			case 'drop_policy':
				return {
					target: tableOf(s.policy),
					writes: created('pol', s.policy.schema, s.policy.table, s.policy.name),
					reads: underTable(s.policy.schema, s.policy.table),
				};
			case 'rename_policy':
				return {
					target: tableOf(s.from),
					writes: [
						...endpoint('pol', s.from.schema, s.from.table, s.from.name),
						...endpoint('pol', s.to.schema, s.to.table, s.to.name),
					],
					reads: underTable(s.from.schema, s.from.table),
				};

			// ---- roles (cluster level) ----
			case 'create_role':
			case 'drop_role':
			case 'alter_role':
				return {
					target: ['role', s.role.name],
					writes: (s.type === 'alter_role' ? altered : created)('role', s.role.name),
					idempotent: s.type === 'alter_role',
				};
			case 'rename_role':
				return {
					target: ['role', s.from.name],
					writes: [...endpoint('role', s.from.name), ...endpoint('role', s.to.name)],
				};

			// ---- privileges (postgres only) ----
			case 'grant_privilege':
			case 'revoke_privilege':
			case 'regrant_privilege': {
				const { schema, table, grantee, grantor } = s.privilege;
				// ALL holds every other privilege type, so the statement writes the node of each type.
				const types = s.privilege.type === 'ALL' ? privilegeTypes : [s.privilege.type];
				return {
					target: ['table', schema || '', table || ''],
					writes: types.flatMap((type) => altered('priv', schema || '', table || '', grantee, type)),
					reads: [
						...(table ? underTable(schema || 'public', table) : []),
						nref('role', grantee),
						// The SQL does not name `grantor`: GRANT omits GRANTED BY, so the current user grants, and REVOKE
						// never names it. But the DDL key of a privilege holds `grantor`, and the `roles` edge renames it.
						// If another branch renames that role first, the create delta of GRANT keeps the old name, and
						// reconstruct finds no privilege under the key of the drop delta of REVOKE and skips the delta.
						nref('role', grantor),
					],
					idempotent: true,
				};
			}

			default: {
				// Every statement type of both dialects must have a case above.
				const unhandled: never = s;
				throw new Error(`familyRule: unhandled statement type '${(unhandled as { type: string }).type}'`);
			}
		}
	};

	// The SQL of a statement with `dependencies` names them in a view definition, an index expression or WHERE, a
	// default, a generated expression or a policy, so a rename or a drop of any of them breaks it.
	return (s: FamilyStatement): StatementRule => {
		const rule = ruleOf(s);
		if (!('dependencies' in s) || !s.dependencies) return rule;
		const { tables, views, sequences, columns } = s.dependencies;
		const reads = rule.reads ?? [];
		const found = new Set([
			...tables.flatMap((it) => underTable(it.schema, it.name)),
			...views.flatMap((it) => [nref('view', it.schema, it.name), nref('sch', it.schema)]),
			...columns.map((it) => nref('col', it.schema, it.table, it.name)),
			...sequences.flatMap((it) => [nref('seq', it.schema, it.name), nref('sch', it.schema)]),
		]);
		return { ...rule, reads: [...reads, ...[...found].filter((it) => !reads.includes(it))] };
	};
};
