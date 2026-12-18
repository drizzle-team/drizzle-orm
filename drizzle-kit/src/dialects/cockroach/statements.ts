import type { Simplify } from '../../utils';
import type { Dependencies } from '../grammar';
import type {
	CheckConstraint,
	Column,
	DiffEntities,
	Enum,
	ForeignKey,
	Index,
	Policy,
	PrimaryKey,
	Role,
	Schema,
	Sequence,
	Table,
	View,
} from './ddl';

export interface JsonCreateTable {
	type: 'create_table';
	table: Table;
	// `dependencies` is optional here and on the statements below, because the convertors call each other
	// without it. For example, `recreate_index` calls the `create_index` convertor.
	dependencies?: Dependencies;
}

export interface JsonDropTable {
	type: 'drop_table';
	table: Table;
	key: string;
}

export interface JsonRenameTable {
	type: 'rename_table';
	schema: string;
	from: string;
	to: string;
}

export interface JsonCreateEnum {
	type: 'create_enum';
	enum: Enum;
}

export interface JsonDropEnum {
	type: 'drop_enum';
	enum: Enum;
}

export interface JsonMoveEnum {
	type: 'move_enum';
	from: { name: string; schema: string | null };
	to: { name: string; schema: string | null };
}

export interface JsonRenameEnum {
	type: 'rename_enum';
	schema: string;
	from: string;
	to: string;
}

export interface JsonRecreateEnum {
	type: 'recreate_enum';
	to: Enum;
	columns: (Omit<Column, 'default'> & {
		default: {
			left: Column['default'];
			right: Column['default'];
		};
	})[];
	from: Enum;
}

export interface JsonAlterEnum {
	type: 'alter_enum';
	to: Enum;
	from: Enum;
	diff: {
		type: 'same' | 'removed' | 'added';
		value: string;
		beforeValue?: string;
	}[];
}

export interface JsonAlterColumnAddNotNull {
	type: 'alter_add_column_not_null';
	table: string;
	schema: string;
	column: string;
}

export interface JsonAlterColumnDropNotNull {
	type: 'alter_drop_column_not_null';
	table: string;
	schema: string;
	column: string;
}

export interface JsonCreateRole {
	type: 'create_role';
	role: Role;
}

export interface JsonDropRole {
	type: 'drop_role';
	role: Role;
}
export interface JsonRenameRole {
	type: 'rename_role';
	from: Role;
	to: Role;
}

export interface JsonAlterRole {
	type: 'alter_role';
	diff: DiffEntities['roles'];
	role: Role;
}

export interface JsonCreateSequence {
	type: 'create_sequence';
	sequence: Sequence;
}

export interface JsonDropSequence {
	type: 'drop_sequence';
	sequence: Sequence;
}

export interface JsonMoveSequence {
	type: 'move_sequence';
	from: { name: string; schema: string | null };
	to: { name: string; schema: string | null };
}

export interface JsonRenameSequence {
	type: 'rename_sequence';
	from: Sequence;
	to: Sequence;
}

export interface JsonAlterSequence {
	type: 'alter_sequence';
	diff: DiffEntities['sequences'];
	sequence: Sequence;
}

export interface JsonDropColumn {
	type: 'drop_column';
	column: Column;
}

export interface JsonAddColumn {
	type: 'add_column';
	column: Column;
	dependencies?: Dependencies;
}

export interface JsonCreatePolicy {
	type: 'create_policy';
	policy: Policy;
	dependencies?: Dependencies;
}

export interface JsonDropPolicy {
	type: 'drop_policy';
	policy: Policy;
}

export interface JsonRenamePolicy {
	type: 'rename_policy';
	from: Policy;
	to: Policy;
}

export interface JsonAlterRLS {
	type: 'alter_rls';
	schema: string;
	name: string;
	isRlsEnabled: boolean;
}

export interface JsonAlterPolicy {
	type: 'alter_policy';
	diff: DiffEntities['policies'];
	policy: Policy;
	dependencies?: Dependencies;
}
export interface JsonRecreatePolicy {
	type: 'recreate_policy';
	diff: DiffEntities['policies'];
	policy: Policy;
	dependencies?: Dependencies;
}

export interface JsonCreateIndex {
	type: 'create_index';
	index: Index;
	newTable: boolean;
	dependencies?: Dependencies;
}

export interface JsonRecreateIndex {
	type: 'recreate_index';
	diff: DiffEntities['indexes'];
	dependencies?: Dependencies;
}

export interface JsonCreateFK {
	type: 'create_fk';
	fk: ForeignKey;
}

export interface JsonDropFK {
	type: 'drop_fk';
	fk: ForeignKey;
}

export interface JsonRecreateFK {
	type: 'recreate_fk';
	fk: ForeignKey;
	diff: DiffEntities['fks'];
}

export interface JsonAddCheck {
	type: 'add_check';
	check: CheckConstraint;
	// The columns that the CHECK expression names, so that a drop or a rename of one of them conflicts.
	columns: string[];
}

export interface JsonDropCheck {
	type: 'drop_check';
	check: CheckConstraint;
	columns: string[];
}

