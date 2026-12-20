---
name: tests
description: Anything test-related in the drizzle-orm monorepo — running, writing, debugging, or fixing tests. Use whenever the user mentions tests in any way.
---

# Running tests in drizzle-orm

This monorepo's tests fall into two buckets: **unit-style** (no DB, run anywhere) and **DB-backed** (need a real Postgres / MySQL / MariaDB / CockroachDB / MSSQL / SingleStore on a specific port). The DB-backed ones read connection-string env vars from `drizzle-kit/.env`, which itself maps to ports owned by `compose/*.yml`. If any of those three layers is missing — env file, DB container, port match — the test fails with a confusing error (most often `connect ECONNREFUSED` or `process.env.X is not set`). This skill is the fast path through the setup so the user doesn't waste time debugging environment instead of code.

## ⛔ Hard rule — never spawn Docker from test code, test runs, or agent narration

**This rule has four halves. Violating any one of them reads to the user as "tests spawned Docker again".**

**1. Test code must not spawn containers.** Never `import Docker`/`dockerode`/`testcontainers`/`GenericContainer` and never `execSync('docker ...')` in a new test file. The legacy `drizzle-kit/tests/<dialect>/mocks.ts::createDockerDB()` and `integration-tests/tests/{pg,mysql,cockroach,mssql,bun,seeder}/*.test.ts::createDockerDB()` paths exist for historical reasons — DO NOT add new ones, and DO NOT call existing ones from new tests. Wrap new DB-backed tests in `describe.skipIf(!process.env.X)` so a missing env var skips silently.

**2. Latent trigger: legacy `?? createDockerDB()` fallbacks are still wired up.** Many `integration-tests/tests/{pg,mysql,cockroach,mssql,bun,seeder}/*.test.ts` files contain `process.env.X ?? await createDockerDB()`. Running `pnpm --filter integration-tests test:*` without the matching env var will silently spin up a container via `dockerode` — even if you've already brought DBs up via `compose/dockers.sh`. The same fallthrough exists in `drizzle-kit/tests/<dialect>/mocks.ts::prepareTestDatabase()`. **Setting env vars is not optional — it is what prevents Docker spawn.** Always export the connection string before invoking these scripts, even when "just running the suite to see what passes". If you discover a new test using this pattern, flag it as tech debt — do not extend it.

**3. Agent narration must not tempt operators into `docker run`.** When you (or a spawned subagent) summarize how to run a new DB-backed test, **always** reference `bash compose/dockers.sh up <image>` plus the connection-string env var. Never write "this test starts a postgres container" or suggest `docker run` in a final message — the user pattern-matches that as "tests spawned Docker again", even when the underlying code is well-behaved.

**4. Spawned subagents do not inherit this skill.** When delegating any test-writing or test-running work via the Agent tool, paste rules 1–3 verbatim into the subagent prompt. Subagents only see the prompt you give them, not the project's `.claude/skills/` directory. If a subagent's diff adds `import Docker` or its summary tells the operator to `docker run`, that's the failure mode this rule prevents.

## Writing tests — design & quality

The full, authoritative rules live in `.planning/codebase/TESTING.md` § **Test Quality Guidelines (drizzle-kit)**. The essentials (drizzle-kit):

- **Minimize mocks; drive against real in-memory DBs.** PGlite (postgres, via the real `pglite` driver — pass `{ driver: 'pglite', client }` as credentials), `new BetterSqlite3(':memory:')` (sqlite), `@libsql/client` `:memory:` (turso); real servers for mysql/mssql/cockroach/singlestore. Run the REAL diff/introspect/`suggestions` engine — never `vi.doMock` `*/ddl`/`*/diff`/`*/serializer`/`*/introspect` to fabricate output.
- **Only test what a real DB can actually produce.** Test redaction / error envelopes by triggering a real failure (unreachable URL + sentinel credential), not by injecting a fabricated error string. If a behavior can't occur on a real DB, drop it or move it to that dialect's real-DB test.
- **One real-DB test per distinct behavior** — no per-dialect envelope matrices; keep dialect-specific behavior in that dialect's tests.
- **Prefer dependency injection over module mocking** — e.g. `SchemaSource.fromSchema(fromExports(entities))` instead of `vi.doMock`-ing `prepareFromSchemaFiles`.
- **Drop low-value tests** — things unlikely to ever change (presence/frontmatter/static reads), CLI≡SDK parity (shared core guarantees it), pure-function idempotence, defensive `expect(x).toBeDefined()`.
- **No subprocess / built-`dist` / network deps** — no `spawnSync` tsx/node/npx, no `npx …@latest` — unless a single deliberate E2E smoke needs it (`tests/other/bin.test.ts`).
- **House style** — no requirement-ID nomenclature (`MCP-05`, `CHECK-05`, `D-13`) or essay JSDoc in tests; explicit named tests over `test.each` where it aids readability; reuse `tests/<dialect>/mocks.ts`; express fixtures via `fromExports(...)`, not hand-built `{ tables, views, relations }` literals.
- **Tests must run in a CI shard** — `kit:*` runs `./mysql ./sqlite ./other`, `./postgres`, `./cockroach`, `./mssql`, NOT `tests/sdk`/`tests/mcp`/`tests/skills`. Land new tests in `tests/other/`.

