import { entityKind, getTableName, is, SQL } from 'drizzle-orm';
import { Relations } from 'drizzle-orm/_relations';
import type {
	AnyPgColumn,
	AnyPgTable,
	PgEnum,
	PgMaterializedView,
	PgMaterializedViewWithConfig,
	PgSequence,
	UpdateDeleteAction,
	ViewWithConfig,
} from 'drizzle-orm/pg-core';
import {
	getMaterializedViewConfig,
	getTableConfig,
	getViewConfig,
	IndexedColumn,
	isPgEnum,
	isPgMaterializedView,
	isPgSequence,
	isPgView,
	PgDialect,
	PgEnumColumn,
	PgEnumObjectColumn,
	PgGeometry,
	PgGeometryObject,
	PgLineABC,
	PgLineTuple,
	PgPointObject,
	PgPointTuple,
	PgPolicy,
	PgRole,
	PgSchema,
	PgTable,
	PgView,
	uniqueKeyName,
} from 'drizzle-orm/pg-core';
import { assertUnreachable } from '../../utils';
import { loadModule } from '../../utils/utils-node';
import { findViewDependencies } from '../drizzle';
import type { EntityFilter } from '../pull-utils';
import { entityKey, getOrNull } from '../utils';
import type { EntityKey, SchemaMetadata } from '../utils';
import type {
	CheckConstraint,
	Column,
	Enum,
	ForeignKey,
	Index,
	InterimColumn,
	InterimIndex,
	InterimSchema,
	Policy,
	PostgresEntities,
	PrimaryKey,
	Schema,
	SchemaError,
	SchemaWarning,
	UniqueConstraint,
} from './ddl';
import {
	defaultNameForFK,
	defaultNameForPK,
	GeometryPoint,
	indexName,
	Line,
	maxRangeForIdentityBasedOn,
	minRangeForIdentityBasedOn,
	Point,
	relationsOfView,
	splitSqlType,
	stringFromIdentityProperty,
	trimDefaultValueSuffix,
	trimTimestampPrecisionSpace,
	typeFor,
} from './grammar';
import { compileProcedureFiles } from './procedures/compile-schema';
import { type ProcedureDef, proceduresEnabled, unsupportedProcedureKey } from './procedures/model';

export const policyFrom = (policy: PgPolicy, dialect: PgDialect) => {
	const mappedTo = !policy.to
		? ['public']
		: typeof policy.to === 'string'
		? [policy.to]
		: is(policy.to, PgRole)
		? [(policy.to as PgRole).name]
		: Array.isArray(policy.to)
		? policy.to.map((it) => {
			if (typeof it === 'string') {
				return it;
			} else if (is(it, PgRole)) {
				return it.name;
			}
			return '' as never; // unreachable unless error in types
		})
		: ('' as never); // unreachable unless error in types

	const policyAs = (policy.as?.toUpperCase() as Policy['as']) ?? 'PERMISSIVE';
	const policyFor = (policy.for?.toUpperCase() as Policy['for']) ?? 'ALL';
	const policyTo = mappedTo.sort();
	const policyUsing = is(policy.using, SQL)
		? dialect.sqlToQuery(policy.using).sql
		: null;
	const withCheck = is(policy.withCheck, SQL)
		? dialect.sqlToQuery(policy.withCheck).sql
		: null;

	return {
		name: policy.name,
		as: policyAs,
		for: policyFor,
		roles: policyTo,
		using: policyUsing,
		withCheck,
	};
};

export const unwrapColumn = (column: AnyPgColumn) => {
	// In the new architecture, columns have a dimensions property directly
	const dimensions = (column as any).dimensions ?? 0;
	const baseColumn = column;

	const isEnum = is(baseColumn, PgEnumColumn) || is(baseColumn, PgEnumObjectColumn);
	const typeSchema = isEnum
		? baseColumn.enum.schema || 'public'
		: null;

	let sqlBaseType = baseColumn.getSQLType();
	// numeric(6, 2) -> numeric(6,2)
	sqlBaseType = sqlBaseType.replace(', ', ',');

	sqlBaseType = trimTimestampPrecisionSpace(sqlBaseType);

	const { type, options } = splitSqlType(sqlBaseType);
	const sqlType = dimensions > 0 ? `${sqlBaseType}${'[]'.repeat(dimensions)}` : sqlBaseType;
	return {
		baseColumn,
		dimensions,
		isEnum,
		typeSchema,
		sqlType,
		baseType: type,
		options,
	};
};

