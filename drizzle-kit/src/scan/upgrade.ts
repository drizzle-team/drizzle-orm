// Upgrade steps from drizzle-orm 0.x to v1, read from the code: where, what is there, and what to write instead.
// Nothing is changed. The rules follow the docs pages v0-v1-changes ("Breaking changes") and relations-v1-v2.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Dialect } from '../utils/schemaValidator';
import { chainOf, importsOf, isFn, keyName, type N, short, type Source, walkAll } from './ast';

/** the table functions of the dialects' core packages; `<schema>.table(…)` and `snakeCase.table(…)` are read too */
const TABLE_FNS = [
	'pgTable',
	'mysqlTable',
	'sqliteTable',
	'singlestoreTable',
	'mssqlTable',
	'cockroachTable',
	'gelTable',
];

export type UpgradeFinding = {
	rule: string;
	file: string;
	line: number;
	column: number;
	/** the code there now */
	found: string;
	/** what to write instead */
	instruction: string;
	/** true: it fails or behaves differently on v1; false: deprecated, still runs */
	breaking: boolean;
	/** false: a candidate, which the scan can't decide from the syntax alone */
	exact: boolean;
	docs: string;
};

const DOCS = 'https://orm.drizzle.team/docs';
const BREAKING = `${DOCS}/v0-v1-changes#breaking-changes`;
const REL_SCHEMA = `${DOCS}/relations-v1-v2#how-to-migrate-relations-schema-definition-from-v1-to-v2`;
const REL_QUERIES = `${DOCS}/relations-v1-v2#how-to-migrate-queries-from-v1-to-v2`;
const REL_OPTIONAL = `${DOCS}/relations-v1-v2#handle-optional-filters-explicitly`;

/** Changes with no place in the code to point at: printed when the scan finds at least one upgrade step */
export const UPGRADE_NOTES = [
	'`schemaFilter`: push and pull now manage all schemas by default, not only `public`. Set `schemaFilter` in the '
	+ 'drizzle config to keep the old scope.',
	'`DrizzleQueryError` omits query parameters unless `paramsInErrors: true` is set in the drizzle() config.',
	'Raw SQL that names generated relation aliases may break with the default relational query strategy; '
	+ "`strategy: 'basic'` keeps the old SQL shape.",
	'The scan reads syntax: code behind wrappers (your own helper around pgTable, a re-exported `relations`) is not '
	+ 'seen. Run the TypeScript compiler last (tsc --noEmit): it reports the removed APIs the scan missed.',
];

const VALIDATORS: Record<string, string> = {
	'drizzle-zod': "import from 'drizzle-orm/zod'",
	'drizzle-valibot': "import from 'drizzle-orm/valibot'",
	'drizzle-arktype': "import from 'drizzle-orm/arktype'",
	'drizzle-typebox': "import from 'drizzle-orm/typebox' (with the `typebox` package), or from "
		+ "'drizzle-orm/typebox-legacy' to keep `@sinclair/typebox`",
};

/** Entities removed from drizzle-orm and drizzle-orm/relations with Relational Queries v1 */
const REMOVED = new Set([
	'Relations',
	'TableRelationsKeysOnly',
	'ExtractTableRelationsFromSchema',
	'ExtractRelationsFromTableExtraConfigSchema',
	'getOperators',
	'FindTableByDBName',
	'RelationalSchemaConfig',
	'RelationConfig',
	'extractTablesRelationalConfig',
	'createOne',
	'createMany',
	'NormalizedRelation',
	'normalizeRelation',
	'createTableRelationsHelpers',
	'TableRelationsHelpers',
]);

const fromOrm = (source: string) => source === 'drizzle-orm' || source.startsWith('drizzle-orm/');

