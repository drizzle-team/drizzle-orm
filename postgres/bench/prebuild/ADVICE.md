# Advice rules

`advise.ts` reads an app's code and prints advice in two parts, indexes and round trips.

```
bun --preload ../precompile/preload.ts advise.ts [--entry=main,roundtrips] [--only=indexes|roundtrips] [--json]
```

Every suggested action carries a `rule` id from this list, in the text output and in `--json`. When a suggestion
depends on something the code can't tell (how big a table gets, whether two writes must be atomic), the advice is a
question with one branch per answer. A person can pick the branch; so can an LLM that knows the app.

Status: **done**: implemented in the prototype. **planned**: designed, not built.

## Indexes

Source: the queries the prebuild evaluates (`usage.ts` reads the drizzle objects: wrapped operators, builder
config, relations). Checked against the schema's primary keys, unique constraints and indexes (`advisor.ts`).
A query the prebuild skips (dynamic shape) is listed under *Not analyzed*, never guessed.

| rule | suggests | when | question | status |
|---|---|---|---|---|
| `index.btree` | `index().on(cols)` | a table is filtered by equality, range or order on columns no index starts with. Columns order: equalities, then one range or the order-by | row count (below) | done |
| `index.extend` | a wider index that **replaces** one | an existing index is a prefix of the wanted columns | row count | done |
| `index.fk-join` | `index().on(fk)` | a join or relational `with` reads a table by a foreign key column with no index. Relational filters and order on the child merge into one index per parent (`(author_id, views)`); a plain join's columns don't | row count | done (emitted as `index.btree`) |
| `index.brin` | `.using('brin', col)` | a range on a timestamp/date/serial column | "rows inserted in that column's order, never updated?" | done |
| `index.partial` | `.on(col).where(col = v)` | a boolean column filtered alone | "what share of rows match?" (under ~10%: partial; else nothing) | done |
| `index.trigram` | gin `gin_trgm_ops` + `pg_trgm` | `like`/`ilike` on a column | "searched with a leading wildcard or case-insensitively?" | done |
| `index.size` | nothing, or the index | every index suggestion is under this question | "how many rows will it hold?" | done |
| `index.unused` | drop an index | an index no query uses (needs every query prebuilt) | "do other apps or ad-hoc queries use it?" | planned |
| `index.covering` | `include (cols)` | a hot query selects few columns besides the indexed ones | "is this query on a hot path?" | planned |
| `index.expression` | `.on(sql\`lower(col)\`)` | a filter on a function of a column | none | planned |

### Measured: when an index pays off (`bench/index-lab`, PGlite)

An index replaces checking every row with a tree lookup. Postgres scans a small table quickly anyway; an index
saves CPU, not latency, when the table is small. Crossover by row width (the advisor estimates width from the column
types, `rowBytes`):

| row width | the index wins from |
|---|---|
| narrow, up to ~64 B | ~150 rows |
| medium, up to ~250 B | ~75 rows |
| wide | ~50 rows |

- **Costs nothing too early.** The planner ignores an index while scanning is cheaper, so an index added early
  doesn't slow reads.
- **Write cost.** Each insert pays about +12% (narrow) or +21% (medium) per int index; for wide rows it's within
  noise. That is the "no" branch of `index.size`.

## Round trips

Source: every app module's code, types stripped (`roundtrips.ts`). No query is evaluated. These rules see what a
database can't: the next query was ready before the previous one's result came back.

**How it works.** Per function, the statements of each block are read in order. A statement is a *step* when it
awaits (or, from an async function, returns) one of these:
- a drizzle query: select/insert/update/delete, `execute`, `$count`, `query.*.findFirst/findMany`, a `.prepare()`d
  query's `.execute()`;
- a call of a function that makes queries. Functions are summarized across modules by their imports, so a helper
  counts as the round trips it makes.

Loops multiply a step per item. `if` branches count as the costlier branch. A `db.transaction` counts its callback's
steps plus the commit.

**Dataflow.** A step depends on an earlier one when it reads a variable that the earlier result flowed into,
directly or through other variables. An early exit (`if (!row) return`) makes everything after it depend on what
its test read.

**Round trips.** *Now* is the sum of the steps' round trips. *Needed* is the longest chain of steps that depend on
each other.

