import type { BatchItem } from '~/batch.ts';
import type { PgAsyncDatabase } from '~/pg-core/async/db.ts';
import type { PgQueryResultHKT } from '~/pg-core/session.ts';
import { asyncMigrationRunner } from '~/runtime/async.ts';
import { sql } from '~/sql/sql.ts';
import { duration, type MigrationLogger, migrationLogger } from './logger.ts';
import type { PGMigrationRunner } from './migration-program.ts';
import { type WatchedStatement, type Watcher, type WatcherRead, watchers } from './utils.ts';

/**
 * How often a running statement's progress is read and shown, by how long the statement has run, as `[until, gap]` in
 * ms: every 2 s in the first 10 s, then every 10 s up to a minute, every minute up to 10 minutes, every 3 minutes up to
 * an hour, and every 10 minutes after that. So a build of seconds shows its steps, and one of hours doesn't fill the
 * log or keep asking the database
 */
const POLL_SCHEDULE = [
	[10_000, 2000],
	[60_000, 10_000],
	[600_000, 60_000],
	[3_600_000, 180_000],
	[Infinity, 600_000],
] as const;
const pollGap = (elapsed: number) => POLL_SCHEDULE.find(([until]) => elapsed < until)![1];

/**
 * The migrator's view of an async database. `mode` is how it runs statements atomically:
 * batch - neon http, transaction - all others
 *
 * With `openMonitor`, the statements of a migration that {@link watchers} knows are watched while they run: their
 * progress is read on what `openMonitor` gives for the statement. Watching never fails the migration: without a monitor,
 * or when a read fails, the statement runs unwatched
 *
 * `logger`: `true` logs the run to stderr, and `false` logs nothing, so nothing is watched either. A caller that has its
 * own output (Drizzle Kit) passes a logger of its own
 */
export function pgMigrationRunner(
	db: PgAsyncDatabase<PgQueryResultHKT, any>,
	mode: 'transaction' | 'batch' = 'transaction',
	openMonitor?: () => Promise<{
		/**
		 * A second connection to the database (TCP, WebSocket), or the migration's own database where every query is a
		 * request of its own (HTTP, the Data API)
		 */
		db: PgAsyncDatabase<PgQueryResultHKT, any>;
		/** Called once the statement has ended: closes what was opened for it */
		end?(): Promise<unknown>;
	}>,
	logger: boolean | MigrationLogger = true,
): PGMigrationRunner {
	const commonRunner = asyncMigrationRunner({
		execute: (query) => db.execute(query),
		objects: (query) => db.session.objects(query),
		transaction: (transaction) => db.transaction(transaction),
	});
	const stderrLogger = () => typeof process === 'undefined' ? undefined : migrationLogger(process.stderr);
	const log = logger === true ? stderrLogger() : logger || undefined;

	return {
		...commonRunner,
		async atomically(statementsToRun, generatedStatements = []) {
			if (mode === 'batch') {
				const database = db as PgAsyncDatabase<PgQueryResultHKT, any> & {
					batch(batch: [BatchItem<'pg'>, ...BatchItem<'pg'>[]]): Promise<unknown>;
				};
				// They are sent all at once
				for (const text of generatedStatements) log?.statement(text);
				await database.batch(
					statementsToRun.map((s) => database.execute(s)) as unknown as [BatchItem<'pg'>, ...BatchItem<'pg'>[]],
				);
				return;
			}

			await db.transaction(async (tx) => {
				for (const [i, statement] of statementsToRun.entries()) {
					// The last one is the migrator's own and has no text
					if (generatedStatements[i] !== undefined) log?.statement(generatedStatements[i]);
					await tx.execute(statement);
				}
			});
		},
		logger: log,
		tableSchema: { id: sql`serial` },
		nextId: () => sql`default`,
		// Without a logger there is nothing to show, and without a monitor nothing to read it on
		watch: log && openMonitor && (async (statement, run) => {
			const watcher: Watcher<WatchedStatement> = watchers[statement.kind];
			const startedAt = Date.now();
			const elapsed = () => Date.now() - startedAt;

			const monitor = openMonitor().catch(() => undefined);
			/** Never fails: without a monitor, or when the read fails, there is nothing to show */
			const read = async ({ query, message }: WatcherRead<WatchedStatement>) => {
				try {
					const rows = await (await monitor)?.db.session.objects<Record<string, unknown>>(query(statement));
					return rows?.[0] && message(rows[0]);
				} catch {
					return undefined;
				}
			};

			let running = true;
			const poll = async () => {
				const text = await read(watcher.progress);
				if (!running) return;

				if (text) log.progress(text, false);
				timer = setTimeout(poll, pollGap(elapsed()));
			};
			let timer = setTimeout(poll, pollGap(0));
			const stop = () => {
				running = false;
				clearTimeout(timer);
			};

			try {
				await run();
				stop();
				log.progress(`done in ${duration(elapsed())}`, true);
			} catch (error) {
				stop();
				log.progress(`failed in ${duration(elapsed())}`, true);

				const left = watcher.failed && await read(watcher.failed);
				if (left) log.note(`\nNote: ${left}`);
				throw error;
			} finally {
				await (await monitor)?.end?.().catch(() => {});
			}
		}),
	};
}
