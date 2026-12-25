import { type Delta, parseEntityKey } from '../../dialects/dialect';
import { createDDL, type Index } from '../../dialects/postgres/ddl';
import {
	Boolean,
	Custom,
	defaultNameForIndex,
	defaultNameForPK,
	defaultNameForUnique,
	defaults,
	Enum,
	Json,
	Jsonb,
	splitIndexColumn,
	type SqlType,
	trimDefaultValueSuffix,
	trimTimestampPrecisionSpace,
	typeFor,
} from '../../dialects/postgres/grammar';
import type {
	AnyDeltaPostgresSnapshot,
	Column,
	Index as LegacyIndex,
	PgSchema,
	PgSchemaV4,
	PgSchemaV5,
	PgSchemaV6,
	PgSchemaV7,
	PostgresSnapshot,
	PostgresSnapshotV10,
	PostgresSnapshotV8,
	TableV5,
} from '../../dialects/postgres/snapshot';
import { getOrNull } from '../../dialects/utils';
import { type ArrayValue, parseArray } from '../../utils/parse-pgarray';

// The snapshot format that drizzle-kit writes and reads. A new format bumps it and adds its step after
// `upToV11`, which converts every older snapshot of format 9 or later.
export const latestVersion = '11';

// Tells whether a file of format 9 or later has the lists that `upToV11` reads: `prevIds`, and `ddl` of a base
// snapshot or `deltas` of a diff snapshot. The caller checks the version.
export const isDeltaSnapshot = (it: Record<string, any>): it is AnyDeltaPostgresSnapshot =>
	Array.isArray(it.prevIds) && Array.isArray(it.type === 'diff' ? it.deltas : it.ddl);

// Converts format 9 snapshots to format 10. Format 10 has no `concurrently` in the rows of indexes, because
// drizzle-orm has no `.concurrently()` on indexes anymore. A diff snapshot has it in the create deltas of indexes,
// and in the alter deltas of an index that got or lost `.concurrently()`. Such an alter changed no SQL, so it is
// dropped when `concurrently` was its only field.
const upToV10 = (snapshots: AnyDeltaPostgresSnapshot[]): (PostgresSnapshotV10 | PostgresSnapshot)[] => {
	const withoutConcurrently = <T extends object>(row: T): T => {
		const { concurrently: _, ...rest } = row as T & { concurrently?: unknown };
		return rest as T;
	};

	return snapshots.map((snapshot): PostgresSnapshotV10 | PostgresSnapshot => {
		if (snapshot.version !== '9') return snapshot;

		if (snapshot.type === 'base') {
			return {
				...snapshot,
				version: '10',
				ddl: snapshot.ddl.map((row) => (row.entityType === 'indexes' ? withoutConcurrently(row) : row)),
			};
		}

		return {
			...snapshot,
			version: '10',
			deltas: snapshot.deltas.flatMap((it): Delta[] => {
				if (it.op === 'create' && it.row.entityType === 'indexes') return [{ ...it, row: withoutConcurrently(it.row) }];
				if (it.op === 'alter' && parseEntityKey(it.key)[0] === 'indexes') {
					const set = withoutConcurrently(it.set);
					return Object.keys(set).length > 0 ? [{ ...it, set }] : [];
				}
				return [it];
			}),
		};
	});
};

// Generate removes the space after the first comma of a type, as in `geography(Point, 4326)`. So a type that it
// wrote has no space after its first comma, and this rule keeps it as it is.
const upgradeType = (type: string) => trimTimestampPrecisionSpace(type.replace(/^([^,]*), /, '$1,'));

// Gives a row, or the `set` of an alter delta, with the strings that the current drizzle-orm writes. drizzle-orm
// 0.x joins the options of an index `with` by `,`, and the current drizzle-orm by `, `. An index column that is an
// `sql` text such as `name desc` becomes the column and its order. A `"table".` prefix in a check or an index
// `where` stays, because the current drizzle-orm keeps it in raw SQL.
const upgradeStrings = <T extends Record<string, any>>(entityType: string, fields: T): T => {
	if (entityType === 'columns' && typeof fields.type === 'string') return { ...fields, type: upgradeType(fields.type) };
	if (entityType !== 'indexes') return fields;
	return {
		...fields,
		...(typeof fields.with === 'string' && { with: fields.with.replace(/,(?! )/g, ', ') }),
		...(Array.isArray(fields.columns) && {
			columns: fields.columns.map((column: Index['columns'][number]) => {
				// A column with an order or an operator class in its fields comes from a database, not from an `sql` text.
				const isSqlText = column.isExpression && column.asc && !column.nullsFirst && !column.opclass;
				return splitIndexColumn({ ...column, sql: isSqlText ? column.value : null }, 'default');
			}),
		}),
	};
};