| rule | finds | suggests | question | status |
|---|---|---|---|---|
| `roundtrip.sequential` | steps that don't use each other's results, awaited one after another | an explicit `db.batch` or `db.pipeline`, never a bare `Promise.all`. `db.parallel` only appears in the note: on a long-running server with open connections to spare, for heavy queries, at the price of N backends busy per request. Also noted: behind a transaction pooler `db.pipeline` sends one query per round trip, and `db.batch` still sends one | "must they succeed or fail together?" yes: `db.batch`. no: `db.pipeline` | done |
| `roundtrip.helper-returns-query` | a sequential step is a call of a helper whose whole body returns one query | make it return the query itself (drop `async`/`await`), so the call fits the methods above. Callers that await it get the same rows | none | done |
| `roundtrip.transaction-as-batch` | a transaction of independent queries only, with nothing awaited between them but the queries | `db.batch([...])` in place of the transaction: the same transaction, pipelined, one round trip where N statements and the commit take N+1. It pipelines behind a transaction pooler too. An update that follows an insert into another table moves before it (see *Order inside the database* below) | none | done |
| `roundtrip.sequential-in-transaction` | independent queries in a transaction that can't go into one batch as written (multi-query helpers, outside work between them) | inline the helpers, or move the outside work out, then `db.batch` | none | done |
| `roundtrip.interactive-transaction` → `roundtrip.transaction-cte` | an interactive transaction of 3+ queries where some wait on earlier results, all plain queries (select, insert, update, delete, `$count`; no relational queries, helpers, branches or outside work) | first, one statement with data-modifying CTEs, written out: each query but the last becomes `db.$with('qN').as(…)`, and what a query read of an earlier result (`u.id`) reads that part instead. **Into an insert's values from a part returning exactly one row** (an insert of one object): `sql\`(select ${q1.id} from ${q1})\`` in `.values()`, so plain values stay plain and any other row count fails loudly. **From a part that may return none or many rows, or after a JS check on a part**: `insert … select … from qN` (`.select((qb) => qb.select({ … }).from(qN))`), a row per row, none when the check fails. **In a where**: the subquery, or `inArray(col, select … from qN)` when the part returns many. A write a later part reads gets `.returning({ … })`. When the code uses an earlier part's rows and not the last's, every query becomes a part and the statement ends with `db.with(…).select().from(qN)`. A statement is atomic on its own: one round trip, no transaction, nothing to migrate. Its limits are listed as things to change, and the parts they concern are left out of the code with a comment saying where to fold them: (1) a JS check becomes a filter, and the app throws when no row comes back. (2) A query reading or writing a table an earlier part wrote won't see those rows: fold it into that write or use what the part returns. (3) Only the last query's rows come back | "can these change, so the transaction fits one statement?" yes: the CTE. no: the procedure (with JS checks, through "can this logic run in the database?") | done; the generated code for the sample app ran on Postgres |
| `roundtrip.transaction-procedure` | the same, when one statement can't hold it (relational queries, helpers, queries in branches), or the user answers no above | a `procedure()` in the schema, written in drizzle's TS procedure DSL. drizzle-kit compiles it to PL/pgSQL and migrates it with the tables, and `db.call(proc, args)` replaces the transaction. The advice names the API, lists the lines to port and how each maps (`sql\`…\``, `.one()` / `.maybeOne()`, `throw new PgError`, a flat return record), in the order to port them: an update that follows an insert into another table moves first. It writes no SQL | with checks in JS: "can this logic run in the database?" yes: the procedure. no: the transaction stays, with its updates as late as it allows. Outside work awaited inside (a fetch): no question; take it out of the transaction first | done |
| `roundtrip.dependent` | a step that only needs what an earlier insert/update `returning` gave back | a data-modifying CTE, written out by the same generator as `transaction-cte` (a `.values()` subquery from one row, `insert … select` from none or many). Not when the second statement reads or writes a table the first wrote: a CTE's parts share the snapshot from before the statement, so it wouldn't see those rows. Then only a `procedure()` | "anything between them besides passing values (a check, another service)?" no: CTE. yes: a `procedure()` | done |
| `roundtrip.check-then-act` | a select whose result decides a write to the same table (`if (row) update else insert`) | `update … where … returning`, or `insert … on conflict do update` | none. Without a transaction it is a race. Inside one it still is, at read committed, unless the select has `.for('update')` | done |
| `roundtrip.write-then-read` | an insert/update, then a select of the table it wrote | `.returning()` on the write | none | done |
| `roundtrip.loop-insert` | an insert per item of a loop | one multi-row `insert().values(items.map(…))`, or `db.bulkInsert` | "how many items per call?" (up to thousands: values. more: bulk) | done |
| `roundtrip.loop-update` | an update per item | `db.bulkUpdate(table, rows, { by })` | none | done |
| `roundtrip.loop-delete` | a delete per item | `delete … where key = any($1)` | none | done |
| `roundtrip.n-plus-one` | a select per item of a list | one `= any($1)` query per level (the next level keyed by what the first returned), matched in JS: as many queries as levels, whatever the item count. Not a join, which gives a flat row per pair, not each item with its own list. The advice never suggests relational queries | none | done |
| `roundtrip.loop` | other queries per item | `db.pipeline(items.map(…))` | none | done |
| `roundtrip.never-runs` | a builder as a statement of its own, never awaited, returned or executed | `await` it (drizzle builders are lazy: it never runs) | none | done |
| `roundtrip.procedure-outside-transaction` | the same mixed chain outside a transaction (autocommitted steps) | a `procedure()` in the schema, which also makes it atomic | "may a failure halfway leave the earlier writes?" | planned |
| `roundtrip.lock-span` | a transaction that awaits non-database work (fetch, sleep) between queries, with fewer than 3 queries | take that work out of the transaction | none | planned (3+ queries: part of `transaction-procedure`) |
| `roundtrip.request-scope` | the same query run twice in one request handler, through different helpers | run it once and pass the result | "can the data change between the two calls?" | planned |
| `roundtrip.n-plus-one-nested` | an N+1 whose per-item query follows a foreign key, with the result nested (each item with its list) | one query: a lateral join with `rowToJson(…)`, nesting each level as a JSON array the way the relational query does (`left join lateral (select coalesce(json_agg(row_to_json(t.*)), '[]') …)`) | none | planned: waits for `rowToJson` in drizzle |
| `roundtrip.parallel-in-loop` | `Promise.all(items.map(q))` over the pool for many items | `db.pipeline` or one `= any` query: one connection instead of N | "how many items per call?" | planned |