export interface JsonAlterCheck {
	type: 'alter_check';
	check: CheckConstraint;
	diff: DiffEntities['checks'];
	// The columns of the new expression, and the columns of the old one.
	newColumns: string[];
	oldColumns: string[];
}

export interface JsonAddPrimaryKey {
	type: 'add_pk';
	pk: PrimaryKey;
}

export interface JsonDropPrimaryKey {
	type: 'drop_pk';
	pk: PrimaryKey;
}

export interface JsonRenameConstraint {
	type: 'rename_constraint';
	entityType: 'pks' | 'checks' | 'fks';
	schema: string;
	table: string;
	from: string;
	to: string;
	// The columns of the renamed constraint, so that a drop of one of them can conflict with the rename.
	columns: string[];
}

export interface JsonAlterPrimaryKey {
	type: 'alter_pk';
	pk: PrimaryKey;
	diff: DiffEntities['pks'];
}

export interface JsonRecreatePrimaryKey {
	type: 'recreate_pk';
	right: PrimaryKey;
	left: PrimaryKey;
}

export interface JsonMoveTable {
	type: 'move_table';
	name: string;
	from: string;
	to: string;
}

export interface JsonDropIndex {
	type: 'drop_index';
	index: Index;
}

export interface JsonRenameIndex {
	type: 'rename_index';
	schema: string;
	table: string;
	from: string;
	to: string;
	// The columns of the renamed index, so that a drop of one of them can conflict with the rename.
	columns: string[];
	// A unique index also holds a constraint name of its table.
	isUnique: boolean;
}

export interface JsonRenameColumn {
	type: 'rename_column';
	from: Column;
	to: Column;
}

export interface JsonAlterColumn {
	type: 'alter_column';
	to: Column;
	wasEnum: boolean;
	isEnum: boolean;
	diff: DiffEntities['columns'];
	dependencies?: Dependencies;
}

export interface JsonRecreateColumn {
	type: 'recreate_column';
	diff: DiffEntities['columns'];
	dependencies?: Dependencies;
}

export interface JsonAlterColumnSetPrimaryKey {
	type: 'alter_column_set_pk';
	table: string;
	schema: string;
	column: string;
}

export interface JsonCreateSchema {
	type: 'create_schema';
	name: string;
}

export interface JsonDropSchema {
	type: 'drop_schema';
	name: string;
}

export interface JsonRenameSchema {
	type: 'rename_schema';
	from: Schema;
	to: Schema;
}

export interface JsonCreateView {
	type: 'create_view';
	view: View;
	dependencies: Dependencies;
}

export interface JsonDropView {
	type: 'drop_view';
	view: View;
	// Marks a drop that is part of a recreate, for `--explain` and for the hints of push. It holds the view that
	// is created again, and it is null for a view that is deleted.
	cause: View | null;
}

export interface JsonRenameView {
	type: 'rename_view';
	from: View;
	to: View;
}

export interface JsonMoveView {
	type: 'move_view';
	fromSchema: string;
	toSchema: string;
	view: View;
}

export interface JsonAlterView {
	type: 'alter_view';
	diff: DiffEntities['views'];
	view: View;
}

export type JsonStatement =
	| JsonCreateTable
	| JsonDropTable
	| JsonRenameTable
	| JsonRenameColumn
	| JsonAlterColumn
	| JsonRecreateColumn
	| JsonMoveView
	| JsonAlterView
	| JsonCreateEnum
	| JsonDropEnum
	| JsonMoveEnum
	| JsonRenameEnum
	| JsonRecreateEnum
	| JsonAlterEnum
	| JsonDropColumn
	| JsonAddColumn
	| JsonCreateIndex
	| JsonDropIndex
	| JsonRecreateIndex
	| JsonRenameIndex
	| JsonAddPrimaryKey
	| JsonDropPrimaryKey
	| JsonRenameConstraint
	| JsonAlterPrimaryKey
	| JsonCreateFK
	| JsonDropFK
	| JsonRecreateFK
	| JsonDropCheck
	| JsonAddCheck
	| JsonCreateSchema
	| JsonDropSchema
	| JsonRenameSchema
	| JsonMoveTable
	| JsonAlterSequence
	| JsonDropSequence
	| JsonCreateSequence
	| JsonMoveSequence
	| JsonRenameSequence
	| JsonDropPolicy
	| JsonCreatePolicy
	| JsonAlterPolicy
	| JsonRecreatePolicy
	| JsonRenamePolicy
	| JsonAlterRLS
	| JsonRenameRole
	| JsonCreateRole
	| JsonDropRole
	| JsonAlterRole
	| JsonCreateView
	| JsonDropView
	| JsonRenameView
	| JsonAlterCheck
	| JsonAlterColumnAddNotNull
	| JsonAlterColumnDropNotNull
	| JsonRecreatePrimaryKey;

export const prepareStatement = <
	TType extends JsonStatement['type'],
	TStatement extends Extract<JsonStatement, { type: TType }>,
>(
	type: TType,
	args: Omit<TStatement, 'type'>,
): Simplify<TStatement> => {
	return {
		type,
		...args,
	} as TStatement;
};
