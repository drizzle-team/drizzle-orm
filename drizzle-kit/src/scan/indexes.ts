// Index advice from what the app's queries search by (queries.ts), checked against the schema's primary keys, unique
// constraints and indexes.
//
// Whether an index pays off depends on the data, which the build can't see. The measure is work per call, not
// latency: a scan reads and checks every row each time, and that CPU grows with the table even while the query still
// answers within a millisecond; an index lookup reads a few pages. Only a table of a page or two (under ~100 rows)
// is as cheap to read whole, and there the index costs next to nothing, so it is advised whatever the size, with a
// note on it. A boolean helps only when the value searched for is rare; rows written in time order make a BRIN index
// enough; like needs a trigram index only when the search must be fast: those are questions about the data, and for
// each answer what to add and which queries it serves. It prints as text for people and as JSON for an agent to walk
// (`--output json`), with the same content.
import { getColumns, getTableName, type Table } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import type { Occ, Site, Usage } from './queries';

export type Action = {
	/** the rule that suggests it */
	rule: string;
	/** the drizzle code for the table's extra config */
	drizzle: string;
	sql: string;
	/** an existing index or key this one makes redundant: it starts with the same columns */
	replaces?: string;
	serves: Array<{ at: string; use: string }>;
};
export type Answer = { answer: string; do: Action[]; because?: string; then?: Question[] };
export type Question = { id: string; ask: string; answers: Answer[] };
/** Per table: the indexes to add, a note on what they cost while the table is small, and the questions whose
 *  answer decides the rest (a boolean's share, BRIN for rows in time order, a trigram index for like) */
export type TableAdvice = { table: string; do: Action[]; size: string; then?: Question[] };
export type Advice = { tables: TableAdvice[]; notes: string[] };

type Path = { name: string; kind: 'primary key' | 'unique' | 'index'; cols: Array<string | null>; btree: boolean };
type TableInfo = {
	table: Table;
	name: string;
	schema?: string;
	keyOf: Map<string, string>;
	types: Map<string, string>;
	paths: Path[];
};

/** A row's bytes as stored, from its columns' types: a 24-byte header and 4-byte line pointer, then each value.
 *  Text and JSON have no fixed size: a short name or email is assumed. */
function rowBytes(t: TableInfo): number {
	let bytes = 28;
	for (const type of t.types.values()) {
		const ty = type.toLowerCase();
		bytes += /^(boolean)/.test(ty)
			? 1
			: /^(smallint|smallserial)/.test(ty)
			? 2
			: /^(integer|serial|real|date)\b/.test(ty)
			? 4
			: /^(bigint|bigserial|double|timestamp|time|interval|money)/.test(ty)
			? 8
			: ty.startsWith('uuid')
			? 16
			: /^(numeric|decimal)/.test(ty)
			? 12
			: ty.endsWith('[]')
			? 40
			: /^(json|jsonb)/.test(ty)
			? 100
			: /^(varchar|character varying|char)\((\d+)\)/.test(ty)
			? Math.min(Number(/\((\d+)\)/.exec(ty)![1]), 24) + 1
			: 24; // text, bytea, enums, anything else
	}
	return bytes;
}

/** The row count up to which reading the whole table is as cheap as an index lookup, by row width. Measured with
 *  PGlite (the drizzle postgres driver's bench/index-lab/scan-vs-index.ts): a lookup by an indexed int column did less CPU work than a scan from
 *  ~150 rows of ~40 bytes, ~75 rows of ~150 bytes and ~50 rows of ~700 bytes. A scan's work is mostly checking each
 *  row, so narrow rows keep it cheap for longer. Rough: the answer the user gives decides. */
const smallRows = (bytes: number): number => (bytes <= 64 ? 150 : bytes <= 250 ? 75 : 50);

/** `skipped`: a table whose config drizzle can't build (a plain object among its indexes and checks, say), by name
 *  and why: left out of the advice, where it would have failed the whole scan */