// Converts base and diff snapshots to format 11 and returns the converted copies, in the order of `snapshots`.
// The given snapshots stay as they are. `up` of drizzle-kit 1.0.0-rc.6 and older kept some strings of drizzle-orm
// 0.x snapshots, so the first generate altered or recreated their entities. Format 11 gives the rows and the
// create and alter deltas the strings of `upgradeStrings`. The footprints stay as they are, because they describe
// the SQL of the migration.
export const upToV11 = (snapshots: AnyDeltaPostgresSnapshot[]): PostgresSnapshot[] =>
	upToV10(snapshots).map((snapshot): PostgresSnapshot => {
		if (snapshot.version !== '10') return snapshot;
		if (snapshot.type === 'base') {
			return { ...snapshot, version: '11', ddl: snapshot.ddl.map((row) => upgradeStrings(row.entityType, row)) };
		}
		return {
			...snapshot,
			version: '11',
			deltas: snapshot.deltas.map((it): Delta => {
				if (it.op === 'create') return { ...it, row: upgradeStrings(it.row.entityType, it.row) };
				if (it.op !== 'alter') return it;
				return { ...it, set: upgradeStrings(parseEntityKey(it.key)[0], it.set) };
			}),
		};
	});

// Tells whether a format 8 file has the two lists that the conversion to format 9 reads: `ddl` and `prevIds`.
// A missing `renames` counts as empty, and the caller checks the version. A schema state of the programmatic
// API passes this check too, because it holds the same two lists.
export const isSnapshotV8 = (it: Record<string, any>): it is PostgresSnapshotV8 =>
	Array.isArray(it.ddl) && Array.isArray(it.prevIds);

// drizzle-orm 0.x writes every string of an array default in double quotes and booleans as `true`, as in
// `'{"a","b"}'`. The current drizzle-orm writes `'{a,b}'` and `'{t}'`, so the elements are written again with the
// current grammar. A json or jsonb default already matches, and the old string of a custom type does not keep its
// values, so these defaults stay as they are. So does a default in another form than the old serializer writes, for
// example `'{1, 2}'` or `'{1 day}'`, because only a `sql` default gives it. A `sql` default in the same form as a
// value array, such as `'{"a","b"}'`, cannot be told apart and is rewritten too.
const upgradeArrayDefault = (value: string, type: SqlType, dimensions: number) => {
	if (dimensions === 0 || [Json, Jsonb, Custom].includes(type) || !/^'\{.*\}'$/s.test(value)) {
		return trimDefaultValueSuffix(value);
	}
	const toValue = (it: ArrayValue): unknown => {
		if (Array.isArray(it)) return it.map(toValue);
		if (type !== Boolean) return it;
		if (it === 'true' || it === 'false') return it === 'true';
		throw new Error(`The old serializer does not write the boolean '${it}'`);
	};
	const toOldString = (it: ArrayValue): string =>
		Array.isArray(it) ? `{${it.map(toOldString).join(',')}}` : type === Boolean ? String(it) : `"${it}"`;
	try {
		const parsed = parseArray(value.slice(1, -1));
		if (toOldString(parsed) !== value.slice(1, -1)) return value;
		return type.defaultArrayFromDrizzle(parsed.map(toValue), dimensions) ?? value;
	} catch {
		return value;
	}
};

