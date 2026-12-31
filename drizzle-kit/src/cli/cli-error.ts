// The base CLI error class `DrizzleCliError` with its JSON metadata types, and `UnsupportedSchemaChangeError` with
// the kinds of its metadata. `errors.ts` re-exports these errors. Diff code imports them from this file, so that it
// does not load the CLI view modules.

type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type DrizzleCliErrorMeta = Record<string, JsonValue>;

export class DrizzleCliError extends Error {
	readonly code: string;
	readonly meta?: DrizzleCliErrorMeta;
	readonly humanMessage: string;

	constructor(code: string, humanMessage: string, meta?: DrizzleCliErrorMeta, options?: ErrorOptions) {
		super(humanMessage, options);
		this.name = new.target.name;
		this.code = code;
		this.meta = meta;
		this.humanMessage = humanMessage;
	}
}

export type UnsupportedSchemaChangeMeta =
	| { kind: 'drop_pk_dependency'; table: string; columns: string[]; blocking_fks: string[] }
	| { kind: 'fk_target_not_unique'; table: string; columns: string[]; table_to: string; columns_to: string[] }
	| { kind: 'rename_blocked_by_check_constraint'; schema: string; table: string; from: string; to: string }
	| { kind: 'rename_schema_unsupported'; from: string; to: string; dialect: 'mssql' }
	| { kind: 'rename_cycle'; names: string[] };

export class UnsupportedSchemaChangeError extends DrizzleCliError {
	override readonly meta: UnsupportedSchemaChangeMeta;

	constructor(meta: UnsupportedSchemaChangeMeta) {
		super('unsupported_schema_change', defaultMessage(meta), meta);
		this.meta = meta;
	}
}

function defaultMessage(meta: UnsupportedSchemaChangeMeta): string {
	switch (meta.kind) {
		case 'drop_pk_dependency':
			return `Cannot drop primary key on '${meta.table}': blocked by foreign keys [${meta.blocking_fks.join(', ')}]`;
		case 'fk_target_not_unique':
			return `Cannot create foreign key on '${meta.table}': referenced columns on '${meta.table_to}' are not unique`;
		case 'rename_blocked_by_check_constraint':
			return `Cannot rename '${meta.schema}.${meta.table}.${meta.from}' to '${meta.to}': column is used in a check constraint`;
		case 'rename_schema_unsupported':
			return `Cannot rename schema '${meta.from}' to '${meta.to}': ${meta.dialect} does not support schema rename`;
		case 'rename_cycle':
			return `Cannot order the renames that take ${
				meta.names.join(', ')
			}: each name is still held by another renamed object. Split the change into two migrations`;
		// exhaustive: adding a kind here forces the new branch above
		default: {
			const _: never = meta;
			return _;
		}
	}
}
