import mssql from 'mssql';
import type { Hint } from 'src/cli/hints';
import { fromEntities, interimToDDL, type MssqlDDL } from 'src/dialects/mssql/ddl';
import { ddlDiffDry } from 'src/dialects/mssql/diff';
import { fromDatabaseForDrizzle } from 'src/dialects/mssql/introspect';
import { prepareEntityFilter } from 'src/dialects/pull-utils';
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
import { prepareTestDatabase, type TestDatabase } from './mocks';

// Every change of `changes` is one edit of the base schema. The base has the schema `analytics`, the tables
// `users`, `posts` and `tags` in `dbo`, the plain view `user_names` over `users` and the schema-bound view
// `tag_labels` over `tags`. Every constraint has an explicit name, because a generated name keeps its old value in
// the combined state after a table rename. The checks are on `posts`, and the changes rename only columns of
// `users`, so no column rename meets a check. The renamed table is `posts`, which no view
// of the base reads, because generate alters a view before it renames the table that the view reads.

type Table = { schema: string; name: string; columns: Record<string, string>; extras: Record<string, string> };
type View = { schema: string; columns: string; definition: string; bound?: boolean };
type Parts = {
	users: Table;
	posts: Table | null;
	tags: Table;
	tables: Record<string, string>;
	views: Record<string, View>;
};

const baseParts = (): Parts => ({
	users: {
		schema: 'dbo',
		name: 'users',
		columns: {
			id: 'int().notNull()',
			email: 'varchar({ length: 100 })',
			name: 'varchar({ length: 100 })',
			nickname: 'varchar({ length: 100 })',
			bio: 'varchar({ length: 100 })',
			role: `varchar({ length: 20 }).default('member')`,
		},
		extras: {
			pk: `primaryKey({ name: 'users_pk', columns: [t.id] })`,
			emailIndex: `index('users_email_ix').on(t.email)`,
			nameUnique: `unique('users_name_uq').on(t.name)`,
		},
	},
	posts: {
		schema: 'dbo',
		name: 'posts',
		columns: {
			id: 'int().identity()',
			userId: 'int()',
			reviewerId: 'int()',
			title: 'varchar({ length: 100 })',
			score: 'int().default(0)',
			slug: 'varchar({ length: 100 }).generatedAlwaysAs(sql`lower([title])`)',
		},
		extras: {
			pk: `primaryKey({ name: 'posts_pk', columns: [t.id] })`,
			userFk: `foreignKey({ name: 'posts_user_fk', columns: [t.userId], foreignColumns: [table_users.id] })`,
			titleIndex: `index('posts_title_ix').on(t.title)`,
			scoreCheck: "check('posts_score_check', sql`${t.score} >= 0`)",
		},
	},
	tags: {
		schema: 'dbo',
		name: 'tags',
		columns: { id: 'int().notNull()', label: 'varchar({ length: 100 })' },
		extras: {},
	},
	tables: {},
	views: {
		user_names: {
			schema: 'dbo',
			columns: 'id: int(), name: varchar({ length: 100 })',
			definition: 'select [id], [name] from [dbo].[users]',
		},
		tag_labels: {
			schema: 'dbo',
			columns: 'label: varchar({ length: 100 })',
			definition: 'select [label] from [dbo].[tags]',
			bound: true,
		},
	},
});

const tableSource = (exportName: string, { schema, name, columns, extras }: Table) =>
	`export const ${exportName} = ${schema === 'dbo' ? 'mssqlTable' : `${schema}.table`}('${name}', { ${
		Object.entries(columns).map(([key, it]) => `${key}: ${it}`).join(', ')
	} }, (t) => [${Object.values(extras).join(', ')}]);`;

const build = (edit: (parts: Parts) => void = () => {}) => {
	const parts = baseParts();
	edit(parts);
	const lines = [
		`export const analytics = mssqlSchema('analytics');`,
		tableSource('table_users', parts.users),
		tableSource('table_tags', parts.tags),
	];
	if (parts.posts) lines.push(tableSource('table_posts', parts.posts));
	lines.push(...Object.values(parts.tables));
	for (const [name, { schema, columns, definition, bound }] of Object.entries(parts.views)) {
		lines.push(
			`export const view_${name} = ${schema === 'dbo' ? 'mssqlView' : `${schema}.view`}('${name}', { ${columns} })${
				bound ? '.with({ schemaBinding: true })' : ''
			}.as(sql\`${definition}\`);`,
		);
	}
	return lines.join('\n');
};

