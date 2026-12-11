import { findConflict } from 'src/commutativity/engine';
import type { Dependencies } from 'src/dialects/grammar';
import type { Column, Privilege } from 'src/dialects/postgres/ddl';
import type { JsonStatement } from 'src/dialects/postgres/statements';
import { describe, expect, test } from 'vitest';
import {
	build,
	check,
	col,
	fk,
	footprintsOfStatements,
	idx,
	pk,
	policy,
	privilege,
	unique,
} from './commutativity-statements';

// Verifies the verdict of the postgres footprint rules for a fixed list of branch pairs, each with
// one or a few statements. The pairs cover renames, moves and drops of referenced objects, enum and column
// changes, privileges, policies, foreign keys, and new objects whose names share one postgres namespace. The last
// group checks when the same statement on both branches counts as one change. `S` builds the statements of the
// pairs in `cases`.

const identity = (name: string): Column['identity'] => ({
	name,
	type: 'always',
	increment: null,
	minValue: null,
	maxValue: null,
	startWith: null,
	cache: null,
	cycle: null,
});

const S = {
	renameTable: (schema: string, from: string, to: string) => ({ type: 'rename_table', schema, from, to }),
	// `indexNames` are the names of the indexes, the primary key and the unique constraints of the table.
	// Postgres moves them to the target schema together with the table.
	moveTable: (name: string, from: string, to: string, indexNames: string[] = []) => ({
		type: 'move_table',
		name,
		from,
		to,
		indexNames,
	}),
	dropTable: (schema: string, name: string) =>
		({
			type: 'drop_table',
			table: { schema, name, isRlsEnabled: false, policies: [] },
			key: `${schema}.${name}`,
		}) as any,
	addColumn: (schema: string, table: string, name: string, extra: Partial<Column> = {}) => ({
		type: 'add_column',
		column: col(schema, table, name, extra),
		isPK: false,
		isCompositePK: false,
	}),
	dropColumn: (schema: string, table: string, name: string) => ({
		type: 'drop_column',
		column: col(schema, table, name),
	}),
	renameColumn: (schema: string, table: string, from: string, to: string) => ({
		type: 'rename_column',
		from: col(schema, table, from),
		to: col(schema, table, to),
	}),
	// `change` maps each changed property of the column to its old and new value, in the form that the diff
	// reports.
	alterColumn: (
		schema: string,
		table: string,
		name: string,
		extra: Partial<Column> = {},
		change: Record<string, unknown> = { notNull: { from: false, to: true } },
	) =>
		({
			type: 'alter_column',
			to: col(schema, table, name, extra),
			diff: {
				schema,
				table,
				name,
				...change,
				$left: col(schema, table, name),
				$right: col(schema, table, name, extra),
			},
		}) as any,
	recreateColumn: (schema: string, table: string, name: string) =>
		({ type: 'recreate_column', diff: { schema, table, name, $right: col(schema, table, name) } }) as any,
	createIndex: (schema: string, table: string, name: string, cols: string[]) => ({
		type: 'create_index',
		index: idx(schema, table, name, cols),
	}),
	dropIndex: (schema: string, table: string, name: string, cols: string[]) => ({
		type: 'drop_index',
		index: idx(schema, table, name, cols),
	}),
	renameIndex: (schema: string, table: string, from: string, to: string, columns: string[] = []) => ({
		type: 'rename_index',
		schema,
		table,
		from,
		to,
		columns,
	}),
	addUnique: (schema: string, table: string, name: string, cols: string[]) => ({
		type: 'add_unique',
		unique: unique(schema, table, name, cols),
	}),
	alterUnique: (schema: string, table: string, name: string, cols: string[]) =>
		({
			type: 'alter_unique',
			diff: {
				schema,
				table,
				name,
				$left: unique(schema, table, name, cols),
				$right: unique(schema, table, name, cols),
			},
		}) as any,
	addCheck: (schema: string, table: string, name: string, cols: string[]) => ({
		type: 'add_check',
		check: check(schema, table, name, cols.map((c) => `${c} > 0`).join(' and ')),
		columns: cols,
	}),
	dropCheck: (schema: string, table: string, name: string, cols: string[]) => ({
		type: 'drop_check',
		check: check(schema, table, name, cols.map((c) => `${c} > 0`).join(' and ')),
		columns: cols,
	}),
	alterCheck: (schema: string, table: string, name: string, cols: string[]) =>
		({
			type: 'alter_check',
			diff: { schema, table, name, $right: check(schema, table, name, cols.map((c) => `${c} > 1`).join(' and ')) },
			newColumns: cols,
			oldColumns: cols,
		}) as any,
	renameConstraint: (schema: string, table: string, from: string, to: string, cols: string[]) => ({
		type: 'rename_constraint',
		entityType: 'uniques',
		schema,
		table,
		from,
		to,
		columns: cols,
	}),
	addPk: (schema: string, table: string, cols: string[]) => ({ type: 'add_pk', pk: pk(schema, table, cols) }),
	createFk: (
		schema: string,
		table: string,
		name: string,
		cols: string[],
		schemaTo: string,
		tableTo: string,
		colsTo: string[],
	) => ({ type: 'create_fk', fk: fk(schema, table, name, cols, schemaTo, tableTo, colsTo) }),
	createTable: (schema: string, name: string, columns: unknown[] = []) =>
		({
			type: 'create_table',
			table: { schema, name, isRlsEnabled: false, columns, pk: null, uniques: [], checks: [], policies: [] },
		}) as any,
	dropPk: (schema: string, table: string, cols: string[]) => ({ type: 'drop_pk', pk: pk(schema, table, cols) }),
	dropUnique: (schema: string, table: string, name: string, cols: string[]) => ({
		type: 'drop_unique',
		unique: unique(schema, table, name, cols),
	}),
	createEnum: (schema: string, name: string) => ({ type: 'create_enum', enum: { schema, name, values: ['a'] } }) as any,
	// `dependencies` are the tables, views and columns that the definition of the view names.
	createView: (schema: string, name: string, dependencies: Partial<Dependencies> = {}) =>
		({
			type: 'create_view',
			view: { schema, name },
			dependencies: { tables: [], views: [], sequences: [], columns: [], ...dependencies },
		}) as any,
	createSequence: (schema: string, name: string) => ({ type: 'create_sequence', sequence: { schema, name } }) as any,
	renameRole: (from: string, to: string) => ({ type: 'rename_role', from: { name: from }, to: { name: to } }) as any,
	dropRole: (name: string) => ({ type: 'drop_role', role: { name } }) as any,
	dropEnum: (schema: string, name: string) =>
		({ type: 'drop_enum', enum: { schema, name, values: ['a', 'b'] } }) as any,
	renameEnum: (schema: string, from: string, to: string) => ({ type: 'rename_enum', schema, from, to }),
	moveEnum: (name: string, from: string, to: string) => ({
		type: 'move_enum',
		from: { schema: from, name },
		to: { schema: to, name },
	}),
	// `columns` are the columns of the enum type. The SQL of the statement converts each of them to the new type.
	recreateEnum: (schema: string, name: string, columns: object[] = []) =>
		({
			type: 'recreate_enum',
			to: { schema, name, values: ['a'] },
			columns: columns.map((it) => ({ ...it, default: { left: null, right: null } })),
		}) as any,
	dropSchema: (name: string) => ({ type: 'drop_schema', name }),
	alterRls: (schema: string, table: string, on: boolean) => ({
		type: 'alter_rls',
		schema,
		name: table,
		isRlsEnabled: on,
	}),
	grant: (schema: string, table: string, grantee: string, type: Privilege['type']) => ({
		type: 'grant_privilege',
		privilege: privilege(schema, table, grantee, type, 'admin'),
	}),
	createPolicy: (schema: string, table: string, name: string, roles = ['public'], type = 'create_policy') =>
		({ type, policy: policy(schema, table, name, roles) }) as any,
} satisfies Record<string, (...args: any[]) => JsonStatement>;