### Measured: pipeline or parallel (`fanout-lab.ts`)

Three independent queries per request, over a TCP proxy that adds 1 ms each way (2 ms round trip), pool of 16,
warm. Time per request (median).

- **`db.pipeline`:** one connection, one write. The server runs the queries in turn.
- **`db.parallel`:** a connection each. The server runs them at once.

| server time per query | sequential | pipeline | batch | parallel |
|---|---|---|---|---|
| **1 request at a time** | | | | |
| 0.1 ms | 7.4 ms | 2.5 ms, 1 write | 2.5 ms | 2.5 ms, 3 writes / 3 connections |
| 1.5 ms | 13.0 | 5.8 | 5.2 | 3.4 |
| 6.6 ms | 26.2 | 21.7 | 22.7 | 11.6 |
| 25 ms | 82.2 | 77.1 | 83.0 | 34.7 |
| **16 requests at once** | | | | |
| ~0 ms | 7.8 | 2.7 | 2.7 | 2.7 (connections busy, so it pipelines too: 1 write) |
| 6.6 ms | 78.1 | 76.6 | 78.4 | 66.0 |
| 25 ms | 340 | 329 | 340 | 280 |

- **Lookups by key:** pipeline and parallel take the same time. The pipeline does it with a third of the
  connections and writes.
- **Queries of a millisecond and more:** parallel wins while the server has idle cores. Under load, every
  connection and core is busy and the two converge.
- **Not measured: a cold pool.** There, `db.parallel` may wait for new connections to open.

Hence the default is `db.pipeline`: it works the same in a serverless function, with a pool of one, and on a big
server, and it keeps one backend busy per request. `db.parallel` buys latency with database load. N backends per
request compete for the cores every other request needs, so it only helps with idle capacity, and that's where the
gain disappears under load.