const change = (name: string, edit: (parts: Parts) => void, ...hints: Hint[]): Change<string> => ({
	name,
	schema: build(edit),
	hints,
});

const changes = [
	change('rename table posts', (p) => {
		p.posts!.name = 'articles';
	}, rename('table', 'dbo.posts', 'dbo.articles')),
	change('move table posts to analytics', (p) => {
		p.posts!.schema = 'analytics';
	}, rename('table', 'dbo.posts', 'analytics.posts')),
	change('rename view user_names', (p) => {
		p.views.member_names = p.views.user_names;
		delete p.views.user_names;
	}, rename('view', 'dbo.user_names', 'dbo.member_names')),
	change('move view user_names to analytics', (p) => {
		p.views.user_names.schema = 'analytics';
	}, rename('view', 'dbo.user_names', 'analytics.user_names')),
	change('rename indexed column users.email', (p) => {
		delete p.users.columns.email;
		p.users.columns.contact = 'varchar({ length: 100 })';
		p.users.extras.emailIndex = `index('users_email_ix').on(t.contact)`;
	}, rename('column', 'dbo.users.email', 'dbo.users.contact')),
	change('rename plain column users.nickname', (p) => {
		delete p.users.columns.nickname;
		p.users.columns.handle = 'varchar({ length: 100 })';
	}, rename('column', 'dbo.users.nickname', 'dbo.users.handle')),
	change('rename index users_email_ix', (p) => {
		p.users.extras.emailIndex = `index('users_mail_ix').on(t.email)`;
	}, rename('index', 'dbo.users.users_email_ix', 'dbo.users.users_mail_ix')),
	change('rename unique constraint users_name_uq', (p) => {
		p.users.extras.nameUnique = `unique('users_name_key').on(t.name)`;
	}, rename('unique', 'dbo.users.users_name_uq', 'dbo.users.users_name_key')),
	change('rename check posts_score_check', (p) => {
		p.posts!.extras.scoreCheck = "check('posts_score_ck', sql`${t.score} >= 0`)";
	}, rename('check', 'dbo.posts.posts_score_check', 'dbo.posts.posts_score_ck')),
	change('rename primary key posts_pk', (p) => {
		p.posts!.extras.pk = `primaryKey({ name: 'posts_key', columns: [t.id] })`;
	}, rename('primary_key', 'dbo.posts.posts_pk', 'dbo.posts.posts_key')),
	change('rename foreign key posts_user_fk', (p) => {
		p.posts!.extras.userFk =
			`foreignKey({ name: 'posts_author_fk', columns: [t.userId], foreignColumns: [table_users.id] })`;
	}, rename('foreign key', 'dbo.posts.posts_user_fk', 'dbo.posts.posts_author_fk')),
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
	change('add index shared_ix on users', (p) => {
		p.users.extras.sharedIndex = `index('shared_ix').on(t.name)`;
	}),
	change('add index shared_ix on posts', (p) => {
		p.posts!.extras.sharedIndex = `index('shared_ix').on(t.title)`;
	}),
	change('add unique constraint posts_title_uq', (p) => {
		p.posts!.extras.titleUnique = `unique('posts_title_uq').on(t.title)`;
	}),
	change('drop unique constraint users_name_uq', (p) => {
		delete p.users.extras.nameUnique;
	}),
	change('add check posts_user_check', (p) => {
		p.posts!.extras.userCheck = "check('posts_user_check', sql`${t.userId} > 0`)";
	}),
	change('drop check posts_score_check', (p) => {
		delete p.posts!.extras.scoreCheck;
	}),
	change('add foreign key posts_reviewer_fk', (p) => {
		p.posts!.extras.reviewerFk =
			`foreignKey({ name: 'posts_reviewer_fk', columns: [t.reviewerId], foreignColumns: [table_users.id] })`;
	}),
	change('drop foreign key posts_user_fk', (p) => {
		delete p.posts!.extras.userFk;
	}),
	change('change primary key posts_pk', (p) => {
		p.posts!.columns.userId = 'int().notNull()';
		p.posts!.extras.pk = `primaryKey({ name: 'posts_pk', columns: [t.id, t.userId] })`;
	}),
	change('add identity to tags.id', (p) => {
		p.tags.columns.id = 'int().identity()';
	}),
	change('add computed column posts.titleLength', (p) => {
		p.posts!.columns.titleLength = `int().generatedAlwaysAs(sql\`len([title])\`, { mode: 'persisted' })`;
	}),
	change('change computed column posts.slug', (p) => {
		p.posts!.columns.slug = 'varchar({ length: 100 }).generatedAlwaysAs(sql`upper([title])`)';
	}),
	change('add table comments with a foreign key to users', (p) => {
		p.tables.comments = tableSource('table_comments', {
			schema: 'dbo',
			name: 'comments',
			columns: { id: 'int()', userId: 'int()' },
			extras: {
				userFk: `foreignKey({ name: 'comments_user_fk', columns: [t.userId], foreignColumns: [table_users.id] })`,
			},
		});
	}),
	change('add table analytics.events', (p) => {
		p.tables.events = tableSource('table_events', {
			schema: 'analytics',
			name: 'events',
			columns: { id: 'int()' },
			extras: {},
		});
	}),
	change('drop table posts', (p) => {
		p.posts = null;
	}),
	change('create view post_titles', (p) => {
		p.views.post_titles = {
			schema: 'dbo',
			columns: 'id: int(), title: varchar({ length: 100 })',
			definition: 'select [id], [title] from [dbo].[posts]',
		};
	}),
	change('change view user_names', (p) => {
		p.views.user_names.definition = 'select [id], [name] from [dbo].[users] where [id] > 0';
	}),
	change('drop view user_names', (p) => {
		delete p.views.user_names;
	}),
	change('change schema-bound view tag_labels', (p) => {
		p.views.tag_labels.definition = 'select [label] from [dbo].[tags] where [id] > 0';
	}),
];

