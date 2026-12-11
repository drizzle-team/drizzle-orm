import { randomUUID } from 'crypto';
import { normalizeDDL } from 'src/dialects/ddl-canonical';
import { deltaFormats } from 'src/migrations/registry';
import { originUUID } from 'src/utils';
import { expect, test } from 'vitest';
import { createUpFlow, schemaFile } from './migration-flow';

// Verifies that `up` converts the mysql folders that drizzle-kit 0.x wrote to format 7 in one run, so that `check`
// passes and `generate` with the matching schema finds no changes. The fixtures follow the serializers of the
// released versions: format 3 from 0.12.0 to 0.16.0, format 4 from 0.16.1 to 0.16.9, format 5 from 0.17.0 to 0.31.x.

const format = deltaFormats.mysql;

// The schema of the old snapshots, written with the current `drizzle-orm`.
const usersSchema = `export const users = mysqlTable('users', {
	id: int('id').primaryKey(),
	name: varchar('name', { length: 255 }).notNull(),
	price: decimal('price', { precision: 10, scale: 2 }),
	createdAt: datetime('created_at', { fsp: 3 }).default(new Date('2023-01-11T10:00:00.123Z')),
	birthday: date('birthday').default(new Date('2000-01-01T00:00:00.000Z')),
	seenAt: timestamp('seen_at', { fsp: 3 }).default(new Date('2023-01-11T10:00:00.123Z')),
	removedAt: datetime('removed_at').default(new Date('2023-01-11T10:00:00.123Z')),
	updatedAt: timestamp('updated_at').defaultNow(),
}, (t) => [index('users_name_idx').on(t.name)]);
export const posts = mysqlTable('posts', {
	id: serial('id').primaryKey(),
	authorId: int('author_id').references(() => users.id),
});
`;

const membershipsSchema = `export const memberships = mysqlTable('memberships', {
	userId: int('user_id').notNull(),
	postId: int('post_id').notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.postId] }), check('memberships_user_check', sql\`\${t.userId} > 0\`)]);
`;

const renameDelta = { op: 'rename', key: 'columns\0["users","email"]', set: { name: 'name' } };

// A column as the serializers of 0.12.0 to 0.16.9 wrote it. `JSON.stringify` turned a `Date` default into an
// ISO string without quotes, `defaultNow()` was `now()`, and `serial` had no `autoincrement`.
const column = (name: string, type: string, extra: Record<string, unknown> = {}) => ({
	name,
	type,
	primaryKey: false,
	notNull: false,
	autoincrement: false,
	...extra,
});

// The tables of format 3 and 4. Formats 3 and 4 have no composite primary keys and no checks. Format 4 adds
// `schema` to each table, which is not set for tables outside a schema.
const oldTables = (contact: string) => ({
	users: {
		name: 'users',
		columns: {
			id: column('id', 'int', { primaryKey: true, notNull: true }),
			[contact]: column(contact, 'varchar(255)', { notNull: true }),
			price: column('price', 'decimal(10, 2)'),
			created_at: column('created_at', 'datetime (3)', { default: '2023-01-11T10:00:00.123Z' }),
			birthday: column('birthday', 'date', { default: '2000-01-01T00:00:00.000Z' }),
			seen_at: column('seen_at', 'timestamp (3)', { default: '2023-01-11T10:00:00.123Z' }),
			removed_at: column('removed_at', 'datetime', { default: '2023-01-11T10:00:00.123Z' }),
			updated_at: column('updated_at', 'timestamp', { default: 'now()' }),
		},
		indexes: { users_name_idx: { name: 'users_name_idx', columns: [contact], isUnique: false } },
		foreignKeys: {},
	},
	posts: {
		name: 'posts',
		columns: {
			id: column('id', 'serial', { primaryKey: true, notNull: true }),
			author_id: column('author_id', 'int'),
		},
		indexes: {},
		foreignKeys: {
			posts_author_id_users_id_fk: {
				name: 'posts_author_id_users_id_fk',
				tableFrom: 'posts',
				tableTo: 'users',
				columnsFrom: ['author_id'],
				columnsTo: ['id'],
			},
		},
	},
});