export const upToV8 = (
	it: Record<string, any>,
): { snapshot: PostgresSnapshotV8; hints: string[] } => {
	if (Number(it.version) < 7) return upToV8(updateUpToV7(it));
	const json = it as PgSchemaV7;

	const hints = [] as string[];

	const ddl = createDDL();

	for (const schema of Object.values(json.schemas)) {
		ddl.schemas.push({ name: schema });
	}

	if (json.sequences) {
		for (const seq of Object.values(json.sequences)) {
			ddl.sequences.push({
				schema: seq.schema!,
				name: seq.name,
				startWith: seq.startWith ?? null,
				incrementBy: seq.increment ?? null,
				minValue: seq.minValue ?? null,
				maxValue: seq.maxValue ?? null,
				cacheSize: seq.cache ? Number(seq.cache) : null,
				cycle: seq.cycle ?? null,
			});
		}
	}

	for (const table of Object.values(json.tables)) {
		const schema = table.schema || 'public';
		// drizzle-orm 0.x writes columns in checks and index `where` as `"table"."col"`, or `"schema"."table"."col"`
		// outside `public`. The current drizzle-orm writes `"col"`. Other text after `"table".`, such as a function
		// of a schema with the same name or a string literal, is not a column reference and must stay.
		const columnNames = Object.values(table.columns).map((it) => it.name);
		const removeTablePrefix = (value: string) =>
			columnNames.reduce(
				(acc, column) =>
					acc.replaceAll(`"${schema}"."${table.name}"."${column}"`, `"${column}"`)
						.replaceAll(`"${table.name}"."${column}"`, `"${column}"`),
				value,
			);

		const isRlsEnabled = table.isRLSEnabled
			|| Object.keys(table.policies ?? {}).length > 0
			|| Object.values(json.policies ?? {}).some(
				(it) => it.on === table.name && (it.schema ?? 'public') === schema,
			);

		ddl.tables.push({
			schema,
			name: table.name,
			isRlsEnabled: isRlsEnabled,
		});

		for (const column of Object.values(table.columns)) {
			if (column.primaryKey) {
				ddl.pks.push({
					schema,
					table: table.name,
					columns: [column.name],
					name: defaultNameForPK(table.name),
					nameExplicit: false,
				});
			}

			const [baseType, dimensions] = extractBaseTypeAndDimensions(column.type);

			const fixedType = upgradeType(baseType);

			ddl.columns.push({
				schema,
				table: table.name,
				name: column.name,
				type: fixedType,
				notNull: column.notNull,
				typeSchema: column.typeSchema ?? null, // TODO: if public - empty or missing?
				dimensions,
				generated: column.generated ?? null,
				identity: column.identity
					? {
						name: column.identity.name,
						type: column.identity.type,
						startWith: column.identity.startWith ?? null,
						minValue: column.identity.minValue ?? null,
						maxValue: column.identity.maxValue ?? null,
						increment: column.identity.increment ?? null,
						cache: column.identity.cache
							? Number(column.identity.cache)
							: null,
						cycle: column.identity.cycle ?? null,
					}
					: null,
				default: typeof column.default === 'undefined'
					? null
					: upgradeArrayDefault(
						String(column.default),
						typeFor(fixedType, false) === Custom && Object.values(json.enums).some((it) => it.name === baseType)
							? Enum
							: typeFor(fixedType, false),
						dimensions,
					),
			});
		}

		if (table.compositePrimaryKeys) {
			for (const pk of Object.values(table.compositePrimaryKeys)) {
				const nameExplicit = `${table.name}_${pk.columns.join('_')}_pk` !== pk.name;
				if (!nameExplicit) {
					hints.push(
						`update pk name: ${pk.name} -> ${defaultNameForPK(table.name)}`,
					);
				}
				ddl.pks.push({
					schema: schema,
					table: table.name,
					name: pk.name,
					columns: pk.columns,
					nameExplicit, // TODO: ??
				});
			}
		}

		if (table.uniqueConstraints) {
			for (const unique of Object.values(table.uniqueConstraints)) {
				const nameExplicit = `${table.name}_${unique.columns.join('_')}_unique` !== unique.name;
				if (!nameExplicit) {
					hints.push(
						`update unique name: ${unique.name} -> ${defaultNameForUnique(table.name, ...unique.columns)}`,
					);
				}

				ddl.uniques.push({
					schema,
					table: table.name,
					columns: unique.columns,
					name: unique.name,
					nameExplicit: nameExplicit,
					nullsNotDistinct: unique.nullsNotDistinct ?? defaults.nullsNotDistinct,
				});
			}
		}

		for (const check of Object.values(table.checkConstraints ?? {})) {
			ddl.checks.push({
				schema,
				table: table.name,
				name: check.name,
				value: removeTablePrefix(check.value),
			});
		}

		for (const idx of Object.values(table.indexes)) {
			const columns: Index['columns'][number][] = idx.columns.map<
				Index['columns'][number]
			>((it) => {
				return {
					value: it.expression,
					isExpression: it.isExpression,
					asc: it.asc,
					nullsFirst: it.nulls ? it.nulls !== 'last' : false,
					opclass: it.opclass
						? {
							name: it.opclass,
							default: false,
						}
						: null,
					sql: null,
				};
			});

			const nameExplicit = columns.some((it) => it.isExpression === true)
				|| `${table.name}_${columns.map((it) => it.value).join('_')}_index`
					!== idx.name;

			if (!nameExplicit) {
				hints.push(
					`rename index name: ${idx.name} -> ${
						defaultNameForIndex(
							table.name,
							idx.columns.map((x) => x.expression),
						)
					}`,
				);
			}

			ddl.indexes.push({
				schema,
				table: table.name,
				name: idx.name,
				columns,
				isUnique: idx.isUnique,
				method: idx.method,
				where: idx.where ? removeTablePrefix(idx.where) : null,
				with: idx.with && Object.keys(idx.with).length > 0
					? Object.entries(idx.with)
						.map((it) => `${it[0]}=${it[1]}`)
						.join(', ')
					: '',
				nameExplicit,
			});
		}

		for (const fk of Object.values(table.foreignKeys)) {
			const nameExplicit = `${fk.tableFrom}_${fk.columnsFrom.join('_')}_${fk.tableTo}_${fk.columnsTo.join('_')}_fk`
				!== fk.name;
			const name = fk.name.length < 63 ? fk.name : fk.name.slice(0, 63);
			ddl.fks.push({
				schema,
				name,
				nameExplicit,
				table: fk.tableFrom,
				columns: fk.columnsFrom,
				schemaTo: fk.schemaTo || 'public',
				tableTo: fk.tableTo,
				columnsTo: fk.columnsTo,
				onDelete: (fk.onDelete?.toUpperCase() as any) ?? 'NO ACTION',
				onUpdate: (fk.onUpdate?.toUpperCase() as any) ?? 'NO ACTION',
			});
		}

		for (const policy of Object.values(table.policies ?? {})) {
			ddl.policies.push({
				schema,
				table: table.name,
				name: policy.name,
				as: policy.as ?? 'PERMISSIVE',
				for: policy.for ?? 'ALL',
				roles: policy.to ?? [],
				using: policy.using ?? null,
				withCheck: policy.withCheck ?? null,
			});
		}
	}

	for (const en of Object.values(json.enums)) {
		ddl.enums.push({ schema: en.schema, name: en.name, values: en.values });
	}

	for (const role of Object.values(json.roles ?? {})) {
		ddl.roles.push({
			name: role.name,
			createRole: role.createRole,
			createDb: role.createDb,
			inherit: role.inherit,
			bypassRls: null,
			canLogin: null,
			connLimit: null,
			password: null,
			replication: null,
			superuser: null,
			validUntil: null,
		});
	}

	for (const policy of Object.values(json.policies ?? {})) {
		ddl.policies.push({
			schema: policy.schema ?? 'public',
			table: policy.on!,
			name: policy.name,
			as: policy.as ?? 'PERMISSIVE',
			roles: policy.to ?? [],
			for: policy.for ?? 'ALL',
			using: policy.using ?? null,
			withCheck: policy.withCheck ?? null,
		});
	}

	for (const v of Object.values(json.views ?? {})) {
		if (v.isExisting) continue;

		const opt = v.with;
		ddl.views.push({
			schema: v.schema,
			name: v.name,
			definition: v.definition ?? null,
			tablespace: v.tablespace ?? null,
			withNoData: v.withNoData ?? null,
			using: v.using ?? null,
			with: opt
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
				: null,
			materialized: v.materialized,
		});
	}

	// Turns a quoted name of `_meta` into the form of a format 8 rename string, which has no quotes and always
	// has the schema. A name in the default schema has no schema part, for example `"posts"`. `_meta` maps each
	// old name to its new name, for example `"s"."posts"` to `"s"."articles"`.
	const renameName = (key: string, parts: number) => {
		const name = key.replaceAll('"', '');
		return key.split('"."').length < parts ? `public.${name}` : name;
	};
	const renames = [
		...Object.entries(json._meta.schemas).map(([from, to]) => `${renameName(from, 1)}->${renameName(to, 1)}`),
		...Object.entries(json._meta.tables).map(([from, to]) => `${renameName(from, 2)}->${renameName(to, 2)}`),
		...Object.entries(json._meta.columns).map(([from, to]) => `${renameName(from, 3)}->${renameName(to, 3)}`),
	];

	return {
		snapshot: {
			id: json.id,
			prevIds: [json.prevId],
			version: '8',
			dialect: 'postgres',
			ddl: ddl.entities.list(),
			renames,
		},
		hints,
	};
};