export const transformOnUpdateDelete = (on: UpdateDeleteAction): ForeignKey['onUpdate'] => {
	if (on === 'no action') return 'NO ACTION';
	if (on === 'cascade') return 'CASCADE';
	if (on === 'restrict') return 'RESTRICT';
	if (on === 'set default') return 'SET DEFAULT';
	if (on === 'set null') return 'SET NULL';

	assertUnreachable(on);
};

type JsonValue = string | number | boolean | null | JsonObject | JsonArray;
type JsonObject = { [key: string]: JsonValue };
type JsonArray = JsonValue[];

export const defaultFromColumn = (
	base: AnyPgColumn,
	def: unknown,
	dimensions: number,
	dialect: PgDialect,
): Column['default'] => {
	if (typeof def === 'undefined') return null;

	if (is(def, SQL)) {
		let sql = dialect.sqlToQuery(def).sql;
		sql = trimDefaultValueSuffix(sql);

		// TODO: check if needed
		// const isText = /^'(?:[^']|'')*'$/.test(sql);
		// sql = isText ? trimChar(sql, "'") : sql;

		return sql;
	}

	const { baseColumn, isEnum } = unwrapColumn(base);
	const grammarType = typeFor(base.getSQLType(), isEnum);
	if (is(baseColumn, PgPointTuple) || is(baseColumn, PgPointObject)) {
		return dimensions > 0 && Array.isArray(def)
			? def.flat(5).length === 0
				? "'{}'"
				: Point.defaultArrayFromDrizzle(def, dimensions, baseColumn.mode)
			: Point.defaultFromDrizzle(def, baseColumn.mode);
	}
	if (is(baseColumn, PgLineABC) || is(baseColumn, PgLineTuple)) {
		return dimensions > 0 && Array.isArray(def)
			? def.flat(5).length === 0
				? "'{}'"
				: Line.defaultArrayFromDrizzle(def, dimensions, baseColumn.mode)
			: Line.defaultFromDrizzle(def, baseColumn.mode);
	}
	if (is(baseColumn, PgGeometry) || is(baseColumn, PgGeometryObject)) {
		return dimensions > 0 && Array.isArray(def)
			? def.flat(5).length === 0
				? "'{}'"
				: GeometryPoint.defaultArrayFromDrizzle(def, dimensions, baseColumn.mode, baseColumn.srid)
			: GeometryPoint.defaultFromDrizzle(def, baseColumn.mode, baseColumn.srid);
	}
	if (dimensions > 0 && Array.isArray(def)) {
		if (def.flat(5).length === 0) return "'{}'";

		return grammarType.defaultArrayFromDrizzle(def, dimensions);
	}

	return grammarType.defaultFromDrizzle(def);
};

// key of a pg view or materialized view, see `findViewDependencies` in dialects/drizzle.ts
// "is this one of my views, and if so, what's its key?"
const viewKey = (chunk: unknown): EntityKey | null => {
	const config = isPgView(chunk)
		? getViewConfig(chunk)
		: isPgMaterializedView(chunk)
		? getMaterializedViewConfig(chunk)
		: null;

	// aliased views keep the real view name in originalName
	// an alias exists only in the ORM query
	return config ? entityKey(config.schema ?? 'public', config.originalName) : null;
};