test('up converts a format 3 folder of drizzle-kit 0.12 to 0.16.0', async () => {
	const flow = createUpFlow();
	const ids = ['0f9b3a52-6f0e-4b8c-9a0e-3c1c1b0f0a01', '0f9b3a52-6f0e-4b8c-9a0e-3c1c1b0f0a02'];
	// 0.16.0 wrote one folder for each migration, named by the UTC time.
	flow.write({
		'20230111120000/snapshot.json': {
			version: '3',
			dialect: 'mysql',
			id: ids[0],
			prevId: originUUID,
			tables: { users: oldTables('name').users },
			enums: {},
		},
		'20230111120000/migration.sql': '',
		'20230112120000/snapshot.json': {
			version: '3',
			dialect: 'mysql',
			id: ids[1],
			prevId: ids[0],
			tables: oldTables('name'),
			enums: {},
		},
		'20230112120000/migration.sql': '',
	});

	expect(await flow.up('main')).toHaveLength(2);

	const folders = flow.folders('main');
	expect(folders.map((folder) => flow.snapshot('main', folder)).map((it) => [it.id, it.type, it.version, it.prevIds]))
		.toStrictEqual([
			[ids[0], 'base', '7', [originUUID]],
			[ids[1], 'diff', '7', [ids[0]]],
		]);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', usersSchema)).toMatchObject({ status: 'no_changes' });
});

test('up converts a format 4 folder of drizzle-kit 0.16.1 to 0.16.8', async () => {
	const flow = createUpFlow();
	const id = '1f9b3a52-6f0e-4b8c-9a0e-3c1c1b0f0a01';
	flow.write({
		'20230120120000/snapshot.json': {
			version: '4',
			dialect: 'mysql',
			id,
			prevId: originUUID,
			tables: oldTables('name'),
			schemas: {},
		},
		'20230120120000/migration.sql': '',
	});

	await flow.up('main');

	expect(flow.folders('main').map((folder) => flow.snapshot('main', folder).version)).toStrictEqual(['7']);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', usersSchema)).toMatchObject({ status: 'no_changes' });
});

test('up converts a format 4 journal folder of drizzle-kit 0.16.9 and keeps its rename', async () => {
	const flow = createUpFlow();
	const ids = ['2f9b3a52-6f0e-4b8c-9a0e-3c1c1b0f0a01', '2f9b3a52-6f0e-4b8c-9a0e-3c1c1b0f0a02'];
	const when = Date.UTC(2023, 0, 31, 12, 0, 0);
	// 0.16.9 wrote the journal layout, and `_meta` with the renames of a migration.
	const meta = (columns: Record<string, string>) => ({ schemas: {}, tables: {}, columns });
	flow.write({
		'meta/_journal.json': {
			version: '5',
			dialect: 'mysql',
			entries: [{ idx: 0, when, tag: '0000_brief_hulk' }, { idx: 1, when: when + 5000, tag: '0001_tidy_storm' }],
		},
		'meta/0000_snapshot.json': {
			version: '4',
			dialect: 'mysql',
			id: ids[0],
			prevId: originUUID,
			tables: oldTables('email'),
			schemas: {},
			_meta: meta({}),
		},
		'meta/0001_snapshot.json': {
			version: '4',
			dialect: 'mysql',
			id: ids[1],
			prevId: ids[0],
			tables: oldTables('name'),
			schemas: {},
			_meta: meta({ '"users"."email"': '"users"."name"' }),
		},
		'0000_brief_hulk.sql': '',
		'0001_tidy_storm.sql': '',
	});

	await flow.up('main');

	const folders = flow.folders('main');
	expect(folders.map((folder) => flow.snapshot('main', folder).version)).toStrictEqual(['7', '7']);
	expect(flow.deltas('main', folders[1])).toStrictEqual([renameDelta]);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	expect(await flow.tryGenerate('main', usersSchema)).toMatchObject({ status: 'no_changes' });
});

