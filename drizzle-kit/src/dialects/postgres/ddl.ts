import type { SchemaForPull } from '../../cli/commands/pull-common';
import type { Alter } from '../dialect';
import { create } from '../dialect';
import { defaultNameForPK, defaultNameForUnique } from './grammar';
import type { UnsupportedProcedure } from './procedures/model';

export const privilegeTypes = [
	'ALL',
	'SELECT',
	'INSERT',
	'UPDATE',
	'DELETE',
	'TRUNCATE',
	'REFERENCES',
	'TRIGGER',
] as const;

export const createDDL = () => {
	return create({
		schemas: { name: 'string' },
		tables: {
			schema: 'string',
			name: 'string',
			isRlsEnabled: 'boolean',
		},
		enums: {
			schema: 'string',
			name: 'string',
			values: 'string[]',
		},
		columns: {
			schema: 'string',
			table: 'string',
			name: 'string',
			type: 'string',
			typeSchema: 'string?',
			notNull: 'boolean',
			dimensions: 'number',
			default: 'expression?',
			generated: {
				type: ['stored'],
				as: 'expression',
			},
			identity: {
				name: 'string',
				type: ['always', 'byDefault'],
				increment: 'string?',
				minValue: 'string?',
				maxValue: 'string?',
				startWith: 'string?',
				cache: 'number?',
				cycle: 'boolean?',
			},
		},
		indexes: {
			schema: 'string',
			table: 'string',
			name: 'string',
			nameExplicit: 'boolean',
			columns: [
				{
					// The name of a column, or an expression if `isExpression` is true.
					value: 'expression',
					isExpression: 'boolean',
					asc: 'boolean',
					nullsFirst: 'boolean',
					opclass: {
						name: 'string',
						default: 'boolean',
					},
					// The text of a column that the schema gives as `sql`. The statement prints this text in place of the
					// other fields, and the comparison ignores it.
					sql: 'string?',
				},
			],
			isUnique: 'boolean',
			where: 'expression?',
			with: 'string',
			method: 'string',
		},
		fks: {
			schema: 'string',
			table: 'string',
			name: 'string',
			nameExplicit: 'boolean',
			columns: 'string[]',
			schemaTo: 'string',
			tableTo: 'string',
			columnsTo: 'string[]',
			onUpdate: ['NO ACTION', 'RESTRICT', 'SET NULL', 'CASCADE', 'SET DEFAULT', null],
			onDelete: ['NO ACTION', 'RESTRICT', 'SET NULL', 'CASCADE', 'SET DEFAULT', null],
		},
		pks: {
			schema: 'string',
			table: 'string',
			name: 'string',
			columns: 'string[]',
			nameExplicit: 'boolean',
		},
		uniques: {
			schema: 'string',
			table: 'string',
			name: 'string',
			nameExplicit: 'boolean',
			columns: 'string[]',
			nullsNotDistinct: 'boolean',
		},
		checks: {
			schema: 'string',
			table: 'string',
			name: 'string',
			value: 'expression',
		},
		sequences: {
			schema: 'string',
			name: 'string',
			incrementBy: 'string?',
			minValue: 'string?',
			maxValue: 'string?',
			startWith: 'string?',
			cacheSize: 'number?',
			cycle: 'boolean?',
		},
		roles: {
			name: 'string',
			superuser: 'boolean?',
			createDb: 'boolean?',
			createRole: 'boolean?',
			inherit: 'boolean?',
			canLogin: 'boolean?',
			replication: 'boolean?',
			bypassRls: 'boolean?',
			connLimit: 'number?',
			password: 'string?',
			validUntil: 'string?',
		},
		privileges: {
			grantor: 'string',
			grantee: 'string',
			schema: 'string',
			table: 'string',
			type: privilegeTypes,
			isGrantable: 'boolean',
		},
		policies: {
			schema: 'string',
			table: 'string',
			name: 'string',
			as: ['PERMISSIVE', 'RESTRICTIVE'],
			for: ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'],
			roles: 'string[]', // TO { role_name | PUBLIC | CURRENT_ROLE | SESSION_USER }
			using: 'expression?',
			withCheck: 'expression?',
		},
		views: {
			schema: 'string',
			name: 'string',
			definition: 'string?',
			with: {
				checkOption: ['local', 'cascaded', null],
				securityBarrier: 'boolean?',
				securityInvoker: 'boolean?',
				fillfactor: 'number?',
				toastTupleTarget: 'number?',
				parallelWorkers: 'number?',
				autovacuumEnabled: 'boolean?',
				vacuumIndexCleanup: ['auto', 'off', 'on', null],
				vacuumTruncate: 'boolean?',
				autovacuumVacuumThreshold: 'number?',
				autovacuumVacuumScaleFactor: 'number?',
				autovacuumVacuumCostDelay: 'number?',
				autovacuumVacuumCostLimit: 'number?',
				autovacuumFreezeMinAge: 'number?',
				autovacuumFreezeMaxAge: 'number?',
				autovacuumFreezeTableAge: 'number?',
				autovacuumMultixactFreezeMinAge: 'number?',
				autovacuumMultixactFreezeMaxAge: 'number?',
				autovacuumMultixactFreezeTableAge: 'number?',
				logAutovacuumMinDuration: 'number?',
				userCatalogTable: 'boolean?',
			},
			withNoData: 'boolean?',
			using: 'string?',
			tablespace: 'string?',
			materialized: 'boolean',
		},
		// Compiled from `procedure()` declarations; see dialects/postgres/procedures/model.ts.
		procedures: {
			schema: 'string',
			name: 'string',
			/** Canonical parameter list: decides CREATE OR REPLACE vs DROP + CREATE. */
			params: 'string',
			/** The text between the dollar quotes, verbatim. */
			body: 'string',
			language: 'string',
		},
	}, {
		identity: {
			schemas: (r) => JSON.stringify([r.name]),
			tables: (r) => JSON.stringify([r.schema, r.name]),
			enums: (r) => JSON.stringify([r.schema, r.name]),
			columns: (r) => JSON.stringify([r.schema, r.table, r.name]),
			// The identity of an index has no table, because Postgres keeps index names unique in a schema,
			// and DROP INDEX and ALTER INDEX do not name the table.
			indexes: (r) => JSON.stringify([r.schema, r.name]),
			fks: (r) => JSON.stringify([r.schema, r.table, r.name]),
			pks: (r) => JSON.stringify([r.schema, r.table, r.name]),
			uniques: (r) => JSON.stringify([r.schema, r.table, r.name]),
			checks: (r) => JSON.stringify([r.schema, r.table, r.name]),
			sequences: (r) => JSON.stringify([r.schema, r.name]),
			roles: (r) => JSON.stringify([r.name]),
			privileges: (r) => JSON.stringify([r.schema, r.table, r.grantor, r.grantee, r.type]),
			policies: (r) => JSON.stringify([r.schema, r.table, r.name]),
			views: (r) => JSON.stringify([r.schema, r.name]),
			procedures: (r) => JSON.stringify([r.schema, r.name]),
		},
		edges: {
			tables: [{ to: 'schemas', map: { name: 'schema' } }],
			enums: [{ to: 'schemas', map: { name: 'schema' } }],
			sequences: [{ to: 'schemas', map: { name: 'schema' } }],
			views: [{ to: 'schemas', map: { name: 'schema' } }],
			procedures: [{ to: 'schemas', map: { name: 'schema' } }],
			checks: [{ to: 'tables', map: { schema: 'schema', name: 'table' } }],
			// The `roles` edges of policies and privileges apply a role rename to the rows that name the role.
			// They have `cascade: false`, so a drop of the role keeps these rows.
			policies: [
				{ to: 'tables', map: { schema: 'schema', name: 'table' } },
				{ to: 'roles', cascade: false, map: { name: { list: 'roles' } } },
			],
			privileges: [
				{ to: 'tables', map: { schema: 'schema', name: 'table' } },
				{ to: 'roles', cascade: false, map: { name: 'grantee' } },
				{ to: 'roles', cascade: false, map: { name: 'grantor' } },
			],
			columns: [
				{ to: 'tables', map: { schema: 'schema', name: 'table' } },
				{
					to: 'enums',
					cascade: false,
					when: (r) => !!r.typeSchema && r.typeSchema !== 'pg_catalog',
					map: { schema: 'typeSchema', name: 'type' },
				},
			],
			indexes: [
				{ to: 'tables', map: { schema: 'schema', name: 'table' } },
				{
					to: 'columns',
					map: { schema: 'schema', table: 'table', name: { list: 'columns', pick: 'value', skipWhen: 'isExpression' } },
				},
			],
			pks: [
				{ to: 'tables', map: { schema: 'schema', name: 'table' } },
				{ to: 'columns', map: { schema: 'schema', table: 'table', name: { list: 'columns' } } },
			],
			uniques: [
				{ to: 'tables', map: { schema: 'schema', name: 'table' } },
				{ to: 'columns', map: { schema: 'schema', table: 'table', name: { list: 'columns' } } },
			],

			// an fk belongs to its table and its own columns, and references another table plus
			// that table's columns (columnsTo).
			fks: [
				{ to: 'tables', map: { schema: 'schema', name: 'table' } },
				{ to: 'columns', map: { schema: 'schema', table: 'table', name: { list: 'columns' } } },
				{ to: 'tables', map: { schema: 'schemaTo', name: 'tableTo' } },
				{ to: 'columns', map: { schema: 'schemaTo', table: 'tableTo', name: { list: 'columnsTo' } } },
			],
		},
	});
};