export const extractBaseTypeAndDimensions = (it: string): [string, number] => {
	const dimensionRegex = /\[[^\]]*\]/g; // matches any [something], including []
	const count = (it.match(dimensionRegex) || []).length;
	const baseType = it.replace(dimensionRegex, '');
	return [baseType, count];
};

// Changed index format stored in snapshot for PostgreSQL in 0.22.0
export const updateUpToV7 = (it: Record<string, any>): PgSchema => {
	if (Number(it.version) < 6) return updateUpToV7(updateUpToV6(it));
	const schema = it as PgSchemaV6;

	const tables = Object.fromEntries(
		Object.entries(schema.tables).map((it) => {
			const table = it[1];
			const mappedIndexes = Object.fromEntries(
				Object.entries(table.indexes).map((idx) => {
					const { columns, ...rest } = idx[1];
					const mappedColumns = columns.map<LegacyIndex['columns'][number]>(
						(it) => {
							return {
								expression: it,
								isExpression: false,
								asc: true,
								nulls: 'last',
								opClass: undefined,
							};
						},
					);
					return [idx[0], { columns: mappedColumns, with: {}, ...rest }];
				}),
			);
			return [
				it[0],
				{
					...table,
					indexes: mappedIndexes,
					policies: {},
					isRLSEnabled: false,
					checkConstraints: {},
				},
			];
		}),
	);

	return {
		...schema,
		version: '7',
		dialect: 'postgresql',
		sequences: {},
		tables: tables,
		policies: {},
		views: {},
		roles: {},
	};
};