// drizzle-kit 0.17.0 to 0.19.0 marked a single-column primary key only with `primaryKey` of the column, kept
// `schema` and `schemas` of format 4, and wrote no foreign key actions. drizzle-kit 0.31 stored every primary key in
// `compositePrimaryKeys`, wrote `no action` for foreign keys, and has `uniqueConstraints`, `checkConstraint`, `views`
// and `internal`.
const format5Tables = (contact: string, isLate: boolean) => {
	const pk = (table: string, columns: string[]) => ({
		[`${table}_${columns.join('_')}`]: { name: `${table}_${columns.join('_')}`, columns },
	});
	const lateTable = isLate ? { uniqueConstraints: {}, checkConstraint: {} } : { schema: undefined };
	const key = (extra: Record<string, unknown> = {}) => ({ primaryKey: !isLate, notNull: true, ...extra });
	return {
		users: {
			name: 'users',
			columns: {
				id: column('id', 'int', key()),
				[contact]: column(contact, 'varchar(255)', { notNull: true }),
				price: column('price', 'decimal(10,2)'),
				created_at: column('created_at', 'datetime(3)', { default: "'2023-01-11 10:00:00.123'" }),
				birthday: column('birthday', 'date', { default: "'2000-01-01'" }),
				seen_at: column('seen_at', 'timestamp(3)', { default: "'2023-01-11 10:00:00.123'" }),
				removed_at: column('removed_at', 'datetime', { default: "'2023-01-11 10:00:00.123'" }),
				updated_at: column('updated_at', 'timestamp', { default: isLate ? '(now())' : 'now()' }),
			},
			indexes: { users_name_idx: { name: 'users_name_idx', columns: [contact], isUnique: false } },
			foreignKeys: {},
			compositePrimaryKeys: isLate ? pk('users', ['id']) : {},
			...lateTable,
		},
		posts: {
			name: 'posts',
			columns: {
				id: column('id', 'serial', key({ autoincrement: isLate })),
				author_id: column('author_id', 'int'),
			},
			indexes: {},
			foreignKeys: {
				posts_author_id_users_id_fk: {
					name: 'posts_author_id_users_id_fk',
					tableFrom: 'posts',
					tableTo: 'users',
					columnsFrom: ['author_id'],
					columnsTo: ['id'],
					...(isLate && { onDelete: 'no action', onUpdate: 'no action' }),
				},
			},
			compositePrimaryKeys: isLate ? pk('posts', ['id']) : {},
			...lateTable,
		},
		memberships: {
			name: 'memberships',
			columns: {
				user_id: column('user_id', 'int', { notNull: true }),
				post_id: column('post_id', 'int', { notNull: true }),
			},
			indexes: {},
			foreignKeys: {},
			compositePrimaryKeys: pk('memberships', ['user_id', 'post_id']),
			...(isLate
				? {
					uniqueConstraints: {},
					checkConstraint: {
						memberships_user_check: { name: 'memberships_user_check', value: '`memberships`.`user_id` > 0' },
					},
				}
				: lateTable),
		},
	};
};

test.each([
	['0.17.0 to 0.19.0', false],
	['0.31', true],
])('up converts a format 5 journal folder of drizzle-kit %s and keeps its renames', async (_, isLate) => {
	const flow = createUpFlow();
	const ids = ['3f9b3a52-6f0e-4b8c-9a0e-3c1c1b0f0a01', '3f9b3a52-6f0e-4b8c-9a0e-3c1c1b0f0a02'];
	const when = Date.UTC(2024, 0, 1, 12, 0, 0);
	const snapshot = (id: string, prevId: string, contact: string, columns: Record<string, string>) => ({
		version: '5',
		dialect: 'mysql',
		id,
		prevId,
		tables: format5Tables(contact, isLate),
		...(isLate ? { views: {} } : { schemas: {} }),
		_meta: { schemas: {}, tables: {}, columns },
		...(isLate && { internal: { tables: {}, indexes: {} } }),
	});
	flow.write({
		'meta/_journal.json': {
			version: isLate ? '7' : '5',
			dialect: 'mysql',
			entries: ['0000_init', '0001_rename'].map((tag, idx) => ({
				idx,
				version: '5',
				when: when + idx * 5000,
				tag,
				breakpoints: true,
			})),
		},
		'meta/0000_snapshot.json': snapshot(ids[0], originUUID, 'email', {}),
		'meta/0001_snapshot.json': snapshot(ids[1], ids[0], 'name', { '"users"."email"': '"users"."name"' }),
		'0000_init.sql': '',
		'0001_rename.sql': '',
	});

	await flow.up('main');

	const folders = flow.folders('main');
	expect(folders.map((folder) => flow.snapshot('main', folder).version)).toStrictEqual(['7', '7']);
	expect(flow.deltas('main', folders[1])).toStrictEqual([renameDelta]);
	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	const memberships = isLate
		? membershipsSchema
		: membershipsSchema.replace(`, check('memberships_user_check', sql\`\${t.userId} > 0\`)`, '');
	expect(await flow.tryGenerate('main', usersSchema + memberships)).toMatchObject({ status: 'no_changes' });
});

