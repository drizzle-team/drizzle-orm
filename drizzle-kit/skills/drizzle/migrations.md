# Drizzle migrations

Entry-point skill for the drizzle-kit migration workflow. Four responsibilities live here: the `defineConfig` reference, the `generate` vs `push` comparison, the per-dialect quirks catalog, and the guide to the migrations folder (snapshots, branches, errors and `drizzle-kit up`). Invocation details (CLI form, SDK form, response shapes) live in the operation topic files.

## Configuration

`defineConfig` is the type-safe entry point. The same object shape is used by both the CLI (loaded automatically from `drizzle.config.ts`) and the SDK (passed inline to `generate` / `push`).

Required fields:

- **`dialect`** — one of `postgresql`, `mysql`, `sqlite`, `turso`, `mssql`, `cockroach`, `singlestore`. For Turso / libsql set `dialect: 'turso'` (with the `@libsql/client` or `@tursodatabase/serverless` driver) — it is a first-class dialect value, not a `sqlite` alias.
- **`schema`** — path or path-glob to the schema file(s). Examples: `'./src/db/schema.ts'`, `['./src/db/**/*.ts']`.
- **`out`** — directory where `generate` writes `.sql` migration files. Conventional: `'./drizzle'`.
- **`dbCredentials`** — per-dialect credential shape. Required for `push` (which connects to a live database) and for the introspect side of some `generate` codepaths. Either a `url` field or a structured object (`{ host, port, user, password, database }`-style); the exact shape varies by dialect. Use environment variables — never hard-code secrets.

Minimal example (postgresql):

```typescript
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
```

## Generate vs push

