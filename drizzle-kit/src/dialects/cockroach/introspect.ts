import type { IntrospectStage, IntrospectStatus } from '../../cli/views';
import { type DB, mapBy, splitExpressions, trimChar } from '../../utils';
import type { EntityFilter } from '../pull-utils';
import { filterMigrationsSchema } from '../utils';
import type {
	CheckConstraint,
	CockroachEntities,
	Enum,
	ForeignKey,
	Index,
	InterimColumn,
	InterimIndex,
	InterimSchema,
	Policy,
	PrimaryKey,
	Role,
	Schema,
	Sequence,
	View,
	ViewColumn,
} from './ddl';
import {
	defaultForColumn,
	isSystemNamespace,
	parseOnType,
	parseViewDefinition,
	stringFromDatabaseIdentityProperty as parseIdentityProperty,
} from './grammar';

// TODO: tables/schema/entities -> filter: (entity: {type: ..., metadata....})=>boolean;
// TODO: since we by default only introspect public
export const fromDatabase = async (
	db: DB,
	filter: EntityFilter,
	progressCallback: (stage: IntrospectStage, count: number, status: IntrospectStatus) => void = () => {},
	queryCallback: (id: string, rows: Record<string, unknown>[], error: Error | null) => void = () => {},
): Promise<InterimSchema> => {
	const schemas: Schema[] = [];
	const enums: Enum[] = [];
	const tables: CockroachEntities['tables'][] = [];
	const columns: InterimColumn[] = [];
	const indexes: InterimIndex[] = [];
	const pks: PrimaryKey[] = [];
	const fks: ForeignKey[] = [];
	const checks: CheckConstraint[] = [];
	const sequences: Sequence[] = [];
	const roles: Role[] = [];
	const policies: Policy[] = [];
	const views: View[] = [];
	const viewColumns: ViewColumn[] = [];

	type Namespace = {
		oid: number;
		name: string;
	};

	// TODO: potential improvements
	// --- default access method
	// SHOW default_table_access_method;
	// SELECT current_setting('default_table_access_method') AS default_am;

	// Every access method, the index ones included: the indexes below take their method's name from here.
	const accessMethodsQuery = db
		.query<{ oid: number; name: string; type: 'i' | 't' }>(
			`SELECT oid, amname as name, amtype as type FROM pg_am ORDER BY amname;`,
		)
		.then((rows) => {
			queryCallback('accessMethods', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('accessMethods', [], err);
			throw err;
		});

	const tablespacesQuery = db
		.query<{
			oid: number;
			name: string;
		}>('SELECT oid, spcname as "name" FROM pg_tablespace ORDER BY lower(spcname);')
		.then((rows) => {
			queryCallback('tablespaces', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('tablespaces', [], err);
			throw err;
		});

	const namespacesQuery = db
		.query<Namespace>('select oid, nspname as name from pg_namespace ORDER BY lower(nspname);')
		.then((rows) => {
			queryCallback('namespaces', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('namespaces', [], err);
			throw err;
		});

	const [ams, _tablespaces, namespaces] = await Promise.all([
		accessMethodsQuery,
		tablespacesQuery,
		namespacesQuery,
	]);

	const { system: _, other: filteredNamespaces } = namespaces.reduce<{ system: Namespace[]; other: Namespace[] }>(
		(acc, it) => {
			if (isSystemNamespace(it.name)) {
				acc.system.push(it);
			} else {
				acc.other.push(it);
			}
			return acc;
		},
		{ system: [], other: [] },
	);

	const filteredNamespacesStringForSQL = filteredNamespaces.map((ns) => `'${ns.name}'`).join(',');

	schemas.push(...filteredNamespaces.map<Schema>((it) => ({ entityType: 'schemas', name: it.name })));

	// One pass over pg_class for every relation of the schemas: the tables and views, and the sequences and indexes
	// that the sequence and index queries used to join pg_class for again. CockroachDB generates pg_class from every
	// descriptor in the cluster on each query, so each of those joins cost as much as this whole query. The views'
	// definitions have a query of their own below: pg_get_viewdef here, even behind a CASE on relkind, made this one
	// 6x slower.
	const relationsList = await db
		.query<{
			oid: number;
			schemaId: number;
			schema: string;
			name: string;

			/* r - table, v - view, m - materialized view, S - sequence, i - index */
			kind: 'r' | 'v' | 'm' | 'S' | 'i';
			accessMethod: number;
			options: string[] | null;
			rlsEnabled: boolean;
			tablespaceid: number;
		}>(
			`
			SELECT
				pg_class.oid,
				relnamespace AS "schemaId",
				nspname as "schema",
				relname AS "name",
				relkind AS "kind",
				relam as "accessMethod",
				reloptions::text[] as "options",
				reltablespace as "tablespaceid",
				relrowsecurity AS "rlsEnabled"
			FROM
				pg_catalog.pg_class
			JOIN pg_catalog.pg_namespace ON pg_namespace.oid OPERATOR(pg_catalog.=) relnamespace
			WHERE
				relkind IN ('r', 'p', 'v', 'm', 'S', 'i')
				AND nspname IN (${filteredNamespacesStringForSQL})
			ORDER BY pg_catalog.lower(nspname), pg_catalog.lower(relname);`,
		)
		.then((rows) => {
			queryCallback('tables', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('tables', [], err);
			throw err;
		});
	type Relation = (typeof relationsList)[number];

	const tablesList = relationsList.filter((it): it is Relation & { kind: 'r' | 'v' | 'm' } =>
		it.kind === 'r' || it.kind === 'v' || it.kind === 'm'
	);
	const sequenceRelations = relationsList.filter((it) => it.kind === 'S');
	const indexRelations = relationsList.filter((it) => it.kind === 'i');

	const viewsList = tablesList.filter((it) => (it.kind === 'v' || it.kind === 'm'))
		.map((it) => {
			return {
				...it,
				schema: trimChar(it.schema, '"'),
			};
		});
	const filteredTables = tablesList
		.filter((it) => it.kind === 'r')
		.map((it) => {
			return {
				...it,
				schema: trimChar(it.schema, '"'), // when camel case name e.x. mySchema -> it gets wrapped to "mySchema"
			};
		});
	const filteredTableIds = filteredTables.map((it) => it.oid);
	const viewsIds = viewsList.map((it) => it.oid);
	const filteredViewsAndTableIds = [...filteredTableIds, ...viewsIds];

	const filterByTableIds = filteredTableIds.length > 0 ? `(${filteredTableIds.join(',')})` : '';
	const filterByTableAndViewIds = filteredViewsAndTableIds.length > 0 ? `(${filteredViewsAndTableIds.join(',')})` : '';

	for (const table of filteredTables) {
		tables.push({
			entityType: 'tables',
			schema: table.schema,
			name: table.name,
			isRlsEnabled: table.rlsEnabled,
		});
	}

	const dependQuery = db
		.query<{
			oid: number;
			tableId: number;
			ordinality: number;

			/*
			a - An “auto” dependency means the dependent object can be dropped separately,
					and will be automatically removed if the referenced object is dropped—regardless of CASCADE or RESTRICT.
					Example: A named constraint on a table is auto-dependent on the table, so it vanishes when the table is dropped

					i - An “internal” dependency marks objects that were created as part of building another object.
					Directly dropping the dependent is disallowed—you must drop the referenced object instead.
					Dropping the referenced object always cascades to the dependent
					Example: A trigger enforcing a foreign-key constraint is internally dependent on its pg_constraint entry
		 */
			deptype: 'a' | 'i';
		}>(
			`
		SELECT
			-- sequence id
			objid as oid,
			refobjid as "tableId",
			refobjsubid as "ordinality",
			
			-- a = auto
			deptype
		FROM
			pg_depend
		where ${filterByTableIds ? ` refobjid in ${filterByTableIds}` : 'false'};
	`,
		)
		.then((rows) => {
			queryCallback('dependencies', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('dependencies', [], err);
			throw err;
		});

	const enumsQuery = db
		.query<{
			oid: number;
			name: string;
			schema: string;
			arrayTypeId: number;
			ordinality: number;
			value: string;
		}>(
			`SELECT
				pg_type.oid as "oid",
				typname as "name",
				nspname as "schema",
				pg_type.typarray as "arrayTypeId",
				pg_enum.enumsortorder AS "ordinality",
				pg_enum.enumlabel AS "value"
			FROM
				pg_catalog.pg_type
			JOIN pg_catalog.pg_enum ON pg_enum.enumtypid OPERATOR(pg_catalog.=) pg_type.oid
			JOIN pg_catalog.pg_namespace ON pg_namespace.oid OPERATOR(pg_catalog.=) pg_type.typnamespace
			WHERE
				pg_type.typtype OPERATOR(pg_catalog.=) 'e'
				AND nspname IN (${filteredNamespacesStringForSQL})
			ORDER BY pg_type.oid, pg_enum.enumsortorder
		`,
		)
		.then((rows) => {
			queryCallback('enums', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('enums', [], err);
			throw err;
		});

	// pg_sequences alone, instead of pg_sequence joined with pg_class and pg_sequences: the view has every parameter
	// (pg_sequence's seqcache is always 1 in CockroachDB, the view's cache_size is right), and the sequences' oids,
	// for the dependency and identity lookups, come from the relations above.
	const sequencesQuery = db
		.query<{
			schema: string;
			name: string;
			startWith: string;
			minValue: string;
			maxValue: string;
			incrementBy: string;
			cycle: boolean;
			cacheSize: string;
		}>(
			`SELECT
				schemaname as "schema",
				sequencename as "name",
				start_value as "startWith",
				min_value as "minValue",
				max_value as "maxValue",
				increment_by as "incrementBy",
				cycle as "cycle",
				cache_size as "cacheSize"
			FROM pg_catalog.pg_sequences
			WHERE schemaname IN (${filteredNamespacesStringForSQL})
			ORDER BY pg_catalog.lower(schemaname), pg_catalog.lower(sequencename);`,
		)
		.then((rows) => {
			queryCallback('sequences', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('sequences', [], err);
			throw err;
		});

	// pg_policy, with the role names from pg_roles, rather than pg_policies: CockroachDB builds that view from pg_class
	// and friends on each query, at 3x the cost of these two. Policies exist on tables only.
	const policiesQuery = db
		.query<{
			tableId: number;
			name: string;
			permissive: boolean;
			roles: number[];
			/* * - all, r - select, a - insert, w - update, d - delete */
			command: '*' | 'r' | 'a' | 'w' | 'd';
			using: string | null;
			withCheck: string | null;
		}>(
			`SELECT
				polrelid as "tableId",
				polname as "name",
				polpermissive as "permissive",
				polroles as "roles",
				polcmd as "command",
				polqual as "using",
				polwithcheck as "withCheck"
			FROM pg_catalog.pg_policy
			WHERE ${filterByTableIds ? `polrelid in ${filterByTableIds}` : 'false'};`,
		)
		.then((rows) => {
			queryCallback('policies', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('policies', [], err);
			throw err;
		});

	const roleNamesQuery = db
		.query<{ oid: number; name: string }>(`SELECT oid, rolname as name FROM pg_catalog.pg_roles;`)
		.then((rows) => {
			queryCallback('roleNames', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('roleNames', [], err);
			throw err;
		});

	const rolesQuery = db
		.query<{ username: string; options: string; member_of: string[] }>(
			`SHOW roles;`,
		)
		.then((rows) => {
			queryCallback('roles', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('roles', [], err);
			throw err;
		});

	const constraintsQuery = db
		.query<{
			oid: number;
			schemaId: number;
			tableId: number;
			name: string;
			type: 'p' | 'u' | 'f' | 'c'; // p - primary key, u - unique, f - foreign key, c - check
			definition: string;
			indexId: number;
			columnsOrdinals: number[];
			tableToId: number;
			columnsToOrdinals: number[];
			onUpdate: 'a' | 'd' | 'r' | 'c' | 'n';
			onDelete: 'a' | 'd' | 'r' | 'c' | 'n';
		}>(
			`
    SELECT
      oid,
      connamespace AS "schemaId",
      conrelid AS "tableId",
      conname AS "name",
      contype AS "type", 
      pg_get_constraintdef(oid) AS "definition",
      conindid AS "indexId",
      conkey AS "columnsOrdinals",
      confrelid AS "tableToId",
      confkey AS "columnsToOrdinals",
      confupdtype AS "onUpdate",
      confdeltype AS "onDelete"
    FROM
      pg_constraint
    WHERE ${filterByTableIds ? ` conrelid in ${filterByTableIds}` : 'false'}
	ORDER BY connamespace, conrelid, lower(conname)
  `,
		)
		.then((rows) => {
			queryCallback('constraints', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('constraints', [], err);
			throw err;
		});

	const defaultsQuery = db
		.query<{
			tableId: number;
			ordinality: number;
			expression: string;
		}>(
			`
		SELECT
			adrelid AS "tableId",
			adnum AS "ordinality",
			pg_get_expr(adbin, adrelid) AS "expression"
		FROM
			pg_attrdef
      WHERE ${filterByTableAndViewIds ? `adrelid IN ${filterByTableAndViewIds}` : 'false'};
	`,
		)
		.then((rows) => {
			queryCallback('defaults', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('defaults', [], err);
			throw err;
		});

	type ColumnMetadata = {
		seqId: string | null;
		generation: string | null;
		start: string | null;
		increment: string | null;
		max: string | null;
		min: string | null;
		cycle: string;
		generated: 'ALWAYS' | 'BY DEFAULT';
		expression: string | null;
	};

	// for serials match with pg_attrdef via attrelid(tableid)+adnum(ordinal position), for enums with pg_enum above
	// pg_attribute alone, without the pg_class and pg_type joins it had: the relation's kind is known from the
	// relations above, whether a column is hidden comes with information_schema.columns below (read anyway), and an
	// array type is one whose formatted type ends in [].
	const columnsQuery = db
		.query<{
			tableId: number;
			name: string;
			ordinality: number;
			notNull: boolean;
			type: string;
			typeId: number;
			/* s - stored */
			generatedType: 's' | '';
			/*
		'a' for GENERATED ALWAYS
		'd' for GENERATED BY DEFAULT
		*/
			identityType: 'a' | 'd' | '';
		}>(
			`SELECT
				attrelid AS "tableId",
				attname AS "name",
				attnum AS "ordinality",
				attnotnull AS "notNull",
				atttypid as "typeId",
				attgenerated as "generatedType",
				attidentity as "identityType",
				format_type(atttypid, atttypmod) as "type"
			FROM
				pg_attribute
			WHERE
			${filterByTableAndViewIds ? ` attrelid in ${filterByTableAndViewIds}` : 'false'}
				AND attnum > 0
				AND attisdropped = FALSE
			ORDER BY attnum
		;`,
		)
		.then((rows) => {
			queryCallback('columns', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('columns', [], err);
			throw err;
		});

	// information_schema.columns for CockroachDB's own spelling of the table columns' types, and for which columns are
	// hidden (it used to be read for the former alone, with crdb_internal.table_columns joined for the latter).
	const extraColumnDataTypesQuery = db
		.query<{
			table_schema: string;
			table_name: string;
			column_name: string;
			data_type: string;
			is_hidden: 'YES' | 'NO';
		}>(
			`SELECT
			table_schema as table_schema,
			table_name as table_name,
			column_name as column_name,
			lower(crdb_sql_type) as data_type,
			is_hidden as is_hidden
		FROM information_schema.columns
		WHERE ${
				tablesList.length
					? `table_schema in (${filteredNamespacesStringForSQL}) AND table_name in (${
						tablesList.map((it) => `'${it.name}'`).join(', ')
					})`
					: 'false'
			}
	`,
		)
		.then((rows) => {
			queryCallback('extraColumnDataTypes', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('extraColumnDataTypes', [], err);
			throw err;
		});

	// pg_get_viewdef costs CockroachDB ~15 ms per view, so only for the views, and only when there are any.
	const viewDefinitionsQuery = viewsIds.length === 0
		? Promise.resolve<{ oid: number; definition: string | null; database: string }[]>([])
		: db
			.query<{ oid: number; definition: string | null; database: string }>(
				`SELECT oid, pg_catalog.pg_get_viewdef(oid, true) AS "definition", current_database() AS "database" FROM pg_catalog.pg_class WHERE oid IN (${
					viewsIds.join(',')
				});`,
			)
			.then((rows) => {
				queryCallback('views', rows, null);
				return rows;
			})
			.catch((err) => {
				queryCallback('views', [], err);
				throw err;
			});

	const [
		dependList,
		enumsList,
		sequencesRows,
		policiesList,
		roleNamesList,
		rolesList,
		constraintsList,
		rawColumnsList,
		extraColumnDataTypesList,
		defaultsList,
		viewDefinitionsList,
	] = await Promise.all([
		dependQuery,
		enumsQuery,
		sequencesQuery,
		policiesQuery,
		roleNamesQuery,
		rolesQuery,
		constraintsQuery,
		columnsQuery,
		extraColumnDataTypesQuery,
		defaultsQuery,
		viewDefinitionsQuery,
	]);

	const compareLower = (a: string, b: string) => {
		const [x, y] = [a.toLowerCase(), b.toLowerCase()];
		return x < y ? -1 : x > y ? 1 : 0;
	};

	const sequencesList = sequencesRows.flatMap((it) => {
		const relation = sequenceRelations.find((rel) =>
			trimChar(rel.schema, '"') === trimChar(it.schema, '"') && rel.name === it.name
		);
		return relation ? [{ ...it, oid: relation.oid }] : [];
	});

	const columnsList = rawColumnsList.map((it) => {
		const table = tablesList.find((t) => t.oid === it.tableId)!;
		const extra = extraColumnDataTypesList.find((e) =>
			e.column_name === it.name && e.table_name === table.name && e.table_schema === table.schema
		);
		return {
			...it,
			kind: table.kind,
			dimensions: (it.type.endsWith('[]') ? '1' : '0') as '0' | '1',
			isHidden: extra?.is_hidden === 'YES',
			metadata: null as ColumnMetadata | null,
		};
	});

	// Identity and generated columns take their details from information_schema.columns. CockroachDB generates that
	// virtual table from every descriptor in the cluster on each query, so it is read once here, only when such
	// columns exist, rather than in a correlated subquery of the columns query for every column.
	const columnsWithMetadata = columnsList.filter((it) => it.identityType !== '' || it.generatedType === 's');
	if (columnsWithMetadata.length > 0) {
		const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
		const tableIds = new Set(columnsWithMetadata.map((it) => it.tableId));
		const tables = tablesList.filter((it) => tableIds.has(it.oid));
		const metadataList = await db
			.query<{
				table_schema: string;
				table_name: string;
				column_name: string;
				seqId: string | null;
				generation: string | null;
				start: string | null;
				increment: string | null;
				max: string | null;
				min: string | null;
				cycle: string;
				expression: string | null;
			}>(
				`SELECT
					c.table_schema,
					c.table_name,
					c.column_name,
					pg_get_serial_sequence(quote_ident(c.table_schema) || '.' || quote_ident(c.table_name), c.column_name)::regclass::oid::text as "seqId",
					c.identity_generation AS generation,
					c.identity_start AS "start",
					c.identity_increment AS "increment",
					c.identity_maximum AS "max",
					c.identity_minimum AS "min",
					c.identity_cycle AS "cycle",
					c.generation_expression AS "expression"
				FROM information_schema.columns c
				WHERE (c.table_schema, c.table_name) IN (${
					tables.map((it) => `(${literal(it.schema)}, ${literal(it.name)})`).join(', ')
				})
					AND (c.is_identity = 'YES' OR c.is_generated = 'ALWAYS')`,
			)
			.then((rows) => {
				queryCallback('columnsMetadata', rows, null);
				return rows;
			})
			.catch((err) => {
				queryCallback('columnsMetadata', [], err);
				throw err;
			});
		for (const column of columnsWithMetadata) {
			const table = tablesList.find((it) => it.oid === column.tableId);
			const row = metadataList.find((it) =>
				table && it.table_schema === table.schema && it.table_name === table.name && it.column_name === column.name
			);
			if (!row) continue;
			const { table_schema: _schema, table_name: _table, column_name: _column, ...metadata } = row;
			column.metadata = metadata as NonNullable<typeof column.metadata>;
		}
	}

	// lookups are built once, `.find` per column is quadratic and stalls on databases with many columns
	const columnPosition = (tableId: number, ordinality: number) => `${tableId}:${ordinality}`;

	const tablesById = mapBy(tablesList, (it) => it.oid);
	const viewsById = mapBy(viewsList, (it) => it.oid);
	const namespacesById = mapBy(namespaces, (it) => it.oid);
	const sequencesById = mapBy(sequencesList, (it) => it.oid);
	const dependsById = mapBy(dependList, (it) => it.oid);
	const defaultsByPosition = mapBy(defaultsList, (it) => columnPosition(it.tableId, it.ordinality));
	const columnsByPosition = mapBy(columnsList, (it) => columnPosition(it.tableId, it.ordinality));
	// JSON keeps schema, table and column apart, so no names can collide
	const extraColumnDataTypesByColumn = mapBy(
		extraColumnDataTypesList,
		(it) => JSON.stringify([it.table_schema, it.table_name, it.column_name]),
	);
	const singleColumnConstraintsByPosition = (type: 'u' | 'p') =>
		mapBy(
			constraintsList.filter((it) => it.type === type && it.columnsOrdinals.length === 1),
			(it) => columnPosition(it.tableId, it.columnsOrdinals[0]),
		);
	const uniquesByPosition = singleColumnConstraintsByPosition('u');
	const pksByPosition = singleColumnConstraintsByPosition('p');
	const pkIndexIds = new Set(constraintsList.filter((it) => it.type === 'p').map((it) => it.indexId));

	const groupedEnums = enumsList.reduce(
		(acc, it) => {
			if (!(it.oid in acc)) {
				acc[it.oid] = {
					oid: it.oid,
					schema: it.schema,
					name: it.name,
					values: [it.value],
				};
			} else {
				acc[it.oid].values.push(it.value);
			}
			return acc;
		},
		{} as Record<number, { oid: number; schema: string; name: string; values: string[] }>,
	);

	const groupedArrEnums = enumsList.reduce(
		(acc, it) => {
			if (!(it.arrayTypeId in acc)) {
				acc[it.arrayTypeId] = {
					oid: it.oid,
					schema: it.schema,
					name: it.name,
					values: [it.value],
				};
			} else {
				acc[it.arrayTypeId].values.push(it.value);
			}
			return acc;
		},
		{} as Record<number, { oid: number; schema: string; name: string; values: string[] }>,
	);

	for (const it of Object.values(groupedEnums)) {
		enums.push({
			entityType: 'enums',
			schema: it.schema,
			name: it.name,
			values: it.values,
		});
	}

	let columnsCount = columnsList.filter((it) => !it.isHidden).length;
	let indexesCount = 0;
	let foreignKeysCount = constraintsList.filter((it) => it.type === 'f').length;
	let tableCount = tablesList.filter((it) => it.kind === 'r').length;
	let checksCount = constraintsList.filter((it) => it.type === 'c').length;
	let viewsCount = tablesList.filter((it) => it.kind === 'm' || it.kind === 'v').length;

	for (const seq of sequencesList) {
		const depend = dependsById.get(seq.oid);

		if (depend && (depend.deptype === 'a' || depend.deptype === 'i')) {
			// TODO: add type field to sequence in DDL
			// skip fo sequences or identity columns
			// console.log('skip for auto created', seq.name);
			continue;
		}

		sequences.push({
			entityType: 'sequences',
			schema: seq.schema,
			name: seq.name,
			startWith: parseIdentityProperty(seq.startWith),
			minValue: parseIdentityProperty(seq.minValue),
			maxValue: parseIdentityProperty(seq.maxValue),
			incrementBy: parseIdentityProperty(seq.incrementBy),
			cacheSize: Number(parseIdentityProperty(seq.cacheSize) ?? 1),
		});
	}

	progressCallback('enums', Object.keys(groupedEnums).length, 'done');

	for (const dbRole of rolesList) {
		const createDb = dbRole.options.includes('CREATEDB');
		const createRole = dbRole.options.includes('CREATEROLE');
		roles.push({
			entityType: 'roles',
			name: dbRole.username,
			createDb: createDb,
			createRole: createRole,
		});
	}

	const policyCommands = { '*': 'ALL', r: 'SELECT', a: 'INSERT', w: 'UPDATE', d: 'DELETE' } as const;
	for (const it of policiesList) {
		const table = tablesList.find((t) => t.oid === it.tableId)!;
		policies.push({
			entityType: 'policies',
			schema: table.schema,
			table: table.name,
			name: it.name,
			as: it.permissive ? 'PERMISSIVE' : 'RESTRICTIVE',
			for: policyCommands[it.command],
			// Role oid 0 is PUBLIC, as in PostgreSQL.
			roles: it.roles.map((oid) =>
				oid === 0 ? 'public' : (roleNamesList.find((role) => role.oid === oid)?.name ?? String(oid))
			),
			using: it.using ?? null,
			withCheck: it.withCheck ?? null,
		});
	}
	// As pg_policies ordered them.
	policies.sort((a, b) =>
		compareLower(a.schema, b.schema) || compareLower(a.table, b.table) || compareLower(a.name, b.name)
	);

	progressCallback('policies', policiesList.length, 'done');

	type DBColumn = (typeof columnsList)[number];

	const columnTypeFor = (dataType: string) =>
		dataType.replace(/\bcharacter\b/, 'char').replace(/\bfloat8\b/, 'float').replace(/\bfloat4\b/, 'real')
			.replaceAll('[]', '');

	for (const column of columnsList.filter((x) => x.kind === 'r' && !x.isHidden)) {
		const table = tablesById.get(column.tableId)!;
		const extraColumnConfig = extraColumnDataTypesByColumn.get(
			JSON.stringify([table.schema, table.name, column.name]),
		)!;

		// supply enums
		const enumType = column.typeId in groupedEnums
			? groupedEnums[column.typeId]
			: column.typeId in groupedArrEnums
			? groupedArrEnums[column.typeId]
			: null;

		let columnTypeMapped;

		columnTypeMapped = enumType ? enumType.name : columnTypeFor(extraColumnConfig.data_type);
		const columnDimensions = Number(column.dimensions);

		columnTypeMapped = trimChar(columnTypeMapped, '"');

		const columnDefault = defaultsByPosition.get(columnPosition(column.tableId, column.ordinality));

		const defaultValue = defaultForColumn(
			columnTypeMapped,
			columnDefault?.expression,
			columnDimensions,
			Boolean(enumType),
		);

		const unique = uniquesByPosition.get(columnPosition(column.tableId, column.ordinality)) ?? null;
		const pk = pksByPosition.get(columnPosition(column.tableId, column.ordinality)) ?? null;

		const metadata = column.metadata;
		if (column.generatedType === 's' && (!metadata || !metadata.expression)) {
			throw new Error(
				`Generated ${table.schema}.${table.name}.${column.name} columns missing expression: \n${
					JSON.stringify(column.metadata)
				}`,
			);
		}

		if (column.identityType !== '' && !metadata) {
			throw new Error(
				`Identity ${table.schema}.${table.name}.${column.name} columns missing metadata: \n${
					JSON.stringify(column.metadata)
				}`,
			);
		}

		const sequence = metadata?.seqId ? (sequencesById.get(Number(metadata.seqId)) ?? null) : null;

		columns.push({
			entityType: 'columns',
			schema: table.schema,
			table: table.name,
			name: column.name,
			type: columnTypeMapped,
			typeSchema: enumType ? enumType.schema ?? 'public' : null,
			dimensions: columnDimensions,
			default: column.generatedType === 's' || column.identityType ? null : defaultValue,
			unique: !!unique,
			uniqueName: unique ? unique.name : null,
			notNull: column.notNull,
			pk: pk !== null,
			pkName: pk !== null ? pk.name : null,
			generated: column.generatedType === 's' ? { type: 'stored', as: metadata!.expression! } : null,
			identity: column.identityType !== ''
				? {
					type: column.identityType === 'a' ? 'always' : 'byDefault',
					increment: parseIdentityProperty(metadata?.increment),
					minValue: parseIdentityProperty(metadata?.min),
					maxValue: parseIdentityProperty(metadata?.max),
					startWith: parseIdentityProperty(metadata?.start),
					cache: Number(sequence?.cacheSize ?? 1),
				}
				: null,
		});
	}

	for (const pk of constraintsList.filter((it) => it.type === 'p')) {
		const table = tablesById.get(pk.tableId)!;
		const schema = namespacesById.get(pk.schemaId)!;

		// Check if any column in the PK is hidden, skip if so
		const hasHiddenColumn = pk.columnsOrdinals.some((ordinal) => {
			const column = columnsByPosition.get(columnPosition(pk.tableId, ordinal));
			return !column || column.isHidden; // skip if not found or hidden
		});

		if (hasHiddenColumn) {
			continue;
		}

		const columns: typeof columnsList = [];
		for (const ordinal of pk.columnsOrdinals) {
			const column = columnsByPosition.get(columnPosition(pk.tableId, ordinal));

			if (!column) {
				continue;
			}

			columns.push(column);
		}

		if (columns.some((c) => c.isHidden)) continue;

		pks.push({
			entityType: 'pks',
			schema: schema.name,
			table: table.name,
			name: pk.name,
			columns: columns.map((c) => c.name),
			nameExplicit: true,
		});
	}

	for (const fk of constraintsList.filter((it) => it.type === 'f')) {
		const table = tablesById.get(fk.tableId)!;
		const schema = namespacesById.get(fk.schemaId)!;
		const tableTo = tablesById.get(fk.tableToId)!;

		const columns = fk.columnsOrdinals.map((it) => {
			const column = columnsByPosition.get(columnPosition(fk.tableId, it))!;
			return column.name;
		});

		const columnsTo = fk.columnsToOrdinals.map((it) => {
			const column = columnsByPosition.get(columnPosition(fk.tableToId, it))!;
			return column.name;
		});

		fks.push({
			entityType: 'fks',
			schema: schema.name,
			table: table.name,
			name: fk.name,
			nameExplicit: true,
			columns,
			tableTo: tableTo.name,
			schemaTo: tableTo.schema,
			columnsTo,
			onUpdate: parseOnType(fk.onUpdate),
			onDelete: parseOnType(fk.onDelete),
		});
	}

	for (const check of constraintsList.filter((it) => it.type === 'c')) {
		const table = tablesById.get(check.tableId)!;
		const schema = namespacesById.get(check.schemaId)!;

		// Check if any column in the PK is hidden, skip if so
		const hasHiddenColumn = check.columnsOrdinals && check.columnsOrdinals.some((ordinal) => {
			const column = columnsByPosition.get(columnPosition(check.tableId, ordinal));
			return !column || column.isHidden; // skip if not found or hidden
		});

		if (hasHiddenColumn) {
			continue;
		}

		checks.push({
			entityType: 'checks',
			schema: schema.name,
			table: table.name,
			name: check.name,
			value: check.definition.startsWith('CHECK (') ? check.definition.slice(7, -1) : check.definition,
		});
	}

	// pg_index by table (CockroachDB serves it by indrelid without generating the whole table); the indexes' names,
	// schemas, access methods and storage parameters are the pg_class rows the relations query already fetched.
	const indexesList = await db
		.query<{
			oid: number;
			metadata: {
				tableId: number;
				expression: string | null;
				where: string;
				columnOrdinals: number[];
				index_def: string;
				opclassIds: number[];
				options: number[];
				isUnique: boolean;
				isPrimary: boolean;
			};
		}>(
			`
      SELECT
        idx.indexrelid AS oid,
        row_to_json(idx.*) as "metadata"
      FROM (
        SELECT
          indexrelid,
          pg_get_expr(indexprs, indrelid) AS "expression",
          pg_get_expr(indpred, indrelid) AS "where",
          indrelid::int AS "tableId",
          pg_get_indexdef(indexrelid) AS index_def,
          indkey::int[] as "columnOrdinals",
          indclass::int[] as "opclassIds",
          indoption::int[] as "options",
          indisunique as "isUnique",
          indisprimary as "isPrimary"
        FROM
          pg_index
        WHERE
          ${filterByTableIds ? `indrelid in ${filterByTableIds}` : 'false'}
      ) idx
    `,
		)
		.then((rows) => {
			queryCallback('indexes', rows, null);
			return rows;
		})
		.catch((err) => {
			queryCallback('indexes', [], err);
			throw err;
		});

	// As the pg_class join ordered them: by schema, then name.
	const idxs = indexesList
		.flatMap((it) => {
			const relation = indexRelations.find((rel) => rel.oid === it.oid);
			if (!relation) return [];
			return [{
				oid: it.oid,
				schemaId: relation.schemaId,
				name: relation.name,
				accessMethod: ams.find((am) => am.oid === relation.accessMethod)?.name ?? '',
				with: relation.options ?? undefined,
				metadata: it.metadata,
			}];
		})
		.sort((a, b) => a.schemaId - b.schemaId || compareLower(a.name, b.name));

	for (const idx of idxs) {
		const { metadata, accessMethod } = idx;

		// filter for drizzle only?
		const forPK = metadata.isPrimary && pkIndexIds.has(idx.oid);
		if (!forPK) indexesCount += 1;

		const expr = splitExpressions(metadata.expression);

		const schema = namespacesById.get(idx.schemaId)!;
		const table = tablesById.get(idx.metadata.tableId)!;

		const nonColumnsCount = metadata.columnOrdinals.reduce((acc, it) => {
			if (it === 0) acc += 1;
			return acc;
		}, 0);

		if (expr.length !== nonColumnsCount) {
			throw new Error(
				`expression split doesn't match non-columns count: [${
					metadata.columnOrdinals.join(', ')
				}] '${metadata.expression}':${expr.length}:${nonColumnsCount}`,
			);
		}

		const opts = metadata.options.map((it) => {
			return {
				descending: (it & 1) === 1,
			};
		});

		const res = [] as (({ type: 'expression'; value: string } | { type: 'column'; value: DBColumn }) & {
			options: (typeof opts)[number];
		})[];

		let k = 0;
		for (let i = 0; i < metadata.columnOrdinals.length; i++) {
			const ordinal = metadata.columnOrdinals[i];
			if (ordinal === 0) {
				res.push({
					type: 'expression',
					value: expr[k],
					options: opts[i],
				});
				k += 1;
			} else {
				const column = columnsByPosition.get(columnPosition(metadata.tableId, ordinal));

				if (column?.isHidden) continue;
				if (!column) throw new Error(`missing column: ${metadata.tableId}:${ordinal}`);

				res.push({
					type: 'column',
					value: column,
					options: opts[i],
				});
			}
		}

		const columns = res.map((it) => {
			return {
				asc: !it.options.descending,
				isExpression: it.type === 'expression',
				value: it.type === 'expression' ? it.value : it.value.name, // column name
			} satisfies Index['columns'][number];
		});

		const getUsing = (def: string, accessMethod: string): Index['method'] => {
			const regex = /USING\s+(HASH|CSPANN)/gi;

			let match: RegExpExecArray | null;
			while ((match = regex.exec(def)) !== null) {
				const beforeMatch = def.slice(0, match.index);

				// count how many double quotes before this match
				const quoteCount = (beforeMatch.match(/"/g) || []).length;

				// if even number of quotes - outside quotes
				if (quoteCount % 2 === 0) {
					return match[1].toLowerCase();
				}
			}

			if (accessMethod === 'inverted') return 'gin';

			return 'btree';
		};

		const indexAccessMethod = getUsing(metadata.index_def, accessMethod);

		indexes.push({
			entityType: 'indexes',
			schema: schema.name,
			table: table.name,
			name: idx.name,
			nameExplicit: true,
			method: indexAccessMethod,
			isUnique: metadata.isUnique,
			where: idx.metadata.where,
			columns: columns,
			forPK,
		});
	}

	progressCallback('columns', columnsCount, 'fetching');
	progressCallback('checks', checksCount, 'fetching');
	progressCallback('indexes', indexesCount, 'fetching');
	progressCallback('tables', tableCount, 'fetching');
	progressCallback('views', viewsCount, 'fetching');

	for (const it of columnsList.filter((x) => (x.kind === 'm' || x.kind === 'v') && !x.isHidden)) {
		const view = viewsById.get(it.tableId)!;

		const enumType = it.typeId in groupedEnums
			? groupedEnums[it.typeId]
			: it.typeId in groupedArrEnums
			? groupedArrEnums[it.typeId]
			: null;

		const extraColumnConfig = extraColumnDataTypesByColumn.get(JSON.stringify([view.schema, view.name, it.name]))!;
		let columnTypeMapped = enumType ? enumType.name : columnTypeFor(extraColumnConfig.data_type);
		columnTypeMapped = trimChar(columnTypeMapped, '"');
		for (let i = 0; i < Number(it.dimensions); i++) {
			columnTypeMapped += '[]';
		}

		viewColumns.push({
			schema: view.schema,
			view: view.name,
			name: it.name,
			type: columnTypeMapped,
			notNull: it.notNull,
			dimensions: Number(it.dimensions),
			typeSchema: enumType ? enumType.schema : null,
		});
	}

	for (const view of viewsList) {
		const viewDefinition = viewDefinitionsList.find((it) => it.oid === view.oid);
		const definition = parseViewDefinition(viewDefinition?.definition, viewDefinition?.database ?? '');

		views.push({
			entityType: 'views',
			schema: view.schema,
			name: view.name,
			definition,
			materialized: view.kind === 'm',
			withNoData: null,
		});
	}

	progressCallback('tables', tableCount, 'done');
	progressCallback('columns', columnsCount, 'done');
	progressCallback('indexes', indexesCount, 'done');
	progressCallback('fks', foreignKeysCount, 'done');
	progressCallback('checks', checksCount, 'done');
	progressCallback('views', viewsCount, 'done');

	const resultSchemas = schemas.filter((x) => filter({ type: 'schema', name: x.name }));
	const resultTables = tables.filter((x) => filter({ type: 'table', schema: x.schema, name: x.name }));
	const resultSchemaNames = new Set(resultSchemas.map((it) => it.name));
	// JSON keeps schema and name apart, so no pair of names can collide
	const resultTableKeys = new Set(resultTables.map((it) => JSON.stringify([it.schema, it.name])));
	const inResultTables = (it: { schema: string; table: string }) =>
		resultTableKeys.has(JSON.stringify([it.schema, it.table]));

	const resultEnums = enums.filter((x) => resultSchemaNames.has(x.schema));
	const resultColumns = columns.filter(inResultTables);
	const resultIndexes = indexes.filter(inResultTables);
	const resultPKs = pks.filter(inResultTables);
	const resultFKs = fks.filter(inResultTables);
	const resultChecks = checks.filter(inResultTables);
	const resultSequences = sequences.filter((x) => resultSchemaNames.has(x.schema));
	// TODO: drizzle link
	const resultRoles = roles.filter((x) => filter({ type: 'role', name: x.name }));
	const resultViews = views.filter((x) => filter({ type: 'table', schema: x.schema, name: x.name }));
	const resultViewKeys = new Set(resultViews.map((it) => JSON.stringify([it.schema, it.name])));
	const resultViewColumns = viewColumns.filter((x) => resultViewKeys.has(JSON.stringify([x.schema, x.view])));

	return {
		schemas: resultSchemas,
		tables: resultTables,
		enums: resultEnums,
		columns: resultColumns,
		indexes: resultIndexes,
		pks: resultPKs,
		fks: resultFKs,
		checks: resultChecks,
		sequences: resultSequences,
		roles: resultRoles,
		policies,
		views: resultViews,
		viewColumns: resultViewColumns,
	} satisfies InterimSchema;
};

export const fromDatabaseForDrizzle = async (
	db: DB,
	filter: EntityFilter,
	progressCallback: (stage: IntrospectStage, count: number, status: IntrospectStatus) => void = () => {},
	migrations: {
		table: string;
		schema: string;
	},
) => {
	const res = await fromDatabase(db, filter, progressCallback);

	res.schemas = res.schemas.filter((it) => it.name !== 'public');
	res.indexes = res.indexes.filter((it) => !it.forPK);

	filterMigrationsSchema(res, migrations);

	return res;
};