export type PostgresDDL = ReturnType<typeof createDDL>;

export type PostgresEntities = NonNullable<PostgresDDL['$entities']>;
export type PostgresEntity = PostgresEntities[keyof PostgresEntities];

export type DiffEntities = { [K in keyof PostgresEntities]: Alter<PostgresEntities[K]> };

export type Schema = PostgresEntities['schemas'];
export type Enum = PostgresEntities['enums'];
export type Sequence = PostgresEntities['sequences'];
export type Column = PostgresEntities['columns'];
export type Identity = Column['identity'];
export type Role = PostgresEntities['roles'];
export type Privilege = PostgresEntities['privileges'];
export type Index = PostgresEntities['indexes'];
export type IndexColumn = Index['columns'][number];
export type ForeignKey = PostgresEntities['fks'];
export type PrimaryKey = PostgresEntities['pks'];
export type UniqueConstraint = PostgresEntities['uniques'];
export type CheckConstraint = PostgresEntities['checks'];
export type Policy = PostgresEntities['policies'];
export type View = PostgresEntities['views'];
export type Procedure = PostgresEntities['procedures'];

export type ViewColumn = {
	schema: string;
	view: string;
	type: string;
	typeDimensions: number;
	typeSchema: string | null;
	notNull: boolean;
	dimensions: number;
	name: string;
};