function schemaOf(tables: Iterable<Table>, skipped: string[]): Map<string, TableInfo> {
	const out = new Map<string, TableInfo>();
	for (const table of tables) {
		let cfg: ReturnType<typeof getTableConfig>;
		try {
			cfg = getTableConfig(table as PgTable);
		} catch (e) {
			skipped.push(`table ${getTableName(table)}: its config did not build (${(e as Error).message.split('\n')[0]})`);
			continue;
		}
		const key = `${cfg.schema ?? ''}.${cfg.name}`;
		if (out.has(key)) continue;
		const keyOf = new Map<string, string>();
		const types = new Map<string, string>();
		for (const [k, c] of Object.entries(getColumns(table))) {
			keyOf.set(c.name, k);
			types.set(c.name, c.getSQLType());
		}
		const paths: Path[] = [];
		for (const c of cfg.columns) {
			if (c.primary) paths.push({ name: `${cfg.name}_pkey`, kind: 'primary key', cols: [c.name], btree: true });
			if (c.isUnique) {
				paths.push({
					name: c.uniqueName ?? `${cfg.name}_${c.name}_unique`,
					kind: 'unique',
					cols: [c.name],
					btree: true,
				});
			}
		}
		for (const pk of cfg.primaryKeys) {
			paths.push({ name: pk.getName(), kind: 'primary key', cols: pk.columns.map((c) => c.name), btree: true });
		}
		for (const u of cfg.uniqueConstraints) {
			paths.push({ name: u.getName() ?? 'unique', kind: 'unique', cols: u.columns.map((c) => c.name), btree: true });
		}
		for (const i of cfg.indexes) {
			paths.push({
				name: i.config.name ?? 'index',
				kind: i.config.unique ? 'unique' : 'index',
				cols: i.config.columns.map((c) => (c as { name?: string }).name ?? null), // null: an expression
				// a partial index serves only queries that imply its predicate: counted as usable, which may flatter it
				btree: (i.config.method ?? 'btree') === 'btree',
			});
		}
		out.set(key, { table, name: cfg.name, schema: cfg.schema, keyOf, types, paths });
	}
	return out;
}

/** the schema's table behind an occurrence */
const infoOf = (schema: Map<string, TableInfo>, t: Table): TableInfo | undefined => {
	for (const info of schema.values()) if (info.table === t) return info;
	// an alias, or another object of the same table: by its name (a table schemaOf skipped has none)
	try {
		const cfg = getTableConfig(t as PgTable);
		return schema.get(`${cfg.schema ?? ''}.${cfg.name}`);
	} catch {
		return undefined;
	}
};

const isBoolean = (t: TableInfo, c: string) => t.types.get(c) === 'boolean';
const isTemporal = (t: TableInfo, c: string) => /^(timestamp|date)/.test(t.types.get(c) ?? '');

/** The btree column lists a usage asks for: equality columns, then the range or the limited order. Rows read per
 *  parent (relational) are searched by their join columns too, so those lead one list. A plain join's columns are a
 *  list of their own: the planner may read this table first, by its other conditions, or look it up per row of the
 *  other table by the join columns. */
function wanted(t: TableInfo, o: Occ): { lists: Array<{ eq: string[]; tail: string[] }>; booleans: string[] } {
	const joins = [...o.eq].filter(([, e]) => e.join).map(([c]) => c);
	const values = [...o.eq].filter(([, e]) => !e.join).map(([c]) => c);
	// true/false splits a table in two: a btree column that rarely narrows (the boolean question decides)
	const booleans = values.filter((c) => isBoolean(t, c));
	const narrowing = values.filter((c) => !isBoolean(t, c));
	const tailAfter = (eq: string[]) =>
		o.order.length && (!o.range.length || o.range[0] === o.order[0])
			? o.order.filter((c) => !eq.includes(c))
			: o.range.slice(0, 1).filter((c) => !eq.includes(c));
	const lists: Array<{ eq: string[]; tail: string[] }> = [];
	if (o.perParent || !joins.length) {
		const eq = [...joins, ...narrowing];
		lists.push({ eq, tail: tailAfter(eq) });
	} else {
		lists.push({ eq: joins, tail: [] });
		lists.push({ eq: narrowing, tail: tailAfter(narrowing) });
	}
	return { lists: lists.filter((l) => l.eq.length || l.tail.length), booleans };
}

