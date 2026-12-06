// Benchmark of Postgres introspection on a real database. Skipped unless INTROSPECT_BENCH_URL is set.
// How to run it: see "Benchmarks" in tests/postgres/README.md.
import { Pool } from 'pg';
import { fromDatabase } from 'src/dialects/postgres/introspect';
import type { EntityFilter } from 'src/dialects/pull-utils';
import {
	fromDatabase as studioFromDatabase,
	introspectCatalog,
	introspectTables,
	type StudioCatalog,
} from 'src/ext/studio-postgres';
import type { DB } from 'src/utils';
import { expect, test } from 'vitest';
import { fromDatabase as oldFromDatabase } from './introspect-old';

const URL = process.env['INTROSPECT_BENCH_URL'];
const RUNS = Number(process.env['INTROSPECT_BENCH_RUNS'] ?? 5);
// drizzle-kit connects with a pool of one connection, so the queries of one introspection run one after another
const POOL = Number(process.env['INTROSPECT_BENCH_POOL'] ?? 1);
// `schema.name` of one table: introspect only it, as Studio does when a table is opened
const TABLE = process.env['INTROSPECT_BENCH_TABLE'];
const [tableSchema, tableName] = TABLE?.includes('.') ? TABLE.split('.', 2) : ['public', TABLE];

// vitest hides console output of tests, so results go to stdout directly
const print = (text: string) => process.stdout.write(`${text}\n`);
const ms = (value: number) => `${value.toFixed(0)}ms`;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

// The versions return the same entities, but not always in the same order: the current one orders privileges by
// type too. Sorting every list makes the results comparable.
const sorted = (result: Record<string, unknown>) =>
	Object.fromEntries(
		Object.entries(result).map(([key, value]) => [
			key,
			Array.isArray(value) ? value.map((it) => JSON.stringify(it)).sort() : value,
		]),
	);

type Introspect = (db: DB, queryCallback: (id: string, rows: Record<string, unknown>[]) => void) => Promise<unknown>;

const variants: Record<string, Introspect> = {};
const filter: EntityFilter | undefined = TABLE
	? (it) => it.type !== 'table' || (it.schema === tableSchema && it.name === tableName)
	: undefined;

variants['old fromDatabase'] = (db, queryCallback) => oldFromDatabase(db, filter, undefined, queryCallback);
variants['fromDatabase'] = (db, queryCallback) => fromDatabase(db, filter, undefined, queryCallback);

test.skipIf(!URL)('introspection benchmark', { timeout: 3_600_000 }, async () => {
	const pool = new Pool({ connectionString: URL, max: POOL });

	// The duration of each query by the rows it returned. Introspection passes these rows on to `queryCallback`
	// together with the name of the query, which is how the durations get their names. The duration is the time on
	// the connection, so it does not include the wait for a free connection either.
	const durations = new WeakMap<object, number>();
	let queries = 0;
	const db: DB = {
		query: async (sql: string, params?: any[]) => {
			queries += 1;
			const client = await pool.connect();
			try {
				const start = performance.now();
				const { rows } = await client.query(sql, params);
				durations.set(rows, performance.now() - start);
				return rows as any[];
			} finally {
				client.release();
			}
		},
	};

	try {
		const { rows: [server] } = await pool.query<{ version: string }>(`SELECT pg_catalog.version() AS version`);
		print(`\n${server!.version}`);
		if (TABLE) {
			// a missing table gives empty results that look like a fast run
			const { rows: tables } = await pool.query(
				`SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')`,
				[tableSchema, tableName],
			);
			if (tables.length === 0) {
				throw new Error(
					`INTROSPECT_BENCH_TABLE: there is no table ${tableSchema}.${tableName} (names are case-sensitive)`,
				);
			}
		}
		print(`pool of ${POOL} connection(s)${TABLE ? `, only table ${tableSchema}.${tableName}` : ''}`);

		const results = new Map<string, Record<string, unknown>>();
		const medians = new Map<string, number>();
		for (const [name, introspect] of Object.entries(variants)) {
			await introspect(db, () => {}); // warm-up, fills the catalog caches of the connections

			queries = 0;
			const totals: number[] = [];
			const byQuery = new Map<string, { times: number[]; rows: number }>();
			let result: any;
			for (let i = 0; i < RUNS; i++) {
				const start = performance.now();
				result = await introspect(db, (id, rows) => {
					const entry = byQuery.get(id) ?? { times: [], rows: rows.length };
					entry.times.push(durations.get(rows) ?? Number.NaN);
					byQuery.set(id, entry);
				});
				totals.push(performance.now() - start);
			}

			results.set(name, result);
			medians.set(name, median(totals));
			print(`\n${name}: ${ms(median(totals))} (median of ${RUNS} runs, min ${ms(Math.min(...totals))})`);
			print(`  ${queries / RUNS} queries per run`);
			const counts = ['schemas', 'tables', 'columns', 'indexes', 'fks', 'pks', 'uniques', 'checks', 'enums']
				.concat(['sequences', 'views', 'policies', 'roles', 'privileges', 'procedures'])
				.map((key) => `${key} ${result[key]?.length ?? 0}`);
			print(`  ${counts.join(', ')}`);
			print('  query          |   median |   rows');
			for (const [id, { times, rows }] of [...byQuery].sort((a, b) => median(b[1].times) - median(a[1].times))) {
				print(`  ${id.padEnd(14)} | ${ms(median(times)).padStart(8)} | ${String(rows).padStart(6)}`);
			}
		}

		const old = medians.get('old fromDatabase');
		const current = medians.get('fromDatabase');
		if (old !== undefined && current !== undefined) {
			print(`\nold ${ms(old)} -> new ${ms(current)} (${((current / old) * 100).toFixed(0)}% of the old time)`);
			const oldResult = results.get('old fromDatabase') as { privileges: { schema: string; table: string }[] };
			// with a filter, the old version still returns the privileges of the tables it filtered out
			const oldPrivileges = TABLE
				? oldResult.privileges.filter((it) => it.schema === tableSchema && it.table === tableName)
				: oldResult.privileges;
			expect(sorted(results.get('fromDatabase')!)).toStrictEqual(sorted({ ...oldResult, privileges: oldPrivileges }));
		}
	} finally {
		await pool.end();
	}
});
