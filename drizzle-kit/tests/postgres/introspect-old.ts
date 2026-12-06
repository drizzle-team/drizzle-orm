// A copy of src/dialects/postgres/introspect.ts before introspection was split for Studio and its queries ran in
// parallel. introspect-bench.test.ts times it next to the current version. Delete it together with that comparison.
import camelcase from 'camelcase';
import type { IntrospectStage, IntrospectStatus } from 'src/cli/views';
import type {
	CheckConstraint,
	Enum,
	ForeignKey,
	Index,
	InterimColumn,
	InterimIndex,
	InterimSchema,
	Policy,
	PrimaryKey,
	Privilege,
	Procedure,
	Role,
	Schema,
	Sequence,
	TablePartition,
	TableWithPartition,
	UniqueConstraint,
	View,
	ViewColumn,
} from 'src/dialects/postgres/ddl';
import {
	defaultForColumn,
	isSerialExpression,
	isSystemNamespace,
	parseOnType,
	parseViewDefinition,
	stringFromDatabaseIdentityProperty as parseIdentityProperty,
	wrapRecord,
} from 'src/dialects/postgres/grammar';
import { canonicalParams, proceduresEnabled, type UnsupportedProcedure } from 'src/dialects/postgres/procedures/model';
import type { EntityFilter } from 'src/dialects/pull-utils';
import { filterMigrationsSchema } from 'src/dialects/utils';
import { type DB, escapeSingleQuotes, mapBy, splitExpressions, trimChar } from 'src/utils';

// TODO: tables/schema/entities -> filter: (entity: {type: ... , metadata: ... }) => boolean;
// TODO: since we by default only introspect public

// * convert oid into number in comparisons to prevent issues with different types (string vs number) (pg converts oid to number automatically - pgsql cli returns as string)

// * operators are written as OPERATOR(pg_catalog.=) instead of =, and functions as pg_catalog.lower() instead of lower().
// Postgres looks up an unqualified operator or function by name through the search_path. Anyone who can create objects
// in a schema on that path can add their own `=` or `lower`. It is picked instead of the built-in one when it matches the
// argument types better (the built-in would need an implicit cast, e.g. varchar -> text or an untyped literal), or when
// the search_path lists that schema before pg_catalog. Introspection would then silently return wrong results or run
// someone else's code with our connection's privileges. Qualifying with pg_catalog always picks the built-in, the same
// way Postgres hardened pg_dump (CVE-2018-1058).
//
// OPERATOR() only accepts an operator symbol, so syntax that the parser turns into an operator has to be written as
// that operator:
//   a LIKE b      -> a OPERATOR(pg_catalog.~~) b
//   a NOT LIKE b  -> a OPERATOR(pg_catalog.!~~) b
//   a ILIKE b     -> a OPERATOR(pg_catalog.~~*) b
//   a NOT ILIKE b -> a OPERATOR(pg_catalog.!~~*) b
//   a = ANY (arr) -> a OPERATOR(pg_catalog.=) ANY (arr)
// `OPERATOR(pg_catalog.LIKE)` is a syntax error, LIKE is a keyword and not an operator name.
//
// Has no operator form and needs nothing: IS NULL, IS TRUE/FALSE, AND/OR/NOT and CASE WHEN <condition>.
// Has no operator form but still looks up an operator through the search_path: IN (...) and NOT IN use = / <>,
// BETWEEN uses >= and <=, IS [NOT] DISTINCT FROM and CASE x WHEN y use =. None of them is safe, even for built-in
// types: when the search_path lists a schema before pg_catalog, an operator there with the same argument types wins.
// So they are written out, a list as a typed array: a OPERATOR(pg_catalog.=) ANY ('{r,p}'::pg_catalog."char"[])
// instead of a IN ('r', 'p'). The array is typed so pg_catalog.= matches it exactly, without an implicit cast.