/** How the table's keys and indexes serve the usage: fully, by their first columns only, or not at all */
function coverage(t: TableInfo, eq: string[], tail: string[]): { status: 'full' | 'partial' | 'none'; path?: Path } {
	let best: { path: Path; k: number } | undefined;
	for (const p of t.paths) {
		if (!p.btree) continue;
		// a unique key fully compared for equality finds at most one row: nothing to add
		if (p.kind !== 'index' && p.cols.every((c) => c !== null && eq.includes(c))) return { status: 'full', path: p };
		let k = 0;
		while (k < p.cols.length && eq.includes(p.cols[k]!)) k++;
		const rest = p.cols.slice(k, k + tail.length);
		if (k === eq.length && tail.every((c, i) => rest[i] === c)) return { status: 'full', path: p };
		const usable = k > 0 || (eq.length === 0 && p.cols[0] === tail[0]);
		if (usable && (!best || k > best.k)) best = { path: p, k };
	}
	return best ? { status: 'partial', path: best.path } : { status: 'none' };
}

const use = (o: Occ, eq: string[], tail: string[]): string => {
	const parts = eq.map((c) => (o.eq.get(c)!.join ? `${c} = <joined column>` : `${c} = …`));
	if (tail.length && o.order[0] === tail[0]) parts.push(`order by ${tail.join(', ')} with a limit`);
	else if (tail.length) parts.push(`${tail[0]} in a range`);
	const via = o.via === 'from' ? '' : ` (${o.via})`;
	return parts.join(', ') + via;
};

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

