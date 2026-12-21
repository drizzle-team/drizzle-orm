import { ast } from 'open-grammar/postgres/query';
import type { RenameResolverOf } from '../../migrations/convert';
import { trimChar } from '../../utils';
import { mockResolver } from '../../utils/mocks';
import { diffStringArrays } from '../../utils/sequence-matcher';
import { type Delta, delta, diff, type FieldOf, type SameSql } from '../dialect';
import { dependencyReader } from '../grammar';
import { entityDiffer, type EntityKey, entityKey, preserveEntityNames, sortCreateViews } from '../utils';
import type { SchemaMetadata } from '../utils';
import { fromJson } from './convertor';
import type { Column, DiffEntities, ForeignKey, Index, PostgresDDL, PostgresEntities, View } from './ddl';
import { createDDL, tablesFromDDL } from './ddl';
import {
	columnsOfCheck,
	defaults,
	defaultsCommutative,
	isSerialType,
	namesOfText,
	parseIndexExpressionsForPush,
	typeTextOf,
} from './grammar';
import type { SqlParseWarning } from './parse-warnings';
import { type NameStep, orderByFreedNames, relationName, renamesAndMoves } from './rename-order';
import { isSameAst, type SqlParseError } from './sql-compare';
import type { JsonAlterCheck, JsonAlterPrimaryKey, JsonRecreateIndex, JsonStatement } from './statements';
import { prepareStatement } from './statements';
import { queryComparer } from './view-changes';

// Decides whether an index statement runs CONCURRENTLY. CONCURRENTLY can't run inside a transaction block, so
// generate marks a migration with such a statement to run without one. A recreated index is one decision for its
// drop and create.
export type ConcurrentlyResolver = (it: {
	kind: 'create_index' | 'drop_index' | 'recreate_index';
	index: Index;
}) => Promise<boolean>;

const columnKey = (it: { schema: string; table: string; name: string }) =>
	JSON.stringify([it.schema, it.table, it.name]);

// The columns that are in a primary key of `ddl`, by `columnKey`, so a check per column doesn't scan every primary key
const pkColumnsOf = (ddl: PostgresDDL) =>
	new Set(
		ddl.pks.list().flatMap((pk) => pk.columns.map((name) => columnKey({ schema: pk.schema, table: pk.table, name }))),
	);

// The definition that parses the expression in a field of an entity.
const expressionDefinitionOf = (field: FieldOf<PostgresEntities>) => {
	switch (field) {
		case 'default':
			return ast.columnDefinition.parts.default.parts.expression;
		case 'generated':
			return ast.columnDefinition.parts.generated.parts.expression;
		case 'columns':
			return ast.indexElement.parts.expression;
		case 'where':
			return ast.createIndex.parts.where;
		case 'value':
			return ast.checkConstraint.parts.expression;
		case 'using':
			return ast.createPolicy.parts.using;
		case 'withCheck':
			return ast.createPolicy.parts.withCheck;
		default:
			throw new Error(`The field "${field}" holds no expression`);
	}
};

export const ddlDiffDry = async (
	ddlFrom: PostgresDDL,
	ddlTo: PostgresDDL,
	mode: 'default' | 'push',
	$metadata?: SchemaMetadata,
) => ddlDiff(ddlFrom, ddlTo, () => mockResolver(new Set()), mode, $metadata);