export const fromDatabase = async (
	db: DB,
	filter: EntityFilter = () => true,
	progressCallback: (
		stage: IntrospectStage,
		count: number,
		status: IntrospectStatus,
	) => void = () => {},
	queryCallback: (
		id: string,
		rows: Record<string, unknown>[],
		error: Error | null,
	) => void = () => {},
	// studio does not show procedures, so it skips their query
	options: { procedures?: boolean } = {},
): Promise<InterimSchema & { tables: TableWithPartition[] }> => {
	const schemas: Schema[] = [];
	const enums: Enum[] = [];
	const tables: TableWithPartition[] = [];
	const columns: InterimColumn[] = [];
	const indexes: InterimIndex[] = [];
	const pks: PrimaryKey[] = [];
	const fks: ForeignKey[] = [];
	const uniques: UniqueConstraint[] = [];
	const checks: CheckConstraint[] = [];
	const sequences: Sequence[] = [];
	const roles: Role[] = [];
	const policies: Policy[] = [];
	const privileges: Privilege[] = [];
	const views: View[] = [];
	const viewColumns: ViewColumn[] = [];

	// type OP = {
	// 	oid: number | string;
	// 	name: string;
	// 	default: boolean;
	// };

	type Namespace = {
		oid: number | string;
		name: string;
	};

	// ! Use `pg_catalog` for system tables, functions and operators (Prevent security vulnerabilities - overwriting system tables, functions and operators)
	// ! Do not use `::regnamespace::text` to get schema name, because it does not work with schemas that have uppercase letters (e.g. MySchema -> "MySchema")

	// TODO: potential improvements
	// use pg_catalog.has_table_privilege(pg_class.oid, 'SELECT') for tables
	// --- default access method
	// SHOW default_table_access_method;
	// SELECT current_setting('default_table_access_method') AS default_am;

	const accessMethodsQuery = db.query<{ oid: number | string; name: string }>(
		`SELECT oid, amname as name FROM pg_catalog.pg_am WHERE amtype OPERATOR(pg_catalog.=) 't' ORDER BY pg_catalog.lower(amname);`,
	).then((rows) => {
		queryCallback('accessMethods', rows, null);
		return rows;
	}).catch((err) => {
		queryCallback('accessMethods', [], err);
		throw err;
	});

	const tablespacesQuery = db.query<{
		oid: number | string;
		name: string;
	}>(
		`SELECT oid, spcname as "name" FROM pg_catalog.pg_tablespace ORDER BY pg_catalog.lower(spcname)`,
	).then((rows) => {
		queryCallback('tablespaces', rows, null);
		return rows;
	}).catch((err) => {
		queryCallback('tablespaces', [], err);
		throw err;
	});

	const namespacesQuery = db.query<Namespace>(
		`SELECT oid, nspname as name FROM pg_catalog.pg_namespace ORDER BY pg_catalog.lower(nspname)`,
	)
		.then((rows) => {
			queryCallback('namespaces', rows, null);
			return rows;
		}).catch((err) => {
			queryCallback('namespaces', [], err);
			throw err;
		});

	const [ams, tablespaces, namespaces] = await Promise.all([
		accessMethodsQuery,
		tablespacesQuery,
		namespacesQuery,
	]);

	const { other: filteredNamespaces } = namespaces.reduce<{ system: Namespace[]; other: Namespace[] }>(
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

	// lists are compared with `OPERATOR(pg_catalog.=) ANY (<typed array>)` instead of `IN (...)`, see the top of the file
	const filteredNamespacesArraySQL = filteredNamespaces.length > 0
		? `ARRAY[${filteredNamespaces.map((ns) => `'${escapeSingleQuotes(ns.name)}'`).join(',')}]::pg_catalog.name[]`
		: '';

	schemas.push(...filteredNamespaces.map<Schema>((it) => ({ entityType: 'schemas', name: it.name })));

	// TABLES

	type TableListItem = {
		oid: number | string;
		schema: string;
		name: string;
		/* r - table, p - partitioned table, v - view, m - materialized view */
		kind: 'r' | 'p' | 'v' | 'm';
		accessMethod: number | string;
		options: string[] | null;
		rlsEnabled: boolean;
		tablespaceid: number | string;
		definition: string | null;

		partitionBy: string | null; // partitioned table definition (e.g. RANGE (column1, column2))
		partitionsCount: number; // number of direct partitions of a partitioned table
	};
	progressCallback('tables', 0, 'fetching');
	const tablesList = filteredNamespacesArraySQL
		? await db
			.query<TableListItem>(`
			SELECT
				pg_class.oid,
				pg_namespace.nspname as "schema",
				pg_class.relname AS "name",
				pg_class.relkind::text AS "kind",
				pg_class.relam as "accessMethod",
				pg_class.reloptions::text[] as "options",
				pg_class.reltablespace as "tablespaceid",
				pg_class.relrowsecurity AS "rlsEnabled",
				CASE
					WHEN pg_class.relkind OPERATOR(pg_catalog.=) 'v' OR pg_class.relkind OPERATOR(pg_catalog.=) 'm'
						THEN pg_catalog.pg_get_viewdef(pg_class.oid, true)
					ELSE null
				END as "definition",
				CASE
					WHEN pg_class.relkind OPERATOR(pg_catalog.=) 'p'
						THEN pg_catalog.pg_get_partkeydef(pg_class.oid)
					ELSE null
				END as "partitionBy",
				CASE
					WHEN pg_class.relkind OPERATOR(pg_catalog.=) 'p'
						THEN (
							SELECT pg_catalog.count(*)::int FROM pg_catalog.pg_inherits
							WHERE inhparent OPERATOR(pg_catalog.=) pg_class.oid
						)
					ELSE 0
				END as "partitionsCount"
			FROM
				pg_catalog.pg_class
			JOIN pg_catalog.pg_namespace ON pg_namespace.oid OPERATOR(pg_catalog.=) pg_class.relnamespace
			WHERE
				pg_class.relkind OPERATOR(pg_catalog.=) ANY ('{r,p,v,m}'::pg_catalog."char"[])
				-- partitions are fetched on demand
				AND NOT pg_class.relispartition
				AND pg_namespace.nspname OPERATOR(pg_catalog.=) ANY (${filteredNamespacesArraySQL})
			ORDER BY pg_catalog.lower(pg_namespace.nspname), pg_catalog.lower(pg_class.relname);
		`).then((rows) => {
				queryCallback('tables', rows, null);
				return rows;
			}).catch((err) => {
				queryCallback('tables', [], err);
				throw err;
			})
		: [] as TableListItem[];

	const viewsList = tablesList.filter((it) => {
		it.schema = trimChar(it.schema, '"'); // when camel case name e.x. mySchema -> it gets wrapped to "mySchema"
		return it.kind === 'v' || it.kind === 'm';
	});

	const filteredTables = tablesList.filter((it) => {
		it.schema = trimChar(it.schema, '"'); // when camel case name e.x. mySchema -> it gets wrapped to "mySchema"
		return it.kind === 'r' || it.kind === 'p';
	});

	const filteredTableIds = filteredTables.map((it) => it.oid);
	const viewsIds = viewsList.map((it) => it.oid);
	const filteredViewsAndTableIds = [...filteredTableIds, ...viewsIds];

	const filterByTableIds = filteredTableIds.length > 0 ? `'{${filteredTableIds.join(',')}}'::pg_catalog.oid[]` : '';
	const filterByTableAndViewIds = filteredViewsAndTableIds.length > 0
		? `'{${filteredViewsAndTableIds.join(',')}}'::pg_catalog.oid[]`
		: '';

	for (const table of filteredTables) {
		tables.push({
			entityType: 'tables',
			schema: trimChar(table.schema, "'"),
			name: table.name,
			isRlsEnabled: table.rlsEnabled,
			partitionBy: table.partitionBy,
			partitionsCount: Number(table.partitionsCount),
		});
	}
	progressCallback('tables', tables.length, 'done');

	type EnumListItem = {
		oid: number | string;
		name: string;
		schema: string;
		arrayTypeId: number | string;
		ordinality: number;
		value: string;
	};
	progressCallback('enums', 0, 'fetching');
	const enumsQuery = filteredNamespacesArraySQL
		? db
			.query<EnumListItem>(`SELECT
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
				AND nspname OPERATOR(pg_catalog.=) ANY (${filteredNamespacesArraySQL})
			ORDER BY pg_type.oid, pg_enum.enumsortorder
		`).then((rows) => {
				queryCallback('enums', rows, null);
				return rows;
			}).catch((err) => {
				queryCallback('enums', [], err);
				throw err;
			})
		: [] as EnumListItem[];

	// defaults of table columns, serials are detected from them too, adrelid = tableid
	const defaultsQuery = db
		.query<{
			tableId: number | string;
			ordinality: number;
			expression: string;
		}>(`SELECT
				adrelid as "tableId",
				adnum as "ordinality",
				pg_catalog.pg_get_expr(adbin, adrelid) as "expression"
			FROM
				pg_catalog.pg_attrdef
			WHERE ${filterByTableIds ? ` adrelid OPERATOR(pg_catalog.=) ANY (${filterByTableIds})` : 'false'}
		`).then((rows) => {
			queryCallback('defaults', rows, null);
			return rows;
		}).catch((err) => {
			queryCallback('defaults', [], err);
			throw err;
		});

	type SequenceListItem = {
		schema: string;
		oid: number | string;
		name: string;
		startWith: string;
		minValue: string;
		maxValue: string;
		incrementBy: string;
		cycle: boolean;
		cacheSize: number;
		isOwned: boolean; // true when a column owns the sequence: serial or identity
	};
	const sequencesQuery = filteredNamespacesArraySQL
		? db.query<SequenceListItem>(`SELECT 
			nspname as "schema",
			relname as "name",
			seqrelid as "oid",
			seqstart as "startWith", 
			seqmin as "minValue", 
			seqmax as "maxValue", 
			seqincrement as "incrementBy", 
			seqcycle as "cycle", 
			seqcache as "cacheSize",
			EXISTS (
				SELECT 1 FROM pg_catalog.pg_depend dep
				WHERE dep.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_class'::pg_catalog.regclass
					AND dep.objid OPERATOR(pg_catalog.=) seqrelid
					AND dep.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_class'::pg_catalog.regclass
					-- a - auto dependency of a serial, i - internal dependency of an identity column
					AND dep.deptype OPERATOR(pg_catalog.=) ANY ('{a,i}'::pg_catalog."char"[])
			) as "isOwned"
		FROM pg_catalog.pg_sequence
		JOIN pg_catalog.pg_class ON pg_sequence.seqrelid OPERATOR(pg_catalog.=) pg_class.oid
		JOIN pg_catalog.pg_namespace ON pg_namespace.oid OPERATOR(pg_catalog.=) pg_class.relnamespace
		WHERE nspname OPERATOR(pg_catalog.=) ANY (${filteredNamespacesArraySQL})
		ORDER BY pg_catalog.lower(nspname), pg_catalog.lower(relname);
	`).then((rows) => {
				queryCallback('sequences', rows, null);
				return rows;
			}).catch((err) => {
				queryCallback('sequences', [], err);
				throw err;
			})
		: [] as SequenceListItem[];

	// I'm not yet aware of how we handle policies down the pipeline for push,
	// and since postgres does not have any default policies, we can safely fetch all of them for now
	// and filter them out in runtime, simplifying filterings
	progressCallback('policies', 0, 'fetching');
	const policiesQuery = db.query<
		{
			schema: string;
			table: string;
			name: string;
			as: Policy['as'];
			to: string | string[];
			for: Policy['for'];
			using: string | undefined | null;
			withCheck: string | undefined | null;
		}
	>(`SELECT 
			schemaname as "schema", 
			tablename as "table", 
			policyname as "name", 
			permissive as "as", 
			roles as "to", 
			cmd as "for", 
			qual as "using", 
			with_check as "withCheck" 
		FROM pg_catalog.pg_policies
		ORDER BY
			pg_catalog.lower(schemaname),
			pg_catalog.lower(tablename),
			pg_catalog.lower(policyname);
	`).then((rows) => {
		queryCallback('policies', rows, null);
		return rows;
	}).catch((err) => {
		queryCallback('policies', [], err);
		throw err;
	});

	const rolesQuery = db.query<
		{
			rolname: string;
			rolsuper: boolean;
			rolinherit: boolean;
			rolcreaterole: boolean;
			rolcreatedb: boolean;
			rolcanlogin: boolean;
			rolreplication: boolean;
			rolconnlimit: number;
			rolvaliduntil: string | null;
			rolbypassrls: boolean;
		}
	>(
		`SELECT
			rolname,
			rolsuper,
			rolinherit,
			rolcreaterole,
			rolcreatedb,
			rolcanlogin,
			rolreplication,
			rolconnlimit,
			rolvaliduntil::text,
			rolbypassrls
		FROM pg_catalog.pg_roles
		ORDER BY pg_catalog.lower(rolname);`,
	).then((rows) => {
		queryCallback('roles', rows, null);
		return rows;
	}).catch((error) => {
		queryCallback('roles', [], error);
		throw error;
	});

	type PrivilegeListItem = {
		grantor: string;
		grantee: string;
		schema: string;
		table: string;
		type: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE' | 'REFERENCES' | 'TRIGGER';
		isGrantable: boolean;
	};
	const privilegesQuery = filteredNamespacesArraySQL
		? db.query<PrivilegeListItem>(`
		SELECT
			grantor,
			grantee,
			table_schema AS "schema",
			table_name AS "table",
			privilege_type AS "type",
			is_grantable OPERATOR(pg_catalog.=) 'YES' AS "isGrantable"
		FROM information_schema.role_table_grants
		JOIN pg_catalog.pg_namespace ON nspname OPERATOR(pg_catalog.=) table_schema
		JOIN pg_catalog.pg_class ON relnamespace OPERATOR(pg_catalog.=) pg_namespace.oid AND relname OPERATOR(pg_catalog.=) table_name
		WHERE ${filterByTableIds ? ` pg_class.oid OPERATOR(pg_catalog.=) ANY (${filterByTableIds})` : 'false'}
		ORDER BY
			pg_catalog.lower(table_schema),
			pg_catalog.lower(table_name),
			pg_catalog.lower(grantee);
	`).then((rows) => {
				queryCallback('privileges', rows, null);
				return rows;
			}).catch((error) => {
				queryCallback('privileges', [], error);
				throw error;
			})
		: [] as PrivilegeListItem[];

	progressCallback('fks', 0, 'fetching');
	progressCallback('checks', 0, 'fetching');
	const constraintsQuery = db.query<{
		oid: number | string;
		schemaId: number | string;
		tableId: number | string;
		name: string;
		type: 'p' | 'u' | 'c'; // p - primary key, u - unique, c - check
		definition: string;
		indexId: number | string;
		columnsOrdinals: number[];
	}>(`
		SELECT
			oid,
			connamespace AS "schemaId",
			conrelid AS "tableId",
			conname AS "name",
			contype::text AS "type", 
			pg_catalog.pg_get_constraintdef(oid) AS "definition",
			conindid AS "indexId",
			conkey AS "columnsOrdinals"
		FROM
			pg_catalog.pg_constraint
		WHERE ${filterByTableIds ? ` conrelid OPERATOR(pg_catalog.=) ANY (${filterByTableIds})` : 'false'}
			AND contype OPERATOR(pg_catalog.=) ANY ('{p,u,c}'::pg_catalog."char"[])
		ORDER BY conrelid, contype, pg_catalog.lower(conname);
  `).then((rows) => {
		queryCallback('constraints', rows, null);
		return rows;
	}).catch((err) => {
		queryCallback('constraints', [], err);
		throw err;
	});

	const fksQuery = db.query<{
		schema: string;
		table: string;
		name: string;
		columns: string[];
		schemaTo: string;
		tableTo: string;
		columnsTo: string[];
		onUpdate: 'a' | 'd' | 'r' | 'c' | 'n';
		onDelete: 'a' | 'd' | 'r' | 'c' | 'n';
	}>(`
		SELECT
			nsp.nspname AS "schema",
			cls.relname AS "table",
			con.conname AS "name",
			ARRAY(
				SELECT attr.attname::text
				FROM pg_catalog.unnest(con.conkey) WITH ORDINALITY AS key(attnum, ordinality)
				JOIN pg_catalog.pg_attribute attr
					ON attr.attrelid OPERATOR(pg_catalog.=) con.conrelid AND attr.attnum OPERATOR(pg_catalog.=) key.attnum
				ORDER BY key.ordinality
			) AS "columns",
			nsp_to.nspname AS "schemaTo",
			cls_to.relname AS "tableTo",
			ARRAY(
				SELECT attr.attname::text
				FROM pg_catalog.unnest(con.confkey) WITH ORDINALITY AS key(attnum, ordinality)
				JOIN pg_catalog.pg_attribute attr
					ON attr.attrelid OPERATOR(pg_catalog.=) con.confrelid AND attr.attnum OPERATOR(pg_catalog.=) key.attnum
				ORDER BY key.ordinality
			) AS "columnsTo",
			con.confupdtype::text AS "onUpdate",
			con.confdeltype::text AS "onDelete"
		FROM
			pg_catalog.pg_constraint con
		JOIN pg_catalog.pg_class cls ON cls.oid OPERATOR(pg_catalog.=) con.conrelid
		JOIN pg_catalog.pg_namespace nsp ON nsp.oid OPERATOR(pg_catalog.=) cls.relnamespace
		JOIN pg_catalog.pg_class cls_to ON cls_to.oid OPERATOR(pg_catalog.=) con.confrelid
		JOIN pg_catalog.pg_namespace nsp_to ON nsp_to.oid OPERATOR(pg_catalog.=) cls_to.relnamespace
		WHERE ${filterByTableIds ? ` con.conrelid OPERATOR(pg_catalog.=) ANY (${filterByTableIds})` : 'false'}
			AND con.contype OPERATOR(pg_catalog.=) 'f'
			-- a foreign key to a partitioned table also has a row for each partition, only the row of the parent is needed
			AND NOT cls_to.relispartition
		ORDER BY con.conrelid, pg_catalog.lower(con.conname);
	`).then((rows) => {
		queryCallback('fks', rows, null);
		return rows;
	}).catch((err) => {
		queryCallback('fks', [], err);
		throw err;
	});

	// for serials match with pg_attrdef via attrelid(tableid)+adnum(ordinal position), for enums with pg_enum above
	progressCallback('columns', 0, 'fetching');

	// Sequence join (`seq`): the sequence backing each column, at most one row per column.
	// - A join instead of a per-column subquery: the subquery ran once per column and was slow.
	// - pg_sequence is joined as a filter only: it keeps dependencies whose dependent object is a sequence.
	// - classid/refclassid are pinned to pg_class because OIDs are unique only per catalog.
	//   refclassid is also the leading column of the pg_depend index; without it every lookup is a scan.
	// - deptype 'a' is a serial's owned sequence, 'i' is an identity's internal sequence.
	//   When a column has both, the identity sequence wins (see ORDER BY).
	// - The filter falls back to 'false' when there are no tables: the outer query returns no rows then either.
	const columnsQuery = db.query<{
		tableId: number | string;
		kind: 'r' | 'p' | 'v' | 'm';
		name: string;
		ordinality: number;
		notNull: boolean;
		type: string;
		dimensions: number;
		typeId: number | string;
		/* s - stored */
		generatedType: 's' | '';
		/*
		'a' for GENERATED ALWAYS
		'd' for GENERATED BY DEFAULT
		*/
		identityType: 'a' | 'd' | '';
		seqId: number | string | null;
	}>(`SELECT
			attrelid AS "tableId",
			relkind::text AS "kind",
			attname AS "name",
			attnum AS "ordinality",
			attnotnull AS "notNull",
			CASE 
        		WHEN attndims OPERATOR(pg_catalog.>) 0 THEN attndims
        		-- An array type defaults to 1 dimension. A domain over an array and the vector types of the catalog are in this category too, and their type text has no brackets.
        		WHEN t.typcategory OPERATOR(pg_catalog.=) 'A' AND pg_catalog.format_type(atttypid, atttypmod) OPERATOR(pg_catalog.~~) '%[]' THEN 1
        		ELSE 0
    		END as "dimensions",
			atttypid as "typeId",
			attgenerated::text as "generatedType", 
			attidentity::text as "identityType",
			pg_catalog.format_type(atttypid, atttypmod) as "type",
			seq.objid as "seqId"
		FROM
			pg_catalog.pg_attribute attr
			JOIN pg_catalog.pg_class cls ON cls.oid OPERATOR(pg_catalog.=) attr.attrelid
			JOIN pg_catalog.pg_type t ON t.oid OPERATOR(pg_catalog.=) attr.atttypid
			LEFT JOIN (
				SELECT DISTINCT ON (d.refobjid, d.refobjsubid) d.refobjid, d.refobjsubid, d.objid
				FROM
					pg_catalog.pg_depend d
					JOIN pg_catalog.pg_sequence s ON s.seqrelid OPERATOR(pg_catalog.=) d.objid
				WHERE
					d.classid OPERATOR(pg_catalog.=) 'pg_catalog.pg_class'::pg_catalog.regclass
					AND d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_class'::pg_catalog.regclass
					AND d.deptype OPERATOR(pg_catalog.=) ANY ('{a,i}'::pg_catalog."char"[])
					AND ${filterByTableIds ? `d.refobjid OPERATOR(pg_catalog.=) ANY (${filterByTableIds})` : 'false'}
				ORDER BY d.refobjid, d.refobjsubid, (d.deptype OPERATOR(pg_catalog.=) 'i') DESC, d.objid
			) seq
			ON seq.refobjid OPERATOR(pg_catalog.=) attr.attrelid
				AND seq.refobjsubid OPERATOR(pg_catalog.=) attr.attnum
		WHERE
			${filterByTableAndViewIds ? ` attrelid OPERATOR(pg_catalog.=) ANY (${filterByTableAndViewIds})` : 'false'}
			AND attnum OPERATOR(pg_catalog.>) 0
			AND attisdropped OPERATOR(pg_catalog.=) FALSE
		ORDER BY attnum;
	`).then((rows) => {
		queryCallback('columns', rows, null);
		return rows;
	}).catch((err) => {
		queryCallback('columns', [], err);
		throw err;
	});

	const [
		enumsList,
		defaultsList,
		sequencesList,
		policiesList,
		rolesList,
		privilegesList,
		constraintsList,
		fksList,
		columnsList,
	] = await Promise
		.all([
			enumsQuery,
			defaultsQuery,
			sequencesQuery,
			policiesQuery,
			rolesQuery,
			privilegesQuery,
			constraintsQuery,
			fksQuery,
			columnsQuery,
		]);

	const columnPosition = (tableId: number | string, ordinality: number) => `${Number(tableId)}:${ordinality}`;

	const tablesById = mapBy(tablesList, (it) => Number(it.oid));
	const viewsById = mapBy(viewsList, (it) => Number(it.oid));
	const sequencesById = mapBy(sequencesList, (it) => Number(it.oid));
	const defaultsByPosition = mapBy(defaultsList, (it) => columnPosition(it.tableId, it.ordinality));
	const columnsByPosition = mapBy(columnsList, (it) => columnPosition(it.tableId, it.ordinality));
	const singleColumnConstraintsByPosition = (type: 'u' | 'p') =>
		mapBy(
			constraintsList.filter((it) => it.type === type && it.columnsOrdinals.length === 1),
			(it) => columnPosition(it.tableId, it.columnsOrdinals[0]),
		);
	const uniquesByPosition = singleColumnConstraintsByPosition('u');
	const pksByPosition = singleColumnConstraintsByPosition('p');
	const uniqueIndexIds = new Set(constraintsList.filter((it) => it.type === 'u').map((it) => Number(it.indexId)));
	const pkIndexIds = new Set(constraintsList.filter((it) => it.type === 'p').map((it) => Number(it.indexId)));

	const groupedEnums = enumsList.reduce((acc, it) => {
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
	}, {} as Record<number | string, { oid: number | string; schema: string; name: string; values: string[] }>);

	const groupedArrEnums = enumsList.reduce((acc, it) => {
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
	}, {} as Record<number | string, { oid: number | string; schema: string; name: string; values: string[] }>);

	for (const it of Object.values(groupedEnums)) {
		enums.push({
			entityType: 'enums',
			schema: it.schema,
			name: it.name,
			values: it.values,
		});
	}
	progressCallback('enums', enums.length, 'done');

	for (const seq of sequencesList) {
		if (seq.isOwned) {
			// TODO: add type field to sequence in DDL
			// skip fo sequences or identity columns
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
			cycle: seq.cycle,
			cacheSize: Number(parseIdentityProperty(seq.cacheSize) ?? 1),
		});
	}

	for (const dbRole of rolesList) {
		roles.push({
			entityType: 'roles',
			name: dbRole.rolname,
			superuser: dbRole.rolsuper,
			inherit: dbRole.rolinherit,
			createRole: dbRole.rolcreaterole,
			createDb: dbRole.rolcreatedb,
			canLogin: dbRole.rolcanlogin,
			replication: dbRole.rolreplication,
			connLimit: dbRole.rolconnlimit,
			password: null,
			validUntil: dbRole.rolvaliduntil,
			bypassRls: dbRole.rolbypassrls,
		});
	}

	for (const privilege of privilegesList) {
		privileges.push({
			entityType: 'privileges',
			grantor: privilege.grantor,
			grantee: privilege.grantee,
			schema: privilege.schema,
			table: privilege.table,
			type: privilege.type,
			isGrantable: privilege.isGrantable,
		});
	}

	for (const it of policiesList) {
		policies.push({
			entityType: 'policies',
			schema: it.schema,
			table: it.table,
			name: it.name,
			as: it.as,
			for: it.for,
			roles: typeof it.to === 'string' ? it.to.slice(1, -1).split(',') : it.to,
			using: it.using ?? null,
			withCheck: it.withCheck ?? null,
		});
	}
	progressCallback('policies', policies.length, 'done');

	type DBColumn = (typeof columnsList)[number];

	// supply serials
	for (const column of columnsList.filter((x) => x.kind === 'r' || x.kind === 'p')) {
		const type = column.type;

		if (!(type === 'smallint' || type === 'bigint' || type === 'integer')) {
			continue;
		}

		const expr = defaultsByPosition.get(columnPosition(column.tableId, column.ordinality));

		if (expr) {
			const table = tablesById.get(Number(column.tableId))!;
			const isSerial = isSerialExpression(expr.expression, table.schema);
			column.type = isSerial ? type === 'bigint' ? 'bigserial' : type === 'integer' ? 'serial' : 'smallserial' : type;
		}
	}

	for (const column of columnsList.filter((x) => x.kind === 'r' || x.kind === 'p')) {
		const table = tablesById.get(Number(column.tableId))!;

		// supply enums
		const enumType = column.typeId in groupedEnums
			? groupedEnums[column.typeId]
			: column.typeId in groupedArrEnums
			? groupedArrEnums[column.typeId]
			: null;

		let columnTypeMapped = enumType ? enumType.name : column.type.replaceAll('[]', '');

		columnTypeMapped = columnTypeMapped
			.replace(/\bcharacter varying\b/, 'varchar')
			.replace(/ without time zone\b/, '')
			// .replace(' with time zone', '')
			// .replace("timestamp without time zone", "timestamp")
			.replace(/\bcharacter\b/, 'char')
			.replace(/\bgeometry\(Point\b/, 'geometry(point');

		columnTypeMapped = trimChar(columnTypeMapped, '"');

		const columnDefault = defaultsByPosition.get(columnPosition(column.tableId, column.ordinality));

		const defaultValue = defaultForColumn(
			columnTypeMapped,
			columnDefault?.expression,
			column.dimensions,
			Boolean(enumType),
		);

		const unique = uniquesByPosition.get(columnPosition(column.tableId, column.ordinality)) ?? null;
		const pk = pksByPosition.get(columnPosition(column.tableId, column.ordinality)) ?? null;

		const sequence = column.seqId
			? sequencesById.get(Number(column.seqId))
			: null;

		columns.push({
			entityType: 'columns',
			schema: table.schema,
			table: table.name,
			name: column.name,
			type: columnTypeMapped,
			typeSchema: enumType ? enumType.schema ?? 'public' : null,
			dimensions: column.dimensions,
			default: column.generatedType === 's' ? null : defaultValue,
			unique: !!unique,
			uniqueName: unique ? unique.name : null,
			uniqueNullsNotDistinct: unique?.definition.includes('NULLS NOT DISTINCT') ?? false,
			notNull: column.notNull,
			pk: pk !== null,
			pkName: pk !== null ? pk.name : null,
			generated: column.generatedType === 's' && columnDefault?.expression
				? { type: 'stored', as: columnDefault.expression }
				: null,
			identity: column.identityType !== '' && sequence
				? {
					type: column.identityType === 'a' ? 'always' : 'byDefault',
					name: sequence.name,
					increment: parseIdentityProperty(sequence.incrementBy),
					minValue: parseIdentityProperty(sequence.minValue),
					maxValue: parseIdentityProperty(sequence.maxValue),
					startWith: parseIdentityProperty(sequence.startWith),
					cycle: sequence.cycle,
					cache: Number(parseIdentityProperty(sequence.cacheSize)),
				}
				: null,
		});
	}
	progressCallback('columns', columns.length, 'done');

	for (const unique of constraintsList.filter((it) => it.type === 'u')) {
		const table = tablesById.get(Number(unique.tableId))!;

		const columns = unique.columnsOrdinals.map((it) => {
			const column = columnsByPosition.get(columnPosition(unique.tableId, it))!;
			return column.name;
		});

		uniques.push({
			entityType: 'uniques',
			schema: table.schema,
			table: table.name,
			name: unique.name,
			nameExplicit: true,
			columns,
			nullsNotDistinct: unique.definition.includes('NULLS NOT DISTINCT'),
		});
	}

	for (const pk of constraintsList.filter((it) => it.type === 'p')) {
		const table = tablesById.get(Number(pk.tableId))!;

		const columns = pk.columnsOrdinals.map((it) => {
			const column = columnsByPosition.get(columnPosition(pk.tableId, it))!;
			return column.name;
		});

		pks.push({
			entityType: 'pks',
			schema: table.schema,
			table: table.name,
			name: pk.name,
			columns,
			nameExplicit: true,
		});
	}

	for (const fk of fksList) {
		fks.push({
			entityType: 'fks',
			schema: fk.schema,
			table: fk.table,
			name: fk.name,
			nameExplicit: true,
			columns: fk.columns,
			tableTo: fk.tableTo,
			schemaTo: fk.schemaTo,
			columnsTo: fk.columnsTo,
			onUpdate: parseOnType(fk.onUpdate),
			onDelete: parseOnType(fk.onDelete),
		});
	}
	progressCallback('fks', fks.length, 'done');

	for (const check of constraintsList.filter((it) => it.type === 'c')) {
		const table = tablesById.get(Number(check.tableId))!;

		checks.push({
			entityType: 'checks',
			schema: table.schema,
			table: table.name,
			name: check.name,
			value: check.definition.startsWith('CHECK (') ? check.definition.slice(7, -1) : check.definition,
		});
	}
	progressCallback('checks', checks.length, 'done');

	type IndexMetadata = {
		tableId: number;
		expression: string | null;
		where: string;
		columnOrdinals: number[];
		opclasses: { oid: number | string; access_method_name: string; op_class_name: string; default: boolean }[];
		options: number[];
		isUnique: boolean;
		isPrimary: boolean;
	};

	const idxs = await db.query<{
		oid: number | string;
		schema: string;
		name: string;
		accessMethod: string;
		with?: string[];
		// string - aws-data-api
		// object - regular pg
		metadata: IndexMetadata | string;
	}>(`
      SELECT
        pg_class.oid,
        nspname as "schema",
        relname AS "name",
        am.amname AS "accessMethod",
        reloptions AS "with",
        pg_catalog.row_to_json(metadata.*) as "metadata"
      FROM
        pg_catalog.pg_class
      JOIN pg_catalog.pg_am am ON am.oid OPERATOR(pg_catalog.=) pg_class.relam
	  JOIN pg_catalog.pg_namespace nsp ON nsp.oid OPERATOR(pg_catalog.=) pg_class.relnamespace
      JOIN LATERAL (
        SELECT
          pg_catalog.pg_get_expr(indexprs, indrelid) AS "expression",
          pg_catalog.pg_get_expr(indpred, indrelid) AS "where",
          indrelid::int AS "tableId",
          indkey::int[] as "columnOrdinals",
          indoption::int[] as "options",
          indisunique as "isUnique",
          indisprimary as "isPrimary",
		  array(
			SELECT
			  pg_catalog.json_build_object(
				'oid', opclass.oid,
				'access_method_name', pg_am.amname,
				'op_class_name', pg_opclass.opcname,
				'default', pg_opclass.opcdefault
			  )
			FROM
			  pg_catalog.unnest(indclass) WITH ORDINALITY AS opclass(oid, ordinality)
			JOIN pg_catalog.pg_opclass ON opclass.oid OPERATOR(pg_catalog.=) pg_opclass.oid
			JOIN pg_catalog.pg_am ON pg_opclass.opcmethod OPERATOR(pg_catalog.=) pg_am.oid
			ORDER BY opclass.ordinality
		  ) as "opclasses"
        FROM
          pg_catalog.pg_index
        WHERE
          pg_index.indexrelid OPERATOR(pg_catalog.=) pg_class.oid
      ) metadata ON TRUE
      WHERE
        relkind OPERATOR(pg_catalog.=) ANY ('{i,I}'::pg_catalog."char"[])
		AND ${
		filterByTableIds ? `metadata."tableId"::pg_catalog.oid OPERATOR(pg_catalog.=) ANY (${filterByTableIds})` : 'false'
	}
	  ORDER BY pg_catalog.lower(nspname), pg_catalog.lower(relname);
    `).then((rows) => {
		queryCallback('indexes', rows, null);
		return rows;
	}).catch((err) => {
		queryCallback('indexes', [], err);
		throw err;
	});

	for (const idx of idxs) {
		const metadata: IndexMetadata = typeof idx.metadata === 'string' ? JSON.parse(idx.metadata) : idx.metadata;

		// filter for drizzle only?
		const forUnique = metadata.isUnique
			&& uniqueIndexIds.has(Number(idx.oid));
		const forPK = metadata.isPrimary
			&& pkIndexIds.has(Number(idx.oid));

		const expr = splitExpressions(metadata.expression);

		const table = tablesById.get(Number(metadata.tableId))!;
		const nonColumnsCount = metadata.columnOrdinals.reduce((acc, it) => {
			if (it === 0) acc += 1;
			return acc;
		}, 0);

		if (expr.length !== nonColumnsCount) {
			throw new Error(
				`expression split doesn't match non-columns count: [${
					metadata.columnOrdinals.join(
						', ',
					)
				}] '${metadata.expression}':${expr.length}:${nonColumnsCount}`,
			);
		}

		const opts = metadata.options.map((it) => {
			return {
				descending: (it & 1) === 1,
				nullsFirst: (it & 2) === 2,
			};
		});

		const res = [] as (
			& (
				| { type: 'expression'; value: string }
				| { type: 'column'; value: DBColumn }
			)
			& { options: (typeof opts)[number]; opclass: { op_class_name: string; default: boolean } }
		)[];

		let k = 0;
		for (let i = 0; i < metadata.columnOrdinals.length; i++) {
			const ordinal = metadata.columnOrdinals[i];
			if (ordinal === 0) {
				res.push({
					type: 'expression',
					value: expr[k],
					options: opts[i],
					opclass: metadata.opclasses[i],
				});
				k += 1;
			} else {
				const column = columnsByPosition.get(columnPosition(metadata.tableId, ordinal));
				if (!column) throw new Error(`missing column: ${metadata.tableId}:${ordinal}`);

				// ! options and opclass can be undefined when index have "INCLUDE" columns (columns from "INCLUDE" don't have options and opclass)
				const options = opts[i] as typeof opts[number] | undefined;
				const opclass = metadata.opclasses[i] as { op_class_name: string; default: boolean } | undefined;
				if (options && opclass) {
					res.push({
						type: 'column',
						value: column,
						options: opts[i],
						opclass: metadata.opclasses[i],
					});
				}
			}
		}

		const columns = res.map((it) => {
			return {
				asc: !it.options.descending,
				nullsFirst: it.options.nullsFirst,
				opclass: it.opclass.default ? null : {
					name: it.opclass.op_class_name,
					default: it.opclass.default,
				},
				isExpression: it.type === 'expression',
				value: it.type === 'expression' ? it.value : it.value.name, // column name
			} satisfies Index['columns'][number];
		});

		indexes.push({
			entityType: 'indexes',
			schema: idx.schema,
			table: table.name,
			name: idx.name,
			nameExplicit: true,
			method: idx.accessMethod,
			isUnique: metadata.isUnique,
			with: idx.with?.join(', ') ?? '',
			where: metadata.where,
			columns: columns,
			forUnique,
			forPK,
		});
	}
	progressCallback('indexes', indexes.length, 'done');

	for (const it of columnsList.filter((x) => x.kind === 'm' || x.kind === 'v')) {
		const view = viewsById.get(Number(it.tableId))!;

		const typeDimensions = it.type.split('[]').length - 1;
		const enumType = it.typeId in groupedEnums
			? groupedEnums[it.typeId]
			: it.typeId in groupedArrEnums
			? groupedArrEnums[it.typeId]
			: null;

		let columnTypeMapped = enumType ? enumType.name : it.type.replace('[]', '');
		columnTypeMapped = trimChar(columnTypeMapped, '"');
		if (columnTypeMapped.startsWith('numeric(')) {
			columnTypeMapped = columnTypeMapped.replace(',', ', ');
		}

		columnTypeMapped = columnTypeMapped
			.replace(/\bcharacter varying\b/, 'varchar')
			.replace(/ without time zone\b/, '')
			// .replace("timestamp without time zone", "timestamp")
			.replace(/\bcharacter\b/, 'char')
			.replace('geometry(Point)', 'geometry(point)');

		columnTypeMapped += '[]'.repeat(it.dimensions);

		viewColumns.push({
			schema: view.schema,
			view: view.name,
			name: it.name,
			type: columnTypeMapped,
			typeDimensions,
			notNull: it.notNull,
			dimensions: it.dimensions,
			typeSchema: enumType ? enumType.schema : null,
		});
	}

	for (const view of viewsList) {
		const accessMethod = Number(view.accessMethod) === 0
			? null
			: ams.find((it) => Number(it.oid) === Number(view.accessMethod));
		const tablespace = Number(view.tablespaceid) === 0
			? null
			: tablespaces.find((it) => Number(it.oid) === Number(view.tablespaceid))!.name;

		const definition = parseViewDefinition(view.definition);
		const withOpts = wrapRecord(
			view.options?.reduce((acc, it) => {
				const opt = it.split('=');
				if (opt.length !== 2) {
					throw new Error(`Unexpected view option: ${it}`);
				}

				const key = camelcase(opt[0].trim());
				const value = opt[1].trim();
				acc[key] = value;
				return acc;
			}, {} as Record<string, string>) ?? {},
		);

		const opts = {
			checkOption: withOpts.literal('checkOption', ['local', 'cascaded']),
			securityBarrier: withOpts.bool('securityBarrier'),
			securityInvoker: withOpts.bool('securityInvoker'),
			fillfactor: withOpts.num('fillfactor'),
			toastTupleTarget: withOpts.num('toastTupleTarget'),
			parallelWorkers: withOpts.num('parallelWorkers'),
			autovacuumEnabled: withOpts.bool('autovacuumEnabled'),
			vacuumIndexCleanup: withOpts.literal('vacuumIndexCleanup', ['auto', 'on', 'off']),
			vacuumTruncate: withOpts.bool('vacuumTruncate'),
			autovacuumVacuumThreshold: withOpts.num('autovacuumVacuumThreshold'),
			autovacuumVacuumScaleFactor: withOpts.num('autovacuumVacuumScaleFactor'),
			autovacuumVacuumCostDelay: withOpts.num('autovacuumVacuumCostDelay'),
			autovacuumVacuumCostLimit: withOpts.num('autovacuumVacuumCostLimit'),
			autovacuumFreezeMinAge: withOpts.num('autovacuumFreezeMinAge'),
			autovacuumFreezeMaxAge: withOpts.num('autovacuumFreezeMaxAge'),
			autovacuumFreezeTableAge: withOpts.num('autovacuumFreezeTableAge'),
			autovacuumMultixactFreezeMinAge: withOpts.num('autovacuumMultixactFreezeMinAge'),
			autovacuumMultixactFreezeMaxAge: withOpts.num('autovacuumMultixactFreezeMaxAge'),
			autovacuumMultixactFreezeTableAge: withOpts.num('autovacuumMultixactFreezeTableAge'),
			logAutovacuumMinDuration: withOpts.num('logAutovacuumMinDuration'),
			userCatalogTable: withOpts.bool('userCatalogTable'),
		};

		const hasNonNullOpt = Object.values(opts).some((x) => x !== null);
		views.push({
			entityType: 'views',
			schema: view.schema,
			name: view.name,
			definition,
			with: hasNonNullOpt ? opts : null,
			materialized: view.kind === 'm',
			tablespace,
			using: accessMethod?.name ?? null,
			withNoData: null,
		});
	}
	progressCallback('views', views.length, 'done');

	const { procedures, unsupportedProcedures, definitions: procedureDefinitions } =
		proceduresEnabled && options.procedures !== false && filteredNamespacesArraySQL
			? await introspectProcedures(db, filteredNamespacesArraySQL)
			: { procedures: [], unsupportedProcedures: [], definitions: {} };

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
	const resultUniques = uniques.filter(inResultTables);
	const resultChecks = checks.filter(inResultTables);
	const resultSequences = sequences.filter((x) => resultSchemaNames.has(x.schema));
	// TODO: drizzle link
	const resultRoles = roles.filter((x) => filter({ type: 'role', name: x.name }));
	const resultViews = views.filter((x) => filter({ type: 'table', schema: x.schema, name: x.name }));
	const resultPolicies = policies.filter(inResultTables);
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
		uniques: resultUniques,
		checks: resultChecks,
		sequences: resultSequences,
		roles: resultRoles,
		privileges,
		policies: resultPolicies,
		views: resultViews,
		viewColumns: resultViewColumns,
		procedures: procedures.filter((x) => resultSchemas.some((s) => s.name === x.schema)),
		unsupportedProcedures: unsupportedProcedures.filter((x) => resultSchemas.some((s) => s.name === x.schema)),
		procedureDefinitions,
	} satisfies InterimSchema;
};

