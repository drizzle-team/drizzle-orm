import { type Connection, createConnection } from 'mysql2/promise';
import type { Hint } from 'src/cli/hints';
import { fromEntities, interimToDDL, type MysqlDDL } from 'src/dialects/mysql/ddl';
import { ddlDiffDry } from 'src/dialects/mysql/diff';
import { fromDatabaseForDrizzle } from 'src/dialects/mysql/introspect';
import { deltaFormats } from 'src/migrations/registry';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
	type Change,
	expectCommittedVerdicts,
	expectKnownFailures,
	type MatrixDialect,
	runMergeMatrix,
} from '../other/merge-matrix';
import { rename } from '../postgres/migration-flow';
import { createMigrationFlow } from './migration-flow';

// Every change of `changes` is one edit of the base schema. The base has the tables `users`, `posts` and `tags` and
// the view `user_names`, which reads `users`. Foreign keys and checks have explicit names, because a generated name
// keeps its old value in the combined state after a rename. No change moves an index to other columns, because
// generate writes no migration for a change of the columns of a mysql index.

type Table = { name: string; columns: Record<string, string>; extras: Record<string, string> };
type Parts = {
	users: Table;
	posts: Table | null;
	tags: Table | null;
	tables: Record<string, Table>;
	views: Record<string, string>;
};

const baseParts = (): Parts => ({
	users: {
		name: 'users',
		columns: {
			id: 'int().notNull()',
			email: 'varchar({ length: 100 }).notNull()',
			name: 'varchar({ length: 100 })',
			nickname: 'varchar({ length: 100 })',
			bio: 'varchar({ length: 100 })',
			role: `varchar({ length: 20 }).default('member')`,
		},
		extras: {
			pk: 'primaryKey({ columns: [t.id] })',
			emailIndex: `index('users_email_ix').on(t.email)`,
			nameIndex: `uniqueIndex('users_name_uix').on(t.name)`,
			lowerNameIndex: "index('users_lower_name_ix').on(sql`(lower(${t.name}))`)",
		},
	},
	posts: {
		name: 'posts',
		columns: {
			id: 'int().notNull()',
			userId: 'int()',
			reviewerId: 'int()',
			title: 'varchar({ length: 100 })',
			score: 'int().default(0)',
			slug: "varchar({ length: 100 }).generatedAlwaysAs(sql`lower(title)`, { mode: 'stored' })",
		},
		extras: {
			pk: 'primaryKey({ columns: [t.id] })',
			userFk: `foreignKey({ name: 'posts_user_fk', columns: [t.userId], foreignColumns: [table_users.id] })`,
			titleIndex: `index('posts_title_ix').on(t.title)`,
			scoreCheck: "check('posts_score_check', sql`${t.score} >= 0`)",
		},
	},
	tags: {
		name: 'tags',
		columns: { id: 'int().notNull()', label: 'varchar({ length: 100 })' },
		extras: {},
	},
	tables: {},
	views: { user_names: 'select id, name from users' },
});

const tableSource = (exportName: string, { name, columns, extras }: Table) =>
	`export const ${exportName} = mysqlTable('${name}', { ${
		Object.entries(columns).map(([key, it]) => `${key}: ${it}`).join(', ')
	} }, (t) => [${Object.values(extras).join(', ')}]);`;

const build = (edit: (parts: Parts) => void = () => {}) => {
	const parts = baseParts();
	edit(parts);
	const lines = [tableSource('table_users', parts.users)];
	if (parts.posts) lines.push(tableSource('table_posts', parts.posts));
	if (parts.tags) lines.push(tableSource('table_tags', parts.tags));
	for (const [name, table] of Object.entries(parts.tables)) lines.push(tableSource(`table_${name}`, table));
	for (const [name, definition] of Object.entries(parts.views)) {
		lines.push(`export const view_${name} = mysqlView('${name}', { id: int() }).as(sql\`${definition}\`);`);
	}
	return lines.join('\n');
};

const change = (name: string, edit: (parts: Parts) => void, ...hints: Hint[]): Change<string> => ({
	name,
	schema: build(edit),
	hints,
});