export function upgradeFindings(sources: Source[], dialect: Dialect, root: string): UpgradeFinding[] {
	const out: UpgradeFinding[] = [];
	const pg = dialect === 'postgresql';
	const usesPostgresJs = sources.some((s) =>
		s.ast.body.some((st: N) => st.type === 'ImportDeclaration' && st.source.value === 'drizzle-orm/postgres-js')
	);

	for (const src of sources) {
		const imports = importsOf(src);
		const at = (n: N) => ({ file: src.file, line: src.lineAt(n.start), column: src.columnAt(n.start) });
		const text = (n: N) => short(src.text.slice(n.start, n.end), 120);
		const push = (n: N, f: Omit<UpgradeFinding, 'file' | 'line' | 'column' | 'found'>) =>
			out.push({ ...at(n), found: text(n), ...f });
		/** at the method of a chain, not its start: a table or index definition spans many lines */
		const atMethod = (property: N, found: string, f: Omit<UpgradeFinding, 'file' | 'line' | 'column' | 'found'>) =>
			out.push({ ...at(property), found, ...f });
		const innerArrays = new WeakSet<object>();
		const importedAs = (local: string, name: string, test: (source: string) => boolean = fromOrm) => {
			const i = imports.get(local);
			return !!i && i.imported === name && test(i.source);
		};

		for (const st of src.ast.body) {
			if (st.type !== 'ImportDeclaration') continue;
			const source: string = st.source.value;
			if (VALIDATORS[source]) {
				push(st, {
					rule: 'upgrade.validator-package',
					instruction: VALIDATORS[source]!,
					breaking: false,
					exact: true,
					docs: BREAKING,
				});
			}
			if (source !== 'drizzle-orm' && source !== 'drizzle-orm/relations') continue;
			for (const s of st.specifiers) {
				const name = s.imported?.name ?? s.imported?.value;
				if (name === 'getTableColumns') {
					push(s, {
						rule: 'upgrade.get-table-columns',
						instruction: 'rename to getColumns',
						breaking: false,
						exact: true,
						docs: BREAKING,
					});
				} else if (name === 'relations') {
					push(s, {
						rule: 'upgrade.relations',
						instruction: 'one defineRelations() for all tables replaces the relations() calls (see each call below). '
							+ '`drizzle-kit pull` writes a relations.ts in the new syntax',
						breaking: true,
						exact: true,
						docs: REL_SCHEMA,
					});
				} else if (REMOVED.has(name)) {
					push(s, {
						rule: 'upgrade.removed-export',
						instruction:
							`${name} was removed with Relational Queries v1: use the Relational Queries v2 types (defineRelations)`,
						breaking: true,
						exact: true,
						docs: REL_SCHEMA,
					});
				}
			}
		}

		// A table's extra config (indexes, checks, keys) holds what drizzle's builders make: index(), check(), … A plain
		// object written there in their place (`{ kind: 'check', name, expression }`, as introspection output once had
		// it) was skipped by 0.x, so the constraint never reached the database; v1 builds each entry and throws on it
		function tableConfig(n: N) {
			const c = n.callee;
			const table = (c.type === 'Identifier' && TABLE_FNS.some((f) => importedAs(c.name, f)))
				|| (c.type === 'MemberExpression' && !c.computed && c.property.name === 'table');
			const [, columns, extra] = n.arguments;
			if (!table || columns?.type !== 'ObjectExpression' || !extra) return;
			let list = extra;
			if (isFn(extra)) {
				const body = extra.body;
				list = body.type === 'BlockStatement'
					? body.body.find((s: N) => s.type === 'ReturnStatement')?.argument
					: body;
			}
			if (list?.type !== 'ArrayExpression') return;
			for (const e of list.elements) {
				if (e?.type !== 'ObjectExpression') continue;
				const prop = (key: string) =>
					e.properties.find((p: N) => p.type === 'Property' && !p.computed && (p.key.name ?? p.key.value) === key)
						?.value;
				const kind = prop('kind');
				const name = prop('name');
				const expression = prop('expression');
				const isCheck = kind?.type === 'Literal' && kind.value === 'check' && name && expression;
				push(e, {
					rule: 'upgrade.table-config-object',
					instruction: isCheck
						? `check(${src.text.slice(name.start, name.end)}, ${src.text.slice(expression.start, expression.end)})`
							+ " (check from the dialect's core package). 0.x skipped this object, so the constraint was never "
							+ 'created: the next migration adds it, and fails if rows already break it'
						: 'the builder it stands for (index(), uniqueIndex(), check(), primaryKey(), foreignKey(), unique()): '
							+ '0.x skipped this object, so the database never got it; v1 throws on it',
					breaking: true,
					exact: !!isCheck,
					docs: BREAKING,
				});
			}
		}

		walkAll(src.ast, (n) => {
			if (n.type === 'CallExpression') call(n);
			else if (
				n.type === 'TaggedTemplateExpression' && usesPostgresJs && n.tag.type === 'Identifier' && n.tag.name === 'sql'
			) {
				for (const e of n.quasi.expressions) {
					if (
						e.type === 'CallExpression' && e.callee.type === 'MemberExpression' && e.callee.object.name === 'JSON'
						&& e.callee.property.name === 'stringify'
					) {
						push(e, {
							rule: 'upgrade.postgres-js-json',
							instruction: 'if this works around the postgres-js JSON serialization, remove JSON.stringify: the driver '
								+ 'serializes JSON itself, and keeping it stores a string. Wrap a JSON array in sql.param() so it stays '
								+ 'one parameter',
							breaking: true,
							exact: false,
							docs: BREAKING,
						});
					}
				}
			}
		});

		function call(n: N) {
			const callee = n.callee;
			tableConfig(n);
			if (callee.type === 'Identifier') {
				const name = callee.name;
				if (importedAs(name, 'getTableColumns')) {
					push(n, {
						rule: 'upgrade.get-table-columns',
						instruction: `getColumns(${n.arguments.map(text).join(', ')})`,
						breaking: false,
						exact: true,
						docs: BREAKING,
					});
				} else if (importedAs(name, 'relations', (s) => s === 'drizzle-orm' || s === 'drizzle-orm/relations')) {
					push(n, {
						rule: 'upgrade.relations',
						instruction: `move into defineRelations(schema, (r) => ({ ${text(n.arguments[0] ?? n)}: { … } })): `
							+ 'one(table, { fields, references }) becomes r.one.<table>({ from, to }), relationName becomes alias, '
							+ 'and many-to-many goes through `through`',
						breaking: true,
						exact: true,
						docs: REL_SCHEMA,
					});
				} else if (imports.get(name)?.imported === 'drizzle' && fromOrm(imports.get(name)!.source)) {
					drizzleConfig(n);
				} else if (importedAs(name, 'withReplicas')) {
					push(n, {
						rule: 'upgrade.with-replicas',
						instruction: 'reads now go to the primary: send the reads you want on a replica through db.$replica '
							+ '(db.$replica.select()…)',
						breaking: true,
						exact: true,
						docs: BREAKING,
					});
				}
				return;
			}
			if (callee.type !== 'MemberExpression' || callee.computed) return;
			const method = callee.property.name;
			if (method === 'array' && isArrayCall(callee.object)) {
				// the walk meets the outer call of a chain first: report it, and skip the inner ones
				innerArrays.add(callee.object);
				if (innerArrays.has(n)) return;
				let dims = 0;
				for (let c = n; isArrayCall(c); c = c.callee.object) dims++;
				push(n, {
					rule: 'upgrade.array-chain',
					instruction: `.array('${'[]'.repeat(dims)}'), one [] per dimension, in place of the chained .array() calls`,
					breaking: true,
					exact: true,
					docs: BREAKING,
				});
			} else if (method === 'enableRLS' && pg) {
				const { root } = chainOf(callee.object);
				const base = root?.type === 'CallExpression' ? root : callee.object;
				if (
					base?.type === 'CallExpression' && base.callee.type === 'Identifier'
					&& importedAs(base.callee.name, 'pgTable')
				) {
					atMethod(callee.property, '.enableRLS()', {
						rule: 'upgrade.enable-rls',
						instruction: `pgTable.withRLS(${
							base.arguments.map((a: N) => short(src.text.slice(a.start, a.end), 40)).join(', ')
						})`,
						breaking: false,
						exact: true,
						docs: BREAKING,
					});
				}
			} else if (method === 'generatedAlwaysAs') {
				const a = n.arguments[0];
				if ((a?.type === 'Literal' && typeof a.value === 'string') || a?.type === 'TemplateLiteral') {
					push(n, {
						rule: 'upgrade.generated-always-as',
						instruction: `.generatedAlwaysAs(sql\`${
							a.type === 'Literal' ? a.value : src.text.slice(a.start + 1, a.end - 1)
						}\`)`,
						breaking: true,
						exact: true,
						docs: BREAKING,
					});
				}
			} else if (method === 'concurrently' && pg) {
				const { root } = chainOf(callee.object);
				const base = root?.type === 'CallExpression' ? root : callee.object;
				if (
					base?.type === 'CallExpression' && base.callee.type === 'Identifier'
					&& (importedAs(base.callee.name, 'index') || importedAs(base.callee.name, 'uniqueIndex'))
				) {
					atMethod(callee.property, '.concurrently()', {
						rule: 'upgrade.index-concurrently',
						instruction: 'remove .concurrently()',
						breaking: true,
						exact: true,
						docs: BREAKING,
					});
				}
			} else if (
				(method === 'findMany' || method === 'findFirst') && callee.object.type === 'MemberExpression'
				&& callee.object.object.type === 'MemberExpression' && !callee.object.object.computed
				&& callee.object.object.property.name === 'query'
			) {
				const cfg = n.arguments[0];
				if (cfg?.type === 'ObjectExpression') relationalConfig(cfg);
			}
		}

		function relationalConfig(cfg: N) {
			for (const p of cfg.properties) {
				const key = keyName(p);
				if (key === 'where') {
					const v = p.value;
					if (v.type === 'ArrowFunctionExpression' || v.type === 'FunctionExpression' || v.type === 'CallExpression') {
						push(v, {
							rule: 'upgrade.relational-where',
							instruction: 'write an object filter: where: { id: 1, name: { like: … }, OR: [ … ] }, or '
								+ 'RAW: (table) => sql`…` for what the object cannot say. The callback form of orderBy still works',
							breaking: true,
							exact: true,
							docs: REL_QUERIES,
						});
					} else if (v.type === 'ObjectExpression') undefinedIn(v);
				} else if (key === 'with' && p.value.type === 'ObjectExpression') {
					for (const w of p.value.properties) if (w.value?.type === 'ObjectExpression') relationalConfig(w.value);
				}
			}
		}

		function undefinedIn(filter: N) {
			for (const p of filter.properties) {
				const v = p.value;
				if (v?.type === 'Identifier' && v.name === 'undefined') {
					push(p, {
						rule: 'upgrade.relational-undefined',
						instruction: 'omit the field, or use EmptyFilter from drizzle-orm/relations: an explicit undefined throws',
						breaking: true,
						exact: true,
						docs: REL_OPTIONAL,
					});
				} else if (v?.type === 'ObjectExpression') undefinedIn(v);
				else if (v?.type === 'ArrayExpression') {
					for (const e of v.elements) if (e?.type === 'ObjectExpression') undefinedIn(e);
				}
			}
		}

		function drizzleConfig(n: N) {
			for (const arg of n.arguments) {
				if (arg?.type !== 'ObjectExpression') continue;
				for (const p of arg.properties) {
					const key = keyName(p);
					if (key === 'schema' || key === 'mode') {
						push(p, {
							rule: 'upgrade.drizzle-schema',
							instruction: key === 'schema'
								? 'pass { relations } (from defineRelations) in place of { schema }'
								: 'remove `mode`: v1 has no relational query mode',
							breaking: true,
							exact: true,
							docs: REL_SCHEMA,
						});
					} else if (key === 'casing') {
						push(p, {
							rule: 'upgrade.casing',
							instruction:
								'remove `casing` and declare the tables with snakeCase.table() or camelCase.table() from the '
								+ 'dialect core',
							breaking: true,
							exact: true,
							docs: BREAKING,
						});
					}
				}
			}
		}
	}

	out.push(...scriptFindings(root));
	return out.sort((a, b) => a.file.localeCompare(b.file, 'en') || a.line - b.line || a.column - b.column);
}