export const updateUpToV6 = (it: Record<string, any>): PgSchemaV6 => {
	if (Number(it.version) < 5) return updateUpToV6(updateToV5(it));
	const schema = it as PgSchemaV5;

	const tables = Object.fromEntries(
		Object.entries(schema.tables).map((it) => {
			const table = it[1];
			const schema = table.schema || 'public';
			return [`${schema}.${table.name}`, table];
		}),
	);
	const enums = Object.fromEntries(
		Object.entries(schema.enums).map((it) => {
			const en = it[1];
			return [
				`public.${en.name}`,
				{
					name: en.name,
					schema: 'public',
					values: Object.values(en.values),
				},
			];
		}),
	);
	return {
		...schema,
		version: '6',
		dialect: 'postgresql',
		tables: tables,
		enums,
	};
};

// major migration with of folder structure, etc...
export const updateToV5 = (it: Record<string, any>): PgSchemaV5 => {
	if (Number(it.version) < 4) throw new Error('Snapshot version <4');
	const obj = it as PgSchemaV4;

	const mappedTables: Record<string, TableV5> = {};
	for (const [key, table] of Object.entries(obj.tables)) {
		const mappedColumns: Record<string, Column> = {};
		for (const [ckey, column] of Object.entries(table.columns)) {
			let newDefault: any = column.default;
			let newType: string = column.type;
			if (column.type.toLowerCase() === 'date') {
				if (typeof column.default !== 'undefined') {
					if (column.default.startsWith("'") && column.default.endsWith("'")) {
						newDefault = `'${
							column.default
								.substring(1, column.default.length - 1)
								.split('T')[0]
						}'`;
					} else {
						newDefault = column.default.split('T')[0];
					}
				}
			} else if (column.type.toLowerCase().startsWith('timestamp')) {
				if (typeof column.default !== 'undefined') {
					if (column.default.startsWith("'") && column.default.endsWith("'")) {
						newDefault = `'${
							column.default
								.substring(1, column.default.length - 1)
								.replace('T', ' ')
								.slice(0, 23)
						}'`;
					} else {
						newDefault = column.default.replace('T', ' ').slice(0, 23);
					}
				}
				newType = column.type
					.toLowerCase()
					.replace('timestamp (', 'timestamp(');
			} else if (column.type.toLowerCase().startsWith('time')) {
				newType = column.type.toLowerCase().replace('time (', 'time(');
			} else if (column.type.toLowerCase().startsWith('interval')) {
				newType = column.type.toLowerCase().replace(' (', '(');
			}
			mappedColumns[ckey] = { ...column, default: newDefault, type: newType };
		}

		mappedTables[key] = {
			...table,
			columns: mappedColumns,
			compositePrimaryKeys: {},
			uniqueConstraints: {},
		};
	}

	// `...obj` keeps the other fields of the file. Format 4 files store their parent in `prevId`, and the later
	// steps read it from there.
	return {
		...obj,
		version: '5',
		tables: mappedTables,
		_meta: {
			schemas: {} as Record<string, string>,
			tables: {} as Record<string, string>,
			columns: {} as Record<string, string>,
		},
	};
};