export const ddlDiff = async (
	ddl1: PostgresDDL,
	ddl2: PostgresDDL,
	resolverOf: RenameResolverOf,
	mode: 'default' | 'push',
	$metadata?: SchemaMetadata,
	// Keeps the old name of a constraint whose generated name differs between the states, so no statement
	// changes it. With false, the constraint is dropped and created with its new name.
	keepGeneratedNames = true,
	// Generate and push ask. The other callers run every index statement in the usual way.
	concurrentlyResolver: ConcurrentlyResolver = async () => false,
): Promise<{
	statements: JsonStatement[];
	sqlStatements: string[];
	groupedStatements: { jsonStatement: JsonStatement; sqlStatements: string[] }[];
	deltas: Delta[];
	// The statements can't run inside a transaction
	noTransaction: boolean;
	warnings: SqlParseWarning[];
}> => {
	const ddl1Copy = createDDL();
	for (const entity of ddl1.entities.list()) {
		ddl1Copy.entities.push(entity);
	}

	const entities = entityDiffer(ddl1, ddl2, resolverOf);

	const { created: createdSchemas, deleted: deletedSchemas, renamed: renamedSchemas } = await entities.diff('schemas');

	const { created: createdEnums, deleted: deletedEnums, renamed: renamedOrMovedEnums } = await entities.diff('enums');
	const renamedEnums = renamedOrMovedEnums.filter((it) => it.from.name !== it.to.name);
	const movedEnums = renamedOrMovedEnums.filter((it) => it.from.schema !== it.to.schema);

	const { created: createdSeqs, deleted: deletedSeqs, renamed: renamedOrMovedSeqs } = await entities.diff('sequences');

	const { created: createdRoles, deleted: deletedRoles, renamed: renamedRoles } = await entities.diff('roles');

	const { created: createdTables, deleted: deletedTables, renamed: orMovedTables } = await entities.diff('tables');
	const movedTables = orMovedTables.filter((it) => it.from.schema !== it.to.schema);

	// after table renames
	const privilegesDiff = diff(ddl1, ddl2, 'privileges');
	const createdPrivileges = privilegesDiff.filter((it) => it.$diffType === 'create');
	const deletedPrivileges = privilegesDiff.filter((it) => it.$diffType === 'drop');

	const { created: columnsToCreate, deleted: columnsToDelete, renamed: columnRenames } = await entities.diff('columns');

	if (keepGeneratedNames) {
		preserveEntityNames(ddl1.uniques, ddl2.uniques, mode);
		preserveEntityNames(ddl1.fks, ddl2.fks, mode);
		preserveEntityNames(ddl1.pks, ddl2.pks, mode);
		preserveEntityNames(ddl1.indexes, ddl2.indexes, mode);
	}

	const { created: uniqueCreates, deleted: uniqueDeletes, renamed: uniqueRenames } = await entities.diff('uniques');

	const { created: checkCreates, deleted: checkDeletes, renamed: checkRenames } = await entities.diff('checks');

	const { created: indexesCreates, deleted: indexesDeletes, renamed: indexesRenames } = await entities.diff('indexes');
	// An index that keeps its name on another table must be dropped and created. `diff.alters` reports such an
	// index as an alter, because the identity of an index has no table.
	for (const it of diff.alters(ddl1, ddl2, 'indexes')) {
		if (it.$left.table === it.$right.table) continue;
		indexesDeletes.push(it.$left);
		indexesCreates.push(it.$right);
	}

	const { created: pksCreates, deleted: pksDeletes, renamed: pksRenames } = await entities.diff('pks');

	const { created: fksCreates, deleted: fksDeletes, renamed: fksRenames } = await entities.diff('fks');

	const { created: policyCreates, deleted: policyDeletes, renamed: policyRenames } = await entities.diff('policies');

	const { created: createdViews, deleted: deletedViews, renamed: renamedOrMovedViews } = await entities.diff('views');

	// Copies the role order of `ddl1` into a policy of `ddl2` that has the same roles in another order. The
	// order has no meaning in SQL, and a role rename can change it. Without the copy, the snapshot would store
	// a change of the whole `roles` list, and that change would overwrite a role rename of another branch.
	for (const { schema, table, name, roles } of ddl2.policies.list()) {
		const old = ddl1.policies.one({ schema, table, name });
		if (!old || old.roles.length !== roles.length) continue;
		const [before, after] = [[...old.roles].sort(), [...roles].sort()];
		if (before.every((role, idx) => role === after[idx])) {
			ddl2.policies.update({ set: { roles: [...old.roles] }, where: { schema, table, name } });
		}
	}

	const parseWarnings = new Map<string, SqlParseWarning>();
	const parseErrorCollector = (
		{ entityType, schema, table, name }: Pick<SqlParseWarning, 'entityType' | 'schema' | 'table' | 'name'>,
		field: string,
	) =>
	(error: SqlParseError) => {
		const key = JSON.stringify([entityType, schema, table, name, field, error.text]);
		parseWarnings.set(key, { entityType, schema, table, name, field, ...error });
	};

	// Postgres gives an expression back in another form than the schema file has it: `a > 0` comes back as
	// `(a > 0)`. So push compares the meaning, and generate compares strictly, because a person wrote both texts. The
	// table, the types of its columns and its renamed columns give the meaning of a column name.
	const compareViewQueries = queryComparer(ddl1, ddl2, mode === 'default');
	const isSameSql: SameSql<PostgresEntities> = (kind, field, from, to, right, owner) => {
		if (kind === 'query') {
			const { entityType, schema, name } = right;
			const result = compareViewQueries(
				from,
				to,
				parseErrorCollector({ entityType, schema, table: null, name }, field),
			);
			// Push keeps a view if its query cannot be compared, because the database gives each query in its own form.
			return mode === 'push' ? result !== false : result === true;
		}
		if (owner.isExpression === false) return false;
		const { schema, table } = right;
		return isSameAst(from, to, expressionDefinitionOf(field), {
			isStrict: mode === 'default',
			table,
			columnTypes: Object.fromEntries(
				ddl2.columns.list({ schema, table }).map((column) => [column.name, typeTextOf(column)]),
			),
			renamedColumns: Object.fromEntries(
				columnRenames.filter((rename) => rename.to.schema === schema && rename.to.table === table)
					.map((rename) => [rename.from.name, rename.to.name]),
			),
			...(right.entityType === 'columns' && { type: typeTextOf(right as Column) }),
			onParseError: parseErrorCollector({ entityType: right.entityType, schema, table, name: right.name }, field),
		});
	};
	const deltas: Delta[] = [...entities.renameDeltas, ...delta(ddl1, ddl2)];
	// Push compares copies, so the statements keep the index columns that the schema gives.
	const [left, right] = mode === 'push' ? [ddl1.clone(), ddl2.clone()] : [ddl1, ddl2];
	if (mode === 'push') {
		parseIndexExpressionsForPush(left);
		parseIndexExpressionsForPush(right);
		// Push ignores the operator class of an index column. The database state has no class for a column with the
		// default class, but the schema can name that class.
		for (const { schema, name, columns } of left.indexes.list()) {
			const to = right.indexes.one({ schema, name })?.columns;
			if (to?.length !== columns.length) continue;
			left.indexes.update({
				set: { columns: columns.map((column, idx) => ({ ...column, opclass: to[idx]!.opclass })) },
				where: { schema, name },
			});
		}
	}
	const all = diff.all(left, right, undefined, isSameSql);
	const alters = all.filter((it): it is Extract<typeof it, { $diffType: 'alter' }> => it.$diffType === 'alter');

	const jsonStatements: JsonStatement[] = [];
	// Tables, views, sequences, indexes, primary keys and unique constraints share one namespace in a schema. A
	// rename or a move meets the old names after the schema renames, and the names that earlier statements take:
	// sequences run first, then the created tables, then the views, then the tables.
	const schemaNames = new Map(renamedSchemas.map((it) => [it.from.name, it.to.name]));
	const nameOf = (it: { schema: string; name: string }) => relationName(it.schema, it.name);
	const namesOf = (ddl: PostgresDDL, schemaOf = (schema: string) => schema) =>
		[ddl.tables, ddl.views, ddl.sequences, ddl.indexes, ddl.pks, ddl.uniques].flatMap((entities) =>
			entities.list().map((it) => relationName(schemaOf(it.schema), it.name))
		);
	const namesAfter = new Set(namesOf(ddl2));
	const sequenceNames = new Set([
		...namesOf(ddl1Copy, (schema) => schemaNames.get(schema) ?? schema),
		...createdSeqs.map(nameOf),
	]);
	const viewNames = new Set([
		...sequenceNames,
		...renamedOrMovedSeqs.map((it) => nameOf(it.to)),
		...createdTables.map(nameOf),
	]);
	const tableNames = new Set([...viewNames, ...renamedOrMovedViews.map((it) => nameOf(it.to))]);
	const nameSteps = new Map<JsonStatement, NameStep<JsonStatement>>();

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

	const dependencies = dependencyReader(ddl2, namesOfText);
	const createIndex = (index: Index) =>
		prepareStatement('create_index', { index, dependencies: dependencies.ofIndex(index) });

	const jsonCreateIndexes = indexesCreates.map(createIndex);
	// An index of a column this migration drops gets no statement either: DROP COLUMN drops every index that uses the
	// column, as DROP TABLE drops the indexes of the table
	const isDroppedWithColumn = (index: Index, col: Column) =>
		col.schema === index.schema
		&& col.table === index.table
		&& index.columns.some((indexCol) => indexCol.value === col.name);
	const jsonDropIndexes = indexesDeletes
		.filter(tablesFilter('deleted'))
		.filter((index) => !columnsToDelete.some((col) => isDroppedWithColumn(index, col)))
		.map((index) => prepareStatement('drop_index', { index }));

	const jsonRenameIndexes = indexesRenames.map((r) => {
		return prepareStatement('rename_index', {
			schema: r.to.schema,
			table: r.to.table,
			from: r.from.name,
			to: r.to.name,
			columns: (r.to.columns ?? []).filter((c) => !c.isExpression).map((c) => c.value),
		});
	});

	const indexesAlters = alters.filter((it): it is DiffEntities['indexes'] => {
		if (it.entityType !== 'indexes' || it.$left.table !== it.$right.table) return false;

		return ddl2.indexes.hasDiff(it);
	});

	const jsonRecreateIndex: JsonRecreateIndex[] = [];
	for (const idx of indexesAlters) {
		if (idx.isUnique || idx.method || idx.with || idx.columns || idx.where) {
			const index = ddl2.indexes.one({ schema: idx.schema, table: idx.table, name: idx.name })!;

			// when a column used by the index is being dropped, emit a plain drop_index instead of recreate
			const shouldDrop = !columnsToDelete.some((col) =>
				col.schema === idx.schema
				&& col.table === idx.table
				&& idx.$left.columns.some((idxCol) => idxCol.value === col.name)
			);

			if (!shouldDrop) {
				jsonCreateIndexes.push(createIndex(index));
				continue;
			}

			jsonRecreateIndex.push(
				prepareStatement('recreate_index', { index, diff: idx, dependencies: dependencies.ofIndex(index) }),
			);
		}
	}

	const jsonDropTables = tablesFromDDL(deletedTables, ddl2).map((table) => {
		const oldSchema = renamedSchemas.find((x) => x.to.name === table.schema);
		const key = oldSchema ? `"${oldSchema.from.name}"."${table.name}"` : `"${table.schema}"."${table.name}"`;
		return prepareStatement('drop_table', { table, key });
	});

	const jsonRenameColumnsStatements = columnRenames.map((it) => prepareStatement('rename_column', it));
	const jsonDropColumnsStatemets = columnsToDelete.filter(tablesFilter('deleted')).map((it) =>
		prepareStatement('drop_column', { column: it })
	);
	const pkColumnsBeforeAdd = pkColumnsOf(ddl2);
	const jsonAddColumnsStatemets = columnsToCreate.filter(tablesFilter('created')).map((it) =>
		prepareStatement('add_column', {
			column: it,
			// if pk existed before and new column now has pk, this will trigger alter_pk, that will automatically add pk
			// this flag is needed for column recreation (generated)
			// see tests: "drizzle-kit/tests/postgres/pg-constraints.test.ts" => "remove/add pk" and below
			isPK: false, // ddl2.pks.one({ schema: it.schema, table: it.table, columns: [it.name] }) !== null,
			isCompositePK: pkColumnsBeforeAdd.has(columnKey(it)),
			dependencies: dependencies.ofTexts(it.schema, it.table, it.default, it.generated?.as),
		})
	);

	const columnAlters = alters.filter((it) => it.entityType === 'columns').filter((it) => {
		if (!it.type && it.default && defaultsCommutative(it.default, it.$right.type)) {
			delete it.default;
		}

		// commutative types
		if (it.type) {
			// A snapshot of an older format can store no schema for an enum, so the enum of the other state decides that both
			// names need quotes. The dimensions have a change of their own.
			const typeSchema = it.$left.typeSchema ?? it.$right.typeSchema;
			const [from, to] = [it.type.from, it.type.to].map((type) => typeTextOf({ type, typeSchema, dimensions: 0 }));
			const onParseError = parseErrorCollector(it.$right, 'type');
			if (isSameAst(from, to, ast.columnDefinition.parts.type, { onParseError })) delete it.type;
		}

		// geometry
		if (it.type && it.$right.type.startsWith('geometry(point') && it.$left.type.startsWith('geometry(point')) {
			// geometry(point,0)
			const leftSrid = it.$left.type.split(',')[1]?.replace(')', '');
			const rightSrid = it.$right.type.split(',')[1]?.replace(')', '');

			// undefined or 0 are defaults srids
			if (typeof leftSrid === 'undefined' && rightSrid === '0') delete it.type;
			if (typeof rightSrid === 'undefined' && leftSrid === '0') delete it.type;
		}

		// Ignores a change of only `typeSchema` when one state has no schema, because a snapshot of an older
		// format can store no schema for the enum of a column.
		if (!it.type && it.typeSchema && (it.typeSchema.from === null || it.typeSchema.to === null)) {
			delete it.typeSchema;
		}

		// Push ignores a change between two counts of array dimensions. Postgres uses the same type for every
		// count, and its catalog shows 0 for a column of a partition, of an inherited table and of a table from
		// CREATE TABLE AS.
		if (mode === 'push' && it.dimensions && it.dimensions.from > 0 && it.dimensions.to > 0) {
			delete it.dimensions;
		}

		return ddl2.columns.hasDiff(it);
	});

	const alteredUniques = alters.filter((it) => it.entityType === 'uniques').filter((it) => {
		if (it.nameExplicit) {
			delete it.nameExplicit;
		}

		return ddl2.uniques.hasDiff(it);
	});

	const jsonAlteredUniqueConstraints = alteredUniques.map((it) => prepareStatement('alter_unique', { diff: it }));

	const jsonAddedUniqueConstraints = uniqueCreates.filter(tablesFilter('created')).map((it) =>
		prepareStatement('add_unique', { unique: it })
	);

	const jsonDropUniqueConstraints = uniqueDeletes.filter(tablesFilter('deleted')).map((it) =>
		prepareStatement('drop_unique', { unique: it })
	);
	const jsonRenamedUniqueConstraints = uniqueRenames.map((it) =>
		prepareStatement('rename_constraint', {
			entityType: 'uniques',
			schema: it.to.schema,
			table: it.to.table,
			from: it.from.name,
			to: it.to.name,
			columns: it.to.columns ?? [],
		})
	);

	const jsonAddPrimaryKeys = pksCreates.filter(tablesFilter('created')).map((it) =>
		prepareStatement('add_pk', { pk: it })
	);

	const jsonDropPrimaryKeys = pksDeletes.filter(tablesFilter('deleted')).map((it) =>
		prepareStatement('drop_pk', { pk: it })
	);

	const jsonRenamePrimaryKey = pksRenames.map((it) => {
		return prepareStatement('rename_constraint', {
			entityType: 'pks',
			schema: it.to.schema,
			table: it.to.table,
			from: it.from.name,
			to: it.to.name,
			columns: it.to.columns ?? [],
		});
	});

	const [jsonRenameTables, jsonSetTableSchemas] = renamesAndMoves(
		orMovedTables,
		{ usualOrder: 'rename-first', namesBefore: tableNames, namesAfter },
		nameSteps,
		(_, from, to) => prepareStatement('rename_table', { schema: from.schema, from: from.name, to: to.name }),
		(it, from, to) => {
			const ofTable = { schema: it.to.schema, table: it.to.name };
			return prepareStatement('move_table', {
				name: from.name,
				from: from.schema,
				to: to.schema,
				indexNames: [...ddl1.indexes.list(ofTable), ...ddl1.pks.list(ofTable), ...ddl1.uniques.list(ofTable)]
					.map((relation) => relation.name).sort(),
			});
		},
	);

	const jsonCreatedCheckConstraints = checkCreates.filter(tablesFilter('created')).map((it) =>
		prepareStatement('add_check', { check: it, columns: columnsOfCheck(it.value, ddl2, it.schema, it.table) })
	);
	const jsonDropCheckConstraints = checkDeletes.filter(tablesFilter('deleted')).map((it) =>
		prepareStatement('drop_check', { check: it, columns: columnsOfCheck(it.value, ddl1, it.schema, it.table) })
	);
	const jsonRenamedCheckConstraints = checkRenames.map((it) =>
		prepareStatement('rename_constraint', {
			entityType: 'checks',
			schema: it.to.schema,
			table: it.to.table,
			from: it.from.name,
			to: it.to.name,
			columns: columnsOfCheck(it.to.value, ddl2, it.to.schema, it.to.table),
		})
	);

	// group by tables?
	const alteredPKs = alters.filter((it) => it.entityType === 'pks').filter((it) => {
		return !!it.columns; // ignore explicit name change
	});

	const alteredChecks = alters.filter((it) => it.entityType === 'checks');
	const jsonAlteredPKs: JsonAlterPrimaryKey[] = alteredPKs.map((it) => {
		const deleted = columnsToDelete.some((x) => it.columns?.from.includes(x.name));

		return prepareStatement('alter_pk', { diff: it, pk: it.$right, deleted });
	});

	const jsonRecreateFKs = alters.filter((it) => it.entityType === 'fks').filter((x) => {
		if (x.nameExplicit) delete x.nameExplicit;

		return ddl2.fks.hasDiff(x);
	}).map((it) => prepareStatement('recreate_fk', { fk: it.$right, diff: it }));

	const jsonCreateFKs = fksCreates.map((it) => prepareStatement('create_fk', { fk: it }));

	const jsonDropFKs = fksDeletes.filter((fk) => {
		const fromDeletedTable = deletedTables.some((x) => x.schema === fk.schema && x.name === fk.table);
		const toDeletedTable = fk.table !== fk.tableTo
			&& deletedTables.some((x) => x.schema === fk.schemaTo && x.name === fk.tableTo);
		if (fromDeletedTable && !toDeletedTable) return false;
		return true;
	}).map((it) => prepareStatement('drop_fk', { fk: it }));

	const jsonAlterCheckConstraints: JsonAlterCheck[] = [];
	alteredChecks.filter((it) => it.value).forEach((it) => {
		const prevColumns = columnsOfCheck(it.$left.value, ddl1, it.schema, it.table);
		const newColumns = columnsOfCheck(it.$right.value, ddl2, it.schema, it.table);

		// if column was dropped and this column was in check value
		// we need only create new check instead
		// after dropping a column postgres will drop all constraints that depended on that column
		const shouldDrop = !columnsToDelete.some((col) =>
			col.schema === it.schema
			&& col.table === it.table
			&& prevColumns.some((checkCol) => checkCol === col.name)
		);

		if (!shouldDrop) {
			jsonCreatedCheckConstraints.push(prepareStatement('add_check', { check: it.$right, columns: newColumns }));
			return;
		}

		jsonAlterCheckConstraints.push(prepareStatement('alter_check', {
			diff: it,
			newColumns: newColumns,
			oldColumns: prevColumns,
		}));
	});

	const jsonCreatePoliciesStatements = policyCreates.map((it) =>
		prepareStatement('create_policy', { policy: it, dependencies: dependencies.ofPolicy(it) })
	);
	const jsonDropPoliciesStatements = policyDeletes.map((it) => prepareStatement('drop_policy', { policy: it }));
	const jsonRenamePoliciesStatements = policyRenames.map((it) => prepareStatement('rename_policy', it));

	const alteredPolicies = alters.filter((it) => it.entityType === 'policies').filter((it) => {
		return ddl1.policies.hasDiff(it);
	});

	// if I drop policy/ies, I should check if table only had this policy/ies and turn off
	// for non explicit rls =

	const jsonAlterOrRecreatePoliciesStatements = alteredPolicies.map(
		(it) => {
			const to = ddl2.policies.one({
				schema: it.schema,
				table: it.table,
				name: it.name,
			})!;
			if (it.for || it.as) {
				return prepareStatement('recreate_policy', {
					diff: it,
					policy: to,
					dependencies: dependencies.ofPolicy(to),
				});
			} else {
				return prepareStatement('alter_policy', {
					diff: it,
					policy: to,
					dependencies: dependencies.ofPolicy(to),
				});
			}
		},
	);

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
			&& (had > 0 && has === 0 && prevTable && prevTable.isRlsEnabled === false)
			&& !jsonAlterRlsStatements.some((st) => st.schema === it.schema && st.name === it.table)
		) {
			jsonAlterRlsStatements.push(prepareStatement('alter_rls', {
				schema: it.schema,
				name: it.table,
				isRlsEnabled: false,
			}));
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
			&& (had === 0 && has > 0 && !table.isRlsEnabled)
		) {
			jsonAlterRlsStatements.push(prepareStatement('alter_rls', {
				schema: it.schema,
				name: it.table,
				isRlsEnabled: true,
			}));
		}
	}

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
			// Finds the columns of this enum. A snapshot of an older format can store no `typeSchema` for a
			// column, and then the same column in `ddl2` gives the schema if it has the same type name.
			const columns = ddl1.columns.list({ type: alter.name })
				.map((it) => {
					const c2 = ddl2.columns.one({ schema: it.schema, table: it.table, name: it.name });
					if (c2 === null) return null;
					const typeSchema = it.typeSchema ?? (c2.type === it.type ? c2.typeSchema : null);
					if (typeSchema !== alter.schema) return null;

					const def = {
						right: c2.default,
						left: it.default,
					};
					return { ...it, typeSchema, default: def };
				})
				.filter((x) => x !== null);
			recreateEnums.push(prepareStatement('recreate_enum', { to: e, columns, from: alter.$left }));
		} else {
			jsonAlterEnums.push(prepareStatement('alter_enum', { diff: res, to: e, from: alter.$left }));
		}
	}

	const pkColumnsBeforeAlter = pkColumnsOf(ddl2);
	const jsonAlterColumns = columnAlters.filter((it) => !(it.generated && it.generated.to !== null))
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

			if (it.notNull && it.notNull.to && it.$right.identity) {
				delete it.notNull;
			}

			if (it.notNull && pkColumnsBeforeAlter.has(columnKey(it))) {
				delete it.notNull;
			}

			return ddl2.columns.hasDiff(it);
		})
		.map((it) => {
			const column = it.$right;
			const wasSerial = isSerialType(it.$left.type);
			const toSerial: boolean = !isSerialType(it.$left.type) && isSerialType(it.$right.type);
			const isEnum = ddl2.enums.one({ schema: column.typeSchema ?? 'public', name: column.type }) !== null;
			const wasEnum = !!(it.type || it.typeSchema || it.dimensions)
				&& ddl1.enums.one({ schema: it.$left.typeSchema ?? 'public', name: it.$left.type }) !== null;

			return prepareStatement('alter_column', {
				diff: it,
				to: column,
				isEnum,
				wasEnum,
				wasSerial,
				toSerial,
				dependencies: dependencies.ofTexts(column.schema, column.table, it.default ? column.default : null),
			});
		});

	const createSequences = createdSeqs.map((it) => prepareStatement('create_sequence', { sequence: it }));
	const dropSequences = deletedSeqs.map((it) => prepareStatement('drop_sequence', { sequence: it }));
	const [renameSequences, moveSequences] = renamesAndMoves(
		renamedOrMovedSeqs,
		{ usualOrder: 'move-first', namesBefore: sequenceNames, namesAfter },
		nameSteps,
		(it, from, to) => prepareStatement('rename_sequence', { from: { ...it.from, ...from }, to: { ...it.to, ...to } }),
		(it, from, to) => prepareStatement('move_sequence', { from: { ...it.from, ...from }, to: { ...it.to, ...to } }),
	);
	const sequencesAlter = alters.filter((it) => it.entityType === 'sequences');
	const jsonAlterSequences = sequencesAlter.map((it) =>
		prepareStatement('alter_sequence', { diff: it, sequence: it.$right })
	);

	const jsonCreateRoles = createdRoles.map((it) => prepareStatement('create_role', { role: it }));
	const jsonDropRoles = deletedRoles.map((it) => prepareStatement('drop_role', { role: it }));
	const jsonRenameRoles = renamedRoles.map((it) => prepareStatement('rename_role', it));
	const jsonAlterRoles = alters.filter((it) => it.entityType === 'roles').map((it) =>
		prepareStatement('alter_role', { diff: it, role: it.$right })
	);

	const jsonGrantPrivileges = createdPrivileges.map((it) => prepareStatement('grant_privilege', { privilege: it }));
	const jsonRevokePrivileges = deletedPrivileges.map((it) => prepareStatement('revoke_privilege', { privilege: it }));
	const jsonAlterPrivileges = alters.filter((it) => it.entityType === 'privileges').map((it) =>
		prepareStatement('regrant_privilege', { privilege: it.$right, diff: it })
	);

	const createSchemas = createdSchemas.map((it) => prepareStatement('create_schema', it));
	const dropSchemas = deletedSchemas.map((it) => prepareStatement('drop_schema', it));
	const renameSchemas = renamedSchemas.map((it) => prepareStatement('rename_schema', it));

	const createTables = tablesFromDDL(createdTables, ddl2).map((table) =>
		prepareStatement('create_table', {
			table,
			dependencies: dependencies.ofTexts(table.schema, table.name, ...table.columns.map((it) => it.default)),
		})
	);

	const createView = (view: View) => prepareStatement('create_view', { view, dependencies: dependencies.ofView(view) });
	const createViews = createdViews.map(createView);

	const viewKey = (it: { schema: string; name: string }) => entityKey(it.schema, it.name);
	// The views that each view of a state reads, from the text of its definition.
	const viewsReadIn = (ddl: PostgresDDL) => {
		const reader = dependencyReader(ddl, namesOfText);
		return new Map(ddl.views.list().map((it) => [viewKey(it), reader.ofView(it).views.map(viewKey)]));
	};
	const viewBeforeRenames = (it: { schema: string; name: string }) => {
		const viewRename = renamedOrMovedViews.find((r) => r.to.schema === it.schema && r.to.name === it.name);
		const viewSchema = viewRename ? viewRename.from.schema : it.schema;
		const schemaRename = renamedSchemas.find((r) => r.to.name === viewSchema);
		const schema = schemaRename ? schemaRename.from.name : viewSchema;
		const name = viewRename ? viewRename.from.name : it.name;
		const view = ddl1Copy.views.one({ schema, name });

		if (!view) {
			throw new Error(`
				Missing view in original ddl:
				${it.schema}:${it.name}
				${schema}:${name}
				`);
		}
		return view;
	};
	// The definitions of the previous state use the names from before the renames, so the names are read from the copy
	// of this state. The keys have the new names, because the views are dropped after their renames.
	const keysAfterRenames = new Map(ddl1.views.list().map((it) => [viewKey(viewBeforeRenames(it)), viewKey(it)]));
	const keyAfterRenames = (key: EntityKey) => keysAfterRenames.get(key) ?? key;
	const viewsReadBefore = new Map(
		[...viewsReadIn(ddl1Copy)].map(([key, reads]) => [keyAfterRenames(key), reads.map(keyAfterRenames)]),
	);

	// The move uses the old `materialized`, because the view still has its old kind at the move. A view that
	// changes its kind is dropped and created later.
	const [jsonRenameViews, jsonMoveViews] = renamesAndMoves(
		renamedOrMovedViews,
		{ usualOrder: 'rename-first', namesBefore: viewNames, namesAfter },
		nameSteps,
		(it, from, to) => prepareStatement('rename_view', { from: { ...it.from, ...from }, to: { ...it.to, ...to } }),
		(it, from, to) =>
			prepareStatement('move_view', {
				fromSchema: from.schema,
				toSchema: to.schema,
				view: { ...it.to, name: from.name, materialized: it.from.materialized },
			}),
	);

	const filteredViewAlters = alters.filter((it): it is DiffEntities['views'] => {
		if (it.entityType !== 'views') return false;

		// default access method
		// from db -> heap,
		// drizzle schema -> null
		//
		// should work for push and generate since that is commutative
		// + when we introspect we recieve heap,
		if (it.using && !it.using.to && it.using.from === defaults.accessMethod) {
			delete it.using;
		}

		if (mode === 'push' && it.tablespace && it.tablespace.from === null && it.tablespace.to === defaults.tablespace) {
			delete it.tablespace;
		}

		return ddl2.views.hasDiff(it);
	});

	const viewsAlters = filteredViewAlters.map((it) => ({ diff: it, view: it.$right }));

	// Procedures have no rename resolver: a renamed procedure is dropped and created. A body-only change is a
	// CREATE OR REPLACE. Postgres refuses CREATE OR REPLACE for a changed parameter list (and an IN type change
	// would create an overload instead), so any other change drops the old signature and creates it again.
	const proceduresDiff = diff(ddl1, ddl2, 'procedures');
	const jsonCreateProcedures = proceduresDiff
		.filter((it) => it.$diffType === 'create')
		.map((it) => prepareStatement('create_procedure', { procedure: it }));
	const jsonDropProcedures = proceduresDiff
		.filter((it) => it.$diffType === 'drop')
		.map((it) => prepareStatement('drop_procedure', { procedure: it }));
	for (const it of alters.filter((it): it is DiffEntities['procedures'] => it.entityType === 'procedures')) {
		if (it.params || it.language) jsonDropProcedures.push(prepareStatement('drop_procedure', { procedure: it.$left }));
		jsonCreateProcedures.push(prepareStatement('create_procedure', { procedure: it.$right }));
	}

	const dropDeletedViews = deletedViews.map((it) => prepareStatement('drop_view', { view: it, cause: null }));
	const dropRecreatedViews: typeof dropDeletedViews = [];
	const recreatedViews = new Set<EntityKey>();
	// recreate views
	viewsAlters.filter((it) => it.diff.definition || it.diff.materialized).forEach((entry) => {
		const it = entry.view;
		dropRecreatedViews.push(prepareStatement('drop_view', { view: entry.diff.$left, cause: viewBeforeRenames(it) }));
		createViews.push(createView(it));
		recreatedViews.add(viewKey(it));
	});

	// Postgres refuses to drop a view that another view reads. So a view that reads a recreated view, directly or
	// through other views, is dropped before it and created again after it. The loop also visits the views that it adds.
	for (const key of recreatedViews) {
		for (const view of ddl2.views.list()) {
			const reader = viewKey(view);
			if (recreatedViews.has(reader) || !viewsReadBefore.get(reader)?.includes(key)) continue;
			dropRecreatedViews.push(prepareStatement('drop_view', { view, cause: view }));
			createViews.push(createView(view));
			recreatedViews.add(reader);
		}
	}
	// CREATE VIEW already has the new options of a recreated view.
	const jsonAlterViews = viewsAlters.filter((it) => !recreatedViews.has(viewKey(it.view))).map((it) =>
		prepareStatement('alter_view', it)
	);

	// A deleted view that a recreated view reads can be dropped only after the recreated view.
	const readByRecreatedViews = new Set(recreatedViews);
	for (const key of readByRecreatedViews) {
		for (const read of viewsReadBefore.get(key) ?? []) readByRecreatedViews.add(read);
	}
	const isReadByRecreatedView = (it: { view: View }) => readByRecreatedViews.has(viewKey(it.view));
	// A view is dropped before the views that it reads, which is the reverse of the order of creation. The first reverse
	// keeps the order of the views that do not read each other.
	const inDropOrder = (drops: typeof dropDeletedViews) =>
		sortCreateViews([...drops].reverse(), viewsReadBefore).reverse();
	const jsonDropViews = inDropOrder(dropDeletedViews.filter((it) => !isReadByRecreatedView(it)));
	const jsonDropRecreatedViews = inDropOrder([
		...dropRecreatedViews,
		...dropDeletedViews.filter(isReadByRecreatedView),
	]);

	const columnsToRecreate = columnAlters.filter((it) => it.generated && it.generated.to !== null);

	const isSameFk = (a: ForeignKey, b: ForeignKey) => a.schema === b.schema && a.table === b.table && a.name === b.name;
	// Collects the foreign keys that must be dropped and created again with the recreated columns. A key can
	// use two recreated columns, so the list holds each key one time.
	const fksOfRecreatedColumns: ForeignKey[] = [];

	const jsonRecreateColumns = columnsToRecreate.map((it) => {
		const indexes = ddl2.indexes.list({ table: it.table, schema: it.schema }).filter((index) =>
			index.columns.some((column) => trimChar(column.value, '`') === it.name)
		);
		// `isListed` skips an index or a unique constraint that already has a create statement: a new one, or
		// one that uses two recreated columns and was found for the other column.
		for (const index of indexes) {
			const isListed = jsonCreateIndexes.some((it) => it.index.schema === index.schema && it.index.name === index.name);
			if (!isListed) jsonCreateIndexes.push(createIndex(index));
		}

		const uniques = ddl2.uniques.list({ table: it.table, schema: it.schema, columns: { CONTAINS: it.name } });
		for (const unique of uniques) {
			const isListed = jsonAddedUniqueConstraints.some(({ unique: other }) =>
				other.schema === unique.schema && other.table === unique.table && other.name === unique.name
			);
			if (!isListed) jsonAddedUniqueConstraints.push({ type: 'add_unique', unique });
		}

		// Not sure if anyone tries to add fk on generated column or from it, but still...
		const fksFrom = ddl2.fks.list({ table: it.table, schema: it.schema, columns: { CONTAINS: it.name } });
		const fksTo = ddl2.fks.list({ tableTo: it.table, schemaTo: it.schema, columnsTo: { CONTAINS: it.name } });
		for (const fk of [...fksFrom, ...fksTo]) {
			if (!fksOfRecreatedColumns.some((other) => isSameFk(other, fk))) fksOfRecreatedColumns.push(fk);
		}

		return prepareStatement('recreate_column', {
			diff: it,
			isPK: ddl2.pks.one({ schema: it.schema, table: it.table, columns: [it.name] }) !== null,
			dependencies: dependencies.ofTexts(it.schema, it.table, it.$right.default, it.$right.generated?.as),
		});
	});

	for (const fk of fksOfRecreatedColumns) {
		// Skips a new foreign key, because it is not in the database yet and has its own create statement.
		if (fksCreates.some((created) => isSameFk(created, fk))) continue;
		// A renamed key is dropped with its old name (`rename.from`), because the drops of foreign keys run
		// before their renames. The create uses the new name.
		const rename = fksRenames.find((it) => isSameFk(it.to, fk));
		jsonDropFKs.push({ type: 'drop_fk', fk: rename?.from ?? fk });
		jsonCreateFKs.push({ type: 'create_fk', fk });
	}

	// Skips the rename of a key in `fksOfRecreatedColumns`, because the key is created again with its new name.
	const jsonRenameReferences = fksRenames.filter((it) => !fksOfRecreatedColumns.some((fk) => isSameFk(fk, it.to)))
		.map((it) =>
			prepareStatement('rename_constraint', {
				entityType: 'fks',
				schema: it.to.schema,
				table: it.to.table,
				from: it.from.name,
				to: it.to.name,
				columns: it.to.columns ?? [],
			})
		);

	const freesName = (schema: string, name: string) => ({ frees: [relationName(schema, name)], takes: [] });
	for (const it of jsonDropTables) nameSteps.set(it, freesName(it.table.schema, it.table.name));
	for (const it of dropDeletedViews) nameSteps.set(it, freesName(it.view.schema, it.view.name));
	for (const it of dropSequences) nameSteps.set(it, freesName(it.sequence.schema, it.sequence.name));
	for (const it of jsonDropIndexes) nameSteps.set(it, freesName(it.index.schema, it.index.name));
	for (const it of jsonDropColumnsStatemets) {
		const indexes = indexesDeletes.filter((index) => isDroppedWithColumn(index, it.column));
		nameSteps.set(it, { frees: indexes.map((index) => relationName(index.schema, index.name)), takes: [] });
	}
	for (const it of jsonDropUniqueConstraints) nameSteps.set(it, freesName(it.unique.schema, it.unique.name));
	for (const it of jsonDropPrimaryKeys) nameSteps.set(it, freesName(it.pk.schema, it.pk.name));
	for (const it of [...jsonRenameIndexes, ...jsonRenamePrimaryKey, ...jsonRenamedUniqueConstraints]) {
		nameSteps.set(it, { frees: [relationName(it.schema, it.from)], takes: [relationName(it.schema, it.to)] });
	}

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

	jsonStatements.push(...jsonRenameRoles);
	jsonStatements.push(...jsonCreateRoles);
	jsonStatements.push(...jsonAlterRoles);

	jsonStatements.push(...jsonRevokePrivileges);
	jsonStatements.push(...jsonGrantPrivileges);
	jsonStatements.push(...jsonAlterPrivileges);

	jsonStatements.push(...createTables);

	jsonStatements.push(...jsonDropProcedures);
	jsonStatements.push(...jsonDropViews);
	jsonStatements.push(...jsonRenameViews);
	jsonStatements.push(...jsonMoveViews);
	// A drop in `jsonDropRecreatedViews` uses the new schema and name of the view, so it must run after the
	// renames and moves of views.
	jsonStatements.push(...jsonDropRecreatedViews);
	jsonStatements.push(...jsonAlterViews);

	jsonStatements.push(...jsonRenameTables);
	// `jsonDropTables` runs before `jsonSetTableSchemas`, because a move takes the indexes and constraints of
	// its table into the new schema, where a dropped table can still hold one of their names. `isMoved` puts
	// the policy and foreign key drops of a moved table after the moves, because they name the new schema.
	const isMoved = (it: { schema: string; table: string }) =>
		movedTables.some((moved) => moved.to.schema === it.schema && moved.to.name === it.table);
	jsonStatements.push(...jsonDropPoliciesStatements.filter((it) => !isMoved(it.policy))); // before drop tables
	jsonStatements.push(...jsonDropFKs.filter((it) => !isMoved(it.fk)));

	jsonStatements.push(...jsonDropTables);
	jsonStatements.push(...jsonSetTableSchemas);
	jsonStatements.push(...jsonDropPoliciesStatements.filter((it) => isMoved(it.policy)));
	jsonStatements.push(...jsonDropFKs.filter((it) => isMoved(it.fk)));
	jsonStatements.push(...jsonAlterRlsStatements);
	jsonStatements.push(...jsonRenameColumnsStatements);

	jsonStatements.push(...jsonDropUniqueConstraints);
	jsonStatements.push(...jsonDropCheckConstraints);
	jsonStatements.push(...jsonRenamedCheckConstraints);

	// TODO: ? will need to drop indexes before changing any columns in table
	// Then should go column alternations and then index creation
	jsonStatements.push(...jsonRenameIndexes);
	jsonStatements.push(...jsonDropIndexes);
	jsonStatements.push(...jsonDropPrimaryKeys);

	jsonStatements.push(...jsonRenameReferences);
	jsonStatements.push(...jsonAddColumnsStatemets);
	jsonStatements.push(...jsonAddPrimaryKeys);
	jsonStatements.push(...jsonRenamePrimaryKey);
	jsonStatements.push(...recreateEnums);
	jsonStatements.push(...jsonRecreateColumns);

	jsonStatements.push(...jsonDropColumnsStatemets);
	jsonStatements.push(...jsonAlteredPKs);
	jsonStatements.push(...jsonAlterColumns);

	jsonStatements.push(...jsonRecreateIndex);

	jsonStatements.push(...jsonRenamedUniqueConstraints);
	jsonStatements.push(...jsonAddedUniqueConstraints);
	jsonStatements.push(...jsonAlteredUniqueConstraints);
	jsonStatements.push(...jsonCreateIndexes); // above fks for uniqueness constraint to come first

	jsonStatements.push(...jsonCreateFKs);
	// A key in `fksOfRecreatedColumns` is already dropped and created with its new definition.
	jsonStatements.push(...jsonRecreateFKs.filter((it) => !fksOfRecreatedColumns.some((fk) => isSameFk(fk, it.fk))));

	jsonStatements.push(...jsonCreatedCheckConstraints);

	jsonStatements.push(...jsonAlterCheckConstraints);

	// Topological sort
	// dependent views must be created after their dependencies, otherwise the migration breaks
	jsonStatements.push(...sortCreateViews(createViews, viewsReadIn(ddl2)));

	// After every table and view: a body is only parsed at CREATE, but reads them when the procedure runs.
	jsonStatements.push(...jsonCreateProcedures);

	jsonStatements.push(...jsonRenamePoliciesStatements);
	jsonStatements.push(...jsonCreatePoliciesStatements);
	jsonStatements.push(...jsonAlterOrRecreatePoliciesStatements);

	// `jsonDropRoles` runs after the policy statements, because Postgres refuses to drop a role that a policy
	// or a privilege still names.
	jsonStatements.push(...jsonDropRoles);

	jsonStatements.push(...jsonDropEnums);
	jsonStatements.push(...dropSequences);
	jsonStatements.push(...dropSchemas);

	const statements = orderByFreedNames(jsonStatements, nameSteps);

	// Asked in the order of the migration, once each statement is final
	let noTransaction = false;
	for (const statement of statements) {
		// An index of a table this migration creates: the table is new and empty, and nothing uses it yet, so a plain
		// CREATE INDEX blocks nothing and the migration keeps its transaction
		if (
			statement.type === 'create_index'
			&& createdTables.some((it) => it.schema === statement.index.schema && it.name === statement.index.table)
		) {
			continue;
		}

		if (statement.type === 'create_index' || statement.type === 'drop_index' || statement.type === 'recreate_index') {
			if (await concurrentlyResolver({ kind: statement.type, index: statement.index })) {
				statement.concurrently = true;
				noTransaction = true;
			}
		}
	}

	const { groupedStatements, sqlStatements } = fromJson(statements);

	return {
		statements,
		sqlStatements,
		groupedStatements: groupedStatements,
		deltas,
		noTransaction,
		warnings: [...parseWarnings.values()],
	};
};