export type Table = {
	schema: string;
	name: string;
	columns: Column[];
	indexes: Index[];
	pk: PrimaryKey | null;
	fks: ForeignKey[];
	uniques: UniqueConstraint[];
	checks: CheckConstraint[];
	policies: Policy[];
	isRlsEnabled: boolean;
};

export type InterimColumn = Omit<Column, 'primaryKey'> & {
	pk: boolean;
	pkName: string | null;
} & {
	unique: boolean;
	uniqueName: string | null;
	uniqueNullsNotDistinct: boolean;
};

export type InterimIndex = Index & {
	forPK: boolean;
	forUnique: boolean;
};

export interface InterimSchema {
	schemas: Schema[];
	enums: Enum[];
	tables: PostgresEntities['tables'][];
	columns: InterimColumn[];
	indexes: InterimIndex[];
	pks: PrimaryKey[];
	fks: ForeignKey[];
	uniques: UniqueConstraint[];
	checks: CheckConstraint[];
	sequences: Sequence[];
	roles: Role[];
	privileges: Privilege[];
	policies: Policy[];
	views: View[];
	viewColumns: ViewColumn[];
	procedures: Procedure[];
	/** Procedures drizzle cannot manage; pull emits them as `procedure.unsupported(...)`. Never diffed. */
	unsupportedProcedures?: UnsupportedProcedure[];
	/** `pg_get_functiondef()` of every introspected procedure, keyed `schema.name` — what pull shows for unsupported ones. */
	procedureDefinitions?: Record<string, string>;
}