When delegating test-writing to a subagent, paste these into the prompt too (subagents don't see this skill).

## Workflow (always run in this order)

### 1. Ensure `drizzle-kit/.env` exists

The committed template is `drizzle-kit/.env.example`; the real file `drizzle-kit/.env` is gitignored and needs to exist for `dotenv/config` (loaded by `tests/{mariadb,mysql,singlestore}/pull.test.ts` and Vitest's built-in dotenv loader) to populate `process.env`.

```bash
[ -f drizzle-kit/.env ] || cp drizzle-kit/.env.example drizzle-kit/.env
```

Skip if `drizzle-kit/.env` already exists — never overwrite the user's local edits. If a test still says `process.env.X is not set` after this, look in `drizzle-kit/.env.example` to see whether the variable is even defined there; if not, the test is reading a key the example doesn't ship and that's a real bug.

### 2. Identify the test target and which DB(s) it needs

Pick the right script. Most users want one of these:

| Command | Cwd | Needs DB? | Compose image(s) | Env vars consumed |
|---|---|---|---|---|
| `pnpm --filter drizzle-kit test` | repo root | no | — | (TEST_CONFIG_PATH_PREFIX) |
| `pnpm --filter drizzle-kit test:types` | repo root | no | — | — |
| `pnpm --filter drizzle-kit test:postgres` | repo root | yes (PGlite by default) | none required; **set `PG_VERSION=16\|17\|18`** to use real postgres → then need `postgres16` / `postgres17` / `postgres18`; postgis subset → `postgres-postgis` | `PG_VERSION`, `PG16_URL`, `PG17_URL`, `PG18_URL`, `POSTGIS_URL` |
| `pnpm --filter drizzle-kit test:other` | repo root | yes (mysql subset) | `mysql` | `MYSQL_CONNECTION_STRING` |
| `pnpm --filter drizzle-kit test:cockroach` | repo root | yes | `cockroach` (or `cockroach-many` for `;`-separated multi-URL parallelism, see the notes) | `COCKROACH_CONNECTION_STRING` |
| `pnpm --filter drizzle-kit test:mssql` | repo root | yes | `mssql` | `MSSQL_CONNECTION_STRING` |
| `pnpm --filter drizzle-kit test:singlestore` | repo root | yes | `singlestore` (see overload below) | `MYSQL_CONNECTION_STRING` |
| `pnpm --filter drizzle-orm test` | repo root | no | — | — |
| `pnpm --filter drizzle-orm test:types` | repo root | no | — | — |
| `pnpm --filter drizzle-seed test` | repo root | no | — | — |
| `pnpm --filter eslint-plugin-drizzle test` | repo root | no | — | — |
| `pnpm --filter integration-tests test:postgres` | repo root | yes | `postgres` (canonical compose port 55433) | `PG_CONNECTION_STRING` (NB: integration-tests has its own `.env`, not drizzle-kit's) |
| `pnpm --filter integration-tests test:mysql` | repo root | yes | `mysql` | `MYSQL_CONNECTION_STRING` |

Notes:
- `drizzle-kit test:postgres` runs against PGlite (in-process) **unless** `PG_VERSION` is set. If the user wants to test against real Postgres (e.g., to repro a production-only behavior), set `PG_VERSION=18` (or 17/16) AND have the matching `postgres18` image running.
- `drizzle-kit test:postgres` (PGlite, no `PG_VERSION`) runs its test files side by side, with at most 3 workers. Every other script, a direct `vitest run`, and every CI run (unless the shard sets it) run files one after another. To override: `KIT_FILE_PARALLELISM=1` or `0` turns file parallelism on or off, and `KIT_MAX_WORKERS=N` sets the worker count. On a 16 GiB machine, memory limits the worker count, so keep it at 3 or less.
- `drizzle-kit test:cockroach` runs files side by side only with `KIT_FILE_PARALLELISM=1 KIT_MAX_WORKERS=3` and the 3 `;`-separated `cockroach-many` URLs in `COCKROACH_CONNECTION_STRING`. Each worker then gets a server of its own. Never run it in parallel against one server, and never with more workers than URLs: each file's setup drops the `drizzle` database and every role on its server. On a 16 GiB Mac this was no faster than one file at a time.
- `drizzle-kit test:other` mixes pure-vitest sqlite/`other` tests with mysql tests — only the mysql portion needs Docker.
- `integration-tests` is a separate package with a separate `.env` (`integration-tests/.env`) and different port conventions — do not confuse the two .env files.
- Every integration-tests common suite (pg, mysql, sqlite, singlestore, dsql, their Effect variants, bun) has `all types … - upstash` tests that **fail** without `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`. Run them against the local Upstash REST API: `bash compose/dockers.sh up upstash`, then `UPSTASH_REDIS_REST_URL=http://localhost:8079` and `UPSTASH_REDIS_REST_TOKEN=drizzle_local_upstash_token` (`integration-tests/.env.example` has both).

### 3. SingleStore overload — important footgun

`drizzle-kit/tests/singlestore/mocks.ts` reads **`MYSQL_CONNECTION_STRING`**, not a separate `SINGLESTORE_CONNECTION_STRING`. So when running `test:singlestore`, the user must:

- Comment the MySQL line in `drizzle-kit/.env`
- Uncomment the SingleStore line that points at `mysql://root:singlestore@127.0.0.1:33307/`

The `.env.example` documents this in a comment block. Don't try to "fix" this in the test code — the overload is intentional and documented as out-of-scope in the `.env.example` header. If the user is running `test:mysql` and `test:singlestore` back-to-back, remind them about the swap.

### 4. Bring up the DBs via `compose/dockers.sh`

Always use `compose/dockers.sh` — never let test mocks spin up Docker via `dockerode`, and never invent ad-hoc `docker run` commands. The script is the single source of truth for "which port is which image on", and each compose YAML carries the canonical healthcheck. Spawned subagents must be told this explicitly because they don't see this skill by default.

```bash
# Start exactly the images the test needs:
bash compose/dockers.sh up <image> [<image>...]

# Examples:
bash compose/dockers.sh up postgres                    # for PG_CONNECTION_STRING tests
bash compose/dockers.sh up postgres18                  # for PG_VERSION=18 ./postgres/ tests
bash compose/dockers.sh up mysql                       # for test:other (mysql subset) or test:mysql
bash compose/dockers.sh up cockroach                   # for test:cockroach, one file at a time
bash compose/dockers.sh up cockroach-many              # for test:cockroach with KIT_FILE_PARALLELISM=1 KIT_MAX_WORKERS=3 (3 URLs)
bash compose/dockers.sh up mssql                       # for test:mssql
bash compose/dockers.sh up singlestore                 # for test:singlestore (after .env swap)
bash compose/dockers.sh up postgres mysql cockroach    # multiple images in one go

# No-args = bring up every supported image (postgres, postgres16/17/18, postgres-postgis,
# postgres-vector, mysql, mariadb, cockroach, cockroach-many, mssql, singlestore, singlestore-many,
# postgres-http-gateway, aws-data-api, neon, turso, planetscale, upstash).
# Heavy on macOS — ~10GB RAM peak. Prefer naming the images you actually need.
bash compose/dockers.sh up
```

The `up` subcommand runs `docker compose ... up -d --wait --wait-timeout 120` and then `bash compose/wait.sh <image>` so the script returns only after the host-side TCP probe succeeds. **Tests are safe to launch immediately after the script returns.** No `sleep` loops needed.

If `bash compose/dockers.sh up <image>` reports `Unknown image '...'`, the image name is wrong; the script prints the valid list. Common mistakes: `postgres-15` (doesn't exist — only 16/17/18), `singlestore2` (use `singlestore-many`).

### 5. Run the test

After `dockers.sh up` returns:

```bash
pnpm --filter <package> <script>     # e.g., pnpm --filter drizzle-kit test:cockroach
```

Run from the repo root with `--filter`; this respects pnpm workspaces and avoids cwd bugs. Internally each package's test:* script invokes `vitest run`, which auto-loads `.env` files from the package directory.

### 6. Tear down (optional)

```bash
bash compose/dockers.sh down <image>       # one image, wipes its volumes
bash compose/dockers.sh down               # all images
```

`down` uses `-v` to wipe volumes — test DBs are ephemeral and `mocks.ts` `clear()` recreates the schema each run, so persistent volumes have no value here. Leaving DBs running between iterations is fine and the common workflow during active development.

## Before debugging a failing test: check for expired `.skipIf` postpones

Many tests in this repo are wrapped in a date-gated postpone:

```ts
test.skipIf(Date.now() < +new Date('2026-06-01'))('add table #16', async () => { ... })
```

The convention: a known-failing test gets postponed to a future date instead of being fixed immediately. While `Date.now() < +new Date(...)` the test is skipped; once the date passes, the test runs again. **If a test starts failing and you don't recognize it as a recent change, grep for it first** — it's very likely an expired postpone, not a regression you introduced.

```bash
grep -rn "skipIf" --include="*.ts" drizzle-kit/tests integration-tests/tests drizzle-orm/tests
```

When the failing test has an expired `.skipIf` date (i.e., today's date ≥ the date in the call), **bump the date to one month from today** rather than try to fix it in-band — that's the established workflow for this repo. Use the actual calendar date (the global context provides today's date), not a relative offset, and use the same `'YYYY-MM-DD'` format already in the file.

If the same test also has a `// @ts-ignore skipIf(Date.now() < +new Date('YYYY-MM-DD')) - just to make it searchable` comment nearby (see `integration-tests/tests/pg/common-pt2.ts:6674` for the pattern), bump the date in the comment too so the search stays consistent.

Only after ruling out an expired postpone should you start debugging the test logic, the schema, or the dialect.

## Common failure patterns and the fix

| Symptom | Likely cause | Fix |
|---|---|---|
| A previously-passing test suddenly fails with no obvious code change | Expired `.skipIf(Date.now() < +new Date('YYYY-MM-DD'))` postpone — the gate just opened | See "Before debugging" section above; bump the date(s) to one month from today |
| `process.env.PG18_URL is not set` (or any `_URL`/`_CONNECTION_STRING`) | `drizzle-kit/.env` missing or env var commented out | Run step 1; check the line is uncommented in `drizzle-kit/.env` |
| `connect ECONNREFUSED 127.0.0.1:55433` (or any port) | DB container not running, or running on the wrong port | `bash compose/dockers.sh up <image>`; if it's already up, check `bash compose/dockers.sh ps <image>` shows it healthy on the expected port |
| Tests hang after starting | Older `dockers.sh` was inline `docker run` with mismatched ports — `git pull` first; the new dispatcher gates on `wait.sh` | `git status` to confirm `compose/dockers.sh` is the dispatcher form, not the old inline form |
| Singlestore tests connect to MySQL | `MYSQL_CONNECTION_STRING` still points at mysql:3306 | Swap the env var per step 3 (singlestore overload) |
| `port is already allocated` from `compose up` | Previous container left bound | `bash compose/dockers.sh down <image>` then re-up; or `docker ps` to find the stray container |
| `EACCES`/permission errors writing tests/postgres/tmp | Stale tmp dir owned by docker | `rm -rf drizzle-kit/tests/<dialect>/tmp/` and re-run |

## Quick reference: image → port → Docker image

| Image | Port | Docker image(s) | Compose file |
|---|---|---|---|
| postgres | 55433 | postgres:17-alpine | compose/postgres.yml |
| postgres16 | 54323 | pgvector/pgvector:pg16 | compose/postgres16.yml |
| postgres17 | 54324 | pgvector/pgvector:pg17 | compose/postgres17.yml |
| postgres18 | 54325 | pgvector/pgvector:pg18 | compose/postgres18.yml |
| postgres-postgis | 54322 | postgis/postgis:16-3.4 | compose/postgres-postgis.yml |
| postgres-vector | 54321 | pgvector/pgvector:pg16 | compose/postgres-vector.yml |
| mysql | 3306 | mysql:8 | compose/mysql.yml |
| mariadb | 33306 | mariadb:11.8 | compose/mariadb.yml |
| cockroach | 26257 | cockroachdb/cockroach:v25.2.0 | compose/cockroach.yml |
| cockroach-many | 26260–26262 | (3× cockroach) | compose/cockroach-many.yml |
| mssql | 1433 | mcr.microsoft.com/azure-sql-edge | compose/mssql.yml |
| singlestore | 33307 | singlestoredb-dev:0.2.67 | compose/singlestore.yml |
| singlestore-many | 3308–3311 | (4× singlestoredb-dev) | compose/singlestore-many.yml |
| upstash | 8079 | redis:7.4-alpine + hiett/serverless-redis-http:0.0.10 | compose/upstash.yml |

For the connection-string format that pairs with each port, copy the matching line from `drizzle-kit/.env.example` — it's the source of truth and tracks every port/credential change.