/**
 * Procedures (`prokind = 'p'`) in the given namespaces, in the canonical form `procedure()` compiles to.
 * Procedures drizzle cannot manage are returned separately with their definition, never diffed: overloaded
 * names (the DSL has one signature per name) and parameter lists outside the DSL (OUT/INOUT results that are
 * not `DEFAULT NULL`, VARIADIC, non-literal defaults, ...).
 */
const introspectProcedures = async (
	db: DB,
	namespacesArraySQL: string,
): Promise<
	{ procedures: Procedure[]; unsupportedProcedures: UnsupportedProcedure[]; definitions: Record<string, string> }
> => {
	const rows = await db.query<
		{ schema: string; name: string; args: string; body: string; language: string; definition: string }
	>(`
		SELECT n.nspname AS "schema", p.proname AS "name", pg_catalog.pg_get_function_arguments(p.oid) AS "args",
			p.prosrc AS "body", l.lanname AS "language", pg_catalog.pg_get_functiondef(p.oid) AS "definition"
		FROM pg_catalog.pg_proc p
		JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) p.pronamespace
		JOIN pg_catalog.pg_language l ON l.oid OPERATOR(pg_catalog.=) p.prolang
		WHERE p.prokind OPERATOR(pg_catalog.=) 'p' AND n.nspname OPERATOR(pg_catalog.=) ANY (${namespacesArraySQL})
		ORDER BY n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid);
	`);
	const overloads = new Map<string, number>();
	for (const r of rows) overloads.set(`${r.schema}.${r.name}`, (overloads.get(`${r.schema}.${r.name}`) ?? 0) + 1);

	const procedures: Procedure[] = [];
	const unsupportedProcedures: UnsupportedProcedure[] = [];
	const definitions: Record<string, string> = {};
	for (const r of rows) {
		definitions[`${r.schema}.${r.name}`] = r.definition.trim();
		const unsupported = (reason: string) =>
			unsupportedProcedures.push({ schema: r.schema, name: r.name, definition: r.definition.trim(), reason });
		if (overloads.get(`${r.schema}.${r.name}`)! > 1) {
			unsupported('overloaded name — procedure() declares one signature per name');
			continue;
		}
		let params: string;
		try {
			params = canonicalParams(r.args);
		} catch (error) {
			unsupported(error instanceof Error ? error.message.split('\n')[0]! : String(error));
			continue;
		}
		procedures.push({
			entityType: 'procedures',
			schema: r.schema,
			name: r.name,
			params,
			body: r.body,
			language: r.language,
		});
	}
	return { procedures, unsupportedProcedures, definitions };
};

