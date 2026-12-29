import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import {
	check,
	foreignKey,
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	sqliteView,
	text,
	unique,
	uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import type { Hint } from 'src/cli/hints';
import { interimToDDL, type SQLiteDDL } from 'src/dialects/sqlite/ddl';
import { ddlDiffDry } from 'src/dialects/sqlite/diff';
import { fromDatabaseForDrizzle } from 'src/dialects/sqlite/introspect';
import { deltaFormats } from 'src/migrations/registry';
import { expect, test } from 'vitest';
import {
	type Change,
	expectCommittedVerdicts,
	expectKnownFailures,
	type MatrixDialect,
	runMergeMatrix,
} from '../other/merge-matrix';
import { rename } from '../postgres/migration-flow';
import { createMigrationFlow } from './migration-flow';
import { dbFrom } from './mocks';

// Every change of `changes` is one edit of the base schema. The base has the tables `users` and `posts` and the
// view `user_names`, which reads `users`. The changes that recreate a table recreate `posts`, because a recreate
// of a table that a view reads fails in SQLite. Primary keys have explicit names and text columns, because
// introspection does not read the name of an INTEGER primary key, and a generated name keeps its old value in
// the reconstructed state after a table rename.

type Columns = Record<string, () => any>;
type Extras = Record<string, (t: any, users: any) => any>;
type Parts = {
	users: { name: string; columns: Columns; extras: Extras };
	posts: { columns: Columns; extras: Extras } | null;
	tables: Record<string, (users: any) => unknown>;
	views: Record<string, string>;
};

const baseParts = (): Parts => ({
	users: {
		name: 'users',
		columns: {
			id: () => text().notNull(),
			email: () => text().notNull(),
			name: () => text(),
			nickname: () => text(),
			bio: () => text(),
			role: () => text().default('member'),
		},
		extras: {
			pk: (t) => primaryKey({ name: 'users_pk', columns: [t.id] }),
			emailIndex: (t) => index('users_email_ix').on(t.email),
			nameIndex: (t) => uniqueIndex('users_name_uix').on(t.name),
		},
	},
	posts: {
		columns: {
			id: () => text().notNull(),
			userId: () => text(),
			reviewerId: () => text(),
			title: () => text(),
			score: () => integer(),
			slug: () => text().generatedAlwaysAs(sql`lower(title)`, { mode: 'virtual' }),
		},
		extras: {
			pk: (t) => primaryKey({ name: 'posts_pk', columns: [t.id] }),
			userFk: (t, users) => foreignKey({ name: 'posts_user_fk', columns: [t.userId], foreignColumns: [users.id] }),
			titleIndex: (t) => index('posts_title_ix').on(t.title),
			titleCheck: (t) => check('posts_title_check', sql`length(${t.title}) > 0`),
		},
	},
	tables: {},
	views: { user_names: 'select id, name from users' },
});

const build = (edit: (parts: Parts) => void = () => {}) => {
	const parts = baseParts();
	edit(parts);
	const columnsOf = (columns: Columns) => Object.fromEntries(Object.entries(columns).map(([key, it]) => [key, it()]));
	const users = sqliteTable(
		parts.users.name,
		columnsOf(parts.users.columns),
		(t) => Object.values(parts.users.extras).map((it) => it(t, null)),
	);
	const exports: Record<string, unknown> = { users };
	if (parts.posts) {
		const { columns, extras } = parts.posts;
		exports.posts = sqliteTable('posts', columnsOf(columns), (t) => Object.values(extras).map((it) => it(t, users)));
	}
	for (const [name, table] of Object.entries(parts.tables)) exports[`table_${name}`] = table(users);
	for (const [name, definition] of Object.entries(parts.views)) {
		exports[`view_${name}`] = sqliteView(name, { id: text() }).as(sql.raw(definition));
	}
	return exports;
};

const change = (name: string, edit: (parts: Parts) => void, ...hints: Hint[]): Change<Record<string, unknown>> => ({
	name,
	schema: build(edit),
	hints,
});

const changes = [
	change('rename table users', (p) => {
		p.users.name = 'accounts';
		p.views.user_names = 'select id, name from accounts';
	}, rename('table', 'public.users', 'public.accounts')),
	change('rename indexed column users.email', (p) => {
		delete p.users.columns.email;
		p.users.columns.contact = () => text().notNull();
		p.users.extras.emailIndex = (t) => index('users_email_ix').on(t.contact);
	}, rename('column', 'public.users.email', 'public.users.contact')),
	change('rename plain column users.nickname', (p) => {
		delete p.users.columns.nickname;
		p.users.columns.handle = () => text();
	}, rename('column', 'public.users.nickname', 'public.users.handle')),
	change('add column users.phone', (p) => {
		p.users.columns.phone = () => text();
	}),
	change('add column posts.editorId with a foreign key to users', (p) => {
		p.posts!.columns.editorId = () => text();
		p.posts!.extras.editorFk = (t, users) =>
			foreignKey({ name: 'posts_editor_fk', columns: [t.editorId], foreignColumns: [users.id] });
	}),
	change('drop column users.bio', (p) => {
		delete p.users.columns.bio;
	}),
	change('add index on users.nickname', (p) => {
		p.users.extras.nicknameIndex = (t) => index('users_nickname_ix').on(t.nickname);
	}),
	change('drop index users_email_ix', (p) => {
		delete p.users.extras.emailIndex;
	}),
	change('add unique index on posts', (p) => {
		p.posts!.extras.userTitleIndex = (t) => uniqueIndex('posts_user_title_uix').on(t.userId, t.title);
	}),
	change('drop unique index users_name_uix', (p) => {
		delete p.users.extras.nameIndex;
	}),
	change('move index users_email_ix to two columns', (p) => {
		p.users.extras.emailIndex = (t) => index('users_email_ix').on(t.email, t.name);
	}),
	change('add table tags', (p) => {
		p.tables.tags = () => sqliteTable('tags', { id: text(), label: text() });
	}),
	change('add table comments with a foreign key to users', (p) => {
		p.tables.comments = (users) =>
			sqliteTable('comments', { id: text(), userId: text() }, (t) => [
				foreignKey({ name: 'comments_user_fk', columns: [t.userId], foreignColumns: [users.id] }),
			]);
	}),
	change('drop table posts', (p) => {
		p.posts = null;
	}),
	change('recreate posts: NOT NULL on posts.title', (p) => {
		p.posts!.columns.title = () => text().notNull();
	}),
	change('recreate posts: type of posts.score', (p) => {
		p.posts!.columns.score = () => real();
	}),
	change('recreate posts: add a check', (p) => {
		p.posts!.extras.scoreCheck = (t) => check('posts_score_check', sql`${t.score} >= 0`);
	}),
	change('recreate posts: drop a check', (p) => {
		delete p.posts!.extras.titleCheck;
	}),
	change('recreate posts: add a foreign key', (p) => {
		p.posts!.extras.reviewerFk = (t, users) =>
			foreignKey({ name: 'posts_reviewer_fk', columns: [t.reviewerId], foreignColumns: [users.id] });
	}),
	change('recreate posts: add a unique constraint', (p) => {
		p.posts!.extras.titleUnique = (t) => unique('posts_title_uq').on(t.title);
	}),
	change('recreate posts: change the primary key', (p) => {
		p.posts!.columns.userId = () => text().notNull();
		p.posts!.extras.pk = (t) => primaryKey({ name: 'posts_pk', columns: [t.id, t.userId] });
	}),
	change('recreate posts: add a column with a non-constant default', (p) => {
		p.posts!.columns.createdAt = () => text().default(sql`(CURRENT_TIMESTAMP)`);
	}),
	change('create view post_titles', (p) => {
		p.views.post_titles = 'select id, title from posts';
	}),
	change('change view user_names', (p) => {
		p.views.user_names = 'select id, name from users where id is not null';
	}),
	change('drop view user_names', (p) => {
		delete p.views.user_names;
	}),
	change('add virtual generated column posts.titleLength', (p) => {
		p.posts!.columns.titleLength = () => integer().generatedAlwaysAs(sql`length(title)`, { mode: 'virtual' });
	}),
	change('change generated column posts.slug', (p) => {
		p.posts!.columns.slug = () => text().generatedAlwaysAs(sql`upper(title)`, { mode: 'virtual' });
	}),
];

const migrationsTable = { table: '__drizzle_migrations', schema: '' };

const sqlite: MatrixDialect<Record<string, unknown>, SQLiteDDL> = {
	format: deltaFormats.sqlite,
	base: build(),
	changes,
	createFlow: () => createMigrationFlow(),
	openDatabase: () => {
		const client = new Database(':memory:');
		// The migrator turns foreign keys on, as a real application does.
		client.pragma('foreign_keys = ON');
		return {
			exec: (statement) => client.exec(statement),
			// The default mode also compares view definitions and the names of keys, which a push-mode diff ignores.
			diffStatements: async (state) => {
				const { ddl } = interimToDDL(
					await fromDatabaseForDrizzle(dbFrom(client), () => true, () => {}, migrationsTable),
				);
				return (await ddlDiffDry(ddl, state, 'default')).sqlStatements;
			},
			close: () => client.close(),
		};
	},
};

// The failures that the test accepts, keyed by a change name or a pair key, with the reason.
const knownExceptions: Record<string, string> = {};

test('every pair of changes that check passes merges to the state of the database', async () => {
	const result = await runMergeMatrix(sqlite);
	expectKnownFailures(result, knownExceptions);
	expectCommittedVerdicts('tests/sqlite/sqlite-merge-matrix.json', 'tests/sqlite/merge-matrix.test.ts', result);
	// A rule change that turns most pairs into conflicts leaves too few merges to test.
	const verdicts = Object.values(result.verdicts);
	expect(verdicts.filter((it) => it === 'merges').length).toBeGreaterThanOrEqual(verdicts.length / 2);
}, 60_000);
