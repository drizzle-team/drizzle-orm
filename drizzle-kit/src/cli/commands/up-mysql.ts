import chalk from 'chalk';
import { writeFileSync } from 'fs';
import { createDDL } from '../../dialects/mysql/ddl';
import { Binary, Varbinary } from '../../dialects/mysql/grammar';
import type { MysqlSchemaV6, MysqlSnapshot } from '../../dialects/mysql/snapshot';
import { trimChar } from '../../utils';
import { prepareOutFolder, validateWithReport } from '../../utils/utils-node';
import { outputFormat } from '../context';
import { migrateToFoldersV3 } from './utils';

export const upMysqlHandler = (out: string): string[] => {
	migrateToFoldersV3(out);

	const { snapshots } = prepareOutFolder(out);
	const report = validateWithReport(snapshots, 'mysql');

	const upgraded: string[] = [];
	report.nonLatest
		.map((it) => ({
			path: it,
			raw: report.rawMap[it] as Record<string, any>,
		}))
		.forEach((it) => {
			const path = it.path;

			const snapshot = upToV6(it.raw);

			if (outputFormat() === 'text') console.log(`[${chalk.green('✓')}] ${path}`);

			writeFileSync(path, JSON.stringify(snapshot, null, 2));

			upgraded.push(path);
		});

	if (outputFormat() === 'text') console.log("Everything's fine 🐶🔥");

	return upgraded;
};

// drizzle-kit 0.16.9 and older stored a `Date` default as the ISO string of `JSON.stringify`, without quotes.
const isoDateDefault = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}\.\d{3})Z$/;