/*
	We map drizzle entities into interim schema entities,
	so that both Drizzle Kit and Drizzle Studio are able to share
	common business logic of composing and diffing InternalSchema

	By having interim schemas based on arrays instead of records - we can postpone
	collissions(duplicate indexes, columns, etc.) checking/or printing via extra `errors` field upwards,
	while trimming serializer.ts of Hanji & Chalk dependencies
*/
export const fromDrizzleSchema = (
	schema: {
		schemas: PgSchema[];
		tables: AnyPgTable[];
		enums: PgEnum<any>[];
		sequences: PgSequence[];
		roles: PgRole[];
		policies: PgPolicy[];
		views: PgView[];
		matViews: PgMaterializedView[];
		procedures?: ProcedureEntity[];
		unsupportedProcedures?: UnsupportedProcedureEntity[];
		/** Compiled from the schema files; undefined when the schema was not loaded from files. */
		compiledProcedures?: ProcedureDef[];
		procedureErrors?: string[];
	},
	filter: EntityFilter,
): {
	schema: InterimSchema;
	metadata: SchemaMetadata;
	errors: SchemaError[];
	warnings: SchemaWarning[];
} => {
	const dialect = new PgDialect();
	const errors: SchemaError[] = [];
	const warnings: SchemaWarning[] = [];
	const metadata: SchemaMetadata = { viewDependencies: new Map() };

	const res: InterimSchema = {
		indexes: [],
		pks: [],
		fks: [],
		uniques: [],
		checks: [],
		columns: [],
		policies: [],
		enums: [],
		roles: [],
		privileges: [],
		schemas: [],
		sequences: [],
		tables: [],
		viewColumns: [],
		views: [],
		procedures: [],
	};

	res.schemas = schema.schemas
		.filter((it) => {
			return !it.isExisting && it.schemaName !== 'public' && filter({ type: 'schema', name: it.schemaName });
		})
		.map<Schema>((it) => ({
			entityType: 'schemas',
			name: it.schemaName,
		}));

	const tableConfigPairs = schema.tables.map((it) => {
		return { config: getTableConfig(it), table: it };
	}).filter((x) => {
		return filter({ type: 'table', schema: x.config.schema ?? 'public', name: x.config.name });
	});

	for (const policy of schema.policies) {
		if (
			!('_linkedTable' in policy)
			|| typeof policy._linkedTable === 'undefined'
		) {
			warnings.push({ type: 'policy_not_linked', policy: policy.name });
			continue;
		}

		// @ts-ignore
		const { schema: configSchema, name: tableName } = getTableConfig(policy._linkedTable);

		// filter policies by linked table
		if (!filter({ type: 'table', schema: configSchema ?? 'public', name: tableName })) continue;

		const p = policyFrom(policy, dialect);
		res.policies.push({
			entityType: 'policies',
			schema: configSchema ?? 'public',
			table: tableName,
			name: p.name,
			as: p.as,
			for: p.for,
			roles: p.roles,
			using: p.using,
			withCheck: p.withCheck,
		});
	}

	res.tables = tableConfigPairs.map((it) => {
		const config = it.config;
		const schema = config.schema ?? 'public';
		const isRlsEnabled = config.enableRLS || config.policies.length > 0
			|| res.policies.some((x) => x.schema === schema && x.table === config.name);

		return {
			entityType: 'tables',
			schema,
			name: config.name,
			isRlsEnabled,
		} satisfies PostgresEntities['tables'];
	});

	for (const { table, config } of tableConfigPairs) {
		const {
			name: tableName,
			columns: drizzleColumns,
			indexes: drizzleIndexes,
			foreignKeys: drizzleFKs,
			checks: drizzleChecks,
			schema: drizzleSchema,
			primaryKeys: drizzlePKs,
			uniqueConstraints: drizzleUniques,
			policies: drizzlePolicies,
		} = config;

		const schema = drizzleSchema || 'public';

		res.columns.push(
			...drizzleColumns.map<InterimColumn>((column) => {
				const { name } = column;

				const isPk = column.primary
					|| config.primaryKeys.find((pk) =>
							pk.columns.some((col) => col.name ? col.name === column.name : col.keyAsName === column.keyAsName)
						) !== undefined;

				const notNull = column.notNull || isPk;

				const generated = column.generated;
				const identity = column.generatedIdentity;

				const increment = stringFromIdentityProperty(identity?.sequenceOptions?.increment)
					?? '1';
				const minValue = stringFromIdentityProperty(identity?.sequenceOptions?.minValue)
					?? (parseFloat(increment) < 0
						? minRangeForIdentityBasedOn(column.columnType)
						: '1');
				const maxValue = stringFromIdentityProperty(identity?.sequenceOptions?.maxValue)
					?? (parseFloat(increment) < 0
						? '-1'
						: maxRangeForIdentityBasedOn(column.getSQLType()));
				const startWith = stringFromIdentityProperty(identity?.sequenceOptions?.startWith)
					?? (parseFloat(increment) < 0 ? maxValue : minValue);
				const cache = Number(stringFromIdentityProperty(identity?.sequenceOptions?.cache) ?? 1);

				const generatedValue: Column['generated'] = generated
					? {
						as: is(generated.as, SQL)
							? dialect.sqlToQuery(generated.as as SQL).sql
							: typeof generated.as === 'function'
							? dialect.sqlToQuery(generated.as() as SQL).sql
							: String(generated.as),

						type: 'stored',
					}
					: null;

				const identityValue = identity
					? {
						type: identity.type,
						name: identity.sequenceName ?? `${tableName}_${name}_seq`,
						increment,
						startWith,
						minValue,
						maxValue,
						cache,
						cycle: identity?.sequenceOptions?.cycle ?? false,
					}
					: null;

				const { baseColumn, typeSchema, sqlType } = unwrapColumn(column);
				// Counts the brackets in `sqlType`, because a custom type can name an array type in its SQL type
				// without `.array()`.
				const dimensions = sqlType.match(/\[\d*\]/g)?.length ?? 0;
				const columnDefault = defaultFromColumn(baseColumn, column.default, dimensions, dialect);

				return {
					entityType: 'columns',
					schema: schema,
					table: tableName,
					name,
					type: sqlType.replace(/\[\d*\]/g, ''),
					typeSchema: typeSchema ?? null,
					dimensions: dimensions,
					pk: column.primary,
					pkName: null,
					notNull: notNull,
					default: columnDefault,
					generated: generatedValue,
					unique: column.isUnique,
					uniqueName: column.uniqueName ?? null,
					uniqueNullsNotDistinct: column.uniqueType === 'not distinct',
					identity: identityValue,
				} satisfies InterimColumn;
			}),
		);

		res.pks.push(
			...drizzlePKs.map<PrimaryKey>((pk) => {
				const columnNames = pk.columns.map((c) => c.name);

				const name = pk.name || defaultNameForPK(tableName);

				return {
					entityType: 'pks',
					schema: schema,
					table: tableName,
					name: name,
					columns: columnNames,
					nameExplicit: pk.isNameExplicit,
				};
			}),
		);

		res.uniques.push(
			...drizzleUniques.map<UniqueConstraint>((unq) => {
				const columnNames = unq.columns.map((c) => c.name);
				const name = unq.isNameExplicit ? unq.name! : uniqueKeyName(table, columnNames);
				return {
					entityType: 'uniques',
					schema: schema,
					table: tableName,
					name,
					nameExplicit: unq.isNameExplicit,
					nullsNotDistinct: unq.nullsNotDistinct,
					columns: columnNames,
				} satisfies UniqueConstraint;
			}),
		);

		res.fks.push(
			...drizzleFKs.map<ForeignKey>((fk) => {
				const onDelete = fk.onDelete;
				const onUpdate = fk.onUpdate;
				const reference = fk.reference();

				const tableTo = getTableName(reference.foreignTable);
				const schemaTo = getTableConfig(reference.foreignTable).schema || 'public';
				const columnsFrom = reference.columns.map((it) => it.name);
				const columnsTo = reference.foreignColumns.map((it) => it.name);

				const name = fk.isNameExplicit() ? fk.getName() : defaultNameForFK(tableName, columnsFrom, tableTo, columnsTo);

				return {
					entityType: 'fks',
					schema: schema,
					table: tableName,
					name,
					nameExplicit: fk.isNameExplicit(),
					tableTo,
					schemaTo,
					columns: columnsFrom,
					columnsTo,
					onDelete: onDelete ? transformOnUpdateDelete(onDelete) : null,
					onUpdate: onUpdate ? transformOnUpdateDelete(onUpdate) : null,
				} satisfies ForeignKey;
			}),
		);

		for (const index of drizzleIndexes) {
			const columns = index.config.columns;
			for (const column of columns) {
				if (is(column, IndexedColumn) && column.type !== 'PgVector') continue;

				if (is(column, SQL) && !index.config.name) {
					errors.push({
						type: 'index_no_name',
						schema: schema,
						table: getTableName(index.config.table),
						sql: dialect.sqlToQuery(column).sql,
					});
					continue;
				}

				if (
					is(column, IndexedColumn)
					&& column.type === 'PgVector'
					&& !column.indexConfig.opClass
				) {
					const columnName = column.name;
					errors.push({
						type: 'pgvector_index_noop',
						table: tableName,
						column: columnName,
						indexName: index.config.name!,
						method: index.config.method!,
					});
				}
			}
		}

		res.indexes.push(
			...drizzleIndexes.map<InterimIndex>((value) => {
				const columns = value.config.columns;

				let indexColumnNames = columns.map((it) => {
					const name = (it as IndexedColumn).name;
					return name;
				});

				const name = value.config.name ?? indexName(tableName, indexColumnNames);

				let indexColumns = columns.map((it) => {
					if (is(it, SQL)) {
						return {
							value: dialect.sqlToQuery(it, 'indexes').sql,
							isExpression: true,
							asc: true,
							nullsFirst: false,
							opclass: null,
						} satisfies Index['columns'][number];
					} else {
						it = it as IndexedColumn;

						let nullsFirst = false;
						let asc = it.indexConfig?.order ? it.indexConfig.order === 'asc' : true;
						if (!asc && !it.indexConfig?.nulls) nullsFirst = true;
						else nullsFirst = it.indexConfig?.nulls ? it.indexConfig.nulls === 'first' : nullsFirst;

						return {
							value: (it as IndexedColumn).name,
							isExpression: false,
							asc: asc,
							nullsFirst: nullsFirst,
							opclass: it.indexConfig?.opClass
								? {
									name: it.indexConfig.opClass,
									default: false,
								}
								: null,
						} satisfies Index['columns'][number];
					}
				});

				const withOpt = Object.entries(value.config.with || {})
					.map((it) => `${it[0]}=${it[1]}`)
					.join(', ');

				let where = value.config.where ? dialect.sqlToQuery(value.config.where.inlineParams(), 'indexes').sql : '';
				where = where === 'true' ? '' : where;

				return {
					entityType: 'indexes',
					schema,
					table: tableName,
					name,
					nameExplicit: value.isNameExplicit,
					columns: indexColumns,
					isUnique: value.config.unique,
					where: where ? where : null,
					method: value.config.method ?? 'btree',
					with: withOpt,
					forPK: false,
					forUnique: false,
				} satisfies InterimIndex;
			}),
		);

		res.policies.push(
			...drizzlePolicies.map<Policy>((policy) => {
				const p = policyFrom(policy, dialect);
				return {
					entityType: 'policies',
					schema: schema,
					table: tableName,
					name: p.name,
					as: p.as,
					for: p.for,
					roles: p.roles,
					using: p.using,
					withCheck: p.withCheck,
				};
			}),
		);

		res.checks.push(
			...drizzleChecks.map<CheckConstraint>((check) => {
				const value = dialect.sqlToQuery(check.value.inlineParams(), 'indexes').sql;

				const checkName = check.name;
				return {
					entityType: 'checks',
					schema,
					table: tableName,
					name: checkName,
					value,
				};
			}),
		);
	}

	for (const sequence of schema.sequences) {
		const name = sequence.seqName!;
		const increment = stringFromIdentityProperty(sequence.seqOptions?.increment) ?? '1';
		const minValue = stringFromIdentityProperty(sequence.seqOptions?.minValue)
			?? (parseFloat(increment) < 0 ? '-9223372036854775808' : '1');
		const maxValue = stringFromIdentityProperty(sequence.seqOptions?.maxValue)
			?? (parseFloat(increment) < 0 ? '-1' : '9223372036854775807');
		const startWith = stringFromIdentityProperty(sequence.seqOptions?.startWith)
			?? (parseFloat(increment) < 0 ? maxValue : minValue);
		const cache = Number(stringFromIdentityProperty(sequence.seqOptions?.cache) ?? 1);
		res.sequences.push({
			entityType: 'sequences',
			name,
			schema: sequence.schema ?? 'public',
			incrementBy: increment,
			startWith,
			minValue,
			maxValue,
			cacheSize: cache,
			cycle: sequence.seqOptions?.cycle ?? false,
		});
	}

	for (const _role of schema.roles) {
		const role = _role as any;
		if (role._existing) continue;

		res.roles.push({
			entityType: 'roles',
			name: role.name,
			superuser: role.superuser ?? false,
			inherit: role.inherit ?? true,
			createRole: role.createRole ?? false,
			createDb: role.createDb ?? false,
			canLogin: role.canLogin ?? false,
			replication: role.replication ?? false,
			bypassRls: role.bypassRls ?? false,
			connLimit: role.connLimit ?? -1,
			password: role.password ?? null,
			validUntil: role.validUntil ?? null,
		});
	}

	const combinedViews = [...schema.views, ...schema.matViews].map((it) => {
		if (is(it, PgView)) {
			return {
				...getViewConfig(it),
				materialized: false,
				tablespace: undefined,
				using: undefined,
				withNoData: undefined,
			};
		} else {
			return { ...getMaterializedViewConfig(it), materialized: true };
		}
	});

	for (const message of schema.procedureErrors ?? []) {
		errors.push({ type: 'procedure_compile_error', message });
	}
	if (schema.compiledProcedures) {
		for (const it of schema.compiledProcedures) {
			if (!filter({ type: 'schema', name: it.schema })) continue;
			res.procedures.push({ entityType: 'procedures', ...it });
		}
	} else if (schema.procedures && schema.procedures.length > 0) {
		errors.push({ type: 'procedure_source_unavailable', names: schema.procedures.map((it) => it.name) });
	}
	for (const it of schema.unsupportedProcedures ?? []) {
		const key = unsupportedProcedureKey(it.definition);
		if (!key) {
			errors.push({ type: 'procedure_unsupported_invalid', definition: it.definition.slice(0, 80) });
		} else if (res.procedures.some((p) => p.schema === key.schema && p.name === key.name)) {
			errors.push({ type: 'procedure_name_duplicate', schema: key.schema, name: key.name });
		}
	}

	for (const view of combinedViews) {
		if (view.isExisting || !filter({ type: 'table', schema: view.schema ?? 'public', name: view.name })) continue;

		const {
			name: viewName,
			schema,
			query,
			tablespace,
			using,
			withNoData,
			materialized,
		} = view;

		const viewSchema = schema ?? 'public';

		type MergerWithConfig = keyof (
			& ViewWithConfig
			& PgMaterializedViewWithConfig
		);
		const opt = view.with as
			| {
				[K in MergerWithConfig]: (
					& ViewWithConfig
					& PgMaterializedViewWithConfig
				)[K];
			}
			| null;

		const withOpt = opt
			? {
				checkOption: getOrNull(opt, 'checkOption'),
				securityBarrier: getOrNull(opt, 'securityBarrier'),
				securityInvoker: getOrNull(opt, 'securityInvoker'),
				autovacuumEnabled: getOrNull(opt, 'autovacuumEnabled'),
				autovacuumFreezeMaxAge: getOrNull(opt, 'autovacuumFreezeMaxAge'),
				autovacuumFreezeMinAge: getOrNull(opt, 'autovacuumFreezeMinAge'),
				autovacuumFreezeTableAge: getOrNull(
					opt,
					'autovacuumFreezeTableAge',
				),
				autovacuumMultixactFreezeMaxAge: getOrNull(
					opt,
					'autovacuumMultixactFreezeMaxAge',
				),
				autovacuumMultixactFreezeMinAge: getOrNull(
					opt,
					'autovacuumMultixactFreezeMinAge',
				),
				autovacuumMultixactFreezeTableAge: getOrNull(
					opt,
					'autovacuumMultixactFreezeTableAge',
				),
				autovacuumVacuumCostDelay: getOrNull(
					opt,
					'autovacuumVacuumCostDelay',
				),
				autovacuumVacuumCostLimit: getOrNull(
					opt,
					'autovacuumVacuumCostLimit',
				),
				autovacuumVacuumScaleFactor: getOrNull(
					opt,
					'autovacuumVacuumScaleFactor',
				),
				autovacuumVacuumThreshold: getOrNull(
					opt,
					'autovacuumVacuumThreshold',
				),
				fillfactor: getOrNull(opt, 'fillfactor'),
				logAutovacuumMinDuration: getOrNull(
					opt,
					'logAutovacuumMinDuration',
				),
				parallelWorkers: getOrNull(opt, 'parallelWorkers'),
				toastTupleTarget: getOrNull(opt, 'toastTupleTarget'),
				userCatalogTable: getOrNull(opt, 'userCatalogTable'),
				vacuumIndexCleanup: getOrNull(opt, 'vacuumIndexCleanup'),
				vacuumTruncate: getOrNull(opt, 'vacuumTruncate'),
			}
			: null;

		const hasNonNullOpts = Object.values(withOpt ?? {}).filter((x) => x !== null).length > 0;

		res.views.push({
			entityType: 'views',
			definition: dialect.sqlToQuery(query!).sql,
			name: viewName,
			schema: viewSchema,
			with: hasNonNullOpts ? withOpt : null,
			withNoData: withNoData ?? null,
			materialized,
			tablespace: tablespace ?? null,
			using: using ?? null,
		});

		metadata.viewDependencies.set(entityKey(viewSchema, viewName), findViewDependencies(query!, viewKey));
	}

	// A view that is named in plain SQL text is not an object of the query, so the definition is parsed for it.
	// A name without a schema matches the view in every schema, because the search path is not known here.
	for (const view of res.views) {
		const key = entityKey(view.schema, view.name);
		const found = new Set(metadata.viewDependencies.get(key));
		for (const relation of relationsOfView(view.definition ?? '') ?? []) {
			for (const it of combinedViews) {
				const schemaOfView = it.schema ?? 'public';
				if (it.name !== relation.name || (relation.schema !== null && relation.schema !== schemaOfView)) continue;
				if (schemaOfView !== view.schema || it.name !== view.name) found.add(entityKey(schemaOfView, it.name));
			}
		}
		metadata.viewDependencies.set(key, [...found]);
	}

	res.enums = schema.enums.map<Enum>((e) => {
		return {
			entityType: 'enums',
			name: e.enumName,
			schema: e.schema || 'public',
			values: e.enumValues,
		};
	});

	return {
		schema: res,
		metadata,
		errors,
		warnings,
	};
};