// Tells whether the footprints of two branches conflict.
function conflicts(a: JsonStatement[], b: JsonStatement[]): boolean {
	return !!findConflict(footprintsOfStatements(a), footprintsOfStatements(b));
}

type Case = { name: string; a: JsonStatement[]; b: JsonStatement[]; expect: 'conflict' | 'commute' };

const cases: Case[] = [
	// rename/move an object CONFLICTS with any statement that names it: replaying
	// `RENAME users→people; ADD/INDEX ... ON users` fails, so they are not
	// order-independent and must not be reported as commutative.
	{
		name: 'rename_table ∥ create_index (references old name) conflict',
		a: [S.renameTable('public', 'users', 'people')],
		b: [S.createIndex('public', 'users', 'ix', ['name'])],
		expect: 'conflict',
	},
	{
		name: 'move_table ∥ create_index (references old name) conflict',
		a: [S.moveTable('users', 'public', 'app')],
		b: [S.createIndex('public', 'users', 'ix', ['name'])],
		expect: 'conflict',
	},
	{
		name: 'rename_table ∥ create_view over the old name conflict',
		a: [S.renameTable('public', 'users', 'people')],
		b: [S.createView('public', 'v', { tables: [{ schema: 'public', name: 'users' }] })],
		expect: 'conflict',
	},
	{
		name: 'drop_table ∥ create_view over it conflict',
		a: [S.dropTable('app', 'users')],
		b: [S.createView('public', 'v', { tables: [{ schema: 'app', name: 'users' }] })],
		expect: 'conflict',
	},
	{
		name: 'rename_column ∥ create_view over the old column name conflict',
		a: [S.renameColumn('public', 'users', 'email', 'mail')],
		b: [S.createView('public', 'v', { columns: [{ schema: 'public', table: 'users', name: 'email' }] })],
		expect: 'conflict',
	},
	{
		name: 'rename_view ∥ create_view over the old view name conflict',
		a: [{ type: 'rename_view', from: { schema: 'public', name: 'u' }, to: { schema: 'public', name: 'w' } }],
		b: [S.createView('public', 'v', { views: [{ schema: 'public', name: 'u' }] })],
		expect: 'conflict',
	},
	{
		name: 'rename_table ∥ create_view over another table commute',
		a: [S.renameTable('public', 'orders', 'purchases')],
		b: [S.createView('public', 'v', { tables: [{ schema: 'public', name: 'users' }] })],
		expect: 'commute',
	},
	{
		name: 'rename_table ∥ add_column (references old name) conflict',
		a: [S.renameTable('public', 'users', 'people')],
		b: [S.addColumn('public', 'users', 'email')],
		expect: 'conflict',
	},
	{
		name: 'move_table of a table with an index ∥ create_index with that name in the target schema conflict',
		a: [S.moveTable('users', 'public', 'archive', ['users_email_ix'])],
		b: [S.createIndex('archive', 'orders', 'users_email_ix', ['email'])],
		expect: 'conflict',
	},
	{
		name: 'move_table of a table with an index ∥ create_index with another name in the target schema commute',
		a: [S.moveTable('users', 'public', 'archive', ['users_email_ix'])],
		b: [S.createIndex('archive', 'orders', 'orders_email_ix', ['email'])],
		expect: 'commute',
	},
	{
		name: 'move_table ∥ add_column (references old name) conflict',
		a: [S.moveTable('users', 'public', 'app')],
		b: [S.addColumn('public', 'users', 'email')],
		expect: 'conflict',
	},
	{
		name: 'rename_column ∥ create_index over old name conflict',
		a: [S.renameColumn('public', 'users', 'name', 'full')],
		b: [S.createIndex('public', 'users', 'ix', ['name'])],
		expect: 'conflict',
	},

	// drops dominate the subtree
	{
		name: 'drop_table ∥ create_index (same table) conflict',
		a: [S.dropTable('public', 'users')],
		b: [S.createIndex('public', 'users', 'ix', ['name'])],
		expect: 'conflict',
	},
	{
		name: 'drop_table ∥ rename_index (same table) conflict',
		a: [S.dropTable('public', 'users')],
		b: [S.renameIndex('public', 'users', 'ix', 'ix2')],
		expect: 'conflict',
	},
	{
		name: 'drop_table ∥ alter_rls (same table) conflict',
		a: [S.dropTable('public', 'users')],
		b: [S.alterRls('public', 'users', true)],
		expect: 'conflict',
	},
	{
		name: 'drop_schema ∥ add_column (in schema) conflict',
		a: [S.dropSchema('public')],
		b: [S.addColumn('public', 'users', 'email')],
		expect: 'conflict',
	},

	// cross-references: dropping the referenced resource conflicts
	{
		name: 'drop_column c ∥ create_index over c conflict',
		a: [S.dropColumn('public', 'users', 'name')],
		b: [S.createIndex('public', 'users', 'ix', ['name'])],
		expect: 'conflict',
	},
	{
		name: 'add_pk over c ∥ drop_column c conflict',
		a: [S.addPk('public', 'users', ['id'])],
		b: [S.dropColumn('public', 'users', 'id')],
		expect: 'conflict',
	},
	{
		name: 'create_fk ∥ drop_table (fk target) conflict',
		a: [S.createFk('public', 'orders', 'fk', ['uid'], 'public', 'users', ['id'])],
		b: [S.dropTable('public', 'users')],
		expect: 'conflict',
	},
	{
		name: 'create_fk ∥ drop_column (target col) conflict',
		a: [S.createFk('public', 'orders', 'fk', ['uid'], 'public', 'users', ['id'])],
		b: [S.dropColumn('public', 'users', 'id')],
		expect: 'conflict',
	},
	{
		name: 'add_column(enum) ∥ drop_enum (that enum) conflict',
		a: [S.addColumn('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' })],
		b: [S.dropEnum('public', 'user_role')],
		expect: 'conflict',
	},

	// create_table names the enum type of its column in its SQL, so a rename, move or drop of that type conflicts
	{
		name: 'create_table(enum column) ∥ rename_enum (that enum) conflict',
		a: [
			S.createTable('public', 'staff', [col('public', 'staff', 'role', { type: 'user_role', typeSchema: 'public' })]),
		],
		b: [S.renameEnum('public', 'user_role', 'staff_role')],
		expect: 'conflict',
	},
	{
		name: 'create_table(enum column) ∥ move_enum (that enum) conflict',
		a: [
			S.createTable('public', 'staff', [col('public', 'staff', 'role', { type: 'user_role', typeSchema: 'public' })]),
		],
		b: [S.moveEnum('user_role', 'public', 'app')],
		expect: 'conflict',
	},
	{
		name: 'create_table(enum column) ∥ drop_enum (that enum) conflict',
		a: [
			S.createTable('public', 'staff', [col('public', 'staff', 'role', { type: 'user_role', typeSchema: 'public' })]),
		],
		b: [S.dropEnum('public', 'user_role')],
		expect: 'conflict',
	},
	{
		name: 'create_table(enum column) ∥ rename_enum (other enum) commute',
		a: [
			S.createTable('public', 'staff', [col('public', 'staff', 'role', { type: 'user_role', typeSchema: 'public' })]),
		],
		b: [S.renameEnum('public', 'mood', 'feeling')],
		expect: 'commute',
	},

	// recreate_enum drops and creates the type, and it converts every column of that type by name
	{
		name: 'recreate_enum ∥ create_table (uses the enum) conflict',
		a: [S.recreateEnum('public', 'user_role')],
		b: [
			S.createTable('public', 'staff', [col('public', 'staff', 'role', { type: 'user_role', typeSchema: 'public' })]),
		],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum ∥ add_column (uses the enum) conflict',
		a: [S.recreateEnum('public', 'user_role')],
		b: [S.addColumn('public', 'staff', 'role', { type: 'user_role', typeSchema: 'public' })],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum ∥ alter_column (changes a column to the enum type) conflict',
		a: [S.recreateEnum('public', 'user_role')],
		b: [S.alterColumn('public', 'staff', 'role', { type: 'user_role', typeSchema: 'public' }, {
			type: { from: 'varchar', to: 'user_role' },
		})],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum(converts c) ∥ rename_column c conflict',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.renameColumn('public', 'users', 'role', 'position')],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum(converts c) ∥ drop_column c conflict',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.dropColumn('public', 'users', 'role')],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum(converts c) ∥ rename_table (table of c) conflict',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.renameTable('public', 'users', 'people')],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum(converts c) ∥ move_table (table of c) conflict',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.moveTable('users', 'public', 'app')],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum(converts c) ∥ drop_table (table of c) conflict',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.dropTable('public', 'users')],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum(converts c) ∥ add_column d (unrelated) commute',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.addColumn('public', 'users', 'd')],
		expect: 'commute',
	},
	{
		name: 'recreate_enum(converts c) ∥ alter_column c (changes the type to another enum) conflict',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.alterColumn('public', 'users', 'role', { type: 'job', typeSchema: 'public' }, {
			type: { from: 'user_role', to: 'job' },
		})],
		expect: 'conflict',
	},
	{
		name: 'recreate_enum(converts c) ∥ alter_column c NOT NULL commute',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.alterColumn('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' })],
		expect: 'commute',
	},
	{
		name: 'recreate_enum(converts c) ∥ alter_column d (changes the type) commute',
		a: [
			S.recreateEnum('public', 'user_role', [
				col('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }),
			]),
		],
		b: [S.alterColumn('public', 'users', 'd', { type: 'text' }, { type: { from: 'varchar', to: 'text' } })],
		expect: 'commute',
	},

	// the footprint of alter_column names each property that its SQL changes or needs
	{
		name: 'alter_column c NOT NULL ∥ alter_column c default commute',
		a: [S.alterColumn('public', 'users', 'c')],
		b: [S.alterColumn('public', 'users', 'c', {}, { default: { from: null, to: "'x'" } })],
		expect: 'commute',
	},
	{
		name: 'alter_column c NOT NULL ∥ alter_column c type commute',
		a: [S.alterColumn('public', 'users', 'c')],
		b: [S.alterColumn('public', 'users', 'c', { type: 'text' }, { type: { from: 'varchar', to: 'text' } })],
		expect: 'commute',
	},
	{
		name: 'alter_column c default ∥ alter_column c default conflict',
		a: [S.alterColumn('public', 'users', 'c', { default: "'x'" }, { default: { from: null, to: "'x'" } })],
		b: [S.alterColumn('public', 'users', 'c', { default: "'y'" }, { default: { from: null, to: "'y'" } })],
		expect: 'conflict',
	},
	{
		name: 'alter_column c type ∥ alter_column c default (the type change rewrites it) conflict',
		a: [S.alterColumn('public', 'users', 'c', { type: 'integer' }, { type: { from: 'varchar', to: 'integer' } })],
		b: [S.alterColumn('public', 'users', 'c', {}, { default: { from: null, to: "'5'" } })],
		expect: 'conflict',
	},
	{
		name: 'alter_column c NOT NULL ∥ alter_column c identity (it needs NOT NULL) conflict',
		a: [S.alterColumn('public', 'users', 'c', {}, { notNull: { from: true, to: false } })],
		b: [
			S.alterColumn('public', 'users', 'c', { identity: identity('c_seq') }, {
				identity: { from: null, to: identity('c_seq') },
			}),
		],
		expect: 'conflict',
	},
	{
		name: 'alter_column c NOT NULL ∥ rename_column c conflict',
		a: [S.alterColumn('public', 'users', 'c')],
		b: [S.renameColumn('public', 'users', 'c', 'd')],
		expect: 'conflict',
	},
	{
		name: 'alter_column(enum column) NOT NULL ∥ rename_enum commute',
		a: [S.alterColumn('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' })],
		b: [S.renameEnum('public', 'user_role', 'staff_role')],
		expect: 'commute',
	},
	{
		name: 'alter_column(enum column) NOT NULL ∥ move_enum commute',
		a: [S.alterColumn('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' })],
		b: [S.moveEnum('user_role', 'public', 'app')],
		expect: 'commute',
	},
	{
		name: 'alter_column(enum column) default ∥ rename_enum conflict',
		a: [S.alterColumn('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }, {
			default: { from: null, to: "'a'" },
		})],
		b: [S.renameEnum('public', 'user_role', 'staff_role')],
		expect: 'conflict',
	},
	{
		name: 'alter_column(to an enum type) ∥ move_enum conflict',
		a: [S.alterColumn('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }, {
			type: { from: 'varchar', to: 'user_role' },
		})],
		b: [S.moveEnum('user_role', 'public', 'app')],
		expect: 'conflict',
	},
	{
		name: 'alter_column(generated enum column) DROP EXPRESSION ∥ rename_enum commute',
		a: [S.alterColumn('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }, {
			generated: { from: { as: `'a'::"user_role"`, type: 'stored' }, to: null },
		})],
		b: [S.renameEnum('public', 'user_role', 'staff_role')],
		expect: 'commute',
	},
	{
		name: 'alter_column(generated enum column) DROP EXPRESSION and a new type ∥ rename_enum conflict',
		a: [S.alterColumn('public', 'users', 'role', { type: 'user_role', typeSchema: 'public' }, {
			generated: { from: { as: `'a'`, type: 'stored' }, to: null },
			type: { from: 'varchar', to: 'user_role' },
		})],
		b: [S.renameEnum('public', 'user_role', 'staff_role')],
		expect: 'conflict',
	},

	// the footprint of a privilege statement names its table, its grantee, its privilege type and its grantor
	{
		name: 'grant SELECT ∥ grant INSERT (same table and role) commute',
		a: [S.grant('public', 'users', 'r', 'SELECT')],
		b: [S.grant('public', 'users', 'r', 'INSERT')],
		expect: 'commute',
	},
	{
		name: 'grant SELECT to r ∥ grant SELECT to r2 commute',
		a: [S.grant('public', 'users', 'r', 'SELECT')],
		b: [S.grant('public', 'users', 'r2', 'SELECT')],
		expect: 'commute',
	},
	{
		name: 'grant SELECT ∥ revoke SELECT (same table and role) conflict',
		a: [S.grant('public', 'users', 'r', 'SELECT')],
		b: [{ ...S.grant('public', 'users', 'r', 'SELECT'), type: 'revoke_privilege' }],
		expect: 'conflict',
	},
	{
		name: 'grant ALL ∥ revoke SELECT (ALL holds SELECT) conflict',
		a: [S.grant('public', 'users', 'r', 'ALL')],
		b: [{ ...S.grant('public', 'users', 'r', 'SELECT'), type: 'revoke_privilege' }],
		expect: 'conflict',
	},
	{
		name: 'grant by admin ∥ rename_role admin (the key of the privilege holds it) conflict',
		a: [S.grant('public', 'users', 'r', 'SELECT')],
		b: [S.renameRole('admin', 'owner')],
		expect: 'conflict',
	},
	{
		name: 'revoke of a privilege that admin granted ∥ rename_role admin (the key of the privilege holds it) conflict',
		a: [{ ...S.grant('public', 'users', 'r', 'SELECT'), type: 'revoke_privilege' }],
		b: [S.renameRole('admin', 'owner')],
		expect: 'conflict',
	},

	// a policy names its roles in its SQL, except the built-in role names
	{
		name: 'create_policy(to r) ∥ rename_role r conflict',
		a: [S.createPolicy('public', 'users', 'p', ['r'])],
		b: [S.renameRole('r', 'r2')],
		expect: 'conflict',
	},
	{
		name: 'create_policy(to r) ∥ drop_role r conflict',
		a: [S.createPolicy('public', 'users', 'p', ['r'])],
		b: [S.dropRole('r')],
		expect: 'conflict',
	},
	{
		name: 'alter_policy(to r) ∥ rename_role r conflict',
		a: [S.createPolicy('public', 'users', 'p', ['r'], 'alter_policy')],
		b: [S.renameRole('r', 'r2')],
		expect: 'conflict',
	},
	{
		name: 'recreate_policy(to r) ∥ drop_role r conflict',
		a: [S.createPolicy('public', 'users', 'p', ['r'], 'recreate_policy')],
		b: [S.dropRole('r')],
		expect: 'conflict',
	},
	{
		name: 'create_policy(to r) ∥ rename_role of another role commute',
		a: [S.createPolicy('public', 'users', 'p', ['r'])],
		b: [S.renameRole('x', 'y')],
		expect: 'commute',
	},
	{
		name: 'create_policy(to built-in names) ∥ drop_role with such a name commute',
		a: [S.createPolicy('public', 'users', 'p', ['public', 'current_user', 'current_role', 'session_user'])],
		b: [S.dropRole('current_user')],
		expect: 'commute',
	},

	// a foreign key needs a primary key, a unique constraint or a unique index on the columns that it references.
	// The rules cannot count these guarantees, so a drop conflicts with a new foreign key also when another
	// guarantee of the same columns remains, although both orders run then.
	{
		name: 'create_fk ∥ drop_pk (on the referenced columns) conflict',
		a: [S.createFk('public', 'orders', 'fk', ['uid'], 'public', 'users', ['id'])],
		b: [S.dropPk('public', 'users', ['id'])],
		expect: 'conflict',
	},
	{
		name: 'create_fk ∥ drop_unique (on the referenced columns) conflict',
		a: [S.createFk('public', 'orders', 'fk', ['uid'], 'public', 'users', ['id'])],
		b: [S.dropUnique('public', 'users', 'users_id_uq', ['id'])],
		expect: 'conflict',
	},
	{
		name: 'create_fk(two columns) ∥ drop_unique (same columns in another order) conflict',
		a: [S.createFk('public', 'orders', 'fk', ['a', 'b'], 'public', 'users', ['x', 'y'])],
		b: [S.dropUnique('public', 'users', 'users_uq', ['y', 'x'])],
		expect: 'conflict',
	},
	{
		name: 'rename_table with create_fk to the new name ∥ drop of a unique index on the referenced columns conflict',
		a: [
			S.renameTable('public', 'users', 'accounts'),
			S.createFk('public', 'posts', 'posts_user_fk', ['user_id'], 'public', 'accounts', ['id']),
		],
		b: [{ type: 'drop_index', index: { ...idx('public', 'users', 'users_id_ux', ['id']), isUnique: true } }],
		expect: 'conflict',
	},
	{
		name: 'rename_table ∥ drop of an index that is not unique commute',
		a: [S.renameTable('public', 'users', 'accounts')],
		b: [S.dropIndex('public', 'users', 'users_id_ix', ['id'])],
		expect: 'commute',
	},
	{
		name: 'create_fk ∥ drop of a unique index (on the referenced columns) conflict',
		a: [S.createFk('public', 'orders', 'fk', ['uid'], 'public', 'users', ['id'])],
		b: [{ type: 'drop_index', index: { ...idx('public', 'users', 'users_id_ux', ['id']), isUnique: true } }],
		expect: 'conflict',
	},
	{
		name: 'create_fk ∥ drop_unique (on other columns) commute',
		a: [S.createFk('public', 'orders', 'fk', ['uid'], 'public', 'users', ['id'])],
		b: [S.dropUnique('public', 'users', 'users_email_uq', ['email'])],
		expect: 'commute',
	},
	{
		name: 'create_fk ∥ add_unique (on the referenced columns) commute',
		a: [S.createFk('public', 'orders', 'fk', ['uid'], 'public', 'users', ['id'])],
		b: [S.addUnique('public', 'users', 'users_id_uq', ['id'])],
		expect: 'commute',
	},
	{
		name: 'create_fk ∥ create of a unique index (on the referenced columns) commute',
		a: [S.createFk('public', 'orders', 'fk', ['uid'], 'public', 'users', ['id'])],
		b: [{ type: 'create_index', index: { ...idx('public', 'users', 'users_id_ux', ['id']), isUnique: true } }],
		expect: 'commute',
	},
	{
		name: 'drop_unique ∥ drop of a unique index (same columns) commute',
		a: [S.dropUnique('public', 'users', 'users_id_uq', ['id'])],
		b: [{ type: 'drop_index', index: { ...idx('public', 'users', 'users_id_ux', ['id']), isUnique: true } }],
		expect: 'commute',
	},
	{
		name: 'add_pk ∥ add_unique (same columns, both give a key) commute',
		a: [S.addPk('public', 'users', ['id'])],
		b: [S.addUnique('public', 'users', 'users_id_uq', ['id'])],
		expect: 'commute',
	},

	// two new objects with one name conflict when postgres keeps both names in one namespace: the relations
	// of a schema, the types of a schema, or the constraints of a table
	{
		name: 'create_index x ∥ create_table x (relations of one schema) conflict',
		a: [S.createIndex('public', 'users', 'x', ['name'])],
		b: [S.createTable('public', 'x')],
		expect: 'conflict',
	},
	{
		name: 'create_index x ∥ create_table x (other schema) commute',
		a: [S.createIndex('public', 'users', 'x', ['name'])],
		b: [S.createTable('app', 'x')],
		expect: 'commute',
	},
	{
		name: 'create_sequence x ∥ create_view x (relations) conflict',
		a: [S.createSequence('public', 'x')],
		b: [S.createView('public', 'x')],
		expect: 'conflict',
	},
	{
		name: 'create_enum x ∥ create_table x (types) conflict',
		a: [S.createEnum('public', 'x')],
		b: [S.createTable('public', 'x')],
		expect: 'conflict',
	},
	{
		name: 'create_enum x ∥ create_index x (a type and a relation) commute',
		a: [S.createEnum('public', 'x')],
		b: [S.createIndex('public', 'users', 'x', ['name'])],
		expect: 'commute',
	},
	{
		name: 'add_unique u ∥ add_check u (constraints of one table) conflict',
		a: [S.addUnique('public', 'users', 'u', ['a'])],
		b: [S.addCheck('public', 'users', 'u', ['b'])],
		expect: 'conflict',
	},
	{
		name: 'add_check u ∥ add_check u (other table) commute',
		a: [S.addCheck('public', 'users', 'u', ['a'])],
		b: [S.addCheck('public', 'orders', 'u', ['b'])],
		expect: 'commute',
	},
	{
		name: 'add_unique u ∥ add_unique u (other table, but one index name in the schema) conflict',
		a: [S.addUnique('public', 'users', 'u', ['a'])],
		b: [S.addUnique('public', 'orders', 'u', ['b'])],
		expect: 'conflict',
	},
	{
		name: 'add_unique u ∥ create_index u (the constraint has an index with its name) conflict',
		a: [S.addUnique('public', 'users', 'u', ['a'])],
		b: [S.createIndex('public', 'orders', 'u', ['b'])],
		expect: 'conflict',
	},

	// granularity: distinct named children on the same table are independent
	{
		name: 'add_unique u1 ∥ add_unique u2 (diff names) commute',
		a: [S.addUnique('public', 'users', 'u1', ['a'])],
		b: [S.addUnique('public', 'users', 'u2', ['b'])],
		expect: 'commute',
	},
	{
		name: 'add_unique u1 ∥ add_unique u1 (same name) conflict',
		a: [S.addUnique('public', 'users', 'u1', ['a'])],
		b: [S.addUnique('public', 'users', 'u1', ['a'])],
		expect: 'conflict',
	},
	{
		name: 'add_column x ∥ add_column y (diff cols) commute',
		a: [S.addColumn('public', 'users', 'x')],
		b: [S.addColumn('public', 'users', 'y')],
		expect: 'commute',
	},
	{
		name: 'add_pk over c ∥ add_column d (diff col) commute',
		a: [S.addPk('public', 'users', ['id'])],
		b: [S.addColumn('public', 'users', 'd')],
		expect: 'commute',
	},
	{
		name: 'create_index a ∥ create_index b (diff idx) commute',
		a: [S.createIndex('public', 'users', 'ixa', ['a'])],
		b: [S.createIndex('public', 'users', 'ixb', ['b'])],
		expect: 'commute',
	},
	{
		name: 'create_index a ∥ drop_index a (same idx) conflict',
		a: [S.createIndex('public', 'users', 'ix', ['a'])],
		b: [S.dropIndex('public', 'users', 'ix', ['a'])],
		expect: 'conflict',
	},

	// table-level aspects are siblings, not the table itself
	{
		name: 'alter_rls ∥ add_column (same table) commute',
		a: [S.alterRls('public', 'users', true)],
		b: [S.addColumn('public', 'users', 'email')],
		expect: 'commute',
	},
	{
		name: 'alter_rls that enables ∥ create_policy (same table) commute',
		a: [S.alterRls('public', 'users', true)],
		b: [S.createPolicy('public', 'users', 'p1')],
		expect: 'commute',
	},
	// postgres does not enforce a policy on a table without row level security
	{
		name: 'alter_rls that disables ∥ create_policy (same table) conflict',
		a: [S.alterRls('public', 'users', false)],
		b: [S.createPolicy('public', 'users', 'p1')],
		expect: 'conflict',
	},
	{
		name: 'alter_rls that disables ∥ create_policy (another table) commute',
		a: [S.alterRls('public', 'users', false)],
		b: [S.createPolicy('public', 'orders', 'p1')],
		expect: 'commute',
	},

	// renames occupy BOTH endpoints
	{
		name: 'rename_column c1->c2 ∥ add_column c3 commute',
		a: [S.renameColumn('public', 'users', 'c1', 'c2')],
		b: [S.addColumn('public', 'users', 'c3')],
		expect: 'commute',
	},
	{
		name: 'rename_column c1->c2 ∥ drop_column c1 (source) conflict',
		a: [S.renameColumn('public', 'users', 'c1', 'c2')],
		b: [S.dropColumn('public', 'users', 'c1')],
		expect: 'conflict',
	},
	{
		name: 'rename_column c1->c2 ∥ add_column c2 (target) conflict',
		a: [S.renameColumn('public', 'users', 'c1', 'c2')],
		b: [S.addColumn('public', 'users', 'c2')],
		expect: 'conflict',
	},
	{
		name: 'rename_table ∥ drop_table (same table) conflict',
		a: [S.renameTable('public', 'users', 'people')],
		b: [S.dropTable('public', 'users')],
		expect: 'conflict',
	},
	{
		name: 'rename_table ∥ rename_table (same table) conflict',
		a: [S.renameTable('public', 'users', 'people')],
		b: [S.renameTable('public', 'users', 'staff')],
		expect: 'conflict',
	},

	// existence vs identity: an existing index follows a column rename but is
	// cascaded away by a column drop — so drop conflicts, rename/alter commute
	{
		name: 'drop_column c ∥ drop_index over c (cascade) conflict',
		a: [S.dropColumn('public', 'users', 'c')],
		b: [S.dropIndex('public', 'users', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'rename_column c ∥ drop_index over c (index follows) commute',
		a: [S.renameColumn('public', 'users', 'c', 'c2')],
		b: [S.dropIndex('public', 'users', 'ix', ['c'])],
		expect: 'commute',
	},
	{
		name: 'alter_column c ∥ drop_index over c commute',
		a: [S.alterColumn('public', 'users', 'c')],
		b: [S.dropIndex('public', 'users', 'ix', ['c'])],
		expect: 'commute',
	},
	{
		name: 'add_column c ∥ drop_index over c (col had to exist) conflict',
		a: [S.addColumn('public', 'users', 'c')],
		b: [S.dropIndex('public', 'users', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'drop_column c ∥ rename_index over c (cascade) conflict',
		a: [S.dropColumn('public', 'users', 'c')],
		b: [S.renameIndex('public', 'users', 'ix', 'ix2', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'rename_column c ∥ rename_index over c (both follow) commute',
		a: [S.renameColumn('public', 'users', 'c', 'c2')],
		b: [S.renameIndex('public', 'users', 'ix', 'ix2', ['c'])],
		expect: 'commute',
	},
	// alter_column keeps the name of c, so the SQL of create_index can still name c
	{
		name: 'alter_column c ∥ create_index over c commute',
		a: [S.alterColumn('public', 'users', 'c')],
		b: [S.createIndex('public', 'users', 'ix', ['c'])],
		expect: 'commute',
	},
	{
		name: 'rename_column c ∥ create_index over c (DDL names c) conflict',
		a: [S.renameColumn('public', 'users', 'c', 'c2')],
		b: [S.createIndex('public', 'users', 'ix', ['c'])],
		expect: 'conflict',
	},

	// checks: columns parsed from the expression get the same treatment as uniques
	{
		name: 'add_check(c) ∥ drop_column c (expr names c) conflict',
		a: [S.addCheck('public', 'users', 'ck', ['c'])],
		b: [S.dropColumn('public', 'users', 'c')],
		expect: 'conflict',
	},
	{
		name: 'add_check(c) ∥ rename_column c (expr names c) conflict',
		a: [S.addCheck('public', 'users', 'ck', ['c'])],
		b: [S.renameColumn('public', 'users', 'c', 'c2')],
		expect: 'conflict',
	},
	{
		name: 'drop_check(c) ∥ drop_column c (cascade) conflict',
		a: [S.dropCheck('public', 'users', 'ck', ['c'])],
		b: [S.dropColumn('public', 'users', 'c')],
		expect: 'conflict',
	},
	{
		name: 'drop_check(c) ∥ rename_column c (check follows) commute',
		a: [S.dropCheck('public', 'users', 'ck', ['c'])],
		b: [S.renameColumn('public', 'users', 'c', 'c2')],
		expect: 'commute',
	},
	{
		name: 'add_check(c) ∥ add_column d (unrelated col) commute',
		a: [S.addCheck('public', 'users', 'ck', ['c'])],
		b: [S.addColumn('public', 'users', 'd')],
		expect: 'commute',
	},

	// alter_unique = DROP old + ADD new: the ADD hardcodes columns, so rename/drop of one conflicts
	{
		name: 'alter_unique(c) ∥ rename_column c conflict',
		a: [S.alterUnique('public', 'users', 'uq', ['c'])],
		b: [S.renameColumn('public', 'users', 'c', 'c2')],
		expect: 'conflict',
	},
	{
		name: 'alter_unique(c) ∥ drop_column c conflict',
		a: [S.alterUnique('public', 'users', 'uq', ['c'])],
		b: [S.dropColumn('public', 'users', 'c')],
		expect: 'conflict',
	},
	{
		name: 'alter_unique(c) ∥ add_column d (unrelated col) commute',
		a: [S.alterUnique('public', 'users', 'uq', ['c'])],
		b: [S.addColumn('public', 'users', 'd')],
		expect: 'commute',
	},

	// alter_check = DROP old + ADD new; columns parsed from both expressions
	{
		name: 'alter_check(c) ∥ rename_column c conflict',
		a: [S.alterCheck('public', 'users', 'ck', ['c'])],
		b: [S.renameColumn('public', 'users', 'c', 'c2')],
		expect: 'conflict',
	},
	{
		name: 'alter_check(c) ∥ drop_column c conflict',
		a: [S.alterCheck('public', 'users', 'ck', ['c'])],
		b: [S.dropColumn('public', 'users', 'c')],
		expect: 'conflict',
	},
	{
		name: 'alter_check(c) ∥ add_column d (unrelated col) commute',
		a: [S.alterCheck('public', 'users', 'ck', ['c'])],
		b: [S.addColumn('public', 'users', 'd')],
		expect: 'commute',
	},

	// rename_constraint: renames the constraint (not the columns) — follows a column
	// rename but is cascaded by a column drop
	{
		name: 'rename_constraint(on c) ∥ drop_column c (cascade) conflict',
		a: [S.renameConstraint('public', 'users', 'uq', 'uq2', ['c'])],
		b: [S.dropColumn('public', 'users', 'c')],
		expect: 'conflict',
	},
	{
		name: 'rename_constraint(on c) ∥ rename_column c (follows) commute',
		a: [S.renameConstraint('public', 'users', 'uq', 'uq2', ['c'])],
		b: [S.renameColumn('public', 'users', 'c', 'c2')],
		expect: 'commute',
	},
	{
		name: 'rename_constraint(on c) ∥ add_column d (unrelated) commute',
		a: [S.renameConstraint('public', 'users', 'uq', 'uq2', ['c'])],
		b: [S.addColumn('public', 'users', 'd')],
		expect: 'commute',
	},

	// recreate_column = DROP + re-ADD: cascades the column's indexes/constraints,
	// so ops on them conflict; unrelated columns still commute
	{
		name: 'recreate_column c ∥ create_index over c conflict',
		a: [S.recreateColumn('public', 'users', 'c')],
		b: [S.createIndex('public', 'users', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'recreate_column c ∥ drop_index over c conflict',
		a: [S.recreateColumn('public', 'users', 'c')],
		b: [S.dropIndex('public', 'users', 'ix', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'recreate_column c ∥ add_pk over c conflict',
		a: [S.recreateColumn('public', 'users', 'c')],
		b: [S.addPk('public', 'users', ['c'])],
		expect: 'conflict',
	},
	{
		name: 'recreate_column c ∥ add_column d (unrelated) commute',
		a: [S.recreateColumn('public', 'users', 'c')],
		b: [S.addColumn('public', 'users', 'd')],
		expect: 'commute',
	},
];

describe('footprint commutativity — curated scenarios (postgres)', () => {
	test.each(cases)('$name', async ({ a, b, expect: want }) => {
		expect(conflicts(a, b)).toBe(want === 'conflict');
	});
});

// The rules treat the same statement on two branches as one change only when its SQL is idempotent.
describe('the same statement on both branches', () => {
	const conflictsWithItself = (statement: JsonStatement) => conflicts([statement], [structuredClone(statement)]);

	test('a recreate_index commutes with itself', async () => {
		expect(conflictsWithItself(build('recreate_index'))).toBe(false);
	});

	test('an alter_pk with its DROP CONSTRAINT commutes, and one without it conflicts', async () => {
		expect(conflictsWithItself(build('alter_pk'))).toBe(false);
		expect(conflictsWithItself({ ...build('alter_pk'), deleted: true } as JsonStatement)).toBe(true);
	});

	test('a statement kind whose SQL fails on the second run conflicts', async () => {
		expect(conflictsWithItself(build('add_column'))).toBe(true);
		expect(conflictsWithItself(build('create_index'))).toBe(true);
		expect(conflictsWithItself(build('drop_table'))).toBe(true);
	});
});