export function advise(usages: Array<{ site: Site; usage: Usage }>, tables: Iterable<Table>): Advice {
	const skipped: string[] = [];
	const schema = schemaOf(tables, skipped);
	const at = (s: Site) => `${s.file}:${s.line}`;
	type Want = { t: TableInfo; cols: string[]; replaces?: Path; serves: Array<{ at: string; use: string }> };
	const wants = new Map<string, Want>();
	type Flag = { t: TableInfo; col: string; values: unknown[]; sites: Set<string> };
	const booleans = new Map<string, Flag>();
	const patterns = new Map<string, Flag>();
	const notes = new Set<string>(skipped);

	for (const { site, usage } of usages) {
		for (const n of usage.notes) notes.add(`${at(site)}: ${n}`);
		for (const o of usage.occs) {
			const t = infoOf(schema, o.table);
			if (!t) continue;
			for (const c of o.patterns) {
				const f = patterns.get(`${t.name}.${c}`)
					?? patterns.set(`${t.name}.${c}`, { t, col: c, values: [], sites: new Set() }).get(`${t.name}.${c}`)!;
				f.sites.add(at(site));
			}
			const { lists, booleans: bs } = wanted(t, o);
			if (!lists.length || lists.every((l) => !l.eq.length && !o.order.length && !o.range.length)) {
				// searched only by booleans: worth an index only if the value searched for is rare
				for (const c of bs) {
					const k = `${t.name}.${c}`;
					const f = booleans.get(k) ?? booleans.set(k, { t, col: c, values: [], sites: new Set() }).get(k)!;
					for (const v of o.eq.get(c)!.values) if (!f.values.includes(v)) f.values.push(v);
					f.sites.add(at(site));
				}
			}
			for (const { eq, tail } of lists) {
				const cov = coverage(t, eq, tail);
				if (cov.status === 'full') continue;
				const cols = [...eq, ...tail];
				const k = `${t.name}(${cols})`;
				const w = wants.get(k) ?? wants.set(k, { t, cols, serves: [] }).get(k)!;
				// an index that starts like this one but stops short is made redundant by it
				if (cov.path?.kind === 'index') w.replaces = cov.path;
				w.serves.push({ at: at(site), use: use(o, eq, tail) });
			}
		}
	}

	// an index on (a, b) also serves what (a) alone is asked for: keep the longer one
	const all = [...wants.values()];
	const merged = all.filter((w) => {
		const longer = all.find((o) =>
			o !== w && o.t === w.t && o.cols.length > w.cols.length && w.cols.every((c, i) => o.cols[i] === c)
		);
		if (longer) longer.serves.push(...w.serves);
		return !longer;
	});

	const indexName = (t: TableInfo, cols: string[], suffix = 'idx') => `${t.name}_${cols.join('_')}_${suffix}`;
	const key = (t: TableInfo, c: string) => `t.${t.keyOf.get(c) ?? c}`;
	const uniqServes = (s: Action['serves']) => [...new Map(s.map((x) => [`${x.at} ${x.use}`, x])).values()];

	const out: Advice = { tables: [], notes: [...notes] };
	const byTable = new Map<TableInfo, { wants: Want[]; booleans: Flag[]; patterns: Flag[] }>();
	const entry = (t: TableInfo) => byTable.get(t) ?? byTable.set(t, { wants: [], booleans: [], patterns: [] }).get(t)!;
	for (const w of merged) entry(w.t).wants.push(w);
	for (const b of booleans.values()) entry(b.t).booleans.push(b);
	for (const p of patterns.values()) entry(p.t).patterns.push(p);

	for (const [t, e] of byTable) {
		const now: Action[] = [];
		const then: Question[] = [];
		for (const w of e.wants) {
			const serves = uniqServes(w.serves);
			const btree: Action = {
				rule: w.replaces ? 'index.extend' : 'index.btree',
				drizzle: `index('${indexName(t, w.cols)}').on(${w.cols.map((c) => key(t, c)).join(', ')})`,
				sql: `create index ${ident(indexName(t, w.cols))} on ${ident(t.name)} (${w.cols.map(ident).join(', ')});`,
				replaces: w.replaces && `${w.replaces.name} (${w.replaces.cols.join(', ')})`,
				serves,
			};
			// a range over a time column alone: rows written in time order make a BRIN index enough
			const c = w.cols[0]!;
			if (w.cols.length === 1 && isTemporal(t, c) && serves.every((s) => s.use.startsWith(`${c} in a range`))) {
				then.push({
					id: `${t.name}.${c}.order`,
					ask: `Are ${t.name} rows written in ${c} order and rarely updated, like a log or events table?`,
					answers: [
						{
							answer: 'yes',
							because:
								'a BRIN index stores one entry per block range: a tiny index that serves ranges on data in that order',
							do: [{
								rule: 'index.brin',
								drizzle: `index('${indexName(t, [c], 'brin')}').using('brin', ${key(t, c)})`,
								sql: `create index ${ident(indexName(t, [c], 'brin'))} on ${ident(t.name)} using brin (${ident(c)});`,
								serves,
							}],
						},
						{ answer: 'no', do: [btree] },
					],
				});
			} else now.push(btree);
		}
		for (const b of e.booleans) {
			const v = b.values.length === 1 ? b.values[0] : undefined;
			const cond = v === undefined ? '<the value searched for>' : `${b.col} = ${v}`;
			then.push({
				id: `${t.name}.${b.col}.share`,
				ask: v === undefined
					? `What share of ${t.name} rows have the value of ${b.col} these queries search for?`
					: `What share of ${t.name} rows have ${cond}?`,
				answers: [
					{
						answer: 'a small share (under ~10%)',
						because: 'a partial index holds only those rows: small, and it finds them without reading the table',
						do: v === undefined ? [] : [{
							rule: 'index.partial',
							drizzle: `index('${indexName(t, [b.col], 'partial_idx')}').on(${key(t, b.col)}).where(sql\`\${${
								key(t, b.col)
							}} = ${v}\`)`,
							sql: `create index ${ident(indexName(t, [b.col], 'partial_idx'))} on ${ident(t.name)} (${
								ident(b.col)
							}) where ${ident(b.col)} = ${v};`,
							serves: [...b.sites].map((s) => ({ at: s, use: `${cond} alone` })),
						}],
					},
					{
						answer: 'a large share',
						because:
							'most rows match, so the query reads most of the table either way: an index would save little and cost every write',
						do: [],
					},
				],
			});
		}
		for (const p of e.patterns) {
			then.push({
				id: `${t.name}.${p.col}.pattern`,
				ask: `Do the like/ilike searches on ${t.name}.${p.col} need to be fast (a search box, an API filter)?`,
				answers: [
					{
						answer: 'yes',
						because:
							"a btree serves only like 'prefix%' with the C collation; a trigram index serves '%…%' and ilike. It needs the pg_trgm extension",
						do: [{
							rule: 'index.trigram',
							drizzle: `index('${indexName(t, [p.col], 'trgm')}').using('gin', sql\`\${${
								key(t, p.col)
							}} gin_trgm_ops\`)`,
							sql: `create extension if not exists pg_trgm;\ncreate index ${ident(indexName(t, [p.col], 'trgm'))} on ${
								ident(t.name)
							} using gin (${ident(p.col)} gin_trgm_ops);`,
							serves: [...p.sites].map((s) => ({ at: s, use: `${p.col} like/ilike …` })),
						}],
					},
					{
						answer: 'no, they are rare (an admin page, a report)',
						because:
							'each search checks every row, which is fine if it runs a few times a day; the index would cost every write',
						do: [],
					},
				],
			});
		}
		// the index is advised whatever the table's size: on a small table it costs next to nothing, and if the table
		// grows it pays off. The size is a note, not a question
		const bytes = rowBytes(t);
		const small = smallRows(bytes);
		out.tables.push({
			table: t.name,
			do: now,
			size: `rows here are ~${bytes} bytes by the column types: up to ~${small} rows the table is `
				+ `${
					Math.max(1, Math.round((small * bytes) / 8000))
				} page(s), a scan is as cheap as the index, and the planner `
				+ 'skips it. Add it anyway: on a table that small it is a page and a little work per write; once the table '
				+ "grows, every call without it checks every row (30-50 times an index lookup's work at 20k rows), and the "
				+ 'planner starts using it on its own',
			...(then.length && { then }),
		});
	}
	return out;
}