export const fromDatabaseForDrizzle = async (
	db: DB,
	filter: EntityFilter,
	progressCallback: (
		stage: IntrospectStage,
		count: number,
		status: IntrospectStatus,
	) => void = () => {},
	migrations: {
		schema: string;
		table: string;
	},
) => {
	const res = await fromDatabase(db, filter, progressCallback);
	res.schemas = res.schemas.filter((it) => it.name !== 'public');
	res.indexes = res.indexes.filter((it) => !it.forPK && !it.forUnique);
	res.privileges = [];

	filterMigrationsSchema(res, migrations);

	return res;
};

// Fetches the direct partitions of a table. `fromDatabase` does not return partitions, because a database can have
// many of them. A partition can be partitioned too, then its `partitionsCount` is above 0.
export const fetchPartitions = async (db: DB, schema: string, table: string): Promise<TablePartition[]> => {
	const rows = await db.query<Omit<TablePartition, 'partitionsCount'> & { partitionsCount: number | string }>(`
		SELECT
			child_ns.nspname AS "schema",
			child.relname AS "name",
			pg_catalog.pg_get_expr(child.relpartbound, child.oid) AS "bound",
			CASE
				WHEN child.relkind OPERATOR(pg_catalog.=) 'p'
					THEN pg_catalog.pg_get_partkeydef(child.oid)
				ELSE null
			END AS "partitionBy",
			(
				SELECT pg_catalog.count(*)::int FROM pg_catalog.pg_inherits sub
				WHERE sub.inhparent OPERATOR(pg_catalog.=) child.oid
			) AS "partitionsCount"
		FROM
			pg_catalog.pg_inherits inh
		JOIN pg_catalog.pg_class child ON child.oid OPERATOR(pg_catalog.=) inh.inhrelid
		JOIN pg_catalog.pg_namespace child_ns ON child_ns.oid OPERATOR(pg_catalog.=) child.relnamespace
		JOIN pg_catalog.pg_class parent ON parent.oid OPERATOR(pg_catalog.=) inh.inhparent
		JOIN pg_catalog.pg_namespace parent_ns ON parent_ns.oid OPERATOR(pg_catalog.=) parent.relnamespace
		WHERE
			child.relispartition
			AND parent.relname OPERATOR(pg_catalog.=) '${escapeSingleQuotes(table)}'
			AND parent_ns.nspname OPERATOR(pg_catalog.=) '${escapeSingleQuotes(schema)}'
		ORDER BY pg_catalog.lower(child_ns.nspname), pg_catalog.lower(child.relname);
	`);

	return rows.map((it) => ({ ...it, partitionsCount: Number(it.partitionsCount) }));
};
