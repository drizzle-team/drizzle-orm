# Postgres tests

CI runs the Postgres tests once, on PGlite. A comparison of every test on PGlite and on Postgres 16, 17 and 18 gave the same results, so a run on each server adds nothing. Run that comparison again before you update PGlite or add a Postgres version to CI.

Some tests can exist only because Postgres versions behave differently. Name such a file `<name>.versions.test.ts`. With `PG_VERSION` set, vitest runs only these files, against the server of that version. To run them in CI, add the `kit:postgres16`, `kit:postgres17` and `kit:postgres18` shards to the test matrix in `.github/workflows/release-feature-branch.yaml`. `.github/ci/run-shard.sh` already has their commands.

To run the versioned files against one server, start that server and PostGIS from the repository root:

```sh
bash compose/dockers.sh up postgres16 postgres-postgis
```

Then run the tests from `drizzle-kit`:

```sh
PG_VERSION=16 PG16_URL=postgres://postgres:postgres@localhost:54323/drizzle \
  POSTGIS_URL=postgres://postgres:postgres@localhost:54322/drizzle pnpm vitest run ./postgres/
```

For Postgres 17 or 18, use `postgres17` and `PG17_URL` (port 54324), or `postgres18` and `PG18_URL` (port 54325).

## Benchmarks

`ddl-diff-bench.test.ts` times `ddlDiff` on generated schemas. Each table has a serial primary key, 20 columns with defaults, a timestamp, two indexes and a foreign key to the previous table. It times three cases: an empty state to the full schema, the schema to an identical copy, and the schema to a copy with one column type changed in every table.

It is skipped unless `DDL_DIFF_BENCH=1`, so normal runs and CI only report it as skipped. Run it from `drizzle-kit`:

```sh
DDL_DIFF_BENCH=1 pnpm vitest run tests/postgres/ddl-diff-bench.test.ts
```

It prints the median time of each case for 100, 200 and 400 tables. Options:

- `DDL_DIFF_BENCH_TABLES=100,1000` sets the table counts.
- `DDL_DIFF_BENCH_RUNS=10` sets the runs per case (5 by default).
- `DDL_DIFF_PROFILE=ddl-diff.cpuprofile` also writes a CPU profile of one "empty -> full" diff of the largest size. Open it in Chrome DevTools (Performance tab) or in VS Code.

Compare times between runs on the same machine only.

`introspect-bench.test.ts` times introspection of an existing database: `fromDatabase` as `pull` and `push` run it, and the Studio `fromDatabase`, which skips procedures. It is skipped unless `INTROSPECT_BENCH_URL` is set. Run it from `drizzle-kit`:

```sh
INTROSPECT_BENCH_URL=postgres://user:password@localhost:5432/db pnpm vitest run tests/postgres/introspect-bench.test.ts
```

It times the current `fromDatabase` next to `introspect-old.ts`, a copy of it from before introspection was split for Studio, and checks that both return the same entities. It prints the server version, then for each variant the median total time, the number of queries per run, the number of entities it found and the median time of each catalog query, slowest first, and at the end the new time as a share of the old one. Options:

- `INTROSPECT_BENCH_RUNS=10` sets the runs (5 by default, after one warm-up run).
- `INTROSPECT_BENCH_POOL=16` sets the connections (1 by default). drizzle-kit connects with one connection, so the queries of one introspection run one after another and the total is close to their sum. With more connections, the queries that do not wait for each other run at the same time.
- `INTROSPECT_BENCH_TABLE=public.users` introspects only that table (`users` alone means `public.users`). Both versions of `fromDatabase` then get a filter for it, and the comparison leaves out the privileges of other tables, which the old version still returns. Two more variants time what Studio runs when a table is opened: `studio catalog + table` for the first table, and `studio table` for a later one, when the catalog is already loaded.