export type TableWithPartition = PostgresEntities['tables'] & {
	partitionBy: string | null;
	partitionsCount: number;
};

export type TablePartition = {
	schema: string;
	name: string;
	bound: string;
	partitionBy: string | null;
	partitionsCount: number;
};

export function postgresToRelationsPull(schema: PostgresDDL): SchemaForPull {
	return Object.values(schema.tables.list()).map((table) => {
		const rawTable = tableFromDDL(table, schema);
		return {
			schema: rawTable.schema,
			foreignKeys: rawTable.fks,
			columns: rawTable.columns.map((it) => ({ name: it.name })),
			uniques: [
				...Object.values(rawTable.uniques).map((unq) => ({
					columns: unq.columns,
				})),
				...Object.values(rawTable.indexes).map((idx) => ({
					columns: idx.columns.map((idxc) => {
						if (!idxc.isExpression && idx.isUnique) {
							return idxc.value;
						}
					}).filter((item) => item !== undefined),
				})),
			],
		};
	});
}

export const tableFromDDL = (
	table: PostgresEntities['tables'],
	ddl: PostgresDDL,
): Table => {
	const filter = { schema: table.schema, table: table.name } as const;
	const columns = ddl.columns.list(filter);
	const pk = ddl.pks.one(filter);
	const fks = ddl.fks.list(filter);
	const uniques = ddl.uniques.list(filter);
	const checks = ddl.checks.list(filter);
	const indexes = ddl.indexes.list(filter);
	const policies = ddl.policies.list(filter);
	return {
		...table,
		columns,
		pk,
		fks,
		uniques,
		checks,
		indexes,
		policies,
	};
};

// `tableFromDDL` for many tables. It groups each entity type by table in one pass, where calling `tableFromDDL` for
// every table scans all columns, constraints and policies once per table.
export const tablesFromDDL = (tables: PostgresEntities['tables'][], ddl: PostgresDDL): Table[] => {
	const keyOf = (it: { schema: string; table: string }) => JSON.stringify([it.schema, it.table]);
	const byTable = <T extends { schema: string; table: string }>(rows: T[]) => {
		const groups = new Map<string, T[]>();
		for (const row of rows) {
			const group = groups.get(keyOf(row));
			if (group) group.push(row);
			else groups.set(keyOf(row), [row]);
		}
		return groups;
	};

	const columns = byTable(ddl.columns.list());
	const pks = byTable(ddl.pks.list());
	const fks = byTable(ddl.fks.list());
	const uniques = byTable(ddl.uniques.list());
	const checks = byTable(ddl.checks.list());
	const indexes = byTable(ddl.indexes.list());
	const policies = byTable(ddl.policies.list());

	return tables.map((table) => {
		const key = keyOf({ schema: table.schema, table: table.name });
		return {
			...table,
			columns: columns.get(key) ?? [],
			pk: pks.get(key)?.[0] ?? null,
			fks: fks.get(key) ?? [],
			uniques: uniques.get(key) ?? [],
			checks: checks.get(key) ?? [],
			indexes: indexes.get(key) ?? [],
			policies: policies.get(key) ?? [],
		};
	});
};

interface SchemaDuplicate {
	type: 'schema_name_duplicate';
	name: string;
}

interface EnumDuplicate {
	type: 'enum_name_duplicate';
	name: string;
	schema: string;
}

