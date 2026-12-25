import crypto from 'node:crypto';
import { type MigrationConfig, readMigrationFiles } from '~/migrator.ts';
import { type SQL, sql } from '~/sql/sql.ts';
import { NO_TRANSACTION_DIRECTIVE, type PgMigrationMeta } from './migration-program.ts';

/**
 * The migrations of a folder for the Postgres migrator: {@link readMigrationFiles}, with the no-transaction directive
 * taken off the first statement and the statements hashed. Only Postgres has migrations without a transaction, so the
 * other dialects read their folders without either.
 */
export function readPgMigrationFiles(config: MigrationConfig): PgMigrationMeta[] {
	return readMigrationFiles(config).map((migration) => {
		const [first = '', ...rest] = migration.sql;
		const [firstLine = ''] = first.split(/\r?\n/, 1);
		const noTransaction = firstLine.trim() === NO_TRANSACTION_DIRECTIVE;

		// The directive isn't part of the first statement, so it's not sent to the database
		const statements = noTransaction ? [first.slice(firstLine.length), ...rest] : migration.sql;

		return {
			...migration,
			noTransaction,
			sql: statements.map((statement, i) => ({
				statement,
				// Hashed here, where `node:crypto` is: the migrator itself also runs where it isn't
				hash: `st${i + 1}:${crypto.createHash('sha256').update(statement.trim()).digest('hex')}`,
				// Only without a transaction: there the statements run one by one
				watched: noTransaction ? readWatchedStatement(statement) : undefined,
			})),
		};
	});
}

/**
 * A statement of a migration that the migrator watches while it runs, by its kind. To watch another kind of statement:
 * add it here, make {@link readWatchedStatement} recognise it, and say in {@link watchers} how its progress is read
 */
export type WatchedStatement = {
	kind: 'create_index_concurrently';
	/** As in `pg_class.relname`: unquoted, and lower case unless it was quoted. Not set when Postgres names the index */
	name?: string;
	/** As `to_regclass()` takes it: each part quoted, with the schema when the statement has it */
	table: string;
} | {
	kind: 'drop_index_concurrently';
	/** As `to_regclass()` takes it: each part quoted, with the schema when the statement has it */
	index: string;
};

/** `query` reads something about a statement, and `message` is what to show for a row of it */
export interface WatcherRead<T> {
	query(statement: T): SQL;
	message(row: Record<string, unknown>): string;
}

/** How one kind of statement is watched. The queries don't run on the statement's connection while it runs */
export interface Watcher<T> {
	/** While the statement runs: how far it is */
	progress: WatcherRead<T>;
	/** After the statement failed: what it left behind, and what to do about it */
	failed?: WatcherRead<T>;
}

type Token = { name: string; word?: string } | { char: string };