export const fromExports = (exports: Record<string, unknown>) => {
	const tables: AnyPgTable[] = [];
	const enums: PgEnum<any>[] = [];
	const schemas: PgSchema[] = [];
	const sequences: PgSequence[] = [];
	const roles: PgRole[] = [];
	const policies: PgPolicy[] = [];
	const views: PgView[] = [];
	const matViews: PgMaterializedView[] = [];
	const relations: Relations[] = [];
	const procedures: ProcedureEntity[] = [];
	const unsupportedProcedures: UnsupportedProcedureEntity[] = [];

	const i0values = Object.values(exports);
	i0values.forEach((t) => {
		if (isProcedureEntity(t)) {
			if (proceduresEnabled) procedures.push(t);
			return;
		}
		if (entityKindOf(t) === 'PgUnsupportedProcedure') {
			if (proceduresEnabled) unsupportedProcedures.push(t as UnsupportedProcedureEntity);
			return;
		}
		if (isPgEnum(t)) {
			enums.push(t);
			return;
		}
		if (is(t, PgTable)) {
			tables.push(t);
		}

		if (is(t, PgSchema)) {
			schemas.push(t);
		}

		if (isPgView(t)) {
			views.push(t);
		}

		if (isPgMaterializedView(t)) {
			matViews.push(t);
		}

		if (isPgSequence(t)) {
			sequences.push(t);
		}

		if (is(t, PgRole)) {
			roles.push(t);
		}

		if (is(t, PgPolicy)) {
			policies.push(t);
		}

		if (is(t, Relations)) {
			relations.push(t);
		}
	});

	return {
		tables,
		enums,
		schemas,
		sequences,
		views,
		matViews,
		roles,
		policies,
		relations,
		procedures,
		unsupportedProcedures,
	};
};