const isArrayCall = (n: N): boolean =>
	n?.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed
	&& n.callee.property.name === 'array';

/** `--strict` on push and `drizzle-kit drop` in package.json scripts */
function scriptFindings(root: string): UpgradeFinding[] {
	const path = join(root, 'package.json');
	if (!existsSync(path)) return [];
	let text: string;
	let scripts: Record<string, string>;
	try {
		text = readFileSync(path, 'utf8');
		scripts = JSON.parse(text).scripts ?? {};
	} catch {
		return [];
	}
	const out: UpgradeFinding[] = [];
	const lineOf = (s: string) => {
		const i = text.indexOf(JSON.stringify(s).slice(1, -1));
		return i < 0 ? 1 : text.slice(0, i).split('\n').length;
	};
	for (const [name, cmd] of Object.entries(scripts)) {
		if (typeof cmd !== 'string') continue;
		const base = {
			file: 'package.json',
			line: lineOf(cmd),
			column: 1,
			found: `"${name}": "${cmd}"`,
			exact: true,
			docs: BREAKING,
		};
		if (/drizzle-kit\s+push\b[^&|;]*--strict\b/.test(cmd)) {
			out.push({
				...base,
				rule: 'upgrade.push-strict',
				instruction: 'remove --strict: it is the default now',
				breaking: false,
			});
		}
		if (/drizzle-kit\s+drop\b/.test(cmd)) {
			out.push({
				...base,
				rule: 'upgrade.kit-drop',
				instruction:
					'drizzle-kit drop is removed: delete the migration folder by hand, or generate a migration that reverts it',
				breaking: true,
			});
		}
	}
	return out;
}