interface TableDuplicate {
	type: 'table_name_duplicate';
	name: string;
	schema: string;
}
interface ColumnDuplicate {
	type: 'column_name_duplicate';
	schema: string;
	table: string;
	name: string;
}

interface ConstraintDuplicate {
	type: 'constraint_name_duplicate';
	schema: string;
	table: string;
	name: string;
}
interface SequenceDuplicate {
	type: 'sequence_name_duplicate';
	schema: string;
	name: string;
}

interface ViewDuplicate {
	type: 'view_name_duplicate';
	schema: string;
	name: string;
}

interface IndexWithoutName {
	type: 'index_no_name';
	schema: string;
	table: string;
	sql: string;
}

interface IndexDuplicate {
	type: 'index_duplicate';
	schema: string;
	table: string;
	name: string;
}

interface PgVectorIndexNoOp {
	type: 'pgvector_index_noop';
	table: string;
	column: string;
	indexName: string;
	method: string;
}

interface PolicyDuplicate {
	type: 'policy_duplicate';
	schema: string;
	table: string;
	policy: string;
}

interface RoleDuplicate {
	type: 'role_duplicate';
	name: string;
}

interface PrivilegeDuplicate {
	type: 'privilege_duplicate';
	name: string;
}

interface EnumValuesDuplicate {
	type: 'enum_values_duplicate';
	schema: string;
	name: string;
}

interface ProcedureDuplicate {
	type: 'procedure_name_duplicate';
	schema: string;
	name: string;
}

/** `procedure()` bodies that failed to compile (formatted diagnostics). */
interface ProcedureCompileError {
	type: 'procedure_compile_error';
	message: string;
}

/** A `procedure.unsupported(definition)` whose CREATE PROCEDURE header cannot be read. */
interface ProcedureUnsupportedInvalid {
	type: 'procedure_unsupported_invalid';
	definition: string;
}

/** Procedures in a schema that was not loaded from files — the compiler needs their TypeScript source. */
interface ProcedureSourceUnavailable {
	type: 'procedure_source_unavailable';
	names: string[];
}

export type SchemaError =
	| ProcedureDuplicate
	| ProcedureCompileError
	| ProcedureSourceUnavailable
	| ProcedureUnsupportedInvalid
	| EnumValuesDuplicate
	| SchemaDuplicate
	| EnumDuplicate
	| TableDuplicate
	| ColumnDuplicate
	| ViewDuplicate
	| ConstraintDuplicate
	| SequenceDuplicate
	| IndexWithoutName
	| IndexDuplicate
	| PgVectorIndexNoOp
	| RoleDuplicate
	| PolicyDuplicate
	| PrivilegeDuplicate;

interface PolicyNotLinked {
	type: 'policy_not_linked';
	policy: string;
}
export type SchemaWarning = PolicyNotLinked;

export class DuplicateEntityError extends Error {
	constructor(readonly entityType: string, readonly key: string) {
		super(
			`The snapshot lists two rows of ${entityType} with the key ${key}. A snapshot must list every entity one time.`,
		);
	}
}

export const fromEntities = (entities: PostgresEntity[]) => {
	const ddl = createDDL();
	for (const it of entities) {
		if (ddl.entities.push(it).status === 'CONFLICT') {
			throw new DuplicateEntityError(it.entityType, ddl.key(it.entityType, it));
		}
	}

	return ddl;
};