### Measured: one statement, two ways to pass a returned id (`cte-lab.ts`)

A parent insert whose id feeds a child insert. Rows written (parents / children):

| parent insert returns | interactive tx | `.values()` + subquery | `.select()` |
|---|---|---|---|
| one row | 1 / 1 | 1 / 1 | 1 / 1 |
| no row (conflict) | 0 / 0, error from drizzle (empty `values()`) | 0 / 0, error: null `author_id` | 0 / 0, no error, 0 rows |
| 50 rows | 50 / 50 | 0 / 0, error: more than one row | 50 / 50 |
| child fails a check | 0 / 0 | 0 / 0, parent undone | 0 / 0, parent undone |

One parent at a 2 ms round trip: transaction 10.4 ms (4 writes), `.values()` 2.6 ms, `.select()` 2.5 ms (1 write each).
`.values()` fails loudly only when the target column is not null; into a nullable column it would write null.

### Measured: what the database pays (`tx-cost-lab.ts`)

The `publish` case (check, insert, count) on Postgres 14, client on the same machine. Server CPU is the backend
process's own time (`ps` on its pid): parse, plan, protocol, execution, commit.

| form | statements | wall, sync commit on | server CPU |
|---|---|---|---|
| interactive tx | unnamed / named | 156 / 134 µs | 92 / 70 µs |
| one CTE statement | unnamed / named | 108 / 80 µs | 80 / **56** µs |
| procedure (`CALL`) | unnamed / named | 91 / 90 µs | 62 / 62 µs |

- A bigger statement costs about 24 µs more CPU to parse and plan; named statements (the driver's default) remove it.
- The transaction pays five statements' overhead even without a network.
- One commit in every form, so the commit costs the same.

A hot row: 16 sessions publish for one author and bump its counter, calls per second (median of 3):

| form | local socket | 2 ms round trip | multixacts per call |
|---|---|---|---|
| interactive tx | 3,842 | **406** | 4.6 |
| one CTE statement | **26,576** | 6,657 | 0 |
| procedure, insert then update | 3,891 | 6,574 | 4.7 |
| procedure, update then insert | **26,562** | 6,560 | 0 |

- **The interactive transaction holds the row lock across a round trip** (update to commit), so calls on that row run
  one at a time: 1 / 2.4 ms ≈ 410/s. The one-statement forms reach the most 16 connections can do at that latency.
- **Order inside the database.** An insert's foreign-key check share-locks the parent row until the commit. An update
  of that row after it then works around every other session's share lock (multixacts), 7× slower. So in `db.batch`
  and in a procedure, updates of rows that inserts reference go first; the analyzer moves an update that uses no
  insert's result before inserts into other tables. In a CTE, foreign-key checks run at the end of the statement,
  after every part, so the order doesn't matter there. In an interactive transaction it's the reverse: an update as
  late as possible, to hold its lock for fewer round trips.

### What the round-trip pass doesn't see yet

- **Row counts are guessed from the code.** An insert of one object returns one row; a filter on a column named `id`
  or `limit(1)` returns none or one; anything else, many. The analyzer has no schema, so a key named otherwise reads
  as many (and gets the `insert … select` form, which is correct for any count).
- **Which insert references which row.** The update-first order moves any independent update before inserts into
  another table, without checking for a foreign key between them. The order is free there either way.

- **Calls through values.** Methods on objects, callbacks, functions passed as arguments and class methods are not
  followed. A call through `obj.method()` is not a step.
- **Aliasing.** `const q = db.select()…; await q` is followed only when the builder is awaited where it is written.
- **Promises started early.** `const a = q1; const b = q2; await a; await b` is not a step at all, because a builder
  held in a variable isn't followed. No finding, false or true.
- **Branches.** Steps inside `if` branches are reported per branch, and the `if` counts as its costlier branch. Two
  branches are never merged into one batch.
- **Dataflow is name-based.** Something shared through an object property or a closure counts as no dependency.
  That's why the sequential rules ask about atomicity and don't assert it. Where ordering matters (a write, then a
  query of the same table), the advice says so and offers only order-keeping forms (batch, pipeline), not
  `Promise.all` over the pool.