const changes = [
	change('rename table users', (p) => {
		p.users.name = 'accounts';
		p.views.user_names = 'select id, name from accounts';
	}, rename('table', 'public.users', 'public.accounts')),
	change('rename view user_names', (p) => {
		p.views.member_names = p.views.user_names;
		delete p.views.user_names;
	}, rename('view', 'public.user_names', 'public.member_names')),
	change('rename indexed column users.email', (p) => {
		delete p.users.columns.email;
		p.users.columns.contact = 'varchar({ length: 100 }).notNull()';
		p.users.extras.emailIndex = `index('users_email_ix').on(t.contact)`;
	}, rename('column', 'public.users.email', 'public.users.contact')),
	change('rename plain column users.nickname', (p) => {
		delete p.users.columns.nickname;
		p.users.columns.handle = 'varchar({ length: 100 })';
	}, rename('column', 'public.users.nickname', 'public.users.handle')),
	change('add column users.phone', (p) => {
		p.users.columns.phone = 'varchar({ length: 100 })';
	}),
	change('drop column users.bio', (p) => {
		delete p.users.columns.bio;
	}),
	change('NOT NULL on users.bio', (p) => {
		p.users.columns.bio = 'varchar({ length: 100 }).notNull()';
	}),
	change('type of users.bio', (p) => {
		p.users.columns.bio = 'varchar({ length: 200 })';
	}),
	change('add default of users.nickname', (p) => {
		p.users.columns.nickname = `varchar({ length: 100 }).default('none')`;
	}),
	change('drop default of users.role', (p) => {
		p.users.columns.role = 'varchar({ length: 20 })';
	}),
	change('add index on users.nickname', (p) => {
		p.users.extras.nicknameIndex = `index('users_nickname_ix').on(t.nickname)`;
	}),
	change('drop index users_email_ix', (p) => {
		delete p.users.extras.emailIndex;
	}),
	change('add expression index on users.email', (p) => {
		p.users.extras.lowerEmailIndex = "index('users_lower_email_ix').on(sql`(lower(${t.email}))`)";
	}),
	change('drop expression index users_lower_name_ix', (p) => {
		delete p.users.extras.lowerNameIndex;
	}),
	change('add unique index on posts', (p) => {
		p.posts!.extras.userTitleIndex = `uniqueIndex('posts_user_title_uix').on(t.userId, t.title)`;
	}),
	change('drop unique index users_name_uix', (p) => {
		delete p.users.extras.nameIndex;
	}),
	change('add primary key on tags', (p) => {
		p.tags!.extras.pk = 'primaryKey({ columns: [t.id] })';
	}),
	change('drop primary key of posts', (p) => {
		delete p.posts!.extras.pk;
	}),
	change('change primary key of posts', (p) => {
		p.posts!.columns.userId = 'int().notNull()';
		p.posts!.extras.pk = 'primaryKey({ columns: [t.id, t.userId] })';
	}),
	change('add foreign key posts_reviewer_fk', (p) => {
		p.posts!.extras.reviewerFk =
			`foreignKey({ name: 'posts_reviewer_fk', columns: [t.reviewerId], foreignColumns: [table_users.id] })`;
	}),
	change('drop foreign key posts_user_fk', (p) => {
		delete p.posts!.extras.userFk;
	}),
	change('change foreign key posts_user_fk to cascade', (p) => {
		p.posts!.extras.userFk =
			`foreignKey({ name: 'posts_user_fk', columns: [t.userId], foreignColumns: [table_users.id] }).onDelete('cascade')`;
	}),
	change('add column posts.editorId with a foreign key to users', (p) => {
		p.posts!.columns.editorId = 'int()';
		p.posts!.extras.editorFk =
			`foreignKey({ name: 'posts_editor_fk', columns: [t.editorId], foreignColumns: [table_users.id] })`;
	}),
	change('add check posts_title_check', (p) => {
		p.posts!.extras.titleCheck = "check('posts_title_check', sql`length(${t.title}) > 0`)";
	}),
	change('drop check posts_score_check', (p) => {
		delete p.posts!.extras.scoreCheck;
	}),
	change('change check posts_score_check', (p) => {
		p.posts!.extras.scoreCheck = "check('posts_score_check', sql`${t.score} >= 1`)";
	}),
	change('create view post_titles', (p) => {
		p.views.post_titles = 'select id, title from posts';
	}),
	change('replace view user_names', (p) => {
		p.views.user_names = 'select id, name from users where id > 0';
	}),
	change('drop view user_names', (p) => {
		delete p.views.user_names;
	}),
	change('add stored generated column posts.titleLength', (p) => {
		p.posts!.columns.titleLength = "int().generatedAlwaysAs(sql`length(title)`, { mode: 'stored' })";
	}),
	change('add virtual generated column posts.titleUpper', (p) => {
		p.posts!.columns.titleUpper = "varchar({ length: 100 }).generatedAlwaysAs(sql`upper(title)`, { mode: 'virtual' })";
	}),
	change('recreate generated column posts.slug', (p) => {
		p.posts!.columns.slug = "varchar({ length: 100 }).generatedAlwaysAs(sql`upper(title)`, { mode: 'stored' })";
	}),
	change('add table comments with a foreign key to users', (p) => {
		p.tables.comments = {
			name: 'comments',
			columns: { id: 'int()', userId: 'int()' },
			extras: {
				userFk: `foreignKey({ name: 'comments_user_fk', columns: [t.userId], foreignColumns: [table_users.id] })`,
			},
		};
	}),
	change('add table events', (p) => {
		p.tables.events = { name: 'events', columns: { id: 'int()' }, extras: {} };
	}),
	change('drop table posts', (p) => {
		p.posts = null;
	}),
	change('drop table tags', (p) => {
		p.tags = null;
	}),
];

