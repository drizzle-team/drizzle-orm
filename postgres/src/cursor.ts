// Server-side cursor over any SELECT: DECLARE … FETCH batches with constant memory on both
// sides (the executor suspends between fetches). Created SYNCHRONOUSLY and lazily — the
// connection is acquired and the cursor declared on the first next(). Guards against
// abandonment: a client idle timer (non-destructive rollback) + the server's
// idle_in_transaction_session_timeout (fires even if this process is frozen).
//
//   const cur = pool.cursor({ sql: 'select * from orders where created_at > $1', params: [d] })
//   for await (const row of cur) { … }          // rows; cur.batches() for batches; cur.next() for batch|null
//   const rows = await cur.all()                 // drain everything into one array
//   await cur.close()                            // early termination (idempotent)
import { addBrand } from './brand.ts';
import type { Connection } from './connection.ts';
import { setTransactionSnapshotSql } from './encode.ts';
import type { ShapeMapper } from './shape.ts';
import type { ShapeSpec } from './spec.ts';

export interface CursorOptions {
	sql: string;
	params?: unknown[];
	/** Rows per batch (default 5_000). */
	fetchSize?: number;
	/** Row shape: 'object' (default) or 'array'. */
	mode?: 'array' | 'object';
	/** Decode with a declared column shape (same as query's `shape`). */
	shape?: ShapeSpec | ShapeMapper;
	/** Pin an exported snapshot (from replication createSlot) — implies repeatable read, read only. */
	snapshot?: string;
	/** The cursor will be drained fully: plan for throughput (cursor_tuple_fraction = 1.0)
	 *  instead of the fast-startup plans Postgres picks for cursors by default. */
	fullScan?: boolean;
	/** Abandonment guard (default 300_000 = 5 min, 0 = off): if the consumer stops calling
	 *  next() for this long, the cursor aborts (transaction rolled back). The same value is set
	 *  as the server's idle_in_transaction_session_timeout, which kills the session even if
	 *  this process is frozen — the transaction (and its snapshot) can never leak. Not on an
	 *  in-process server (PGlite), which is frozen with the process. */
	idleTimeoutMs?: number;
	/** Hard ceiling for the cursor's whole lifetime (default off). */
	maxDurationMs?: number;
}

/** How a Cursor gets (and gives back) its connection. Pool: dedicated checkout; Connection: itself. */
export interface CursorLease {
	conn: Connection;
	release: () => void;
}

let cursorSeq = 0;

export class Cursor<Row = Record<string, unknown>> implements AsyncIterable<Row> {
	private state: 'idle' | 'open' | 'done' = 'idle';
	private err: Error | null = null;
	private lease: CursorLease | null = null;
	private name = `_postgres_c${cursorSeq++}`;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private deadline: ReturnType<typeof setTimeout> | null = null;
	private opening: Promise<void> | null = null;
	private fetching = false;
	// Opened inside a transaction of its connection: it runs in a savepoint, not a transaction of its own. `null`
	// until open() checks; `true` once the savepoint is set
	private savepoint: boolean | null = null;
	// the cursor_tuple_fraction a fullScan cursor in a transaction puts back when it closes
	private fraction: string | undefined;

	constructor(private acquire: () => Promise<CursorLease>, private opts: CursorOptions) {}

	private get idleMs(): number {
		return this.opts.idleTimeoutMs ?? 300_000;
	}

	/** Acquire + BEGIN + guards + DECLARE. Idempotent; next() calls it lazily. */
	open(): Promise<void> {
		if (this.err) return Promise.reject(this.err);
		if (this.state !== 'idle') return this.opening ?? Promise.resolve();
		this.state = 'open';
		this.opening = (async () => {
			const lease = await this.acquire();
			this.lease = lease;
			try {
				const { conn } = lease;
				if (conn.inTransaction) {
					// in a transaction of the caller's: a savepoint, which its close releases, so the cursor never
					// commits or rolls back the caller's transaction. No server idle guard: it would be the transaction's
					this.savepoint = false;
					if (this.opts.snapshot) {
						throw new Error('snapshot cursors need a fresh transaction — open them outside begin()');
					}
					await conn.execute(`savepoint ${this.name}`);
					this.savepoint = true;
					if (this.opts.fullScan) {
						// set for the transaction, so put back when the cursor closes
						const r = await conn.execute(`select current_setting('cursor_tuple_fraction')`, [], { mode: 'array' });
						this.fraction = String(r.rows[0]![0]);
						await conn.execute('set local cursor_tuple_fraction = 1.0');
					}
				} else {
					await conn.execute(this.opts.snapshot ? 'begin isolation level repeatable read read only' : 'begin');
					// the server's own guard, for a client process frozen before its idle timer fires. An in-process
					// server is frozen with it, and the timeout firing would end its only backend
					if (this.idleMs > 0 && !conn.inProcess) {
						await conn.execute(`set local idle_in_transaction_session_timeout = ${Math.floor(this.idleMs)}`);
					}
					if (this.opts.fullScan) await conn.execute('set local cursor_tuple_fraction = 1.0');
				}
				if (this.opts.snapshot) {
					await conn.execute(setTransactionSnapshotSql(this.opts.snapshot));
				}
				await conn.execute(`declare ${this.name} no scroll cursor for ${this.opts.sql}`, this.opts.params ?? []);
				if (this.opts.maxDurationMs) {
					this.deadline = setTimeout(() => {
						void this.abort(`cursor exceeded maxDurationMs (${this.opts.maxDurationMs}ms)`);
					}, this.opts.maxDurationMs);
				}
			} catch (e) {
				await this.cleanup(e as Error);
				throw e;
			}
		})();
		return this.opening;
	}