export const interimToDDL = (
	schema: InterimSchema,
): { ddl: PostgresDDL; errors: SchemaError[] } => {
	const ddl = createDDL();
	const errors: SchemaError[] = [];

	for (const it of schema.schemas) {
		const res = ddl.schemas.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({ type: 'schema_name_duplicate', name: it.name });
		}
	}

	for (const it of schema.enums) {
		const res = ddl.enums.push(it);

		const uniqueElements = new Set(it.values);
		if (uniqueElements.size !== it.values.length) {
			errors.push({
				type: 'enum_values_duplicate',
				schema: it.schema,
				name: it.name,
			});
		}

		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'enum_name_duplicate',
				schema: it.schema,
				name: it.name,
			});
		}
	}

	for (const it of schema.tables) {
		const res = ddl.tables.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'table_name_duplicate',
				schema: it.schema,
				name: it.name,
			});
		}
	}

	for (const column of schema.columns) {
		const { pk: _1, pkName: _2, unique: _3, uniqueName: _4, uniqueNullsNotDistinct: _5, ...rest } = column;

		const res = ddl.columns.push(rest);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'column_name_duplicate',
				schema: column.schema,
				table: column.table,
				name: column.name,
			});
		}
	}

	for (const it of schema.indexes) {
		const { forPK: _1, forUnique: _2, ...rest } = it;
		const res = ddl.indexes.push(rest);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'index_duplicate',
				schema: it.schema,
				table: it.table,
				name: it.name,
			});
		}
	}

	for (const it of schema.fks) {
		const res = ddl.fks.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'constraint_name_duplicate',
				schema: it.schema,
				table: it.table,
				name: it.name,
			});
		}
	}

	for (const it of schema.pks) {
		const res = ddl.pks.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'constraint_name_duplicate',
				schema: it.schema,
				table: it.table,
				name: it.name,
			});
		}
	}

	for (const column of schema.columns.filter((it) => it.pk)) {
		const name = column.pkName !== null ? column.pkName : defaultNameForPK(column.table);
		const exists = ddl.pks.one({ schema: column.schema, table: column.table }) !== null;
		if (exists) continue;

		ddl.pks.push({
			schema: column.schema,
			table: column.table,
			name,
			nameExplicit: column.pkName !== null,
			columns: [column.name],
		});
	}

	for (const it of schema.uniques) {
		const res = ddl.uniques.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'constraint_name_duplicate',
				schema: it.schema,
				table: it.table,
				name: it.name,
			});
		}
	}

	for (const column of schema.columns.filter((it) => it.unique)) {
		const name = column.uniqueName !== null ? column.uniqueName : defaultNameForUnique(column.table, column.name);
		const exists = ddl.uniques.one({ schema: column.schema, table: column.table, columns: [column.name] }) !== null;
		if (exists) continue;

		ddl.uniques.push({
			schema: column.schema,
			table: column.table,
			name,
			nameExplicit: column.uniqueName !== null,
			nullsNotDistinct: column.uniqueNullsNotDistinct,
			columns: [column.name],
		});
	}

	for (const it of schema.checks) {
		const res = ddl.checks.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'constraint_name_duplicate',
				schema: it.schema,
				table: it.table,
				name: it.name,
			});
		}
	}

	for (const it of schema.sequences) {
		const res = ddl.sequences.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'sequence_name_duplicate',
				schema: it.schema,
				name: it.name,
			});
		}
	}

	for (const it of schema.roles) {
		const res = ddl.roles.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({ type: 'role_duplicate', name: it.name });
		}
	}

	for (const it of schema.privileges) {
		const res = ddl.privileges.push(it);
		if (res.status === 'CONFLICT') {
			// Privileges have no DB name; label the duplicate by its identity for the message.
			errors.push({
				type: 'privilege_duplicate',
				name: `${it.grantor}_${it.grantee}_${it.type}`,
			});
		}
	}

	for (const it of schema.policies) {
		const res = ddl.policies.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'policy_duplicate',
				schema: it.schema,
				table: it.table,
				policy: it.name,
			});
		}
	}
	for (const it of schema.views) {
		const res = ddl.views.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({
				type: 'view_name_duplicate',
				schema: it.schema,
				name: it.name,
			});
		}
	}

	for (const it of schema.procedures) {
		const res = ddl.procedures.push(it);
		if (res.status === 'CONFLICT') {
			errors.push({ type: 'procedure_name_duplicate', schema: it.schema, name: it.name });
		}
	}

	for (const it of ddl.entities.list()) {
		if (!ddl.entities.validate(it)) {
			throw new Error(`Invalid entity: ${JSON.stringify(it)}`);
		}
	}

	return { ddl, errors };
};