const migrationsTable = { table: '__drizzle_migrations', schema: '' };

// DDL in MySQL commits at once, so each run gets a database of its own. The names hold the process id, because
// other mysql test files drop and create the database `drizzle` on the same server.
const databasePrefix = `kit_merge_matrix_${process.pid}_`;
let connection: Connection;
let databaseCount = 0;

const query = async (statement: string, params?: unknown[]) => (await connection.query(statement, params))[0] as any[];

const openDatabase = () => {
	let database: string | undefined;
	const ensure = async () => {
		if (database) return database;
		database = `${databasePrefix}${databaseCount++}`;
		await query(`CREATE DATABASE \`${database}\`;`);
		await query(`USE \`${database}\`;`);
		return database;
	};
	return {
		exec: async (statement: string) => {
			await ensure();
			return query(statement);
		},
		// The server rewrites the text of checks, generated columns and views, which a push-mode diff ignores. The diff
		// changes its inputs, so it gets a copy of the state.
		diffStatements: async (state: MysqlDDL) => {
			const name = await ensure();
			const { ddl } = interimToDDL(
				await fromDatabaseForDrizzle({ query }, name, () => true, () => {}, migrationsTable),
				'pull',
			);
			return (await ddlDiffDry(ddl, fromEntities(state.entities.list()), 'push')).sqlStatements;
		},
		close: async () => {
			if (database) await query(`DROP DATABASE IF EXISTS \`${database}\`;`);
		},
	};
};

const dialect: MatrixDialect<string, MysqlDDL> = {
	format: deltaFormats.mysql,
	base: build(),
	changes,
	createFlow: () => createMigrationFlow(),
	openDatabase,
};

// The failures that the test accepts, keyed by a change name or a pair key, with the reason.
const knownExceptions: Record<string, string> = {};

describe.skipIf(!process.env.MYSQL_CONNECTION_STRING)('mysql merge matrix', () => {
	beforeAll(async () => {
		// The connection names no database, so it works while another test file recreates `drizzle`.
		const url = new URL(process.env.MYSQL_CONNECTION_STRING!);
		url.pathname = '/';
		connection = await createConnection(url.toString());
	});

	afterAll(async () => {
		if (!connection) return;
		const left = (await query('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA'))
			.map((it) => it.name as string)
			.filter((it) => it.startsWith(databasePrefix));
		await connection.end();
		expect(left, 'databases that the merge matrix left behind').toEqual([]);
	});

	test('every pair of changes that check passes merges to the state of the database', async () => {
		const result = await runMergeMatrix(dialect);
		expectKnownFailures(result, knownExceptions);
		expectCommittedVerdicts('tests/mysql/mysql-merge-matrix.json', 'tests/mysql/merge-matrix.test.ts', result);
		// A rule change that turns most pairs into conflicts leaves too few merges to test.
		const verdicts = Object.values(result.verdicts);
		expect(verdicts.filter((it) => it === 'merges').length).toBeGreaterThanOrEqual(verdicts.length / 2);
	}, 1_800_000);
});
