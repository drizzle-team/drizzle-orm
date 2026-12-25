import type { RenameResolverOf } from '../../migrations/convert';
import { trimChar } from '../../utils';
import { mockResolver } from '../../utils/mocks';
import { type Delta, delta, diff } from '../dialect';
import { entityDiffer, preserveEntityNames, sortCreateViews } from '../utils';
import type { SchemaMetadata } from '../utils';
import { fromJson } from './convertor';
import type {
	CheckConstraint,
	DefaultConstraint,
	DiffEntities,
	ForeignKey,
	Index,
	MssqlDDL,
	PrimaryKey,
	UniqueConstraint,
} from './ddl';
import { fullTableFromDDL } from './ddl';
import { mentionsName, typesCommutative, viewDependencyReader } from './grammar';
import type { JsonStatement } from './statements';
import { prepareStatement } from './statements';

export const ddlDiffDry = async (
	ddlFrom: MssqlDDL,
	ddlTo: MssqlDDL,
	mode: 'default' | 'push',
	$metadata?: SchemaMetadata,
) => ddlDiff(ddlFrom, ddlTo, () => mockResolver(new Set()), mode, $metadata);

export const ddlDiff = async (
	ddl1: MssqlDDL,
	ddl2: MssqlDDL,
	resolverOf: RenameResolverOf,
	mode: 'default' | 'push',
	$metadata?: SchemaMetadata,
): Promise<{
	statements: JsonStatement[];
	sqlStatements: string[];
	groupedStatements: { jsonStatement: JsonStatement; sqlStatements: string[] }[];
	deltas: Delta[];
}> => {
	const entities = entityDiffer(ddl1, ddl2, resolverOf);

	const { created: createdSchemas, deleted: deletedSchemas, renamed: renamedSchemas } = await entities.diff('schemas');

	const createSchemas = createdSchemas.map((it) => prepareStatement('create_schema', it));
	const dropSchemas = deletedSchemas.map((it) => prepareStatement('drop_schema', it));
	const renameSchemas = renamedSchemas.map((it) => prepareStatement('rename_schema', it));

	const { created: createdTables, deleted: deletedTables, renamed: orMovedTables } = await entities.diff('tables');
	const renamedTables = orMovedTables.filter((it) => it.from.name !== it.to.name);
	const movedTables = orMovedTables.filter((it) => it.from.schema !== it.to.schema);

	const { created: columnsToCreate, deleted: columnsToDelete, renamed: columnRenames } = await entities.diff('columns');

	preserveEntityNames(ddl1.uniques, ddl2.uniques, mode);
	preserveEntityNames(ddl1.fks, ddl2.fks, mode);
	preserveEntityNames(ddl1.pks, ddl2.pks, mode);
	preserveEntityNames(ddl1.defaults, ddl2.defaults, mode);

	const { created: uniqueCreates, deleted: uniqueDeletes, renamed: uniqueRenames } = await entities.diff('uniques');
	const { created: checkCreates, deleted: checkDeletes, renamed: checkRenames } = await entities.diff('checks');
	const { created: indexesCreates, deleted: indexesDeletes, renamed: indexesRenames } = await entities.diff('indexes');
	const { created: pksCreates, deleted: pksDeletes, renamed: pksRenames } = await entities.diff('pks');
	const { created: fksCreates, deleted: fksDeletes, renamed: fksRenames } = await entities.diff('fks');

	const { created: createdViews, deleted: deletedViews, renamed: renamedOrMovedViews } = await entities.diff('views');
	const renamedViews = renamedOrMovedViews.filter((it) => it.from.schema === it.to.schema);
	const movedViews = renamedOrMovedViews.filter((it) => it.from.schema !== it.to.schema);

	const diffDefaults = diff(ddl1, ddl2, 'defaults');
	const defaultsCreates: DefaultConstraint[] = diffDefaults.filter((it) => it.$diffType === 'create').map((it) => ({
		...it,
		$diffType: undefined,
	}));
	const defaultsDeletes: DefaultConstraint[] = diffDefaults.filter((it) => it.$diffType === 'drop').map((it) => ({
		...it,
		$diffType: undefined,
	}));

	// TODO for now drizzle-orm does not provides passing names for defaults
	// for (const entry of groupedDefaultsDiff) {
	// 	const { renamedOrMoved, created, deleted } = await defaultsResolver({
	// 		created: entry.inserted,
	// 		deleted: entry.deleted,
	// 	});

	// 	defaultsCreates.push(...created);
	// 	defaultsDeletes.push(...deleted);
	// 	defaultsRenames.push(...renamedOrMoved);
	// }
	// for (const rename of defaultsRenames) {
	// 	ddl1.defaults.update({
	// 		set: {
	// 			name: rename.to.name,
	// 			schema: rename.to.schema,
	// 		},
	// 		where: {
	// 			name: rename.from.name,
	// 			schema: rename.from.schema,
	// 		},
	// 	});
	// }

	const alters = diff.alters(ddl1, ddl2);
	const deltas: Delta[] = [...entities.renameDeltas, ...delta(ddl1, ddl2)];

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

	const columnsFilter = (_type: 'added') => {
		return (it: { schema: string; table: string; column: string }) => {
			return !columnsToCreate.some((t) => t.schema === it.schema && t.table === it.table && t.name === it.column);
		};
	};

	const createTables = createdTables.map((it) =>
		prepareStatement('create_table', { table: fullTableFromDDL(it, ddl2) })
	);

	const jsonDropTables = deletedTables.map((it) =>
		prepareStatement('drop_table', { table: fullTableFromDDL(it, ddl2) })
	);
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
	const jsonAddColumnsStatemets = columnsToCreate.filter(tablesFilter('created')).map((it) => {
		const isPK = ddl2.pks.one({ schema: it.schema, table: it.table, columns: { CONTAINS: it.name } }) !== null;
		return prepareStatement('add_column', {
			column: it,
			defaults: ddl2.defaults.list(),
			isPK,
		});
	});
	const columnAlters = alters.filter((it) => it.entityType === 'columns').filter((it) => Object.keys(it).length > 5); // $difftype, entitytype, schema, table, name

	const columnsToRecreate = columnAlters.filter((it) => it.generated).filter((it) => {
		return !(mode === 'push' && it.generated && it.generated.from && it.generated.to
			&& it.generated.from.as !== it.generated.to.as && it.generated.from.type === it.generated.to.type);
	});

	const jsonRecreateColumns = columnsToRecreate.map((it) =>
		prepareStatement('recreate_column', {
			diff: it,
		})
	);

	// identity alters are not allowed, only recreate
	const jsonAlterColumns = columnAlters.filter((it) => !(it.generated) && !(it.identity)).filter((it) => {
		if (it.notNull && (it.$right.generated || it.$right.identity)) {
			delete it.notNull;
		}

		if (it.type && typesCommutative(it.type.from, it.type.to, mode)) {
			delete it.type;
		}

		// const pkIn2 = ddl2.pks.one({ schema: it.schema, table: it.table, columns: { CONTAINS: it.name } });
		// When adding primary key to column it is needed to add not null first
		// if (it.notNull && pkIn2) {
		// 	delete it.notNull;
		// }

		// const pkIn1 = ddl1.pks.one({ schema: it.schema, table: it.table, columns: { CONTAINS: it.name } });
		// if (it.notNull && it.notNull.from && pkIn1 && !pkIn2) {
		// 	delete it.notNull;
		// }

		if ((it.$right.generated || it.$left.generated) && it.$right.type !== it.$left.type) {
			delete it.type;
		}

		return ddl2.columns.hasDiff(it);
	}).map(
		(it) => {
			return prepareStatement('alter_column', {
				diff: it,
			});
		},
	);

	// `ddl1` already holds the renames of this diff, so both states list the constraints under the new key.
	const constraintNamesOf = (schema: string, table: string) => {
		const where = { schema, table };
		const names = [ddl1, ddl2].flatMap((ddl) =>
			[
				...ddl.pks.list(where),
				...ddl.fks.list(where),
				...ddl.uniques.list(where),
				...ddl.checks.list(where),
				...ddl.defaults.list(where),
			].map((it) => it.name)
		);
		return [...new Set(names)];
	};
	const jsonSetTableSchemas = movedTables.map((it) =>
		prepareStatement('move_table', {
			name: it.to.name, // raname of table comes first
			from: it.from.schema,
			to: it.to.schema,
			constraintNames: constraintNamesOf(it.to.schema, it.to.name),
		})
	);

	const filteredChecksAlters = alters.filter((it) => it.entityType === 'checks').filter(
		(it): it is DiffEntities['checks'] => {
			if (it.entityType !== 'checks') return false;

			if (it.value && mode === 'push') {
				delete it.value;
			}

			return ddl2.checks.hasDiff(it);
		},
	);

	// SQL Server refuses `sp_rename` of a column while a check names it, and `recreate_identity_column` runs after the
	// rename. So a deleted or changed check that names a renamed column gets its own `drop_check`.
	const checksDroppedBeforeRename = [...checkDeletes, ...filteredChecksAlters.map((it) => it.$left)].filter((check) =>
		columnRenames.some((it) =>
			it.to.schema === check.schema && it.to.table === check.table && mentionsName(check.value, it.from.name)
		)
	);
	const isDroppedBeforeRename = (check: CheckConstraint) =>
		checksDroppedBeforeRename.some((it) =>
			it.schema === check.schema && it.table === check.table && it.name === check.name
		);

	const jsonRecreateIdentityColumns = columnAlters.filter((it) => it.identity).map((column) => {
		const checksToCreate = ddl2.checks.list({
			schema: column.schema,
			table: column.table,
		});
		const uniquesToCreate = ddl2.uniques.list({
			schema: column.schema,
			table: column.table,
			columns: {
				CONTAINS: column.name,
			},
		});
		const pksToCreate = ddl2.pks.list({
			schema: column.schema,
			table: column.table,
			columns: {
				CONTAINS: column.name,
			},
		});
		const defToCreate = ddl2.defaults.list({
			schema: column.schema,
			table: column.table,
			column: column.name,
		});
		const fk1ToCreate = ddl2.fks.list({
			schema: column.schema,
			table: column.table,
			columns: { CONTAINS: column.name },
		});
		const fk2ToCreate = ddl2.fks.list({
			schemaTo: column.schema,
			tableTo: column.table,
			columnsTo: { CONTAINS: column.name },
		});
		const indexesToCreate = ddl2.indexes.list({
			schema: column.schema,
			table: column.table,
		}).filter((index) => index.columns.some((x) => trimChar(trimChar(x.value, '['), ']') === column.name));

		const checksToDelete = ddl1.checks.list({
			schema: column.schema,
			table: column.table,
		}).filter((it) => !isDroppedBeforeRename(it));
		const uniquesToDelete = ddl1.uniques.list({
			schema: column.schema,
			table: column.table,
			columns: {
				CONTAINS: column.name,
			},
		});
		const pksToDelete = ddl1.pks.list({
			schema: column.schema,
			table: column.table,
			columns: {
				CONTAINS: column.name,
			},
		});
		const defToDelete = ddl1.defaults.list({
			schema: column.schema,
			table: column.table,
			column: column.name,
		});
		const fk1ToDelete = ddl1.fks.list({
			schema: column.schema,
			table: column.table,
			columns: { CONTAINS: column.name },
		});
		const fk2ToDelete = ddl1.fks.list({
			schemaTo: column.schema,
			tableTo: column.table,
			columnsTo: { CONTAINS: column.name },
		});
		const indexesToDelete = ddl1.indexes.list({
			schema: column.schema,
			table: column.table,
		}).filter((index) => index.columns.some((x) => trimChar(trimChar(x.value, '['), ']') === column.name));

		return prepareStatement('recreate_identity_column', {
			column: column,
			constraintsToCreate: [
				...checksToCreate,
				...uniquesToCreate,
				...pksToCreate,
				...defToCreate,
				...fk1ToCreate,
				...fk2ToCreate,
				...indexesToCreate,
			],
			constraintsToDelete: [
				...checksToDelete,
				...fk1ToDelete,
				...fk2ToDelete,
				...uniquesToDelete,
				...pksToDelete,
				...defToDelete,
				...indexesToDelete,
			],
			defaults: ddl2.defaults.list(),
		});
	});

	// filter identity
	const checkIdentityFilter = (type: 'created' | 'deleted') => {
		return (it: CheckConstraint | DiffEntities['checks']) => {
			return !jsonRecreateIdentityColumns.some((column) => {
				const constraints = type === 'created' ? column.constraintsToCreate : column.constraintsToDelete;

				return constraints.some((constraint) =>
					constraint.entityType === 'checks'
					&& constraint.name === it.name
					&& constraint.table === it.table
					&& constraint.schema === it.schema
				);
			});
		};
	};
	const jsonCreatedCheckConstraints = checkCreates.filter(tablesFilter('created')).filter(
		checkIdentityFilter('created'),
	).map((
		it,
	) => prepareStatement('add_check', { check: it }));
	const jsonDeletedCheckConstraints = checkDeletes.filter(tablesFilter('deleted')).filter(
		checkIdentityFilter('deleted'),
	).map((
		it,
	) => prepareStatement('drop_check', { check: it }));
	const jsonRenamedCheckConstraints = checkRenames.map((it) =>
		prepareStatement('rename_check', { from: it.from, to: it.to })
	);

	filteredChecksAlters.filter(checkIdentityFilter('deleted')).forEach((it) => {
		if (checkIdentityFilter('created')(it)) {
			jsonCreatedCheckConstraints.push(prepareStatement('add_check', { check: it.$right }));
		}
		jsonDeletedCheckConstraints.push(prepareStatement('drop_check', { check: it.$left }));
	});

	// filter identity
	const uniquesIdentityFilter = (type: 'created' | 'deleted') => {
		return (it: UniqueConstraint) => {
			return !jsonRecreateIdentityColumns.some((column) => {
				const constraints = type === 'created' ? column.constraintsToCreate : column.constraintsToDelete;

				return constraints.some((constraint) =>
					constraint.entityType === 'uniques'
					&& constraint.name === it.name
					&& constraint.table === it.table
					&& constraint.schema === it.schema
				);
			});
		};
	};
	const jsonAddedUniqueConstraints = uniqueCreates.filter(tablesFilter('created')).filter(
		uniquesIdentityFilter('created'),
	).map((it) => prepareStatement('add_unique', { unique: it }));
	const jsonDeletedUniqueConstraints = uniqueDeletes.filter(tablesFilter('deleted')).filter(
		uniquesIdentityFilter('deleted'),
	).map((it) => {
		return prepareStatement('drop_unique', { unique: it });
	});
	const jsonRenameUniqueConstraints = uniqueRenames.map((it) =>
		prepareStatement('rename_unique', { from: it.from, to: it.to })
	);

	// filter identity
	const primaryKeysIdentityFilter = (type: 'created' | 'deleted') => {
		return (it: PrimaryKey | DiffEntities['pks']) => {
			return !jsonRecreateIdentityColumns.some((column) => {
				const constraints = type === 'created' ? column.constraintsToCreate : column.constraintsToDelete;

				return constraints.some((constraint) =>
					constraint.entityType === 'pks'
					&& constraint.name === it.name
					&& constraint.table === it.table
					&& constraint.schema === it.schema
				);
			});
		};
	};
	const jsonAddPrimaryKeys = pksCreates.filter(tablesFilter('created')).filter(primaryKeysIdentityFilter('created'))
		.map((it) => prepareStatement('create_pk', { pk: it }));
	const jsonDropPrimaryKeys = pksDeletes.filter(tablesFilter('deleted')).filter(primaryKeysIdentityFilter('deleted'))
		.map((it) => prepareStatement('drop_pk', { pk: it }));
	const jsonRenamePrimaryKeys = pksRenames.map((it) => prepareStatement('rename_pk', { from: it.from, to: it.to }));
	const alteredPKs = alters.filter((it) => it.entityType === 'pks').filter((it) => {
		return !!it.columns;
	});
	alteredPKs.filter(primaryKeysIdentityFilter('deleted')).filter(primaryKeysIdentityFilter('deleted')).forEach((it) => {
		jsonAddPrimaryKeys.push({ pk: it.$right, type: 'create_pk' });
		jsonDropPrimaryKeys.push({ pk: it.$left, type: 'drop_pk' });
	});

	// filter identity
	const defaultsIdentityFilter = (type: 'created' | 'deleted') => {
		return (it: DefaultConstraint | DiffEntities['defaults']) => {
			return !jsonRecreateIdentityColumns.some((column) => {
				const constraints = type === 'created' ? column.constraintsToCreate : column.constraintsToDelete;

				return constraints.some((constraint) =>
					constraint.entityType === 'defaults'
					&& constraint.name === it.name
					&& constraint.table === it.table
					&& constraint.schema === it.schema
				);
			});
		};
	};
	const jsonCreateDefaults = defaultsCreates.filter(tablesFilter('created'))
		.filter(columnsFilter('added'))
		.filter(
			defaultsIdentityFilter('created'),
		)
		.map((defaultValue) =>
			prepareStatement('create_default', {
				default: defaultValue,
			})
		);
	const jsonDropDefaults = defaultsDeletes.filter(tablesFilter('deleted'))
		.filter(defaultsIdentityFilter('deleted'))
		.map((defaultValue) => prepareStatement('drop_default', { default: defaultValue }));
	const alteredDefaults = alters.filter((it) => it.entityType === 'defaults')
		.filter((it) => {
			if (it.nameExplicit) {
				delete it.nameExplicit;
			}

			if (it.default) {
				let deleteDefault = false;
				deleteDefault ||= it.default.from === it.default.to;

				const column = ddl2.columns.one({ name: it.column?.to, schema: it.schema, table: it.table })!;
				const numbers = ['bigint', 'decimal', 'numeric', 'real', 'float'];

				// When user defined value in drizzle sql that is bigger than `max mssql integer` it will be stored with dot
				// 1. === 1 (same values in mssql)
				// For commutativity replace all this
				// For .default this will be handled automatically via introspection, but this is for drizzlesql cases
				if (numbers.find((it) => column.type.startsWith(it)) && it.default.from && it.default.to) {
					it.default.from = it.default.from.replace('.)', ')').replace(".'", "'");
					it.default.to = it.default.to.replace('.)', ')').replace(".'", "'");
					deleteDefault ||= it.default.from === it.default.to;
				}

				// any literal number from drizzle sql is parsed as (<number>), not ((<number>)) as from .default
				// this will cause diff, but still (10) === ((10))
				deleteDefault ||= it.default.from === `(${it.default.to})`; // for drizzle sql numbers: (<number>) === ((<number>))
				deleteDefault ||= it.default.to === `(${it.default.from})`; // for drizzle sql numbers: (<number>) === ((<number>))

				if (deleteDefault) {
					delete it.default;
				}
			}

			return ddl2.defaults.hasDiff(it);
		})
		.filter(defaultsIdentityFilter('created'))
		.filter(defaultsIdentityFilter('deleted'));
	const jsonRecreatedDefaults = alteredDefaults.map((it) =>
		prepareStatement('recreate_default', {
			from: it.$left,
			to: it.$right,
		})
	);

	// filter identity
	const fksIdentityFilter = (type: 'created' | 'deleted') => {
		return (it: ForeignKey | DiffEntities['fks']) => {
			return !jsonRecreateIdentityColumns.some((column) => {
				const constraints = type === 'created' ? column.constraintsToCreate : column.constraintsToDelete;

				return constraints.some((constraint) =>
					constraint.entityType === 'fks'
					&& constraint.name === it.name
					&& ((constraint.table === it.table && constraint.schema === it.schema)
						|| (constraint.schemaTo === it.schemaTo && it.tableTo === constraint.tableTo))
				);
			});
		};
	};
	const jsonCreateReferences = fksCreates.filter(fksIdentityFilter('created')).map((
		it,
	) => prepareStatement('create_fk', { fk: it }));

	const jsonDropReferences = fksDeletes.filter((x) => {
		const fromDeletedTable = ddl2.tables.one({ schema: x.schema, name: x.table }) === null;
		const toDeletedTable = (x.schema !== x.schemaTo
			|| x.tableTo !== x.table) && ddl2.tables.one({ schema: x.schemaTo, name: x.tableTo }) === null;
		if (fromDeletedTable && !toDeletedTable) return false;
		return true;
	}).filter(fksIdentityFilter('deleted')).map((it) => prepareStatement('drop_fk', { fk: it }));

	const jsonRenameReferences = fksRenames.map((it) =>
		prepareStatement('rename_fk', {
			from: it.from,
			to: it.to,
		})
	);
	alters.filter((it) => it.entityType === 'fks').filter((x) => {
		if (x.nameExplicit) delete x.nameExplicit;

		return ddl2.fks.hasDiff(x);
	}).filter(fksIdentityFilter('created')).filter(
		fksIdentityFilter('deleted'),
	).forEach((it) => {
		jsonDropReferences.push(prepareStatement('drop_fk', { fk: it.$left }));
		jsonCreateReferences.push(prepareStatement('create_fk', { fk: it.$right }));
	});

	// filter identity
	const indexesIdentityFilter = (type: 'created' | 'deleted') => {
		return (it: Index | DiffEntities['indexes']) => {
			return !jsonRecreateIdentityColumns.some((column) => {
				const constraints = type === 'created' ? column.constraintsToCreate : column.constraintsToDelete;

				return constraints.some((constraint) =>
					constraint.entityType === 'indexes'
					&& constraint.name === it.name
					&& constraint.table === it.table
					&& constraint.schema === it.schema
				);
			});
		};
	};
	const jsonCreateIndexes = indexesCreates.filter(indexesIdentityFilter('created')).map((index) =>
		prepareStatement('create_index', { index })
	);
	const jsonDropIndexes = indexesDeletes.filter(indexesIdentityFilter('deleted')).filter(tablesFilter('deleted')).map((
		index,
	) => prepareStatement('drop_index', { index }));
	const jsonRenameIndex = indexesRenames.map((it) => prepareStatement('rename_index', { from: it.from, to: it.to }));
	for (
		const idx of alters.filter((it) => it.entityType === 'indexes').filter(indexesIdentityFilter('created')).filter(
			indexesIdentityFilter('deleted'),
		)
	) {
		const forWhere = !!idx.where && (idx.where.from !== null && idx.where.to !== null ? mode !== 'push' : true);
		const forColumns = !!idx.columns && (idx.columns.from.length === idx.columns.to.length ? mode !== 'push' : true);

		// TODO recheck this
		if (idx.isUnique || forColumns || forWhere) {
			const index = ddl2.indexes.one({ schema: idx.schema, table: idx.table, name: idx.name })!;
			jsonDropIndexes.push(prepareStatement('drop_index', { index }));
			jsonCreateIndexes.push(prepareStatement('create_index', { index }));
		}
	}

	const dependenciesOf = viewDependencyReader(ddl2);
	const createViews = createdViews.map((it) =>
		prepareStatement('create_view', { view: it, dependencies: dependenciesOf(it) })
	);

	const jsonDropViews = deletedViews.map((it) => prepareStatement('drop_view', { view: it }));

	const jsonRenameViews = renamedViews.map((it) => prepareStatement('rename_view', it));

	const jsonMoveViews = movedViews.map((it) =>
		prepareStatement('move_view', { fromSchema: it.from.schema, toSchema: it.to.schema, view: it.to })
	);

	const filteredViewAlters = alters.filter((it): it is DiffEntities['views'] => {
		if (it.entityType !== 'views') return false;

		if (it.definition && mode === 'push' && !it.schemaBinding) {
			delete it.definition;
		}

		return ddl2.views.hasDiff(it);
	});
	const jsonAlterViews = filteredViewAlters.map((it) => {
		const view = ddl2.views.one({ schema: it.schema, name: it.name })!;
		return prepareStatement('alter_view', {
			diff: it,
			view,
			dependencies: dependenciesOf(view),
		});
	});

	jsonStatements.push(...createSchemas);
	jsonStatements.push(...renameSchemas);

	jsonStatements.push(...createTables);

	jsonStatements.push(...jsonDropViews);
	jsonStatements.push(...jsonRenameViews);
	jsonStatements.push(...jsonMoveViews);
	jsonStatements.push(...jsonAlterViews);
	jsonStatements.push(...jsonRecreatedDefaults);

	jsonStatements.push(...jsonRenameTables);
	jsonStatements.push(...jsonDropReferences);

	jsonStatements.push(...jsonDropTables);
	jsonStatements.push(...jsonSetTableSchemas);

	jsonStatements.push(...jsonDeletedCheckConstraints); // should be before renaming column
	jsonStatements.push(...jsonRenameColumnsStatements);

	jsonStatements.push(...jsonDeletedUniqueConstraints);
	jsonStatements.push(...jsonDropDefaults);

	// Will need to drop indexes before changing any columns in table
	// Then should go column alternations and then index creation
	jsonStatements.push(...jsonDropIndexes);
	jsonStatements.push(...jsonDropPrimaryKeys);

	jsonStatements.push(...jsonAddColumnsStatemets);
	jsonStatements.push(...jsonRecreateColumns);
	jsonStatements.push(...jsonRecreateIdentityColumns);
	jsonStatements.push(...jsonAlterColumns);
	jsonStatements.push(...jsonAddPrimaryKeys);
	jsonStatements.push(...jsonRenamePrimaryKeys);

	jsonStatements.push(...jsonCreateReferences);
	jsonStatements.push(...jsonCreateDefaults);
	jsonStatements.push(...jsonCreateIndexes);
	jsonStatements.push(...jsonRenameIndex);

	jsonStatements.push(...jsonDropColumnsStatemets);

	jsonStatements.push(...jsonAddedUniqueConstraints);
	jsonStatements.push(...jsonCreatedCheckConstraints);
	jsonStatements.push(...jsonRenamedCheckConstraints);
	jsonStatements.push(...jsonRenameUniqueConstraints);
	jsonStatements.push(...jsonRenameReferences);
	// jsonStatements.push(...jsonRenameDefaults);

	// dependent views must be created after their dependencies, otherwise the migration breaks
	// but this will not help us when views are altered ("alter_view")
	// "alter_view" does not drop and create, it alters through ddl, see drizzle-kit/tests/mssql/views.test.ts -> "topological sort test. existing view starts reading a new view" case
	// but for created views we still sort in the correct order
	jsonStatements.push(...sortCreateViews(createViews, $metadata?.viewDependencies));

	jsonStatements.push(...dropSchemas);

	const { groupedStatements, sqlStatements } = fromJson(jsonStatements);

	return {
		statements: jsonStatements,
		sqlStatements,
		groupedStatements: groupedStatements,
		deltas,
	};
};