const contactSchema = (table: string, contact: string) =>
	`export const users = mysqlTable('${table}', { id: int().primaryKey(), ${contact}: varchar({ length: 255 }) }, (t) => [
	index('users_contact_idx').on(t.${contact}),
]);`;

const rowsOf = async (source: string) => (await format.loadSchema([schemaFile(source)])).ddl!.entities.list();

// The tables of a format 5 file for `contactSchema`. drizzle-kit 0.31 stored every primary key in
// `compositePrimaryKeys`. Kits of 2023 marked a single-column key with `primaryKey` of the column and wrote no
// `uniqueConstraints` and no `checkConstraint`.
const contactTables = (table: string, contact: string, isKeyOnColumn: boolean) => ({
	[table]: {
		name: table,
		columns: {
			id: { name: 'id', type: 'int', primaryKey: isKeyOnColumn, notNull: true, autoincrement: false },
			[contact]: { name: contact, type: 'varchar(255)', primaryKey: false, notNull: false, autoincrement: false },
		},
		indexes: { users_contact_idx: { name: 'users_contact_idx', columns: [contact], isUnique: false } },
		foreignKeys: {},
		compositePrimaryKeys: isKeyOnColumn ? {} : { [`${table}_id`]: { name: `${table}_id`, columns: ['id'] } },
		...(isKeyOnColumn ? {} : { uniqueConstraints: {}, checkConstraint: {} }),
	},
});

const contactSnapshot = (
	id: string,
	prevId: string,
	tables: Record<string, unknown>,
	meta: { tables: Record<string, string>; columns: Record<string, string> },
) => ({
	version: '5',
	dialect: 'mysql',
	id,
	prevId,
	tables,
	views: {},
	_meta: { schemas: {}, ...meta },
	internal: { tables: {}, indexes: {} },
});

// drizzle-kit 0.x stored the renames of a migration in `_meta` with quoted names.
test.each([
	['drizzle-kit 0.31', false],
	['drizzle-kit of 2023', true],
])(
	'up converts a format 5 journal folder of %s and turns its table and column renames into rename deltas',
	async (_, isKeyOnColumn) => {
		const flow = createUpFlow();
		const ids = [randomUUID(), randomUUID(), randomUUID()];
		const when = Date.UTC(2025, 0, 1, 12, 0, 0);
		flow.write({
			'meta/_journal.json': {
				version: '5',
				dialect: 'mysql',
				entries: ['0000_init', '0001_contact', '0002_accounts'].map((tag, idx) => ({
					idx,
					version: '5',
					when: when + idx * 5000,
					tag,
					breakpoints: true,
				})),
			},
			'meta/0000_snapshot.json': contactSnapshot(ids[0], originUUID, contactTables('users', 'email', isKeyOnColumn), {
				tables: {},
				columns: {},
			}),
			'meta/0001_snapshot.json': contactSnapshot(ids[1], ids[0], contactTables('users', 'contact', isKeyOnColumn), {
				tables: {},
				columns: { '"users"."email"': '"users"."contact"' },
			}),
			'meta/0002_snapshot.json': contactSnapshot(
				ids[2],
				ids[1],
				contactTables('accounts', 'contact', isKeyOnColumn),
				{ tables: { '"users"': '"accounts"' }, columns: {} },
			),
			'0000_init.sql': '',
			'0001_contact.sql': '',
			'0002_accounts.sql': '',
		});

		await flow.up('main');

		const folders = flow.folders('main');
		expect(folders.map((folder) => flow.snapshot('main', folder).version)).toStrictEqual(['7', '7', '7']);
		expect(flow.deltas('main', folders[1])).toStrictEqual([
			{ op: 'rename', key: 'columns\0["users","email"]', set: { name: 'contact' } },
		]);
		expect(flow.deltas('main', folders[2])).toStrictEqual([
			{ op: 'rename', key: 'tables\0["users"]', set: { name: 'accounts' } },
		]);
		expect(flow.state('main', folders[2])).toStrictEqual(
			normalizeDDL(await rowsOf(contactSchema('accounts', 'contact'))),
		);
		expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
		expect(await flow.tryGenerate('main', contactSchema('accounts', 'contact'))).toMatchObject({
			status: 'no_changes',
		});
	},
);