/** The advice as text: each table's indexes, then its questions as a tree with what to add under each answer */
export function toText(a: Advice): string {
	const out: string[] = [];
	const action = (x: Action, pad: string) => {
		out.push(`${pad}+ ${x.drizzle}${x.replaces ? `   (replaces ${x.replaces})` : ''}`);
		for (const s of x.serves) out.push(`${pad}    ${s.at.padEnd(26)} ${s.use}`);
	};
	const question = (q: Question, pad: string) => {
		out.push(`${pad}? ${q.ask}`);
		q.answers.forEach((ans, i) => {
			const last = i === q.answers.length - 1;
			const branch = `${pad}  ${last ? '└' : '├'}─ `;
			const inner = `${pad}  ${last ? ' ' : '│'}  `;
			const none = !ans.do.length && !ans.then?.length;
			out.push(`${branch}${ans.answer}${none ? ': nothing to add' : ''}${ans.because ? ` — ${ans.because}` : ''}`);
			for (const x of ans.do) action(x, inner);
			for (const t of ans.then ?? []) question(t, inner);
		});
	};
	for (const t of a.tables) {
		out.push(`${t.table}`);
		for (const x of t.do) action(x, '  ');
		for (const q of t.then ?? []) question(q, '  ');
		out.push(`  (size: ${t.size})`, '');
	}
	if (a.notes.length) out.push('Not analyzed:', ...a.notes.map((n) => `  ${n}`));
	return out.join('\n');
}
