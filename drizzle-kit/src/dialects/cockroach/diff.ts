import type { RenameResolverOf } from '../../migrations/convert';
import { mockResolver } from '../../utils/mocks';
import { diffStringArrays } from '../../utils/sequence-matcher';
import { type Delta, delta, diff } from '../dialect';
import { columnsOfCheck, dependencyReader } from '../grammar';
import { entityDiffer, preserveEntityNames, sortCreateViews } from '../utils';
import type { SchemaMetadata } from '../utils';
import { fromJson } from './convertor';
import type { CockroachDDL, DiffEntities, Enum, ForeignKey, View } from './ddl';
import { createDDL, tableFromDDL } from './ddl';
import { defaults, defaultsCommutative, typesCommutative } from './grammar';
import type {
	JsonAlterColumn,
	JsonAlterColumnAddNotNull,
	JsonAlterColumnDropNotNull,
	JsonStatement,
} from './statements';
import { prepareStatement } from './statements';

export const ddlDiffDry = async (
	ddlFrom: CockroachDDL,
	ddlTo: CockroachDDL,
	mode: 'default' | 'push',
	$metadata?: SchemaMetadata,
) => ddlDiff(ddlFrom, ddlTo, () => mockResolver(new Set()), mode, $metadata);

export const ddlDiff = async (
	ddl1: CockroachDDL,
	ddl2: CockroachDDL,
	resolverOf: RenameResolverOf,
	mode: 'default' | 'push',
	$metadata?: SchemaMetadata,
): Promise<{
	statements: JsonStatement[];
	sqlStatements: string[];
	groupedStatements: { jsonStatement: JsonStatement; sqlStatements: string[] }[];
	deltas: Delta[];
}> => {
	const ddl1Copy = createDDL();
	for (const entity of ddl1.entities.list()) {
		ddl1Copy.entities.push(entity);
	}

	const entities = entityDiffer(ddl1, ddl2, resolverOf);

	const { created: createdSchemas, deleted: deletedSchemas, renamed: renamedSchemas } = await entities.diff('schemas');

	const enumsDiff = diff(ddl1, ddl2, 'enums');
	const { created: createdEnums, deleted: deletedEnums, renamedOrMoved: renamedOrMovedEnums } = await resolverOf(
		'enums',
	)<Enum>({
		created: enumsDiff.filter((it) => it.$diffType === 'create'),
		deleted: enumsDiff.filter((it) => it.$diffType === 'drop'),
	});
	const renamedEnums = renamedOrMovedEnums.filter((it) => it.from.name !== it.to.name);
	const movedEnums = renamedOrMovedEnums.filter((it) => it.from.schema !== it.to.schema);

	// All enum renames come before the moves, so the snapshot keeps its rename deltas in that order. An enum that is
	// renamed and moved gets one delta, because its old key is gone when the move runs.
	for (const { from, to } of [...renamedEnums, ...movedEnums]) {
		const renameDelta = ddl1.rename(from, { name: to.name, schema: to.schema });
		if (renameDelta) entities.renameDeltas.push(renameDelta);
	}

	const { created: createdSequences, deleted: deletedSequences, renamed: renamedOrMovedSequences } = await entities
		.diff('sequences');
	const renamedSequences = renamedOrMovedSequences.filter((it) => it.from.name !== it.to.name);
	const movedSequences = renamedOrMovedSequences.filter((it) => it.from.schema !== it.to.schema);

	const rolesDiff = diff(ddl1, ddl2, 'roles');
	// Cockroach does not allow to rename roles
	const createdRoles = rolesDiff.filter((it) => it.$diffType === 'create');
	const deletedRoles = rolesDiff.filter((it) => it.$diffType === 'drop');

	const { created: createdTables, deleted: deletedTables, renamed: orMovedTables } = await entities.diff('tables');
	const renamedTables = orMovedTables.filter((it) => it.from.name !== it.to.name);
	const movedTables = orMovedTables.filter((it) => it.from.schema !== it.to.schema);

	const { created: columnsToCreate, deleted: columnsToDelete, renamed: columnRenames } = await entities.diff('columns');

	preserveEntityNames(ddl1.fks, ddl2.fks, mode);
	preserveEntityNames(ddl1.pks, ddl2.pks, mode);
	preserveEntityNames(ddl1.indexes, ddl2.indexes, mode);

	const { created: checkCreates, deleted: checkDeletes, renamed: checkRenames } = await entities.diff('checks');

	const { created: indexesCreates, deleted: indexesDeletes, renamed: indexesRenames } = await entities.diff('indexes');

	const { created: pksCreates, deleted: pksDeletes, renamed: pksRenames } = await entities.diff('pks');

	const { created: fksCreates, deleted: fksDeletes, renamed: fksRenames } = await entities.diff('fks');

	const { created: policyCreates, deleted: policyDeletes, renamed: policyRenames } = await entities.diff('policies');

	const { created: createdViews, deleted: deletedViews, renamed: renamedOrMovedViews } = await entities.diff('views');
	const renamedViews = renamedOrMovedViews.filter((it) => it.from.name !== it.to.name);
	const movedViews = renamedOrMovedViews.filter((it) => it.from.schema !== it.to.schema);

	const all = diff.all(ddl1, ddl2);
	const deltas: Delta[] = [...entities.renameDeltas, ...delta(ddl1, ddl2)];
	const alters = all.filter((it): it is Extract<typeof it, { $diffType: 'alter' }> => it.$diffType === 'alter');

	const jsonStatements: JsonStatement[] = [];

	/*
		with new DDL when table gets created with constraints, etc.
		or existing table with constraints and indexes gets deleted,
		those entites are treated by diff as newly created or deleted

		we filter them out, because we either create them on table creation
		or they get automatically deleted when table is deleted
	*/
	const tablesFilter = (type: 'deleted' | 'created') => {
		return (it: { schema: string; table: string }) => {
			if (type === 'created') {
				return !createdTables.some((t) => t.schema === it.schema && t.name === it.table);
			} else {
				return !deletedTables.some((t) => t.schema === it.schema && t.name === it.table);
			}
		};
	};

	const dependencies = dependencyReader(ddl2);

	const jsonCreateIndexes = indexesCreates
		.map((index) => {
			const tableCreated = !tablesFilter('created')({
				schema: index.schema,
				table: index.table,
			});
			return prepareStatement('create_index', {
				index,
				newTable: tableCreated,
				dependencies: dependencies.ofIndex(index),
			});
		}).filter((st) => {
			const { index, newTable } = st;
			const forCreateTable = index.isUnique && (!index.method || index.method === defaults.index.method)
				&& !index.where;
			return !(newTable && forCreateTable);
		});

	const jsonRenameIndexes = indexesRenames.map((r) =>
		prepareStatement('rename_index', {
			schema: r.to.schema,
			table: r.to.table,
			from: r.from.name,
			to: r.to.name,
			columns: r.from.columns.filter((c) => !c.isExpression).map((c) => c.value),
			isUnique: r.from.isUnique,
		})
	);

	const jsonDropIndexes = indexesDeletes.filter(tablesFilter('deleted')).map((index) =>
		prepareStatement('drop_index', { index })
	);

	const indexesAlters = alters.filter((it): it is DiffEntities['indexes'] => {
		if (it.entityType !== 'indexes') return false;

		return ddl2.indexes.hasDiff(it);
	});

	const jsonRecreateIndexes = indexesAlters.filter((idx) => {
		const forWhere = !!idx.where && (idx.where.from !== null && idx.where.to !== null ? mode !== 'push' : true);
		const forColumns = !!idx.columns && (idx.columns.from.length === idx.columns.to.length ? mode !== 'push' : true);

		return idx.isUnique || idx.method || forColumns || forWhere;
	}).map((x) => {
		return prepareStatement('recreate_index', { diff: x, dependencies: dependencies.ofIndex(x.$right) });
	});

	const jsonDropTables = deletedTables.map((it) => {
		const oldSchema = renamedSchemas.find((x) => x.to.name === it.schema);
		const key = oldSchema ? `"${oldSchema.from.name}"."${it.name}"` : `"${it.schema}"."${it.name}"`;
		return prepareStatement('drop_table', { table: tableFromDDL(it, ddl2), key });
	});
	const jsonRenameTables = renamedTables.map((it) =>
		prepareStatement('rename_table', {
			schema: it.from.schema,
			from: it.from.name,
			to: it.to.name,
		})
	);

	const jsonRenameColumnsStatements = columnRenames.map((it) => prepareStatement('rename_column', it));
	const jsonDropColumnsStatemets = columnsToDelete.filter(tablesFilter('deleted')).map((it) =>
		prepareStatement('drop_column', { column: it })
	);
	const jsonAddColumnsStatemets = columnsToCreate.filter(tablesFilter('created')).map((it) =>
		prepareStatement('add_column', {
			column: it,
			dependencies: dependencies.ofTexts(it.schema, it.table, it.default, it.generated?.as),
		})
	);

	// defaults
	const columnAlters = alters
		.filter((it) => it.entityType === 'columns')
		.filter((it) => {
			// decimal(19) === decimal(19,0)
			if (it.type && it.type.from.replace(',0)', ')') === it.type.to) {
				delete it.type;
			}

			if (
				!it.type && it.default
				&& defaultsCommutative(it.default, it.$right.type, it.$right.dimensions, Boolean(it.$right.typeSchema))
			) {
				delete it.default;
			}

			// Ignores a change of only `typeSchema` when one state has no type schema. A custom type can name an
			// enum type, and the column of such a custom type has no type schema.
			if (!it.type && it.typeSchema && (it.typeSchema.from === null || it.typeSchema.to === null)) {
				delete it.typeSchema;
			}

			return ddl2.columns.hasDiff(it);
		});

	const columnsToRecreate = columnAlters
		.filter((it) => it.generated)
		.filter((it) => {
			// if push and definition changed
			return !(it.generated?.to && it.generated.from && mode === 'push');
		});

	const jsonRecreateColumns = columnsToRecreate.map((it) =>
		prepareStatement('recreate_column', {
			diff: it,
			dependencies: dependencies.ofTexts(it.schema, it.table, it.$right.default, it.$right.generated?.as),
		})
	);

	const jsonRenamePrimaryKey = pksRenames.map((it) => {
		return prepareStatement('rename_constraint', {
			entityType: 'pks',
			schema: it.to.schema,
			table: it.to.table,
			from: it.from.name,
			to: it.to.name,
			columns: it.to.columns,
		});
	});

	const jsonSetTableSchemas = movedTables.map((it) =>
		prepareStatement('move_table', {
			name: it.to.name, // raname of table comes first
			from: it.from.schema,
			to: it.to.schema,
		})
	);

	const jsonCreatedCheckConstraints = checkCreates.filter(tablesFilter('created')).map((it) =>
		prepareStatement('add_check', {
			check: it,
			columns: columnsOfCheck(it.value, ddl2, it.schema, it.table),
		})
	);
	const jsonDropCheckConstraints = checkDeletes.filter(tablesFilter('deleted')).map((it) =>
		prepareStatement('drop_check', {
			check: it,
			columns: columnsOfCheck(it.value, ddl1, it.schema, it.table),
		})
	);
	const jsonRenameChecks = checkRenames.map((it) =>
		prepareStatement('rename_constraint', {
			entityType: 'checks',
			schema: it.to.schema,
			table: it.to.table,
			from: it.from.name,
			to: it.to.name,
			columns: columnsOfCheck(it.to.value, ddl2, it.to.schema, it.to.table),
		})
	);

	const alteredChecks = alters.filter((it) => it.entityType === 'checks');

	// group by tables?
	const alteredPKs = alters
		.filter((it) => it.entityType === 'pks')
		.filter((it) => {
			return !!it.columns; // ignore explicit name change
		});
	const jsonAlteredPKs = alteredPKs.map((it) => prepareStatement('alter_pk', { diff: it, pk: it.$right }));

	const jsonRecreatePk = pksCreates.flatMap((created) => {
		const matchingDeleted = pksDeletes.find((deleted) =>
			created.schema === deleted.schema && created.table === deleted.table
		);

		return matchingDeleted ? [prepareStatement('recreate_pk', { left: matchingDeleted, right: created })] : [];
	});

	const pksRecreatedFilter = () => {
		return (it: { schema: string; table: string }) => {
			return !jsonRecreatePk.some((t) =>
				(t.left.schema === it.schema && t.left.table === it.table)
				|| (t.right.schema === it.schema && t.right.table === it.table)
			);
		};
	};
	const jsonAddPrimaryKeys = pksCreates
		.filter(tablesFilter('created'))
		.filter(pksRecreatedFilter())
		.map((it) => prepareStatement('add_pk', { pk: it }));
	const jsonDropPrimaryKeys = pksDeletes
		.filter(tablesFilter('deleted'))
		.filter(pksRecreatedFilter())
		.map((it) => prepareStatement('drop_pk', { pk: it }));

	// `fksOfRecreatedColumns` holds the foreign keys that a column recreate must create again, because
	// Cockroach drops the foreign keys of a column together with the column. These foreign keys go to
	// `jsonCreateFKs`, and `jsonRecreateFKs` skips them.
	const fksOfRecreatedColumns = ddl2.fks.list().filter((fk) =>
		columnsToRecreate.some((it) => it.schema === fk.schema && it.table === fk.table && fk.columns.includes(it.name))
	);
	const isSameFk = (a: ForeignKey, b: ForeignKey) => a.schema === b.schema && a.table === b.table && a.name === b.name;

	const jsonRecreateFKs = alters
		.filter((it) => it.entityType === 'fks')
		.filter((x) => {
			if (x.nameExplicit) delete x.nameExplicit;

			return ddl2.fks.hasDiff(x);
		})
		.filter((it) => !fksOfRecreatedColumns.some((fk) => isSameFk(fk, it.$right)))
		.map((it) => prepareStatement('recreate_fk', { fk: it.$right, diff: it }));

	const jsonCreateFKs = [
		...fksCreates,
		...fksOfRecreatedColumns.filter((fk) => !fksCreates.some((created) => isSameFk(created, fk))),
	].map((it) => prepareStatement('create_fk', { fk: it }));

	const jsonDropFks = fksDeletes.filter((fk) => {
		const fromDeletedTable = deletedTables.some((x) => x.schema === fk.schema && x.name === fk.table);
		const sameTable = fk.schema === fk.schemaTo && fk.table === fk.tableTo;
		const toDeletedTable = !sameTable && deletedTables.some((x) => x.schema === fk.schemaTo && x.name === fk.tableTo);

		if (fromDeletedTable && !toDeletedTable) return false;
		return true;
	})
		.map((it) => prepareStatement('drop_fk', { fk: it }));

	const jsonRenameFks = fksRenames.map((it) =>
		prepareStatement('rename_constraint', {
			entityType: 'fks',
			schema: it.to.schema,
			table: it.to.table,
			from: it.from.name,
			to: it.to.name,
			columns: it.to.columns,
		})
	);

	const jsonAlterCheckConstraints = alteredChecks.filter((it) => it.value && mode !== 'push').map((it) =>
		prepareStatement('alter_check', {
			check: it.$right,
			diff: it,
			newColumns: columnsOfCheck(it.$right.value, ddl2, it.schema, it.table),
			oldColumns: columnsOfCheck(it.$left.value, ddl1, it.schema, it.table),
		})
	);
	const jsonCreatePoliciesStatements = policyCreates.map((it) =>
		prepareStatement('create_policy', { policy: it, dependencies: dependencies.ofPolicy(it) })
	);
	const jsonDropPoliciesStatements = policyDeletes.map((it) => prepareStatement('drop_policy', { policy: it }));
	const jsonRenamePoliciesStatements = policyRenames.map((it) => prepareStatement('rename_policy', it));

	const alteredPolicies = alters.filter((it) => it.entityType === 'policies');

	// using/withcheck in policy is a SQL expression which can be formatted by database in a different way,
	// thus triggering recreations/alternations on push
	const jsonAlterOrRecreatePoliciesStatements = alteredPolicies
		.filter((it) => {
			return it.as || it.for || it.roles || !((it.using || it.withCheck) && mode === 'push');
		})
		.map((it) => {
			const to = ddl2.policies.one({
				schema: it.schema,
				table: it.table,
				name: it.name,
			})!;
			if (it.for || it.as) {
				return prepareStatement('recreate_policy', {
					policy: to,
					diff: it,
					dependencies: dependencies.ofPolicy(to),
				});
			} else {
				return prepareStatement('alter_policy', {
					diff: it,
					policy: to,
					dependencies: dependencies.ofPolicy(to),
				});
			}
		});

	// explicit rls alters
	const rlsAlters = alters.filter((it) => it.entityType === 'tables').filter((it) => it.isRlsEnabled);

	const jsonAlterRlsStatements = rlsAlters.map((it) =>
		prepareStatement('alter_rls', {
			schema: it.schema,
			name: it.name,
			isRlsEnabled: it.isRlsEnabled?.to || false,
		})
	);

	for (const it of policyDeletes) {
		if (rlsAlters.some((alter) => alter.schema === it.schema && alter.name === it.table)) continue; // skip for explicit

		const had = ddl1.policies.list({ schema: it.schema, table: it.table }).length;
		const has = ddl2.policies.list({ schema: it.schema, table: it.table }).length;

		const prevTable = ddl1.tables.one({ schema: it.schema, name: it.table });
		const table = ddl2.tables.one({ schema: it.schema, name: it.table });

		// I don't want dedup here, not a valuable optimisation
		if (
			table !== null // not external table
			&& had > 0
			&& has === 0
			&& prevTable
			&& prevTable.isRlsEnabled === false
			&& !jsonAlterRlsStatements.some((st) => st.schema === it.schema && st.name === it.table)
		) {
			jsonAlterRlsStatements.push(
				prepareStatement('alter_rls', {
					schema: it.schema,
					name: it.table,
					isRlsEnabled: false,
				}),
			);
		}
	}

	for (const it of policyCreates) {
		if (rlsAlters.some((alter) => alter.schema === it.schema && alter.name === it.table)) continue; // skip for explicit
		if (createdTables.some((t) => t.schema === it.schema && t.name === it.table)) continue; // skip for created tables
		if (jsonAlterRlsStatements.some((st) => st.schema === it.schema && st.name === it.table)) continue; // skip for existing rls toggles

		const had = ddl1.policies.list({ schema: it.schema, table: it.table }).length;
		const has = ddl2.policies.list({ schema: it.schema, table: it.table }).length;

		const table = ddl2.tables.one({ schema: it.schema, name: it.table });

		if (
			table !== null // not external table
			&& had === 0
			&& has > 0
			&& !table.isRlsEnabled
		) {
			jsonAlterRlsStatements.push(
				prepareStatement('alter_rls', {
					schema: it.schema,
					name: it.table,
					isRlsEnabled: true,
				}),
			);
		}
	}

	// if I drop policy/ies, I should check if table only had this policy/ies and turn off
	// for non explicit rls =

	const policiesAlters = alters.filter((it) => it.entityType === 'policies');
	// TODO:
	const _jsonPloiciesAlterStatements = policiesAlters.map((it) =>
		prepareStatement('alter_policy', { diff: it, policy: it.$right })
	);

	const jsonCreateEnums = createdEnums.map((it) => prepareStatement('create_enum', { enum: it }));
	const jsonDropEnums = deletedEnums.map((it) => prepareStatement('drop_enum', { enum: it }));
	const jsonMoveEnums = movedEnums.map((it) => prepareStatement('move_enum', it));
	const jsonRenameEnums = renamedEnums.map((it) =>
		prepareStatement('rename_enum', {
			schema: it.to.schema,
			from: it.from.name,
			to: it.to.name,
		})
	);
	const enumsAlters = alters.filter((it) => it.entityType === 'enums');

	const recreateEnums = [] as Extract<JsonStatement, { type: 'recreate_enum' }>[];
	const jsonAlterEnums = [] as Extract<JsonStatement, { type: 'alter_enum' }>[];

	for (const alter of enumsAlters) {
		const values = alter.values!;
		const res = diffStringArrays(values.from, values.to);
		const e = { ...alter, values: values.to };

		if (res.some((it) => it.type === 'removed')) {
			// recreate enum
			const columns = ddl1.columns.list({ typeSchema: alter.schema, type: alter.name }).map((it) => {
				const c2 = ddl2.columns.one({ schema: it.schema, table: it.table, name: it.name })!;

				const def = {
					right: c2.default,
					left: it.default,
				};
				return { ...it, default: def };
			});
			recreateEnums.push(prepareStatement('recreate_enum', { to: e.$right, columns, from: e.$left }));
		} else {
			jsonAlterEnums.push(prepareStatement('alter_enum', { diff: res, to: e.$left, from: e.$right }));
		}
	}

	const jsonAlterAddNotNull: JsonAlterColumnAddNotNull[] = [];
	const jsonAlterDropNotNull: JsonAlterColumnDropNotNull[] = [];
	const jsonAlterColumns: JsonAlterColumn[] = [];
	const filteredColumnAlters = columnAlters
		.filter((it) => !it.generated)
		.filter((it) => {
			// if column is of type enum we're about to recreate - we will reset default anyway
			if (
				it.default
				&& recreateEnums.some((x) =>
					x.columns.some((c) => it.schema === c.schema && it.table === c.table && it.name === c.name)
				)
			) {
				delete it.default;
			}

			if (it.type && typesCommutative(it.type.from, it.type.to)) {
				delete it.type;
			}

			if (it.notNull && it.notNull.to && it.$right.identity) {
				delete it.notNull;
			}

			if (it.notNull && (it.notNull.to && it.identity?.to)) {
				delete it.notNull;
			}

			return ddl2.columns.hasDiff(it);
		});

	// TODO: move to alter_column convertor
	// cc: @AleksandrSherman
	for (const it of filteredColumnAlters) {
		if (it.notNull) {
			if (it.notNull.from) {
				jsonAlterDropNotNull.push(
					prepareStatement('alter_drop_column_not_null', {
						table: it.table,
						schema: it.schema,
						column: it.name,
					}),
				);
			} else {
				jsonAlterAddNotNull.push(prepareStatement('alter_add_column_not_null', {
					table: it.table,
					schema: it.schema,
					column: it.name,
				}));
			}
		}

		const column = it.$right;
		jsonAlterColumns.push(prepareStatement('alter_column', {
			diff: it,
			isEnum: ddl2.enums.one({ schema: column.typeSchema ?? 'public', name: column.type }) !== null,
			wasEnum: !!(it.type || it.typeSchema || it.dimensions)
				&& ddl1.enums.one({ schema: it.$left.typeSchema ?? 'public', name: it.$left.type }) !== null,
			to: column,
			dependencies: dependencies.ofTexts(column.schema, column.table, it.default ? column.default : null),
		}));
	}

	const createSequences = createdSequences.map((it) => prepareStatement('create_sequence', { sequence: it }));
	const dropSequences = deletedSequences.map((it) => prepareStatement('drop_sequence', { sequence: it }));
	// A sequence that moves and gets a new name moves first, under its old name. `rename_sequence` then runs in
	// the new schema.
	const moveSequences = movedSequences.map((it) =>
		prepareStatement('move_sequence', { from: it.from, to: { ...it.to, name: it.from.name } })
	);
	const renameSequences = renamedSequences.map((it) =>
		prepareStatement('rename_sequence', { from: { ...it.from, schema: it.to.schema }, to: it.to })
	);
	const sequencesAlter = alters.filter((it) => it.entityType === 'sequences');
	const jsonAlterSequences = sequencesAlter.map((it) =>
		prepareStatement('alter_sequence', { diff: it, sequence: it.$right })
	);

	const jsonCreateRoles = createdRoles.map((it) => prepareStatement('create_role', { role: it }));
	const jsonDropRoles = deletedRoles.map((it) => prepareStatement('drop_role', { role: it }));
	const jsonAlterRoles = alters.filter((it) => it.entityType === 'roles').map((it) =>
		prepareStatement('alter_role', { diff: it, role: it.$right })
	);

	const createSchemas = createdSchemas.map((it) => prepareStatement('create_schema', it));
	const dropSchemas = deletedSchemas.map((it) => prepareStatement('drop_schema', it));
	const renameSchemas = renamedSchemas.map((it) => prepareStatement('rename_schema', it));

	const createTables = createdTables.map((it) => {
		const table = tableFromDDL(it, ddl2);
		return prepareStatement('create_table', {
			table,
			dependencies: dependencies.ofTexts(table.schema, table.name, ...table.columns.map((column) => column.default)),
		});
	});

	const jsonDropViews = deletedViews.map((it) => prepareStatement('drop_view', { view: it, cause: null }));

	// `readsRenamedTable` finds the views that must be dropped and created again around a table rename or move,
	// because Cockroach refuses to rename or move a table while a view reads it. Drizzle writes the table after
	// FROM or JOIN as "table" or "schema"."table". A name with a dot after it is the schema of another table.
	const readsRenamedTable = (view: View) =>
		orMovedTables.some(({ to }) => {
			const names = to.schema === 'public'
				? [`"${to.name}"`, `"public"."${to.name}"`]
				: [`"${to.schema}"."${to.name}"`];
			return names.some((name) => {
				const parts = view.definition?.split(name) ?? [];
				return parts.slice(0, -1).some((before, idx) =>
					/\b(from|join)\s+$/i.test(before) && !parts[idx + 1].startsWith('.')
				);
			});
		});

	const filteredViewAlters = alters.filter((it): it is DiffEntities['views'] => {
		if (it.entityType !== 'views') return false;

		// Push ignores a change of `definition`, except for a view that reads a renamed or moved table. Such a
		// view must be dropped and created again.
		if (mode === 'push' && it.definition && !readsRenamedTable(it.$right)) {
			delete it.definition;
		}

		if (mode === 'push' && it.withNoData) {
			delete it.withNoData;
		}

		return ddl2.views.hasDiff(it);
	});

	const viewsAlters = filteredViewAlters.map((it) => ({ diff: it, view: it.$right }));

	const createView = (view: View) => prepareStatement('create_view', { view, dependencies: dependencies.ofView(view) });
	const createViews: Extract<JsonStatement, { type: 'create_view' }>[] = [];
	for (const { view: it } of viewsAlters) {
		const viewRename = renamedOrMovedViews.find((r) => r.to.schema === it.schema && r.to.name === it.name);
		const viewSchema = viewRename ? viewRename.from.schema : it.schema;
		const schemaRename = renamedSchemas.find((r) => r.to.name === viewSchema);
		const schema = schemaRename ? schemaRename.from.name : viewSchema;
		const name = viewRename ? viewRename.from.name : it.name;
		const from = ddl1Copy.views.one({ schema, name });

		if (!from) {
			throw new Error(`
				Missing view in original ddl:
				${it.schema}:${it.name}
				${schema}:${name}
				`);
		}

		// The drop runs before the table statements, and the create runs after them with the other creates, in
		// the order of the view dependencies.
		jsonDropViews.push(prepareStatement('drop_view', { view: from, cause: it }));
		createViews.push(createView(it));
	}
	createViews.push(...createdViews.map(createView));

	// A view in `recreatedTargets` gets no rename and no move, because its drop names the old name in the old
	// schema and its create names the new name in the new schema.
	const recreatedTargets = new Set(viewsAlters.map(({ view }) => `${view.schema}:${view.name}`));
	const jsonRenameViews = renamedViews.filter(({ to }) => !recreatedTargets.has(`${to.schema}:${to.name}`)).map((
		rename,
	) => prepareStatement('rename_view', rename));
	const jsonMoveViews = movedViews.filter(({ to }) => !recreatedTargets.has(`${to.schema}:${to.name}`)).map((it) =>
		prepareStatement('move_view', { fromSchema: it.from.schema, toSchema: it.to.schema, view: it.to })
	);

	jsonStatements.push(...createSchemas);
	jsonStatements.push(...renameSchemas);
	jsonStatements.push(...jsonCreateEnums);
	jsonStatements.push(...jsonMoveEnums);
	jsonStatements.push(...jsonRenameEnums);
	jsonStatements.push(...jsonAlterEnums);

	jsonStatements.push(...createSequences);
	jsonStatements.push(...moveSequences);
	jsonStatements.push(...renameSequences);
	jsonStatements.push(...jsonAlterSequences);

	jsonStatements.push(...jsonCreateRoles);
	jsonStatements.push(...jsonAlterRoles);

	jsonStatements.push(...createTables);

	jsonStatements.push(...jsonDropViews);
	jsonStatements.push(...jsonRenameViews);
	jsonStatements.push(...jsonMoveViews);

	jsonStatements.push(...jsonRenameTables);
	jsonStatements.push(...jsonSetTableSchemas);
	// The statements below name a table by its new name in its new schema, so they run after `jsonRenameTables`
	// and `jsonSetTableSchemas`.
	jsonStatements.push(...jsonAlterRlsStatements);
	jsonStatements.push(...jsonDropFks);

	jsonStatements.push(...jsonDropPoliciesStatements); // before drop tables
	jsonStatements.push(...jsonDropTables);
	jsonStatements.push(...jsonRenameColumnsStatements);

	jsonStatements.push(...jsonDropCheckConstraints);
	// `waitsForFreedName` finds the check renames that must run after an index, primary key or foreign key
	// statement below, because that statement frees the new name. A check shares one set of names with the
	// indexes, the primary key and the foreign keys of its table.
	const waitsForFreedName = (it: typeof jsonRenameChecks[number]) =>
		[...jsonRenameIndexes, ...jsonRenamePrimaryKey, ...jsonRenameFks].some((st) =>
			st.schema === it.schema && st.table === it.table && st.from === it.to
		)
		|| jsonDropIndexes.some((st) =>
			st.index.schema === it.schema && st.index.table === it.table && st.index.name === it.to
		);
	jsonStatements.push(...jsonRenameChecks.filter((it) => !waitsForFreedName(it)));

	// TODO: ? will need to drop indexes before changing any columns in table
	// Then should go column alternations and then index creation
	jsonStatements.push(...jsonRenameIndexes);
	jsonStatements.push(...jsonDropIndexes);
	jsonStatements.push(...jsonRecreateIndexes);
	jsonStatements.push(...jsonDropPrimaryKeys);

	jsonStatements.push(...jsonRenamePrimaryKey);
	jsonStatements.push(...jsonRenameFks);
	jsonStatements.push(...jsonRenameChecks.filter(waitsForFreedName));
	jsonStatements.push(...jsonAddColumnsStatemets);
	jsonStatements.push(...jsonRecreateColumns);

	jsonStatements.push(...recreateEnums);

	jsonStatements.push(...jsonAlterAddNotNull);
	jsonStatements.push(...jsonAlterColumns);
	jsonStatements.push(...jsonAddPrimaryKeys);
	jsonStatements.push(...jsonAlteredPKs);
	jsonStatements.push(...jsonRecreatePk);
	jsonStatements.push(...jsonAlterDropNotNull);

	jsonStatements.push(...jsonCreateFKs);
	jsonStatements.push(...jsonRecreateFKs);
	jsonStatements.push(...jsonCreateIndexes);

	jsonStatements.push(...jsonDropColumnsStatemets);

	jsonStatements.push(...jsonCreatedCheckConstraints);

	jsonStatements.push(...jsonAlterCheckConstraints);

	// dependent views must be created after their dependencies, otherwise the migration breaks
	jsonStatements.push(...sortCreateViews(createViews, $metadata?.viewDependencies));

	jsonStatements.push(...jsonRenamePoliciesStatements);
	jsonStatements.push(...jsonCreatePoliciesStatements);
	jsonStatements.push(...jsonAlterOrRecreatePoliciesStatements);

	// `jsonDropRoles` runs after the policy statements, because Cockroach refuses to drop a role that a policy
	// still names.
	jsonStatements.push(...jsonDropRoles);

	jsonStatements.push(...jsonDropEnums);
	jsonStatements.push(...dropSequences);
	jsonStatements.push(...dropSchemas);

	const { groupedStatements, sqlStatements } = fromJson(jsonStatements);

	return {
		statements: jsonStatements,
		sqlStatements,
		groupedStatements: groupedStatements,
		deltas,
	};
};