- **`generate`** — file-based. Computes the diff, writes a `.sql` file under `out`, and exits. The agent (or a human, or CI) reviews the SQL and applies it later via the driver's migrate runner. Safest for production. Pairs naturally with code-review workflows. See [generate.md](generate.md) for invocation details.
- **`push`** — direct application. Computes the diff and executes the DDL against the live database immediately. No migration file. Fastest feedback loop during development. In production, destructive changes (dropping a non-empty entity, changing a column's SQL type, or recreating a SQLite table to add a `NOT NULL` column) return `status: 'missing_hints'` and require explicit approval via the [hints.md](hints.md) resolution loop before they apply. See [push.md](push.md) for invocation details.

Choose `generate` for production releases and review workflows; choose `push` for rapid local iteration. Both operations share one JSON envelope (decoded by [responses-and-errors.md](responses-and-errors.md)) and one hint vocabulary.

To go the other direction — introspect an existing database into a Drizzle schema instead of driving the database from a schema — see [pull.md](pull.md).

## Dialect notes

The diff engine and dialect surface are shared by `generate` and `push`, so the per-dialect quirks below apply uniformly to both operations.

- `postgresql` — full surface: schemas, enums, sequences, views, policies, roles, privileges. `confirm_data_loss` on `view` fires only for materialized views (regular views drop silently). `serial` / `bigserial` columns auto-create their sequences with no `confirm_data_loss` prompt. A change of only the array dimensions of a column writes `SET DATA TYPE` with a plain cast in `USING`. The database refuses this cast for most types, for example from `integer` to `integer[]`. For `generate`, write the conversion into the `USING` clause of `migration.sql` before you run it. `push` stops with the error of the database, and it writes nothing for a change between two array dimension counts.
- `mysql` — `confirm_data_loss` with `reason: 'type_change'` fires on any `ALTER COLUMN` whose dialect-native type would change; `reason_details` carries `{ from, to }` with dialect-native spellings. `unsupported_schema_change/drop_pk_dependency` blocks `DROP PRIMARY KEY` when foreign keys reference the dropped columns and no covering UNIQUE exists. `unsupported_schema_change/fk_target_not_unique` blocks `CREATE FOREIGN KEY` when the referenced columns are not unique. No `schema` / `enum` / `sequence` / `policy` / `role` / `privilege` kinds.
- `sqlite` — table-rebuild semantics: most ALTERs emit `recreate_table` statements (copy-into-new-table, swap, drop-old). `confirm_data_loss/add_not_null` issues a `DELETE` to truncate nulls before the rebuild — approve only when row loss is acceptable. No `primary_key` / `add_unique` `confirm_data_loss` kinds. `turso` (libsql) shares the sqlite handler over the libsql driver.
- `mssql` — `sp_rename` fails when a check uses the column, so the column rename can give `unsupported_schema_change/rename_blocked_by_check_constraint`. `push` gives it when the table has any `CHECK` constraint, also one that does not use the column. For `push`, the agent must drop the constraint, rename, then recreate. `generate` gives it only when a check stays unchanged in the schema and still names the old column, or when the same change renames a check that names the column. A check that changes to the new column name is dropped and added again around the rename, also when the identity of another column changes in the same migration. `unsupported_schema_change/rename_schema_unsupported` is unconditional — MSSQL has no schema rename. `schema` kind is available for create / drop. When `generate` refuses a change, it gives the same error as `push` and writes no migration.
- `cockroach` — postgres-family; surface largely mirrors `postgresql`. Materialized-view drops are the only `confirm_data_loss/view` trigger. Distributed-schema notes surface in `--explain` mode.
- `singlestore` — inherits the MySQL handler shape. Same `unsupported_schema_change` variants apply (`drop_pk_dependency`, `fk_target_not_unique`). No `schema` / `enum` / `sequence` / `policy` / `role` / `privilege` kinds.

## The migrations folder

`generate` writes each migration into its own folder under `out`:

```text
drizzle/
  20260101120001_init/
    migration.sql
    snapshot.json
  20260101120002_add_email/
    migration.sql
    snapshot.json
```

The folder name starts with the UTC time (`YYYYMMDDHHMMSS`) and ends with the migration name. `migration.sql` is the SQL that the migrator runs. `snapshot.json` is what drizzle-kit reads to compute the next migration and to check branches. The drizzle-orm migrator reads only `migration.sql`, and it runs the folders in folder-name order.

Every snapshot has an `id` and a `prevIds` list with the ids of its parent snapshots. Most snapshots have one parent. A merge snapshot has several.

Do not edit `snapshot.json` files by hand. To change a migration that no database has run yet, delete its folder and run `generate` again.

### Base and diff snapshots (postgresql, cockroach, mysql, mssql, sqlite and turso)

For postgresql, drizzle-kit writes snapshot format 11. For cockroach, it writes snapshot format 2. For mysql, it writes snapshot format 7, for sqlite and turso, snapshot format 8, and for mssql, snapshot format 3. These formats have the same shapes as postgresql, with their own dialect name. A turso snapshot has the dialect name `sqlite`, because sqlite and turso write the same snapshots:

- The first migration gets a **base snapshot**. It holds the full schema.
- Every later migration gets a **diff snapshot**. It holds only what that migration changed, as a list of deltas. A delta creates, drops, alters or renames one entity. A rename is one delta, as in `{ "op": "rename", "key": "tables\u0000[\"public\",\"users\"]", "set": { "name": "accounts" } }`. A rename also changes the entities that hold the old name: for example the columns of a renamed table, or the column list of a key after a column rename. The snapshot stores nothing for those entities. drizzle-kit writes the new name into them when it reconstructs the schema. Mysql, sqlite and turso have no schemas, so their keys have no schema name: `{ "op": "rename", "key": "tables\u0000[\"users\"]", "set": { "name": "accounts" } }`.

drizzle-kit reconstructs the schema of any migration by starting from the base snapshot and applying the deltas of the later snapshots in order. So each migration's `snapshot.json` is small, and a reviewer can read it next to `migration.sql` to see what changed. It also means that every snapshot needs all the snapshots before it: keep every migration folder, and in particular keep the first one. drizzle-kit reconstructs the schema with the installed version.

Every snapshot also stores a **footprint** for each statement of its own migration in `footprints`, in the order of the SQL. Every cockroach index drop and rename names its schema, its table and its index, as `"schema"."table"@"index"`, because two tables of a schema can hold one index name. A footprint names the kind and the target of one schema change and the parts of the schema that the change writes and reads, for example `{ "statementType": "rename_column", "statementTarget": ["column", "public", "users", "email"], ... }`. The `check` command compares the stored footprints of two branches, so its result for an old migration does not change with a newer drizzle-kit. Do not edit `footprints` by hand: a snapshot without the field, or with a malformed footprint, is malformed.

`generate --custom` writes a `migration.sql` that holds only a comment, for hand-written SQL, and a diff snapshot with no deltas and no footprints. drizzle-kit does not read the SQL of a custom migration, so `check` does not see what it changes.

singlestore still writes the full schema into every snapshot.

### Branches and merges

When two git branches each add migrations and then come together, the migrations folder has several leaves: the newest migration of each branch. `generate`, `check` and `migrate` first check that the branches do not conflict. For postgresql, cockroach, mysql, mssql, sqlite and turso, the check compares every stored footprint of one branch with every stored footprint of the other, so a change that a branch makes and later reverts still counts. The same statement on both branches is no conflict when its SQL is idempotent, for example `SET NOT NULL` on one column. A `DISABLE ROW LEVEL SECURITY` on one branch conflicts with a new policy for the same table on the other branch, because postgres does not enforce a policy on a table without row level security. In mysql, foreign key and check constraint names are unique in the database, so two branches that add a foreign key or a check with the same name conflict, also on different tables. `check` accepts two indexes with one name on different tables, because mysql index names are per table. In sqlite, tables, views and indexes share one namespace, and index names are unique in the database. So two branches that add an index with the same name conflict, also on different tables. A sqlite constraint change recreates its table, so it conflicts with every change of that table, of its columns or of its indexes on the other branch, and with a new view that reads the table. In mssql, tables, views and the primary key, foreign key, unique, check and default constraints share one namespace in a schema, so two branches that add two of them with the same name in one schema conflict, also on different tables. Index names are per table, and a primary key or a unique constraint also takes an index name on its table. A move of a table to another schema also moves the names of its constraints.

- If the branches do not conflict, the next `generate` with a schema change writes a **merge migration**. The `prevIds` of its snapshot lists the newest migration of every branch. For postgresql, cockroach, mysql, mssql, sqlite and turso, the one with the newest folder name comes first, the merge snapshot holds only the deltas of the new change, and `migration.sql` holds only the new change, because each branch's SQL already runs from that branch's own folders. If the schema has no new change, `generate` returns `no_changes` and writes nothing, and the branches stay open until the next migration. Open branches do not stop `migrate`. For postgresql, cockroach, mysql, mssql, sqlite and turso, `check` returns a warning in its `ok` result when open branches need a merge migration, or when the schema differs from the migrations. It does not fail. Run `generate --explain` to see the difference, then `generate` to write the migration.
- If the branches conflict, `check`, `generate` and `migrate` stop with the `check_error` code and `kind: "conflicts"`. The report names the conflicting migrations.
- For postgresql, cockroach, mysql, mssql, sqlite and turso, the report also lists the folders that `drizzle-kit generate --fix-conflicts` deletes: the migrations that hold the conflicting statements that check reports, on both branches, and all their children. Check reports one conflict for each pair of branches, so the fix checks the rest again and repeats until no conflict is left. The fix then generates one new migration from the schema. Use it only when no shared database ran the deleted migrations. Every database that ran a deleted migration must be reset. The report warns when the fix would delete a custom migration, because the SQL of a custom migration is lost.

### Folder order

A migration folder must sort after the folders of its parents, because the migrator runs the folders in name order. For postgresql, cockroach, mysql, mssql, sqlite and turso, `generate` takes care of this: if the computer clock is behind the newest parent, the new folder gets that parent's time plus one second. The other dialects always name the folder from the computer clock. Renaming migration folders by hand can break the rule.

### Errors in the migrations folder

For postgresql, cockroach, mysql, mssql, sqlite and turso, `generate`, `check`, `migrate` and `pull` check the history of the migrations folder before they do anything else. `up` checks only a folder that it converts. Each problem below stops the command with the `check_error` code. The `kind` is `"malformed"`, and for a wrong folder order it is `"order"`. [responses-and-errors.md](responses-and-errors.md) decodes the envelope.

- **A snapshot file cannot be read.** The file is not valid JSON, or it has no `id` or no `prevIds` array. Only `snapshot` is set. This happens, for example, when a git merge left conflict markers in `snapshot.json`. Restore the file from git (keep the version from one of the merged git branches), or fix the JSON by hand.
- **A parent is missing.** `parentId` is set to the id of the missing parent, and `snapshot` is the migration that needs it. A migration folder in the middle of the history is gone. Restore that folder from git. If it cannot be restored, delete the migration named in `snapshot` and every later migration, then run `generate` again.
- **The base snapshot is missing.** Only `snapshot` is set. The first migration folder is gone. Restore it from git, or delete the named migration and every later one and run `generate` again.
- **The folder has a second base snapshot.** `snapshot` is the base snapshot with the newer folder name, and `baseSnapshot` is the other one. Two git branches each started from an empty migrations folder, so each wrote a first migration. Delete one of the two migration folders together with every migration that follows it, then run `generate` again.
- **A folder sorts before its parent.** The `kind` is `"order"`, and `parentSnapshot` is set to the parent's `snapshot.json`. Rename the folder named in `snapshot` so that it sorts after the parent folder. migrate finds the migrations that a database already ran by folder name. So in each database that already ran the renamed migration, set `name` of its row in the migrations table (`drizzle.__drizzle_migrations` by default, `__drizzle_migrations` for mysql, sqlite and turso) to the new folder name, or migrate runs that migration again.

Two more problems stop only `generate`, with `kind: "malformed"` and only `snapshot` set. In the first one, the newest migration of a branch does not reconstruct, because a change that a snapshot stores gives one name to two different entities. In the second one, every branch reconstructs, and the branches do not combine for the same reason. `check` and `migrate` do not reconstruct a schema, so they pass on such a folder. Restore the migration folder named in `snapshot` from git, or delete that migration and every later one, then run `generate` again.

Deleting migrations is safe for the history in these cases:

- The newest migration. The next `generate` redoes it from the migration before it.
- A migration together with every later migration.
- A merge migration. Its branches open again, and the next `generate` merges them again.

Only delete a migration that no database has run yet. The migrator does not undo SQL that already ran.

### Upgrading with `drizzle-kit up`

Run `drizzle-kit up` when a command stops with `migrations_outdated_error`, or with `check_error` and `kind: "non_latest"`, or prints "please run drizzle-kit up". This happens with folders that an older drizzle-kit wrote.

`up` changes only the files in the migrations folder:

- If the folder still has `meta/_journal.json` and `meta/<n>_snapshot.json` files, `up` moves every migration into its own folder with `migration.sql` and `snapshot.json`.
- For postgresql, `up` converts every older snapshot to format 11. For cockroach, it converts every older snapshot to format 2. For mysql, it converts every older snapshot to format 7: a file older than format 6 goes to format 6 first, in the same run. For sqlite and turso, it converts every older snapshot to format 8: a file of format 5 or 6 goes to format 7 first, in the same run. For mssql, it converts every older snapshot to format 3: a format 1 file goes to format 2 first, in the same run. A snapshot of a full-state format (format 8 or older for postgresql, format 1 for cockroach, format 6 or older for mysql, format 7 or older for sqlite and turso, format 2 or older for mssql) with no parent becomes a base snapshot, and every other snapshot of a full-state format becomes a diff snapshot. A postgresql snapshot of format 9 or 10 is already a base or a diff snapshot: it keeps its deltas and footprints, and `up` changes only some fields of its entities. Renames that the old snapshots recorded become rename deltas. For each snapshot of a full-state format, `up` also computes the footprints of its migration and stores them. If an old snapshot stores another generated name for a constraint than the reconstructed schema has, `up` adds a drop and a create of that constraint to keep the stored name. `up` does not change the SQL of any migration.

For postgresql, cockroach, mysql, mssql, sqlite and turso, for each snapshot of a full-state format, `up` reconstructs the schema from the new files and compares it with the old file before it rewrites any snapshot. For postgresql, the comparison ignores the name of a primary key that has the Postgres default name `<table>_pkey`: after a table rename, Postgres keeps the old name, and the reconstructed schema keeps it too. If one schema differs, `up` rewrites no snapshot and stops with the `command_output_error` code and `kind: "state_mismatch"`, which names the snapshot and the entity. That is a drizzle-kit bug: keep the old files and report it. `up` moves and writes files only after every check passed, so a failure leaves the folder as it was. A folder that is already current stays as it is, and `upgraded` is then `[]`.

For postgresql, cockroach, mysql, mssql, sqlite and turso, `up` refuses a folder whose history it cannot convert, with the `command_output_error` code and `kind: "history"`. With `parentId`, a migration was deleted in the middle of the history: restore it from git, or delete the migration named in `snapshot` and every later migration, run `up`, and generate them again. With `entry`, that entry of `meta/_journal.json` has no SQL file: restore the file named in `sql`. With `baseSnapshot`, the folder has two first migrations, named in `snapshot` and `baseSnapshot`: delete one of them together with every migration that follows it, run `up` again, and then run `generate`. With only `snapshot`, the migration named in `snapshot` is an old merge whose branches gave one name to two different entities, and the new format does not support such a merge. Delete the merge migration, every later migration, and the migrations of one of its branches after the fork point. After that, run `up` again, and then run `generate`. A database that ran a deleted migration must be reset. `up` writes no backup, so commit the folder before you run it, then review and commit the result. A cockroach folder converts to format 2, a mysql folder converts to format 7, a sqlite or turso folder converts to format 8, and an mssql folder converts to format 3 the same way.

In a folder that still has `meta/_journal.json`, `up` can also stop with `check_error` and `kind: "order"`. The time in `when` of a journal entry is then not at least one second after the time of its parent. Correct `when` in `meta/_journal.json` and run `up` again.

## Collapsing snapshot diffs in code review

singlestore writes the full schema into every `snapshot.json`, and those files grow with the schema. To keep them out of code-review noise, mark them in `.gitattributes`. This is code-review hygiene, not a drizzle-kit command. For postgresql, cockroach, mysql, mssql, sqlite and turso, only the base snapshot holds the full schema. Their projects can leave the diff snapshots visible, because they are short and reviewers can read them next to `migration.sql`.

Target only the snapshot glob `drizzle/*/snapshot.json`. It mirrors the configured `out` dir: the default is `drizzle/`, so an `out: 'migrations'` project uses `migrations/*/snapshot.json` instead. Adjust the leading directory to match `out`. Do not broaden the glob to the whole folder, because `migration.sql` is what reviewers need to read.

Per platform:

- **GitHub** — mark the snapshots as generated so Linguist collapses them by default (reviewers can still expand):

  ```gitattributes
  drizzle/*/snapshot.json linguist-generated=true
  ```

  Linguist detects many generated files by filename and content, but `snapshot.json` is not on that list, so the explicit attribute is required.

- **GitLab** — collapse via the `gitlab-generated` attribute (GA on 16.11+, no feature flag):

  ```gitattributes
  drizzle/*/snapshot.json gitlab-generated
  ```

- **Bitbucket and Gerrit** — neither has a native generated-file collapse mechanism, and neither honors `linguist-generated` or `gitlab-generated`; there is no path-based auto-collapse in their web review UIs. The closest git-native lever is the `-diff` attribute:

  ```gitattributes
  drizzle/*/snapshot.json -diff
  ```

  The `-diff` attribute tells git to treat the path as non-text, so `git diff` prints "Binary files differ" instead of the textual hunk (and GitHub and GitLab show it as a binary diff too). It does not collapse the file in the Bitbucket or Gerrit web review UIs: the snapshot still appears in the changed-files list, without a readable diff. It also removes a diff that is useful locally, because the snapshot is JSON text. Use `-diff` only when that cost is acceptable on those platforms.