/** Words, quoted names and punctuation from the start of a statement. Comments and whitespace are skipped */
function* tokens(statement: string): Generator<Token, void> {
	let i = 0;

	while (i < statement.length) {
		const rest = statement.slice(i);

		const skipped = /^(?:\s+|--[^\n\r]*)/.exec(rest);
		if (skipped) {
			i += skipped[0].length;
			continue;
		}

		// Postgres nests block comments
		if (rest.startsWith('/*')) {
			let depth = 0;
			do {
				if (statement.startsWith('/*', i)) {
					depth++;
					i += 2;
				} else if (statement.startsWith('*/', i)) {
					depth--;
					i += 2;
				} else i++;
			} while (depth > 0 && i < statement.length);
			continue;
		}

		const quoted = /^"((?:[^"]|"")*)"/.exec(rest);
		if (quoted) {
			yield { name: quoted[1]!.replaceAll('""', '"') };
			i += quoted[0].length;
			continue;
		}

		const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(rest);
		if (word) {
			// Postgres folds only ASCII letters of an unquoted name
			const name = word[0].replace(/[A-Z]/g, (char) => char.toLowerCase());
			yield { name, word: name };
			i += word[0].length;
			continue;
		}

		yield { char: rest[0]! };
		i++;
	}
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export const watchers: { [K in WatchedStatement['kind']]: Watcher<Extract<WatchedStatement, { kind: K }>> } = {
	create_index_concurrently: {
		progress: {
			// The build of this table's index with this name, or of any index of the table when Postgres names it. A phase
			// counts pages or rows, never both
			query: ({ name, table }) =>
				sql`select p.phase,
					case when p.blocks_total > 0 then p.blocks_done else p.tuples_done end as done,
					case when p.blocks_total > 0 then p.blocks_total else p.tuples_total end as total
				from pg_stat_progress_create_index p
				left join pg_class c on c.oid = p.index_relid
				where p.relid = to_regclass(${table})${name === undefined ? sql.empty() : sql` and c.relname = ${name}`}`,
			// The phase as Postgres names it, with how much of it is done when the phase counts something
			message: ({ phase, done, total }) =>
				Number(total) > 0 ? `${phase} ${Math.floor((Number(done) / Number(total)) * 100)}%` : `${phase}`,
		},
		// A failed build leaves the index behind, invalid. One that Postgres named can't be told from the table's others
		failed: {
			// No index has an empty name: without a name it finds nothing
			query: ({ name, table }) =>
				sql`select n.nspname as schema, c.relname as name from pg_index i
					join pg_class c on c.oid = i.indexrelid
					join pg_namespace n on n.oid = c.relnamespace
				where i.indrelid = to_regclass(${table}) and c.relname = ${name ?? ''} and not i.indisvalid`,
			message: ({ schema, name }) =>
				`the failed build left the index ${quote(String(name))} invalid. `
				+ `Queries don't use it, and every write to the table still updates it. Drop it before the next run: `
				+ `DROP INDEX CONCURRENTLY ${quote(String(schema))}.${quote(String(name))};`,
		},
	},
	drop_index_concurrently: {
		progress: {
			// Postgres has no progress view for a drop. It marks the index in two steps, and after each one waits for the
			// transactions that use the table, so the marks tell where it is. An index that was invalid before the drop
			// has the first mark from the start
			query: ({ index }) =>
				sql`select indisvalid as valid, indislive as live from pg_index where indexrelid = to_regclass(${index})`,
			message: ({ valid, live }) =>
				valid
					? 'waiting for the lock on the table'
					: `waiting for transactions that use the table, ${live ? 1 : 2} of 2`,
		},
		// A drop that failed after its first step leaves the index behind, invalid
		failed: {
			query: ({ index }) =>
				sql`select indislive as live from pg_index where indexrelid = to_regclass(${index}) and not indisvalid`,
			message: ({ live }) =>
				`the index is still there, invalid. Queries don't use it${
					live ? ', and writes to the table may still update it' : ''
				}. The next run drops it again`,
		},
	},
};

/**
 * Tells if `statement` is one the migrator watches, and what of. It reads only the start of the statement, token by
 * token: a keyword in a string, a comment or a name doesn't count. `undefined` for any other statement, and for one it
 * can't read
 */
export function readWatchedStatement(statement: string): WatchedStatement | undefined {
	const iterator = tokens(statement);
	let token = iterator.next().value;

	const next = () => {
		const current = token;
		token = iterator.next().value;
		return current;
	};
	const eat = (...words: string[]) => words.every((word) => token && 'word' in token && token.word === word && next());

	/** `name` or `schema.name`, each part quoted */
	const qualifiedName = () => {
		const parts: string[] = [];
		do {
			const part = next();
			if (!part || !('name' in part)) return undefined;
			parts.push(quote(part.name));
		} while (token && 'char' in token && token.char === '.' && next());
		return parts.join('.');
	};

	if (eat('drop')) {
		if (!eat('index', 'concurrently')) return undefined;
		if (eat('if') && !eat('exists')) return undefined;

		const index = qualifiedName();
		return index ? { kind: 'drop_index_concurrently', index } : undefined;
	}

	if (!eat('create')) return undefined;
	eat('unique');
	if (!eat('index', 'concurrently')) return undefined;
	if (eat('if') && !eat('not', 'exists')) return undefined;

	// `CREATE INDEX CONCURRENTLY ON ...` leaves the name to Postgres. An index named `on` has to be quoted
	let name: string | undefined;
	if (!(token && 'word' in token && token.word === 'on')) {
		const named = next();
		if (!named || !('name' in named)) return undefined;
		name = named.name;
	}

	if (!eat('on')) return undefined;
	eat('only');

	const table = qualifiedName();
	return table ? { kind: 'create_index_concurrently', name, table } : undefined;
}