export const upToV6 = (it: Record<string, any>): MysqlSnapshot => {
	const json = it as MysqlSchemaV6;
	const isBeforeV5 = Number(json.version) < 5;

	const ddl = createDDL();

	for (const table of Object.values(json.tables)) {
		ddl.tables.push({ name: table.name });

		for (const column of Object.values(table.columns)) {
			// drizzle-orm 0.17 and older wrote a precision with a space, for example `datetime (3)`.
			const type = isBeforeV5 ? column.type.replace(/^(datetime|timestamp|time) \(/, '$1(') : column.type;
			let def = typeof column.default === 'undefined' ? null : String(column.default);
			const date = isBeforeV5 && def !== null ? isoDateDefault.exec(def) : null;
			if (date) def = type === 'date' ? `'${date[1]}'` : `'${date[1]} ${date[2]}'`;
			if (def !== null) {
				if (column.type.startsWith('decimal')) def = `(${trimChar(def, "'")})`;
				if (column.type.startsWith('binary')) {
					const trimmed = trimChar(def, "'");
					if (trimmed !== def) def = Binary.defaultFromDrizzle(trimmed)!;
				}
				if (column.type.startsWith('varbinary')) {
					const trimmed = trimChar(def, "'");
					// check if it's not an expression
					if (trimmed !== def) def = Varbinary.defaultFromDrizzle(trimmed);
				}
			}

			ddl.columns.push({
				table: table.name,
				name: column.name,
				type,
				notNull: column.notNull,
				default: def,
				autoIncrement: column.autoincrement ?? false,
				onUpdateNow: column.onUpdate ?? false,
				generated: column.generated,
				// TODO: @AleksandrSherman check
				charSet: null,
				collation: null,
				onUpdateNowFsp: null,
			});
		}
	}
	for (const table of Object.values(json.tables)) {
		for (const index of Object.values(table.indexes)) {
			/* legacy columns mapper
				const uniqueString = unsquashedUnique.columns
					.map((it) => {
						return internals?.indexes
							? internals?.indexes[unsquashedUnique.name]?.columns[it]
									?.isExpression
								? it
								: `\`${it}\``
							: `\`${it}\``;
					})
					.join(',');
			 */

			const columns = index.columns.map((x) => {
				const nameToCheck = trimChar(x, '`');
				const isColumn = !!ddl.columns.one({
					table: table.name,
					name: nameToCheck,
				});
				return { value: x, isExpression: !isColumn };
			});

			ddl.indexes.push({
				table: table.name,
				name: index.name,
				columns,
				algorithm: index.algorithm ?? null,
				isUnique: index.isUnique,
				lock: index.lock ?? null,
				using: index.using ?? null,
				nameExplicit: true,
			});
		}

		if (table.uniqueConstraints) {
			for (const unique of Object.values(table.uniqueConstraints)) {
				/* legacy columns mapper
				const uniqueString = unsquashedUnique.columns
					.map((it) => {
						return internals?.indexes
							? internals?.indexes[unsquashedUnique.name]?.columns[it]
									?.isExpression
								? it
								: `\`${it}\``
							: `\`${it}\``;
					})
					.join(',');
			 */
				const columns = unique.columns.map((x) => {
					const nameToCheck = trimChar(x, '`');
					const isColumn = !!ddl.columns.one({
						table: table.name,
						name: nameToCheck,
					});
					return { value: x, isExpression: !isColumn };
				});

				let nameImplicit = `${table.name}_${unique.columns.join('_')}_unique` === unique.name
					|| `${table.name}_${unique.columns.join('_')}` === unique.name;

				ddl.indexes.push({
					table: table.name,
					name: unique.name,
					columns,
					algorithm: null,
					isUnique: true,
					lock: null,
					using: null,
					nameExplicit: !nameImplicit,
				});
			}
		}

		if (table.foreignKeys) {
			for (const fk of Object.values(table.foreignKeys)) {
				const isNameImplicit = `${fk.tableFrom}_${fk.columnsFrom.join('_')}_${fk.tableTo}_${fk.columnsTo.join('_')}_fk`
					=== fk.name;

				ddl.fks.push({
					table: table.name,
					name: fk.name,
					columns: fk.columnsFrom,
					columnsTo: fk.columnsTo,
					tableTo: fk.tableTo,
					// drizzle-kit 0.19.0 and older wrote no action when the schema had none, and MySQL uses `NO ACTION` then.
					onUpdate: (fk.onUpdate?.toUpperCase() as any) ?? 'NO ACTION',
					onDelete: (fk.onDelete?.toUpperCase() as any) ?? 'NO ACTION',
					nameExplicit: !isNameImplicit,
				});
			}
		}

		if (table.checkConstraint) {
			for (const check of Object.values(table.checkConstraint)) {
				ddl.checks.push({
					table: table.name,
					name: check.name,
					value: check.value,
				});
			}
		}

		// A file without an entry in `compositePrimaryKeys` marks a primary key only with `primaryKey` of its column.
		// Format 3 and 4 files do that, and so do format 5 files of drizzle-kit 0.17.0 to 0.19.0. A table has one
		// primary key.
		const [pk] = Object.values(table.compositePrimaryKeys ?? {});
		const pkColumns = pk?.columns ?? Object.values(table.columns).filter((it) => it.primaryKey).map((it) => it.name);
		if (pkColumns.length > 0) ddl.pks.push({ table: table.name, name: 'PRIMARY', columns: pkColumns });
	}

	if (json.views) {
		for (const view of Object.values(json.views)) {
			ddl.views.push({
				name: view.name,
				algorithm: view.algorithm ?? null,
				sqlSecurity: view.sqlSecurity ?? null,
				withCheckOption: view.withCheckOption ?? null,
				definition: view.definition!,
			});
		}
	}

	// drizzle-kit 0.x stored the renames of a migration in `_meta` with quoted names, for example `"users"."email"`.
	// A format 6 rename string has no quotes. Format 3 files and format 4 files of 0.16.8 and older have no `_meta`.
	const renameName = (key: string) => key.replaceAll('"', '');
	const renames = [...Object.entries(json._meta?.tables ?? {}), ...Object.entries(json._meta?.columns ?? {})].map((
		[from, to],
	) => `${renameName(from)}->${renameName(to)}`);

	return {
		version: '6',
		id: json.id,
		prevIds: [json.prevId],
		dialect: 'mysql',
		ddl: ddl.entities.list(),
		renames,
	};
};
