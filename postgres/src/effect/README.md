# Drizzle Postgres for Effect

`@drizzle-team/postgres/effect` implements Effect's `SqlClient` on top of the Drizzle Postgres pool. Effect
core then gives you statement spans, transactions, savepoints and typed `SqlError`s. It needs
`effect` 4.2.0 or later as a peer dependency.

The same `DrizzlePostgresClient` runs over Neon's WebSocket proxy and an in-process PGlite, and the Aurora Data API
and the HTTP endpoints have a `SqlClient` of their own. See
[Other transports](#other-transports).

## Quick start

```ts
import { Effect, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })

const program = Effect.gen(function* () {
  const sql = yield* SqlClient
  return yield* sql<{ id: number; name: string }>`select id, name from t where id = ${1}`
})

const rows = await Effect.runPromise(program.pipe(Effect.provide(Database)))
console.log(rows)
```

`DrizzlePostgresClient.layer` provides both `DrizzlePostgresClient` and `SqlClient`. It opens the pool when it is
built and ends the pool when its scope closes. It already includes the transport of the runtime
that you import it for.

## Runtimes

`@drizzle-team/postgres/effect` picks its entry with the same `exports` conditions as the root
import, so the code above runs unchanged on every runtime. It has no fallback either:

| Runtime | `@drizzle-team/postgres/effect` resolves to | The pool dials with |
|---|---|---|
| Node, Bun | `/effect/node` | `node:net` / `node:tls` |
| Deno | `/effect/deno` | `Deno.connect` / `Deno.startTls` |
| Cloudflare Workers | `/effect/cf` | `cloudflare:sockets` (needs `nodejs_compat`) |

To force a runtime, or when a bundler applies no runtime conditions, import the entry from the
table directly.

`/effect/core` has the same `DrizzlePostgresClient`, but its `layer`, `layerConfig` and `make` need a
`DrizzlePostgresTransport` in context. Each runtime entry exports its own as `DrizzlePostgresTransport.layer`, and
`Layer.succeed(DrizzlePostgresTransport.DrizzlePostgresTransport, { connect, cancel })` provides a custom one:

```ts
import { Effect, Layer, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect/core'
import { DrizzlePostgresTransport } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })
  .pipe(Layer.provide(DrizzlePostgresTransport.layer))

await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`select 1`
}).pipe(Effect.provide(Database)))
```

A custom transport has a `connect(config, signal)` function that resolves to a connected socket.
If `config.ssl` is set, the socket must already be TLS-negotiated, because the connection does not
negotiate TLS itself. When `signal` aborts, `connect` must destroy the socket. A transport can also
have a `cancel(config, key, isQueryRunning)` function. Without it, a canceled query closes its
connection. `cancel` opens a new connection to the server and writes a CancelRequest on it. It must
call `isQueryRunning()` just before the write and skip the write if it returns false. False means
that the query has ended, and the request would stop a later query. `config.address` holds the IP
address of the server, from the `remoteAddress` of the socket that `connect` returned. If it is
set, dial it instead of `config.host`. It is missing when that socket has no `remoteAddress`. This
transport dials plain TCP, so it refuses `ssl`, and it sends no cancel requests:

```ts
import net from 'node:net'
import { Effect, Layer, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient, DrizzlePostgresTransport } from '@drizzle-team/postgres/effect/core'

const PlainTcp = Layer.succeed(DrizzlePostgresTransport.DrizzlePostgresTransport, {
  connect: (config, signal) => new Promise((resolve, reject) => {
    if (config.ssl) return reject(new Error('PlainTcp does not support TLS. Remove ssl from the config.'))
    const socket = net.connect({ host: config.host, port: config.port }, () => resolve(socket))
    socket.once('error', reject)
    signal.addEventListener('abort', () => socket.destroy(), { once: true })
  }),
})

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })
  .pipe(Layer.provide(PlainTcp))

await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`select 1`
}).pipe(Effect.provide(Database)))
```

You can also use `DrizzlePostgresClient.layerFromPool` to reuse an existing pool - see [Reusing an existing pool](#reusing-an-existing-pool) below.

## Other transports

| Entry | Service | Talks to |
|---|---|---|
| `/effect/neon-ws` | `DrizzlePostgresClient` | Neon over its WebSocket proxy |
| `/effect/pglite` | `DrizzlePostgresClient` | an in-process [PGlite](https://pglite.dev) |
| `/effect/aurora` | `DrizzleAuroraClient`, a `SqlClient` | the Aurora Data API |
| `/effect/http` | `DrizzlePostgresHttpClient` | the httpostgres gateway |
| `/effect/neon-http` | `DrizzlePostgresNeonHttpClient` | Neon's SQL-over-HTTP endpoint |

Each entry's namespace has `make`, `layer` and `layerConfig`, like the TCP one.

### Neon WebSocket and PGlite

Both speak the Postgres protocol, so their `DrizzlePostgresClient` is the one on this page: `SqlClient`,
transactions, `batch`, `pipeline`, bulk writes, COPY and cursors work unchanged. Only the layer differs. Neon's
takes the TCP settings without `ssl` (the WebSocket carries TLS) plus the
[neon-ws options](../../README.md#runtimes):

```ts no-run
import { Redacted } from 'effect'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect/neon-ws'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make(process.env.DATABASE_URL!) })
```

PGlite's layer takes the instance and leaves it open when its scope closes. Its pool has one connection, and an
interrupted statement runs to the end, as on a server; see [PGlite](../../README.md#pglite) for the session rules:

```ts
import { PGlite } from '@electric-sql/pglite'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect/pglite'

const pg = await PGlite.create()

const rows = await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`create table notes (id int primary key, body text)`
  yield* sql.withTransaction(sql`insert into notes values (1, 'kept')`)
  return yield* sql`select id, body from notes`
}).pipe(Effect.provide(DrizzlePostgresClient.layer(pg))))

console.log(rows) // [{ id: 1, body: 'kept' }]
await pg.close()
```

### Aurora Data API

`DrizzleAuroraClient` is a `SqlClient` whose transactions are Data API transactions: `withTransaction` calls
BeginTransaction, its statements carry the transaction's id, and it ends with CommitTransaction or
RollbackTransaction. A nested `withTransaction` is a savepoint. It also has `query` with the Aurora client's
options, `batch` (one transaction, statements in turn), `parallel` (each statement its own request, without a
transaction, an outcome per statement) and `batchExecute` (one statement over many parameter sets). `batch` and
`parallel` take Statements, `query` Effects and statements in object form, and run each on this client, whichever
client made it; `batch` takes `withTransaction`'s settings. Parameters are `:p1`, `:p2`, … as in `@drizzle-team/postgres/aurora`:

```ts no-run
import { Effect, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzleAuroraClient } from '@drizzle-team/postgres/effect/aurora'

const Database = DrizzleAuroraClient.layer({
  resourceArn: process.env.AURORA_RESOURCE_ARN!,
  secretArn: process.env.AURORA_SECRET_ARN!,
  database: 'app',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: Redacted.make(process.env.AWS_SECRET_ACCESS_KEY!),
  },
})

await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql.withTransaction(sql`update accounts set balance = balance - ${10} where id = ${1}`)
}).pipe(Effect.provide(Database)))
```

The Data API returns a statement's rows in one response, so `sql.stream` emits them from it. Its errors carry no
SQLSTATE, so most of them are `UnknownError`s.

### HTTP: the gateway and Neon

Each HTTP service is a `SqlClient`, and its layers provide it as one: a Statement runs as one request, with the
`sql` constructor's helpers, `.values`, `.raw`, `.unprepared` and `.stream` (which emits the rows of the one response),
the name transforms (`transformResultNames`, `transformQueryNames`, `transformJson`) and `reactive`. An HTTP request
holds no session, so there are no transactions written as code: `withTransaction` and `reserve` fail with a
`SqlError`, and `afterCommit` dies. Besides, each mirrors its async client. `DrizzlePostgresHttpClient`, over the gateway, has `query`, with the
client's modes and shapes; `batch`, which runs statements as one transaction in one request; `pipeline`, which runs
them in one request without one and gives each statement's outcome as a `Result`; and `parallel`, which sends each as
its own request, all at once, with outcomes as `pipeline` gives them. `DrizzlePostgresNeonHttpClient` has `query`,
`batch` and `parallel`: Neon's HTTP API has no request that runs statements without a transaction, so it has no
`pipeline`, as the async `neon-http` client has none. Each takes statements in object form, `query` Effects and
Statements of any `SqlClient` mixed, and types each result as its statement's: a Statement gives its rows, so
`batch` given only Statements is `SqlClient.batch`. A `query` with its own `authToken` fails the call: the request's
token applies to all of its statements.

```ts no-run
import { Effect, Redacted } from 'effect'
import { DrizzlePostgresNeonHttpClient } from '@drizzle-team/postgres/effect/neon-http'

const Database = DrizzlePostgresNeonHttpClient.layer({ url: Redacted.make(process.env.DATABASE_URL!) })

const [moved, total] = await Effect.runPromise(Effect.gen(function* () {
  const client = yield* DrizzlePostgresNeonHttpClient.DrizzlePostgresNeonHttpClient
  return yield* client.batch([
    { sql: 'update accounts set balance = balance - $1 where id = $2', params: [10, 1] },
    { sql: 'select sum(balance)::int as total from accounts', mode: 'object' },
  ])
}).pipe(Effect.provide(Database)))
```

`@drizzle-team/postgres/effect/http` takes the gateway client's settings, with `authToken` as `Redacted`. For
transactions written as code, use the TCP, Neon WebSocket or Aurora clients.

## Settings from Effect Config

`DrizzlePostgresClient.layerConfig` takes the same settings as `DrizzlePostgresClient.layer`, and each one can be a
`Config`. The values are
read from the current `ConfigProvider` when the layer is built; by default that is the environment.
A missing or invalid value fails the layer with a `ConfigError`:

```ts
import { Config, ConfigProvider, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layerConfig({
  url: Config.Redacted('DATABASE_URL'),
  maxConnections: Config.Int('PG_MAX_CONNECTIONS'),
})

// A fixed provider for this example. Without it, the values come from the environment.
const Environment = ConfigProvider.layer(ConfigProvider.fromUnknown({
  DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:54329/testdb',
  PG_MAX_CONNECTIONS: '5',
}))

await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`select 1`
}).pipe(Effect.provide(Database.pipe(Layer.provide(Environment)))))
```

## Reusing an existing pool

`DrizzlePostgresClient.layerFromPool` builds the client over a pool that you already have, for example the
pool of an app that also uses the async entry point. Both entry points then share its connections.
The layer needs no transport, because the pool already has one, and the pool stays open when the
layer's scope closes:

```ts
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { createPool } from '@drizzle-team/postgres'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect/core'

const pool = createPool('postgres://postgres:postgres@127.0.0.1:54329/testdb')

const rows = await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  return yield* sql`select count(*)::int as n from t`
}).pipe(Effect.provide(DrizzlePostgresClient.layerFromPool(pool))))

console.log(rows, (await pool.query('select 1')).rows)
await pool.end()
```

`DrizzlePostgresClient.fromPool({ acquire })` is the Effect form, with the same shape as `PgClient.fromPool`.
`acquire` is an Effect that yields the pool and runs in the client's scope. With
`Effect.acquireRelease`, the pool ends when that scope closes; with `Effect.succeed(pool)`, the pool
stays open. Pipe the client into `DrizzlePostgresClient.layerFrom` to get a layer:

```ts
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { createPool } from '@drizzle-team/postgres'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect/core'

// The pool ends when the layer's scope closes.
const Database = DrizzlePostgresClient.fromPool({
  acquire: Effect.acquireRelease(
    Effect.sync(() => createPool('postgres://postgres:postgres@127.0.0.1:54329/testdb')),
    (pool) => Effect.promise(() => pool.end()),
  ),
}).pipe(DrizzlePostgresClient.layerFrom)

const rows = await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  return yield* sql`select 1 as n`
}).pipe(Effect.provide(Database)))
console.log(rows)
```

## Creating the client in an Effect

`DrizzlePostgresClient.make` returns the client as a scoped Effect, without a layer. The pool ends when the
scope closes. Like `@effect/sql-pg`, it needs `Reactivity` in context:

```ts
import { Effect, Redacted } from 'effect'
import * as Reactivity from 'effect/reactivity/Reactivity'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const n = await Effect.runPromise(Effect.gen(function* () {
  const client = yield* DrizzlePostgresClient.make({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })
  const [row] = yield* client<{ n: number }>`select 1 as n`
  return row!.n
}).pipe(Effect.scoped, Effect.provide(Reactivity.layer)))

console.log(n) // 1
```

## How statements run

Every statement makes the same pool call as in the async entry point. Outside a transaction it is a pool query,
which shares a connection with other fibers' statements, pipelined. `withTransaction` is `SqlClient`'s own, as in
`@effect/sql-pg`, and every Effect client's: it checks a connection out of the pool for the transaction and sends the
statements the async client's transactions send, `begin`, `commit` and `rollback`, with a nested one a savepoint. The
Effect in it runs in the calling fiber, with `SqlClient.afterCommit`, `Reactivity` invalidations that wait for the
`COMMIT`, and a statement of a fiber that outlives the transaction failing. Bulk calls, COPY and cursors are the pool's own
`bulkInsert`, `copyFrom`, `cursor` and the rest. Streams, `copyTo`, `reserve` and `pipeline` check a connection out
for themselves.

## Queries with Drizzle Postgres's options

`client.query`, where `client` is the `DrizzlePostgresClient` service, runs one statement with Drizzle Postgres's own options: `mode` picks the row format, a
`shape` declares the column types, and `name` makes it a named prepared statement:

```ts
import { Effect, Redacted } from 'effect'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })

await Effect.runPromise(Effect.gen(function* () {
  const client = yield* DrizzlePostgresClient.DrizzlePostgresClient
  const arrays = yield* client.query('select id, name from t where id = $1', [1])
  const objects = yield* client.query('select id, name from t where id = $1', [1], { mode: 'object' })
  const typed = yield* client.query('select id, name from t where id = $1', [1], {
    shape: { id: 'int4', name: 'text' },
    name: 'find_t_by_id',
  })
  console.log(arrays.rows, objects.rows, typed.rows)
}).pipe(Effect.provide(Database)))
```

## Transactions, Batch, Pipeline and Parallel

`batch`, `pipeline` and `parallel` take Statements, `query` Effects and statements in object form
(`{ sql, params, mode, shape }`), mixed, and send them as `pool.batch`, `pool.pipeline` and
`pool.parallel` do. `batch` is also `SqlClient.batch`, and takes `pool.batch`'s options. Inside `withTransaction`,
`batch` is a savepoint on the transaction's connection; `pipeline` and `parallel` die there, since a transaction's
statements can't commit on their own or spread across connections.

```ts
import { Effect, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })

const program = Effect.gen(function* () {
  const sql = yield* SqlClient
  const client = yield* DrizzlePostgresClient.DrizzlePostgresClient
  const count = sql`select count(*)::int as n from t`

  // One transaction on one connection. The options apply to the outermost transaction only, and are the async
  // transaction(options, fn)'s: `isolation`, `readOnly`, `deferrable` and `snapshot`, or the modes as a string.
  yield* client.withTransaction(count, { isolation: 'repeatable read', readOnly: true })
  yield* client.withTransaction(count, 'isolation level serializable')

  // Batch: one transaction in one round trip, all or nothing. Gives each Statement's rows and each other item's result.
  const [rows, result] = yield* client.batch([count, client.query('select 1')])

  // Pipeline: one connection, one round trip, no transaction, each statement commits on its own. Gives one Result per
  // item: a failing statement fails only its own.
  const outcomes = yield* client.pipeline([count, count])

  // Parallel: separate pool connections, so the server runs the statements at the same time. Outcomes as `pipeline`.
  const parallelOutcomes = yield* client.parallel([count, count])
})

await Effect.runPromise(program.pipe(Effect.provide(Database)))
```

Interrupting a statement ends its Effect at once, as interrupted, and stops the statement as `@effect/sql-pg` stops
one, so `Effect.timeout` does what the async entry point's `timeout` option does. A statement on a connection of its
own (in a transaction, a bulk write, a COPY, a `snapshot` query, or any statement of a pool created with
`pipeline: false`) is canceled on the server. One that shares a pipelined connection with other fibers' statements runs
to the end, its result dropped, as a cancel could stop theirs: such a write can still commit, so don't rely on an
interrupt to undo one. Inside a transaction, the interrupt also rolls the whole transaction back. Interrupting
`copyFrom` ends its source, so the COPY fails and leaves no rows.

If a statement in a transaction fails and its error is caught, Postgres rolls the transaction back
at COMMIT. The transaction then fails with an `UnknownError` instead of returning its value, because
nothing in it was saved.

## Bulk writes and json

`bulkInsert` and `bulkUpdate` send many rows as arrays in one statement, and `copyMany` loads them
with COPY, which is the fastest path. Each one takes the table, the column types and the rows, as
arrays or objects. `client.json` binds a value as `jsonb`. Inside `withTransaction`, all of
them run on the transaction's connection:

```ts
import { Effect, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })
const columns = { id: 'int4', name: 'text' } as const

const rows = await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  const client = yield* DrizzlePostgresClient.DrizzlePostgresClient
  return yield* Effect.gen(function* () {
    yield* sql`create temp table items (id int4 primary key, name text, meta jsonb) on commit drop`
    yield* client.bulkInsert('items', columns, [[1, 'a'], [2, 'b']])
    yield* client.copyMany('items', columns, [[3, 'c'], [4, 'd']])
    yield* client.bulkUpdate('items', columns, [{ id: 1, name: 'A' }], { by: 'id' })
    yield* sql`update items set meta = ${client.json({ tags: ['new'] })} where id = 2`
    return yield* sql`select id, name, meta from items order by id`
  }).pipe(client.withTransaction)
}).pipe(Effect.provide(Database)))

console.log(rows)
```

Large calls go out in chunks: `bulkInsert` and `bulkUpdate` size them to the rows, and `copyMany` splits only when
you set `chunk`. With `atomic` (the default), the chunks run in one transaction: the open one, or one of their own,
which goes out in one piece. With `atomic: false`, each
chunk commits on its own; inside a transaction that can't work, so it fails at once.

`onProgress` is an Effect that runs after each chunk, one at a time and in order, and the call returns after the
last one. Failures are typed:

- `SqlError`: the statement failed on the server.
- `BulkInputError`: the call was refused before anything ran, such as a `by` column that is not in the columns.
- `BulkPartialError`: a chunk failed with `atomic: false`. `committedRows` of the rows before it stay written,
  and `error` is the chunk's failure.

```ts
import { Effect, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })
const columns = { id: 'int4', name: 'text' } as const
const rows = Array.from({ length: 300 }, (_, i) => [i, `item ${i}`])

const committed = await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  const client = yield* DrizzlePostgresClient.DrizzlePostgresClient
  yield* sql`create table if not exists bulk_demo (id int4 primary key, name text)`
  yield* sql`truncate bulk_demo`
  yield* client.bulkInsert('bulk_demo', columns, rows, {
    chunk: 100,
    onProgress: (p) => Effect.log(`${p.rows} of ${p.totalRows} rows`),
  })
  // Rows 300-349 commit chunk by chunk; the chunk with the duplicate id 7 fails.
  const again = [...Array.from({ length: 50 }, (_, i) => [300 + i, 'new']), [7, 'duplicate']]
  const failure = yield* client.bulkInsert('bulk_demo', columns, again, { chunk: 25, atomic: false }).pipe(Effect.flip)
  yield* sql`drop table bulk_demo`
  return failure._tag === 'BulkPartialError' ? failure.committedRows : -1
}).pipe(Effect.provide(Database)))

console.log(committed) // 50
```

## Streams, cursors and COPY

`sql.stream` streams rows with backpressure. `DrizzlePostgresClient` also has `stream`, which streams one statement's
rows with the async `stream`'s options (`mode`, `shape`, `snapshot`, `highWaterMark`, …), `cursor`, which returns row
batches from a server-side cursor, `copyFrom`, which takes a `Stream`, and `copyTo`, which returns one. Closing a
stream early stops the work on the server:

```ts
import { Effect, Redacted, Stream } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })

await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  const client = yield* DrizzlePostgresClient.DrizzlePostgresClient

  // The first 3 rows; the server stops the rest of the query.
  const first = yield* sql`select g from generate_series(1, 1000000) g`.stream.pipe(Stream.take(3), Stream.runCollect)

  // COPY ... TO STDOUT as raw bytes, here in the text format.
  const text = yield* client.copyTo('copy (select g from generate_series(1, 3) g) to stdout')
    .pipe(Stream.decodeText(), Stream.mkString)

  // COPY ... FROM STDIN from a Stream, on the transaction's connection.
  const copied = yield* Effect.gen(function* () {
    yield* sql`create temp table copied (g int4) on commit drop`
    yield* client.copyFrom('copy copied from stdin', Stream.make('1\n', '2\n', '3\n'))
    return yield* sql`select count(*)::int as n from copied`
  }).pipe(client.withTransaction)

  console.log(first, JSON.stringify(text), copied)
}).pipe(Effect.provide(Database)))
```

```ts
import { Effect, Redacted, Stream } from 'effect'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })

const batches = await Effect.runPromise(Effect.gen(function* () {
  const client = yield* DrizzlePostgresClient.DrizzlePostgresClient
  return yield* client.cursor({ sql: 'select g from generate_series(1, 10) g', fetchSize: 4 }).pipe(Stream.runCollect)
}).pipe(Effect.provide(Database)))

console.log(batches.map((rows) => rows.length)) // [4, 4, 2]

const rows = await Effect.runPromise(Effect.gen(function* () {
  const client = yield* DrizzlePostgresClient.DrizzlePostgresClient
  return yield* client.stream('select g from generate_series(1, 3) g', [], { shape: { g: 'int4' } }).pipe(Stream.runCollect)
}).pipe(Effect.provide(Database)))

console.log(rows) // [{ g: 1 }, { g: 2 }, { g: 3 }]
```

Inside `withTransaction`, every method runs on the transaction's connection, `stream` and `cursor` included.

## Errors

A failed statement fails with a `SqlError`. Its `reason` follows the SQLSTATE table of
`@effect/sql-pg`, for example `UniqueViolation`, `ConstraintError`, `SqlSyntaxError`,
`DeadlockError`, `SerializationError` or `StatementTimeoutError`, and its `cause` is Drizzle Postgres's
`PgError`:

```ts
import { Effect, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({ url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb') })

const error = await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  return yield* sql`select * from no_such_table`.pipe(Effect.flip)
}).pipe(Effect.provide(Database)))

console.log(error.reason._tag) // 'SqlSyntaxError', from SQLSTATE 42P01
```

Building the layer opens no connection: the first statement does, as with `@effect/sql-pg`. A statement that
couldn't get a connection fails with a `ConnectionError` of `operation: 'connect'` (an `AuthenticationError` for a
rejected login), whatever the statement was. It never ran, so it is safe to retry. A connect timeout's `cause` is a
`ConnectTimeoutError`, with `code: 'ETIMEDOUT'`. While the database is down a statement waits for it to come back,
30 seconds by default: `reconnect: { acquireTimeoutMs }` changes that, and `reconnect: false` fails at once.

A transaction whose `ROLLBACK` fails dies, as in `@effect/sql-pg`: the `ROLLBACK`'s `SqlError` is a defect, and the
failure that ended the transaction is one next to it. A connection that was lost has no transaction left to roll
back, so no `ROLLBACK` is sent on it.

## Spans

Effect core creates one span per statement with `db.system.name`, `db.namespace`,
`server.address`, `server.port` and `driver: "drizzle-postgres"`. With `metrics: true`, each statement
span also gets Drizzle Postgres's timings and sizes: queue wait, time to first byte, download, decode,
total, bytes sent and received, the row count, and whether a cached prepared statement was reused. The spans of `query`, `bulkInsert`,
`bulkUpdate`, `copyMany` and `copyFrom` get them too. `copyTo`, `cursor` and `sql` streams have
no timings. With the option off, the driver collects no timings.

The spans of `query`, `batch`, `pipeline`, `parallel` and the other calls are made as Effect makes the spans of
`sql` statements: named by `Statement.SpanNameGenerator`, with `effect.sql.method` (`execute`, `executeBatch`,
`executePipeline`, `executeParallel`, …) and `db.query.text`. A call of several statements is named
`BATCH <target>`, with `db.operation.name: "BATCH"` and `db.operation.batch.size`, as `SqlClient.batch` names its
span. `withTransaction` has `sql.transaction`, the parent of the spans in it, with a span per control statement:
`BEGIN`, `SAVEPOINT`, `COMMIT`, `ROLLBACK`. With `Statement.SpanPropagationEnabled`, a call's span is the parent of
what runs in it. The HTTP and Aurora services make theirs the same way.

```ts
import { Effect, Redacted } from 'effect'
import { SqlClient } from 'effect/sql/SqlClient'
import { DrizzlePostgresClient } from '@drizzle-team/postgres/effect'

const Database = DrizzlePostgresClient.layer({
  url: Redacted.make('postgres://postgres:postgres@127.0.0.1:54329/testdb'),
  metrics: true,
})

await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* sql`select 1`
}).pipe(Effect.provide(Database)))
```

> [!WARNING]
> A pool that you create with the `otel()` or `sentry()` plugins and pass to `layerFromPool`
> produces two spans per query: one from the plugin and one from Effect. Remove one of them.

## Moving from @effect/sql-pg

Code written against `SqlClient` moves by swapping one layer:

```diff
- PgClient.layer({ url, maxConnections: 10 })
+ DrizzlePostgresClient.layer({ url, maxConnections: 10 })
```

| | `PgClient` (`@effect/sql-pg`) | `DrizzlePostgresClient` |
|---|---|---|
| `LISTEN` and `NOTIFY` | `listen` and `notify` | Not available |
| `interval` columns | An interval object | The Postgres text, such as `'1 day 02:00:00'` |
| Runtimes | Node, through `pg` | Node, Bun, Deno and Cloudflare Workers, plus Neon, PGlite, Aurora and HTTP entries |
| Extras | | `query` with Drizzle Postgres's modes, `batch`, `pipeline`, `parallel` (also statements in object form), `bulkInsert`, `bulkUpdate`, `copyMany`, `copyFrom`, `copyTo`, `cursor`, `stream`, and `metrics` on spans |