const migrationsTable = { table: '__drizzle_migrations', schema: 'drizzle' };
const filter = prepareEntityFilter('mssql', {
	tables: undefined,
	schemas: undefined,
	entities: undefined,
	extensions: undefined,
}, []);

let database: TestDatabase;

// Each run is one transaction that is rolled back at the end, because every DDL statement of the convertor rolls
// back. A failed statement can end the transaction, so the rollback then fails.
const openDatabase = () => {
	let transaction: mssql.Transaction | undefined;
	const query = async (statement: string) => {
		if (!transaction) {
			transaction = new mssql.Transaction(database.client);
			await transaction.begin();
		}
		try {
			return (await new mssql.Request(transaction).query(statement)).recordset as any[];
		} catch (e) {
			const error = e as { number?: number; message: string; precedingErrors?: { number: number; message: string }[] };
			const all = [...(error.precedingErrors ?? []), error];
			throw new Error(all.map((it) => `${it.number}: ${it.message}`).join(' / '));
		}
	};
	return {
		exec: query,
		// The server rewrites the text of checks and computed columns, so only a push-mode diff finds no changes after
		// the base. That mode ignores changed texts of checks, computed columns and plain views. The diff changes its
		// inputs, so it gets a copy of the state.
		diffStatements: async (state: MssqlDDL) => {
			const introspected = await fromDatabaseForDrizzle({ query }, filter, () => true, migrationsTable);
			const { ddl } = interimToDDL(introspected);
			return (await ddlDiffDry(ddl, fromEntities(state.entities.list()), 'push')).sqlStatements;
		},
		close: () => transaction?.rollback().catch(() => {}),
	};
};

const dialect: MatrixDialect<string, MssqlDDL> = {
	format: deltaFormats.mssql,
	base: build(),
	changes,
	createFlow: () => createMigrationFlow(),
	openDatabase,
};

// The failures that the test accepts, keyed by a change name or a pair key, with the reason.
const knownExceptions: Record<string, string> = {};

describe.skipIf(!process.env.MSSQL_CONNECTION_STRING)('mssql merge matrix', () => {
	beforeAll(async () => {
		database = await prepareTestDatabase(false);
	});

	afterAll(async () => {
		await database?.close();
	});

	test('every pair of changes that check passes merges to the state of the database', async () => {
		const result = await runMergeMatrix(dialect);
		expectKnownFailures(result, knownExceptions);
		expectCommittedVerdicts('tests/mssql/mssql-merge-matrix.json', 'tests/mssql/merge-matrix.test.ts', result);
		// A rule change that turns most pairs into conflicts leaves too few merges to test.
		const verdicts = Object.values(result.verdicts);
		expect(verdicts.filter((it) => it === 'merges').length).toBeGreaterThanOrEqual(verdicts.length / 2);
	}, 600_000);
});