	/** The next batch (up to fetchSize rows), or null when exhausted (auto-closed). */
	async next(): Promise<Row[] | null> {
		if (this.err) throw this.err;
		if (this.state === 'done') return null;
		if (this.state === 'idle') await this.open();
		else if (this.opening) await this.opening;
		if (this.err) throw this.err;
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		this.fetching = true;
		let rows: unknown[];
		try {
			const r = await this.lease!.conn.execute(
				`fetch ${Math.max(1, this.opts.fetchSize ?? 5_000)} from ${this.name}`,
				[],
				{ mode: this.opts.mode ?? 'object', ...(this.opts.shape ? { shape: this.opts.shape } : {}) } as never,
			);
			rows = r.rows;
		} catch (e) {
			await this.cleanup(this.err ?? (e as Error));
			throw this.err;
		} finally {
			this.fetching = false;
		}
		if (rows.length < Math.max(1, this.opts.fetchSize ?? 5_000)) {
			if (rows.length === 0) {
				await this.close();
				return null;
			}
			await this.close();
			return rows as Row[];
		}
		// idle window: the consumer is holding this batch — arm the abandonment guard
		if (this.idleMs > 0) {
			this.idleTimer = setTimeout(() => {
				void this.abort(`cursor idle for ${this.idleMs}ms — consumer stopped calling next()`);
			}, this.idleMs);
		}
		return rows as Row[];
	}

	/** Early termination: CLOSE + COMMIT (in a transaction of its connection: RELEASE of its savepoint) + release.
	 *  Idempotent; safe after errors. */
	async close(): Promise<void> {
		if (this.state === 'done') return;
		const wasOpen = this.state === 'open' && !!this.lease;
		this.state = 'done';
		this.clearTimers();
		if (wasOpen && !this.err) {
			const { conn } = this.lease!;
			try {
				await conn.execute(`close ${this.name}`);
				if (this.savepoint) {
					if (this.fraction !== undefined) {
						await conn.execute(`select set_config('cursor_tuple_fraction', $1, true)`, [this.fraction]);
					}
					await conn.execute(`release savepoint ${this.name}`);
				} else await conn.execute('commit');
			} catch {
				try {
					await this.rollback(conn);
				} catch { /* connection gone */ }
			}
		}
		this.lease?.release();
		this.lease = null;
	}

	// guard trip: non-destructive — roll the transaction back (frees cursor + snapshot), keep the
	// connection alive. If the process is frozen and this never runs, the SERVER kills the session.
	private async abort(why: string): Promise<void> {
		if (this.state === 'done' || this.err) return;
		await this.cleanup(new Error(why));
	}

	private async cleanup(e: Error): Promise<void> {
		this.err = e;
		this.state = 'done';
		this.clearTimers();
		if (this.lease) {
			const { conn } = this.lease;
			if (!this.fetching) {
				try {
					await this.rollback(conn);
				} catch { /* connection gone */ }
			} else {try {
					await conn.end();
				} catch { /* mid-fetch: can't interject — drop the connection */ }}
			this.lease.release();
			this.lease = null;
		}
	}

	// What the cursor set up, undone: its own transaction rolled back, or in a transaction of the caller's, back to its
	// savepoint (which puts back a fullScan's setting too) and the savepoint released - none set, nothing to undo
	private async rollback(conn: Connection): Promise<void> {
		if (this.savepoint === null) await conn.execute('rollback');
		else if (this.savepoint) {
			await conn.execute(`rollback to savepoint ${this.name}`);
			await conn.execute(`release savepoint ${this.name}`);
		}
	}

	private clearTimers(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
		if (this.deadline) {
			clearTimeout(this.deadline);
			this.deadline = null;
		}
	}

	/** Drain the rest of the cursor into ONE array (exact-size, single final copy — batches are
	 *  collected by reference, never spread). Called mid-iteration it returns the REMAINING rows;
	 *  after exhaustion it returns []. */
	async all(): Promise<Row[]> {
		const batches: Row[][] = [];
		let total = 0;
		for (;;) {
			const b = await this.next();
			if (b === null) break;
			batches.push(b);
			total += b.length;
		}
		const rows = new Array<Row>(total);
		let i = 0;
		for (const b of batches) for (const r of b) rows[i++] = r;
		return rows;
	}

	/** Alias for all(). */
	drain(): Promise<Row[]> {
		return this.all();
	}

	/** Iterate BATCHES (`for await (const batch of cur.batches())`). Break/throw closes the cursor. */
	async *batches(): AsyncGenerator<Row[]> {
		try {
			for (;;) {
				const b = await this.next();
				if (b === null) return;
				yield b;
			}
		} finally {
			await this.close();
		} // break/throw inside for-await lands here
	}

	/** Iterate ROWS (`for await (const row of cursor)`) — batching stays internal.
	 *  Break/throw closes the cursor. Use batches() or next() for batch-wise consumption. */
	async *[Symbol.asyncIterator](): AsyncGenerator<Row> {
		try {
			for (;;) {
				const b = await this.next();
				if (b === null) return;
				yield* b;
			}
		} finally {
			await this.close();
		}
	}
}

addBrand(Cursor, 'Cursor');