/**
 * A `procedure()` declaration (drizzle-orm's `PgProcedure`), detected by entity kind so drizzle-kit
 * keeps working with drizzle-orm versions that do not have procedures.
 */
export interface ProcedureEntity {
	name: string;
	schema: string | undefined;
}

/** A `procedure.unsupported(definition)` declaration (drizzle-orm's `PgUnsupportedProcedure`). */
export interface UnsupportedProcedureEntity {
	definition: string;
}

const entityKindOf = (value: unknown): string | undefined =>
	typeof value === 'object' && value !== null
		? (value.constructor as { [entityKind]?: string } | undefined)?.[entityKind]
		: undefined;

const isProcedureEntity = (value: unknown): value is ProcedureEntity => entityKindOf(value) === 'PgProcedure';

export const prepareFromSchemaFiles = async (imports: string[]) => {
	const tables: AnyPgTable[] = [];
	const enums: PgEnum<any>[] = [];
	const schemas: PgSchema[] = [];
	const sequences: PgSequence[] = [];
	const views: PgView[] = [];
	const roles: PgRole[] = [];
	const policies: PgPolicy[] = [];
	const matViews: PgMaterializedView[] = [];
	const relations: Relations[] = [];
	const procedures: ProcedureEntity[] = [];
	const unsupportedProcedures: UnsupportedProcedureEntity[] = [];
	const procedureFiles: Parameters<typeof compileProcedureFiles>[0] = [];

	for (let i = 0; i < imports.length; i++) {
		const it = imports[i];

		const i0: Record<string, unknown> = await loadModule(it);
		const prepared = fromExports(i0);
		procedures.push(...prepared.procedures);
		unsupportedProcedures.push(...prepared.unsupportedProcedures);
		if (prepared.procedures.length > 0) {
			procedureFiles.push({ path: it, exports: i0, exported: prepared.procedures });
		}

		tables.push(...prepared.tables);
		enums.push(...prepared.enums);
		schemas.push(...prepared.schemas);
		sequences.push(...prepared.sequences);
		views.push(...prepared.views);
		matViews.push(...prepared.matViews);
		roles.push(...prepared.roles);
		policies.push(...prepared.policies);
		relations.push(...prepared.relations);
	}

	return {
		tables,
		enums,
		schemas,
		sequences,
		views,
		matViews,
		roles,
		policies,
		relations,
		procedures,
		unsupportedProcedures,
		// Procedure bodies are compiled from their TypeScript source — only possible here, where the files are known.
		...(procedureFiles.length > 0
			? await compileProcedureFiles(procedureFiles, (path) => loadModule(path)).then((it) => ({
				compiledProcedures: it.procedures,
				procedureErrors: it.errors,
			}))
			: { compiledProcedures: [] as ProcedureDef[], procedureErrors: [] as string[] }),
	};
};

export type PreparedPostgresSchema = ReturnType<typeof fromExports> & {
	/** Only schemas loaded from files have them: procedures compile from their TypeScript source. */
	compiledProcedures?: ProcedureDef[];
	procedureErrors?: string[];
};

// Decouples the schema's origin (compiled `.ts` files vs. a supplied prebuilt schema) from its consumers.
export interface SchemaSource {
	load(): Promise<PreparedPostgresSchema>;
}

export const SchemaSource = {
	fromFilenames(filenames: string[]): SchemaSource {
		return { load: () => prepareFromSchemaFiles(filenames) };
	},
	fromSchema(schema: PreparedPostgresSchema): SchemaSource {
		return { load: async () => schema };
	},
};
