/* eslint-disable @typescript-eslint/no-unused-vars */
import 'dotenv/config';
import { postponed } from '@drizzle/test-utils';
import {
	and,
	asc,
	count,
	DrizzleQueryError,
	eq,
	getColumns,
	getTableColumns,
	getTableName,
	gt,
	inArray,
	is,
	isNull,
	make$ReturningResponseMapper,
	makeDefaultQueryMapper,
	makeDefaultRqbMapper,
	makeJitQueryMapper,
	makeJitRqbMapper,
	max,
	Name,
	sql,
} from 'drizzle-orm';
import {
	alias,
	bigint,
	boolean,
	customType,
	index,
	int,
	json,
	type MySqlAsyncDatabase,
	MySqlAsyncSession,
	MySqlDialect,
	mysqlEnum,
	mysqlTable,
	mysqlTableCreator,
	mysqlView,
	serial,
	text,
	timestamp,
	unique,
	varchar,
} from 'drizzle-orm/mysql-core';
import { TiDBServerlessDatabase } from 'drizzle-orm/tidb-serverless';
import { expect, expectTypeOf } from 'vitest';
import { jsonRows, parseStoredJson } from '~/json-values';
import {
	type AllTypes,
	allTypesData,
	allTypesTable,
	assertAllTypesBounds,
	assertAllTypesTemporalBounds,
	assertAllTypesUnions,
	boundsRelations,
	boundsSchema,
} from './all-types';
import type { Test } from './instrumentation';
import { createUsersOnUpdateTable, createUserTable } from './schema2';
import { normalizeDataWithDbCodecs } from './utils';

const dnStaff = mysqlTable('dn_staff', { userId: int('user_id').primaryKey() });
const dnPeople = mysqlTable('dn_people', {
	id: int('id').primaryKey(),
	name: text('name').notNull(),
	nick: text('nick'),
});
const dnTicket = mysqlTable('dn_ticket', {
	id: serial('id').primaryKey(),
	staffId: int('staff_id'),
});
const dnVStaff = mysqlTable('dn_vstaff', {
	id: int('id').primaryKey(),
	deptId: int('dept_id'),
});
const dnDept = mysqlTable('dn_dept', {
	id: int('id').primaryKey(),
	name: text('name').notNull(),
});
const dnEmp = mysqlTable('dn_emp', {
	id: serial('id').primaryKey(),
	staffId: int('staff_id'),
});
const dnStaffView = mysqlView('dn_staff_view').as((qb) =>
	qb
		.select({
			staffId: dnVStaff.id.as('staff_id'),
			dept: { id: dnDept.id.as('dept_id'), name: dnDept.name.as('dept_name') },
		})
		.from(dnVStaff)
		.leftJoin(dnDept, eq(dnVStaff.deptId, dnDept.id))
);

const dnTables = { dnStaff, dnPeople, dnTicket, dnVStaff, dnDept, dnEmp };
const dnPushSchema = { ...dnTables, dnStaffView };

async function resetDeepNullification(db: MySqlAsyncDatabase<any, any>) {
	await db.execute(sql`DROP VIEW IF EXISTS ${dnStaffView}`);
	for (const t of Object.values(dnTables)) await db.execute(sql`DROP TABLE IF EXISTS ${t}`);
}

async function runDeepNullification(db: MySqlAsyncDatabase<any, any>) {
	await db.insert(dnStaff).values([{ userId: 1 }, { userId: 2 }]);
	await db.insert(dnPeople).values([{ id: 1, name: 'Ann', nick: null }, { id: 2, name: 'Bob', nick: 'b' }]);
	await db.insert(dnTicket).values([{ staffId: 1 }, { staffId: 2 }, { staffId: 3 }]); // #3 -> outer miss
	await db.insert(dnVStaff).values([{ id: 1, deptId: 1 }, { id: 2, deptId: 1 }]);
	await db.insert(dnDept).values([{ id: 1, name: 'Eng' }]);
	await db.insert(dnEmp).values([{ staffId: 1 }, { staffId: 2 }, { staffId: 3 }]); // #3 -> outer view miss

	const crew = db.select().from(dnStaff).leftJoin(dnPeople, eq(dnStaff.userId, dnPeople.id)).as('crew');

	const sqJoin = await db
		.select()
		.from(dnTicket)
		.leftJoin(crew, eq(crew.dn_staff.userId, dnTicket.staffId))
		.orderBy(dnTicket.id);
	expect(sqJoin).toEqual([
		{
			dn_ticket: { id: 1, staffId: 1 },
			crew: { dn_staff: { userId: 1 }, dn_people: { id: 1, name: 'Ann', nick: null } },
		},
		{
			dn_ticket: { id: 2, staffId: 2 },
			crew: { dn_staff: { userId: 2 }, dn_people: { id: 2, name: 'Bob', nick: 'b' } },
		},
		{ dn_ticket: { id: 3, staffId: 3 }, crew: null },
	]);

	const viewJoin = await db
		.select()
		.from(dnEmp)
		.leftJoin(dnStaffView, eq(dnStaffView.staffId, dnEmp.staffId))
		.orderBy(dnEmp.id);
	expect(viewJoin).toEqual([
		{ dn_emp: { id: 1, staffId: 1 }, dn_staff_view: { staffId: 1, dept: { id: 1, name: 'Eng' } } },
		{ dn_emp: { id: 2, staffId: 2 }, dn_staff_view: { staffId: 2, dept: { id: 1, name: 'Eng' } } },
		{ dn_emp: { id: 3, staffId: 3 }, dn_staff_view: null },
	]);

	const crewInner = db.select().from(dnStaff).innerJoin(dnPeople, eq(dnStaff.userId, dnPeople.id)).as('crew_inner');
	const innerFold = await db
		.select({
			ticketId: dnTicket.id,
			person: { id: crewInner.dn_people.id, name: crewInner.dn_people.name, nick: crewInner.dn_people.nick },
		})
		.from(dnTicket)
		.leftJoin(crewInner, eq(crewInner.dn_staff.userId, dnTicket.staffId))
		.orderBy(dnTicket.id);
	expect(innerFold).toEqual([
		{ ticketId: 1, person: { id: 1, name: 'Ann', nick: null } },
		{ ticketId: 2, person: { id: 2, name: 'Bob', nick: 'b' } },
		{ ticketId: 3, person: null },
	]);
}

export function tests(test: Test, exclude: Set<string> = new Set<string>([])) {
	test.beforeEach(async ({ task, skip }) => {
		if (exclude.has(task.name)) skip();
	});

	test.concurrent(
		'insert+update+delete returning sql',
		async ({ db, push }) => {
			const users = createUserTable('users_85');
			await push({ users });

			const res0 = await db.insert(users).values({ name: 'John' });
			const res1 = await db
				.update(users)
				.set({ name: 'Jane' })
				.where(eq(users.name, 'John'));
			const res2 = await db.delete(users).where(eq(users.name, 'Jane'));

			const insertId = res0.insertId ? Number(res0.insertId) : res0[0].insertId;
			const changedRows = res1.rowsAffected ?? res1[0].changedRows;
			const affectedRows = res2.rowsAffected ?? res2[0].affectedRows;

			expect(insertId).toBe(1);
			expect(changedRows).toBe(1);
			expect(affectedRows).toBe(1);
		},
	);

	test.concurrent(
		'update with returning all fields + partial',
		async ({ db, push }) => {
			const users = createUserTable('users_86');
			await push({ users });

			await db.insert(users).values({ name: 'John' });
			const updatedUsers = await db
				.update(users)
				.set({ name: 'Jane' })
				.where(eq(users.name, 'John'));

			const result = await db.select().from(users).where(eq(users.id, 1));

			const countRows = updatedUsers[0]?.changedRows ?? updatedUsers.rowsAffected;
			expect(countRows).toBe(1);
			expect(result[0]!.createdAt).toBeInstanceOf(Date);
			// not timezone based timestamp, thats why it should not work here
			// t.assert(Math.abs(users[0]!.createdAt.getTime() - now) < 2000);
			expect(result).toStrictEqual([
				{
					id: 1,
					name: 'Jane',
					verified: false,
					jsonb: null,
					createdAt: result[0]!.createdAt,
				},
			]);
		},
	);

	test.concurrent('update with returning partial', async ({ db, push }) => {
		const users = createUserTable('users_87');
		await push({ users });

		await db.insert(users).values({ name: 'John' });
		const updatedUsers = await db
			.update(users)
			.set({ name: 'Jane' })
			.where(eq(users.name, 'John'));

		const result = await db
			.select({ id: users.id, name: users.name })
			.from(users)
			.where(eq(users.id, 1));

		expect(updatedUsers[0].changedRows).toBe(1);

		expect(result).toStrictEqual([{ id: 1, name: 'Jane' }]);
	});

	test.concurrent('delete with returning all fields', async ({ db, push }) => {
		const users = createUserTable('users_88');
		await push({ users });

		await db.insert(users).values({ name: 'John' });
		const deletedUser = await db.delete(users).where(eq(users.name, 'John'));

		expect(deletedUser[0].affectedRows).toBe(1);
	});

	test.concurrent('delete with returning partial', async ({ db, push }) => {
		const users = createUserTable('users_89');
		await push({ users });

		await db.insert(users).values({ name: 'John' });
		const deletedUser = await db.delete(users).where(eq(users.name, 'John'));

		expect(deletedUser[0].affectedRows).toBe(1);
	});

	test.concurrent('insert + select', async ({ db, push }) => {
		const users = createUserTable('users_90');
		await push({ users });

		await db.insert(users).values({ name: 'John' });
		const result = await db.select().from(users);
		expect(result).toStrictEqual([
			{
				id: 1,
				name: 'John',
				verified: false,
				jsonb: null,
				createdAt: result[0]!.createdAt,
			},
		]);

		await db.insert(users).values({ name: 'Jane' });
		const result2 = await db.select().from(users);
		expect(result2).toStrictEqual([
			{
				id: 1,
				name: 'John',
				verified: false,
				jsonb: null,
				createdAt: result2[0]!.createdAt,
			},
			{
				id: 2,
				name: 'Jane',
				verified: false,
				jsonb: null,
				createdAt: result2[1]!.createdAt,
			},
		]);
	});

	test.concurrent('json insert', async ({ db, push }) => {
		const users = createUserTable('users_91');
		await push({ users });

		await db.insert(users).values({ name: 'John', jsonb: ['foo', 'bar'] });
		const result = await db
			.select({
				id: users.id,
				name: users.name,
				jsonb: users.jsonb,
			})
			.from(users);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', jsonb: ['foo', 'bar'] },
		]);
	});

	test.concurrent(
		'insert with overridden default values',
		async ({ db, push }) => {
			const users = createUserTable('users_92');
			await push({ users });

			await db.insert(users).values({ name: 'John', verified: true });
			const result = await db.select().from(users);

			expect(result).toStrictEqual([
				{
					id: 1,
					name: 'John',
					verified: true,
					jsonb: null,
					createdAt: result[0]!.createdAt,
				},
			]);
		},
	);

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test.concurrent('insert with explicit column list', async ({ db, push }) => {
		const table = mysqlTable('column_selection', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
			note: text('note'),
		});

		await push({ table });

		await db.insert(table, 'name').values([{ name: 'John' }, { name: 'Jane' }]);
		await db.insert(table, 'name', 'note').values({ name: 'Jack' });
		await db.insert(table, 'note', 'name').values({ name: 'Jill', note: 'hi' });

		const result = await db.select().from(table).orderBy(table.id);
		expect(result).toStrictEqual([
			{ id: 1, name: 'John', verified: false, note: null },
			{ id: 2, name: 'Jane', verified: false, note: null },
			{ id: 3, name: 'Jack', verified: false, note: null },
			{ id: 4, name: 'Jill', verified: false, note: 'hi' },
		]);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test.concurrent('insert with explicit column list - select', async ({ db, push }) => {
		const src = mysqlTable('column_selection_select_src', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
		});
		const dst = mysqlTable('column_selection_select_dst', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
			verified: boolean('verified').notNull().default(false),
		});

		await push({ src, dst });

		await db.insert(src).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

		await db.insert(dst, 'name').select(db.select({ name: src.name }).from(src).orderBy(src.id));

		const result = await db.select().from(dst).orderBy(dst.id);
		expect(result).toStrictEqual([
			{ id: 1, name: 'John', verified: false },
			{ id: 2, name: 'Jane', verified: false },
		]);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5001
	// https://github.com/drizzle-team/drizzle-orm/issues/5309
	test.concurrent('insert with explicit column list - on duplicate key update', async ({ db, push }) => {
		const table = mysqlTable('column_selection_conflict', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
			note: text('note'),
		});

		await push({ table });

		await db.insert(table, 'id', 'name').values({ id: 1, name: 'John' });
		await db
			.insert(table, 'id', 'name')
			.values({ id: 1, name: 'Jane' })
			.onDuplicateKeyUpdate({ set: { name: 'Updated' } });

		const result = await db.select().from(table);
		expect(result).toStrictEqual([{ id: 1, name: 'Updated', note: null }]);
	});

	test.concurrent('insert many', async ({ db, push }) => {
		const users = createUserTable('users_93');
		await push({ users });

		await db
			.insert(users)
			.values([
				{ name: 'John' },
				{ name: 'Bruce', jsonb: ['foo', 'bar'] },
				{ name: 'Jane' },
				{ name: 'Austin', verified: true },
			]);
		const result = await db
			.select({
				id: users.id,
				name: users.name,
				jsonb: users.jsonb,
				verified: users.verified,
			})
			.from(users);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John', jsonb: null, verified: false },
			{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
			{ id: 3, name: 'Jane', jsonb: null, verified: false },
			{ id: 4, name: 'Austin', jsonb: null, verified: true },
		]);
	});

	test.concurrent('insert many with returning', async ({ db, push }) => {
		const users = createUserTable('users_94');
		await push({ users });

		const result = await db
			.insert(users)
			.values([
				{ name: 'John' },
				{ name: 'Bruce', jsonb: ['foo', 'bar'] },
				{ name: 'Jane' },
				{ name: 'Austin', verified: true },
			]);

		expect(result[0].affectedRows).toBe(4);
	});
	test.concurrent('$default function', async ({ db, push }) => {
		const orders = mysqlTable('orders', {
			id: serial('id').primaryKey(),
			region: text('region').notNull(),
			product: text('product')
				.notNull()
				.$default(() => 'random_string'),
			amount: int('amount').notNull(),
			quantity: int('quantity').notNull(),
		});
		await push({ orders });

		await db
			.insert(orders)
			.values({ id: 1, region: 'Ukraine', amount: 1, quantity: 1 });
		const selectedOrder = await db.select().from(orders);

		expect(selectedOrder).toStrictEqual([
			{
				id: 1,
				amount: 1,
				quantity: 1,
				region: 'Ukraine',
				product: 'random_string',
			},
		]);
	});

	test.concurrent('$default with empty array', async ({ db, push }) => {
		const sOrders = mysqlTable('s_orders', {
			id: serial('id').primaryKey(),
			region: text('region').default('Ukraine'),
			product: text('product').$defaultFn(() => 'random_string'),
		});
		await push({ sOrders });

		await db.insert(sOrders).values({});
		const selectedOrder = await db.select().from(sOrders);

		expect(selectedOrder).toStrictEqual([
			{
				id: 1,
				region: 'Ukraine',
				product: 'random_string',
			},
		]);
	});

	// here

	test.concurrent('Insert all defaults in 1 row', async ({ db, push }) => {
		const users = mysqlTable('empty_insert_single_97', {
			id: serial('id').primaryKey(),
			name: text('name').default('Dan'),
			state: text('state'),
		});

		await push({ users });

		await db.insert(users).values({});

		const res = await db.select().from(users);

		expect(res).toStrictEqual([{ id: 1, name: 'Dan', state: null }]);
	});

	test.concurrent(
		'Insert all defaults in multiple rows',
		async ({ db, push }) => {
			const users = mysqlTable('empty_insert_multiple_97', {
				id: serial('id').primaryKey(),
				name: text('name').default('Dan'),
				state: text('state'),
			});

			await push({ users });

			await db.insert(users).values([{}, {}]);

			const res = await db.select().from(users);

			expect(res).toStrictEqual([
				{ id: 1, name: 'Dan', state: null },
				{ id: 2, name: 'Dan', state: null },
			]);
		},
	);

	test.concurrent('insert with onDuplicate', async ({ db, push }) => {
		const users = createUserTable('users_98');
		await push({ users });

		await db.insert(users).values({ name: 'John' });

		await db
			.insert(users)
			.values({ id: 1, name: 'John' })
			.onDuplicateKeyUpdate({ set: { name: 'John1' } });

		const res = await db
			.select({ id: users.id, name: users.name })
			.from(users)
			.where(eq(users.id, 1));

		expect(res).toStrictEqual([{ id: 1, name: 'John1' }]);
	});

	test.concurrent(
		'insert with onDuplicate placeholder',
		async ({ db, push }) => {
			const users = createUserTable('users_98_p');
			await push({ users });

			await db.insert(users).values({ name: 'John' });

			await db
				.insert(users)
				.values({ id: 1, name: 'John' })
				.onDuplicateKeyUpdate({ set: { name: sql.placeholder('name') } })
				.execute({ name: 'John1' });

			const res = await db
				.select({ id: users.id, name: users.name })
				.from(users)
				.where(eq(users.id, 1));

			expect(res).toStrictEqual([{ id: 1, name: 'John1' }]);
		},
	);

	test.concurrent('insert with onDuplicate on unique key', async ({ db, push }) => {
		const table = mysqlTable('on_duplicate_unique', {
			id: serial('id').primaryKey(),
			email: varchar('email', { length: 255 }).notNull().unique(),
			name: text('name').notNull(),
		});
		await push({ table });

		await db.insert(table).values({ email: 'john@example.com', name: 'John' });
		await db
			.insert(table)
			.values({ email: 'john@example.com', name: 'Jane' })
			.onDuplicateKeyUpdate({ set: { name: 'Updated' } });

		expect(await db.select().from(table)).toStrictEqual([{ id: 1, email: 'john@example.com', name: 'Updated' }]);
	});

	test.concurrent('insert with onDuplicate multiple rows', async ({ db, push }) => {
		const users = createUserTable('on_duplicate_many');
		await push({ users });

		await db.insert(users).values({ id: 1, name: 'John' });
		await db
			.insert(users)
			.values([{ id: 1, name: 'John1' }, { id: 2, name: 'Jane' }])
			.onDuplicateKeyUpdate({ set: { name: sql`values(${sql.identifier(users.name.name)})` } });

		const res = await db.select({ id: users.id, name: users.name }).from(users).orderBy(users.id);

		expect(res).toStrictEqual([{ id: 1, name: 'John1' }, { id: 2, name: 'Jane' }]);
	});

	test.concurrent('insert with onDuplicate sql expression', async ({ db, push }) => {
		const table = mysqlTable('on_duplicate_expression', {
			id: int('id').primaryKey(),
			count: int('count').notNull(),
		});
		await push({ table });

		await db.insert(table).values({ id: 1, count: 1 });
		await db
			.insert(table)
			.values({ id: 1, count: 1 })
			.onDuplicateKeyUpdate({ set: { count: sql`${table.count} + 1` } });

		expect(await db.select().from(table)).toStrictEqual([{ id: 1, count: 2 }]);
	});

	test.concurrent('insert with onDuplicate no-op', async ({ db, push }) => {
		const users = createUserTable('on_duplicate_noop');
		await push({ users });

		await db.insert(users).values({ id: 1, name: 'John' });
		await db
			.insert(users)
			.values({ id: 1, name: 'Jane' })
			.onDuplicateKeyUpdate({ set: { id: sql`id` } });

		const res = await db.select({ id: users.id, name: users.name }).from(users);

		expect(res).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test.concurrent('insert with onDuplicate and ignore', async ({ db, push }) => {
		const users = createUserTable('on_duplicate_ignore');
		await push({ users });

		await db.insert(users).values({ id: 1, name: 'John' });
		await db
			.insert(users)
			.ignore()
			.values({ id: 1, name: 'Jane' })
			.onDuplicateKeyUpdate({ set: { name: 'Updated' } });

		const res = await db.select({ id: users.id, name: users.name }).from(users);

		expect(res).toStrictEqual([{ id: 1, name: 'Updated' }]);
	});

	test.concurrent('insert with onDuplicate and $returningId throws in dynamic query', async ({ db }) => {
		const table = mysqlTable('on_duplicate_returning_id', { id: int('id').primaryKey() });
		const message = '`$returningId` cannot be used with `onDuplicateKeyUpdate`';
		const insert = () => db.insert(table).values({ id: 1 }).$dynamic();

		expect(() => insert().onDuplicateKeyUpdate({ set: { id: 2 } }).$returningId()).toThrowError(message);
		expect(() => insert().$returningId().onDuplicateKeyUpdate({ set: { id: 2 } })).toThrowError(message);
	});

	test.concurrent('insert conflict', async ({ db, push }) => {
		const users = createUserTable('users_99');
		await push({ users });

		await db.insert(users).values({ name: 'John' });

		await expect(
			(async () => {
				await db.insert(users).values({ id: 1, name: 'John1' });
			})(),
		).rejects.toThrowError();
	});

	test.concurrent('insert conflict with ignore', async ({ db, push }) => {
		const users = createUserTable('users_100');
		await push({ users });

		await db.insert(users).values({ name: 'John' });

		await db.insert(users).ignore().values({ id: 1, name: 'John1' });

		const res = await db
			.select({ id: users.id, name: users.name })
			.from(users)
			.where(eq(users.id, 1));

		expect(res).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test.concurrent('insert sql', async ({ db, push }) => {
		const users = createUserTable('users_101');
		await push({ users });

		await db.insert(users).values({ name: sql`${'John'}` });
		const result = await db
			.select({ id: users.id, name: users.name })
			.from(users);
		expect(result).toStrictEqual([{ id: 1, name: 'John' }]);
	});

	test.concurrent('full join with alias', async ({ db, push }) => {
		const mysqlTable = mysqlTableCreator((name) => `prefixed_${name}`);
		const users = mysqlTable('users_102', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
		});

		await push({ users });

		const customers = alias(users, 'customer');

		await db.insert(users).values([
			{ id: 10, name: 'Ivan' },
			{ id: 11, name: 'Hans' },
		]);
		const result = await db
			.select()
			.from(users)
			.leftJoin(customers, eq(customers.id, 11))
			.where(eq(users.id, 10));

		expect(result).toStrictEqual([
			{
				users_102: {
					id: 10,
					name: 'Ivan',
				},
				customer: {
					id: 11,
					name: 'Hans',
				},
			},
		]);
	});

	test.concurrent('select from alias', async ({ db, push }) => {
		const mysqlTable = mysqlTableCreator((name) => `prefixed_${name}`);

		const users = mysqlTable('users_103', {
			id: serial('id').primaryKey(),
			name: text('name').notNull(),
		});

		await push({ users });

		const user = alias(users, 'user');
		const customers = alias(users, 'customer');

		await db.insert(users).values([
			{ id: 10, name: 'Ivan' },
			{ id: 11, name: 'Hans' },
		]);
		const result = await db
			.select()
			.from(user)
			.leftJoin(customers, eq(customers.id, 11))
			.where(eq(user.id, 10));

		expect(result).toStrictEqual([
			{
				user: {
					id: 10,
					name: 'Ivan',
				},
				customer: {
					id: 11,
					name: 'Hans',
				},
			},
		]);
	});

	test.concurrent('insert with spaces', async ({ db, push }) => {
		const users = createUserTable('users_104');
		await push({ users });

		await db.insert(users).values({ name: sql`'Jo   h     n'` });
		const result = await db
			.select({ id: users.id, name: users.name })
			.from(users);

		expect(result).toStrictEqual([{ id: 1, name: 'Jo   h     n' }]);
	});

	test.concurrent(
		'insert: placeholders on columns with encoder',
		async ({ db, push }) => {
			const users = createUserTable('users_105');
			await push({ users });

			const date = new Date('2024-08-07T15:30:00Z');

			const statement = db
				.insert(users)
				.values({
					name: 'John',
					createdAt: sql.placeholder('createdAt'),
				})
				.prepare();

			await statement.execute({ createdAt: date });

			const result = await db
				.select({
					id: users.id,
					createdAt: users.createdAt,
				})
				.from(users);

			expect(result).toStrictEqual([{ id: 1, createdAt: date }]);
		},
	);

	test.concurrent('prepared statement reuse', async ({ db, push }) => {
		const users = createUserTable('users_106');
		await push({ users });

		const stmt = db
			.insert(users)
			.values({
				verified: true,
				name: sql.placeholder('name'),
			})
			.prepare();

		for (let i = 0; i < 10; i++) {
			await stmt.execute({ name: `John ${i}` });
		}

		const result = await db
			.select({
				id: users.id,
				name: users.name,
				verified: users.verified,
			})
			.from(users);

		expect(result).toStrictEqual([
			{ id: 1, name: 'John 0', verified: true },
			{ id: 2, name: 'John 1', verified: true },
			{ id: 3, name: 'John 2', verified: true },
			{ id: 4, name: 'John 3', verified: true },
			{ id: 5, name: 'John 4', verified: true },
			{ id: 6, name: 'John 5', verified: true },
			{ id: 7, name: 'John 6', verified: true },
			{ id: 8, name: 'John 7', verified: true },
			{ id: 9, name: 'John 8', verified: true },
			{ id: 10, name: 'John 9', verified: true },
		]);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/1415
	test.skipIf(postponed).concurrent(
		'prepared statement sql.placeholder in .inArray',
		async ({ db, push }) => {
			const users = createUserTable('users_116');
			await push({ users });

			await db.insert(users).values([{ name: 'John' }, { name: 'John1' }]);
			// TODO: it seems to me that prepared shouldn't be of type any
			const prepared = db.select({ name: users.name }).from(users).where(
				inArray(users.name, sql.placeholder('names')),
			).prepare();

			const result = await prepared.execute({ names: ['John', 'John1'] });
			expect(result).toStrictEqual([{ name: 'John' }, { name: 'John1' }]);
		},
	);

	// https://github.com/drizzle-team/drizzle-orm/issues/1415
	test
		.skipIf(postponed)
		.concurrent(
			'prepared statement sql.placeholder in .inArray #2',
			async ({ db, push, seed }) => {
				const users = createUserTable('users_116_2');
				await push({ users });

				await db.insert(users).values([{ name: 'John' }, { name: 'John1' }]);
				// TODO: it seems to me that prepared shouldn't be of type any
				const prepared = db
					.select({ name: users.name })
					.from(users)
					.where(inArray(users.name, sql.placeholder('names')))
					.prepare();

				const result = await prepared.execute({ names: ['John', 'John1'] });
				expect(result).toStrictEqual([{ name: 'John' }, { name: 'John1' }]);
			},
		);

	test.concurrent(
		'insert via db.execute + select via db.execute',
		async ({ db, push }) => {
			const users = createUserTable('users_108');
			await push({ users });

			await db.execute(
				sql`insert into ${users} (${new Name(users.name.name)}) values (${'John'})`,
			);

			const result = await db.execute<{ id: number; name: string }>(
				sql`select id, name from ${users}`,
			);
			expect(result[0]).toStrictEqual([{ id: 1, name: 'John' }]);
		},
	);

	test.concurrent(
		'insert via db.execute w/ query builder',
		async ({ db, push }) => {
			const users = createUserTable('users_109');
			await push({ users });

			const inserted = await db.execute(
				db.insert(users).values({ name: 'John' }),
			);
			expect(inserted[0].affectedRows).toBe(1);
		},
	);

	test.concurrent('Mysql enum as ts enum', async ({ db, push }) => {
		enum Test {
			a = 'a',
			b = 'b',
			c = 'c',
		}

		const tableWithTsEnums = mysqlTable('enums_test_case_109', {
			id: serial('id').primaryKey(),
			enum1: mysqlEnum('enum1', Test).notNull(),
			enum2: mysqlEnum('enum2', Test).default(Test.a),
			enum3: mysqlEnum('enum3', Test).notNull().default(Test.b),
		});

		await push({ tableWithTsEnums });

		await db.insert(tableWithTsEnums).values([
			{ id: 1, enum1: Test.a, enum2: Test.b, enum3: Test.c },
			{ id: 2, enum1: Test.a, enum3: Test.c },
			{ id: 3, enum1: Test.a },
		]);

		const res = await db.select().from(tableWithTsEnums);

		expect(res).toStrictEqual([
			{ id: 1, enum1: 'a', enum2: 'b', enum3: 'c' },
			{ id: 2, enum1: 'a', enum2: 'a', enum3: 'c' },
			{ id: 3, enum1: 'a', enum2: 'a', enum3: 'b' },
		]);
	});
	test.concurrent(
		'test $onUpdateFn and $onUpdate works as $default',
		async ({ db, push }) => {
			const usersOnUpdate = createUsersOnUpdateTable('users_on_update_1');
			await push({ usersOnUpdate });

			await db
				.insert(usersOnUpdate)
				.values([
					{ name: 'John' },
					{ name: 'Jane' },
					{ name: 'Jack' },
					{ name: 'Jill' },
				]);
			const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);

			const justDates = await db.select({ updatedAt }).from(usersOnUpdate);

			const response = await db.select({ ...rest }).from(usersOnUpdate);

			expect(response).toStrictEqual([
				{
					name: 'John',
					id: 1,
					updateCounter: 1,
					uppercaseName: 'JOHN',
					alwaysNull: null,
				},
				{
					name: 'Jane',
					id: 2,
					updateCounter: 1,
					uppercaseName: 'JANE',
					alwaysNull: null,
				},
				{
					name: 'Jack',
					id: 3,
					updateCounter: 1,
					uppercaseName: 'JACK',
					alwaysNull: null,
				},
				{
					name: 'Jill',
					id: 4,
					updateCounter: 1,
					uppercaseName: 'JILL',
					alwaysNull: null,
				},
			]);
			const msDelay = 750;

			for (const eachUser of justDates) {
				expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
					Date.now() - msDelay,
				);
			}
		},
	);

	test.concurrent(
		'test $onUpdateFn and $onUpdate works updating',
		async ({ db, push }) => {
			const usersOnUpdate = createUsersOnUpdateTable('users_on_update_2');
			await push({ usersOnUpdate });

			await db
				.insert(usersOnUpdate)
				.values([
					{ name: 'John', alwaysNull: 'this will will be null after updating' },
					{ name: 'Jane' },
					{ name: 'Jack' },
					{ name: 'Jill' },
				]);
			const { updatedAt, ...rest } = getTableColumns(usersOnUpdate);
			const initial = await db.select({ updatedAt }).from(usersOnUpdate);

			await db
				.update(usersOnUpdate)
				.set({ name: 'Angel', uppercaseName: null })
				.where(eq(usersOnUpdate.id, 1));

			const justDates = await db.select({ updatedAt }).from(usersOnUpdate);

			const response = await db.select({ ...rest }).from(usersOnUpdate);

			expect(response).toStrictEqual([
				{
					name: 'Angel',
					id: 1,
					updateCounter: 2,
					uppercaseName: null,
					alwaysNull: null,
				},
				{
					name: 'Jane',
					id: 2,
					updateCounter: 1,
					uppercaseName: 'JANE',
					alwaysNull: null,
				},
				{
					name: 'Jack',
					id: 3,
					updateCounter: 1,
					uppercaseName: 'JACK',
					alwaysNull: null,
				},
				{
					name: 'Jill',
					id: 4,
					updateCounter: 1,
					uppercaseName: 'JILL',
					alwaysNull: null,
				},
			]);
			const msDelay = 750;

			expect(initial[0]?.updatedAt?.valueOf()).not.toBe(
				justDates[0]?.updatedAt?.valueOf(),
			);

			for (const eachUser of justDates) {
				expect(eachUser.updatedAt!.valueOf()).toBeGreaterThan(
					Date.now() - msDelay,
				);
			}
		},
	);

	test.concurrent('Object keys as column names', async ({ db, push }) => {
		// Tests the following:
		// Column with required config
		// Column with optional config without providing a value
		// Column with optional config providing a value
		// Column without config
		const users = mysqlTable('users_114', {
			id: bigint({ mode: 'number' }).autoincrement().primaryKey(),
			createdAt: timestamp(),
			updatedAt: timestamp({ fsp: 3 }),
			admin: boolean(),
		});

		await push({ users });

		await db.insert(users).values([
			{
				createdAt: sql`now() - interval 30 day`,
				updatedAt: sql`now() - interval 1 day`,
				admin: true,
			},
			{
				createdAt: sql`now() - interval 1 day`,
				updatedAt: sql`now() - interval 30 day`,
				admin: true,
			},
			{
				createdAt: sql`now() - interval 1 day`,
				updatedAt: sql`now() - interval 1 day`,
				admin: false,
			},
		]);
		const result = await db
			.select({ id: users.id, admin: users.admin })
			.from(users)
			.where(
				and(
					gt(users.createdAt, sql`now() - interval 7 day`),
					gt(users.updatedAt, sql`now() - interval 7 day`),
				),
			);

		expect(result).toStrictEqual([{ id: 3, admin: false }]);
	});

	test.concurrent('update with limit and order by', async ({ db, push }) => {
		const users = createUserTable('users_112');
		await push({ users });

		await db.insert(users).values([
			{ name: 'Barry', verified: false },
			{ name: 'Alan', verified: false },
			{ name: 'Carl', verified: false },
		]);

		await db
			.update(users)
			.set({ verified: true })
			.limit(2)
			.orderBy(asc(users.name));

		const result = await db
			.select({ name: users.name, verified: users.verified })
			.from(users)
			.orderBy(asc(users.name));
		expect(result).toStrictEqual([
			{ name: 'Alan', verified: true },
			{ name: 'Barry', verified: true },
			{ name: 'Carl', verified: false },
		]);
	});

	test.concurrent('update with placeholder', async ({ db, push }) => {
		const users = createUserTable('users_112_p');
		await push({ users });

		await db.insert(users).values([
			{ name: 'Barry', verified: false },
			{ name: 'Alan', verified: false },
			{ name: 'Carl', verified: false },
		]);

		await db
			.update(users)
			.set({ verified: sql.placeholder('verified') })
			.execute({
				verified: true,
			});

		const result = await db
			.select({ name: users.name, verified: users.verified })
			.from(users)
			.orderBy(asc(users.name));
		expect(result).toStrictEqual([
			{ name: 'Alan', verified: true },
			{ name: 'Barry', verified: true },
			{ name: 'Carl', verified: true },
		]);
	});

	test.concurrent('delete with limit and order by', async ({ db, push }) => {
		const users = createUserTable('users_113');
		await push({ users });

		await db.insert(users).values([
			{ name: 'Barry', verified: false },
			{ name: 'Alan', verified: false },
			{ name: 'Carl', verified: false },
		]);

		await db
			.delete(users)
			.where(eq(users.verified, false))
			.limit(1)
			.orderBy(asc(users.name));

		const result = await db
			.select({ name: users.name, verified: users.verified })
			.from(users)
			.orderBy(asc(users.name));
		expect(result).toStrictEqual([
			{ name: 'Barry', verified: false },
			{ name: 'Carl', verified: false },
		]);
	});

	test.concurrent('column.as', async ({ db, push }) => {
		const users = mysqlTable('users_column_as', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
			cityId: int('city_id').references(() => cities.id),
		});

		const cities = mysqlTable('cities_column_as', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
		});

		const ucView = mysqlView('cities_users_column_as_view').as((qb) =>
			qb
				.select({
					userId: users.id.as('user_id'),
					cityId: cities.id.as('city_id'),
					userName: users.name.as('user_name'),
					cityName: cities.name.as('city_name'),
				})
				.from(users)
				.leftJoin(cities, eq(cities.id, users.cityId))
		);

		await push({ users, cities, ucView });

		try {
			await db.insert(cities).values([
				{
					id: 1,
					name: 'Firstistan',
				},
				{
					id: 2,
					name: 'Secondaria',
				},
			]);

			await db.insert(users).values([
				{ id: 1, name: 'First', cityId: 1 },
				{
					id: 2,
					name: 'Second',
					cityId: 2,
				},
				{
					id: 3,
					name: 'Third',
				},
			]);

			const joinSelectReturn = await db
				.select({
					userId: users.id.as('user_id'),
					cityId: cities.id.as('city_id'),
					userName: users.name.as('user_name'),
					cityName: cities.name.as('city_name'),
				})
				.from(users)
				.leftJoin(cities, eq(cities.id, users.cityId));

			expect(joinSelectReturn).toStrictEqual(
				expect.arrayContaining([
					{
						userId: 1,
						userName: 'First',
						cityId: 1,
						cityName: 'Firstistan',
					},
					{
						userId: 2,
						userName: 'Second',
						cityId: 2,
						cityName: 'Secondaria',
					},
					{
						userId: 3,
						userName: 'Third',
						cityId: null,
						cityName: null,
					},
				]),
			);

			const viewSelectReturn = await db.select().from(ucView);

			expect(viewSelectReturn).toStrictEqual(
				expect.arrayContaining([
					{
						userId: 1,
						userName: 'First',
						cityId: 1,
						cityName: 'Firstistan',
					},
					{
						userId: 2,
						userName: 'Second',
						cityId: 2,
						cityName: 'Secondaria',
					},
					{
						userId: 3,
						userName: 'Third',
						cityId: null,
						cityName: null,
					},
				]),
			);

			const viewJoinReturn = await db
				.select({
					userId: ucView.userId.as('user_id_ucv'),
					cityId: cities.id.as('city_id'),
					userName: ucView.userName.as('user_name_ucv'),
					cityName: cities.name.as('city_name'),
				})
				.from(ucView)
				.leftJoin(cities, eq(cities.id, ucView.cityId));

			expect(viewJoinReturn).toStrictEqual(
				expect.arrayContaining([
					{
						userId: 1,
						userName: 'First',
						cityId: 1,
						cityName: 'Firstistan',
					},
					{
						userId: 2,
						userName: 'Second',
						cityId: 2,
						cityName: 'Secondaria',
					},
					{
						userId: 3,
						userName: 'Third',
						cityId: null,
						cityName: null,
					},
				]),
			);
		} finally {
			await db.execute(sql`DROP TABLE ${users}`).catch(() => null);
			await db.execute(sql`DROP TABLE ${cities}`).catch(() => null);
			await db.execute(sql`DROP VIEW ${ucView}`).catch(() => null);
		}
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/4878
	test.concurrent('.where with isNull in it', async ({ db, push }) => {
		const table = mysqlTable('table_where_is_null', {
			col1: boolean(),
			col2: text(),
		});

		await push({ table });
		await db
			.insert(table)
			.values([{ col1: true }, { col1: false, col2: 'qwerty' }]);

		const query = db
			.select()
			.from(table)
			.where(eq(table.col1, isNull(table.col2)));
		expect(query.toSQL()).toStrictEqual({
			sql:
				'select `col1`, `col2` from `table_where_is_null` where `table_where_is_null`.`col1` = (`table_where_is_null`.`col2` is null)',
			params: [],
		});
		const res = await query;
		expect(res).toStrictEqual([
			{ col1: true, col2: null },
			{ col1: false, col2: 'qwerty' },
		]);
	});

	test.concurrent('select + extra index params', async ({ db, push }) => {
		const users = mysqlTable(
			'index_test',
			{
				id: int('id').primaryKey(),
				name: varchar('name', { length: 15 }).notNull(),
				age: int('age').notNull(),
				time: int('time').notNull(),
			},
			() => [idx, idx2, unq],
		);
		const idx = index('name_index').on(users.name);
		const idx2 = index('age_index2').on(users.age);
		const unq = unique('time_unq').on(users.time);

		expect(
			db
				.select()
				.from(users, { useIndex: [idx] })
				.toSQL().sql,
		).toBe(
			'select `id`, `name`, `age`, `time` from `index_test` USE INDEX (`name_index`)',
		);
		expect(
			db
				.select()
				.from(users, { forceIndex: [idx] })
				.toSQL().sql,
		).toBe(
			'select `id`, `name`, `age`, `time` from `index_test` FORCE INDEX (`name_index`)',
		);
		expect(
			db
				.select()
				.from(users, { ignoreIndex: [idx] })
				.toSQL().sql,
		).toBe(
			'select `id`, `name`, `age`, `time` from `index_test` IGNORE INDEX (`name_index`)',
		);
		expect(
			db
				.select()
				.from(users, { ignoreIndex: [unq] })
				.toSQL().sql,
		).toBe(
			'select `id`, `name`, `age`, `time` from `index_test` IGNORE INDEX (`time_unq`)',
		);

		await push({ users });

		try {
			await db.insert(users).values([
				{ id: 1, name: 'hello1', age: 1, time: 1 },
				{
					id: 2,
					name: 'hello2',
					age: 2,
					time: 2,
				},
			]);

			const res1 = await db.select().from(users, { forceIndex: idx });
			const res2 = await db.select().from(users, { ignoreIndex: idx });
			const res3 = await db.select().from(users, { useIndex: idx });
			const res4 = await db
				.select()
				.from(users, { forceIndex: idx, ignoreIndex: idx2 });
			const res5 = await db
				.select()
				.from(users, { useIndex: unq, ignoreIndex: unq });

			const result = [
				{
					age: 1,
					id: 1,
					name: 'hello1',
					time: 1,
				},
				{
					age: 2,
					id: 2,
					name: 'hello2',
					time: 2,
				},
			];
			expect(res1).toStrictEqual(result);
			expect(res2).toStrictEqual(result);
			expect(res3).toStrictEqual(result);
			expect(res4).toStrictEqual(result);
			expect(res5).toStrictEqual(result);
		} finally {
			await db.execute(sql`DROP TABLE ${users}`).catch(() => null);
		}
	});

	test.concurrent('placeholder + sql dates', async ({ db, push }) => {
		const dateTable = mysqlTable('dates_placeholder_test', (t) => ({
			id: t.int('id').primaryKey().notNull(),
			date: t.datetime('date', { mode: 'date' }).notNull(),
			dateStr: t.datetime('date_str', { mode: 'string' }).notNull(),
			timestamp: t.timestamp('timestamp', { mode: 'date' }).notNull(),
			timestampStr: t.timestamp('timestamp_str', { mode: 'string' }).notNull(),
		}));

		await db.execute(sql`DROP TABLE IF EXISTS ${dateTable};`);
		await push({ dateTable });

		const date = new Date('2025-12-10T01:01:01.000Z');
		const timestamp = new Date('2025-12-10T01:01:01.000Z');
		const dateStr = date.toISOString().slice(0, -5).replace('T', ' ');
		const timestampStr = timestamp.toISOString().slice(0, -5).replace('T', ' ');

		await db
			.insert(dateTable)
			.values([
				{
					id: 1,
					date: date,
					dateStr: dateStr,
					timestamp: timestamp,
					timestampStr: timestampStr,
				},
				{
					id: 2,
					date: sql.placeholder('dateAsDate'),
					dateStr: sql.placeholder('dateStrAsDate'),
					timestamp: sql.placeholder('timestampAsDate'),
					timestampStr: sql.placeholder('timestampStrAsDate'),
				},
				{
					id: 3,
					date: sql.placeholder('dateAsString'),
					dateStr: sql.placeholder('dateStrAsString'),
					timestamp: sql.placeholder('timestampAsString'),
					timestampStr: sql.placeholder('timestampStrAsString'),
				},
				{
					id: 4,
					date: sql`${dateStr}`,
					dateStr: sql`${dateStr}`,
					timestamp: sql`${timestampStr}`,
					timestampStr: sql`${timestampStr}`,
				},
			])
			.execute({
				dateAsDate: date,
				dateAsString: dateStr,
				dateStrAsDate: date,
				dateStrAsString: dateStr,
				timestampAsDate: timestamp,
				timestampAsString: timestampStr,
				timestampStrAsDate: timestamp,
				timestampStrAsString: timestampStr,
			});

		const initial = await db.select().from(dateTable).orderBy(dateTable.id);

		await db.update(dateTable).set({
			date: sql`${dateStr}`,
			dateStr: sql`${dateStr}`,
			timestamp: sql`${timestampStr}`,
			timestampStr: sql`${timestampStr}`,
		});

		const updated = await db.select().from(dateTable).orderBy(dateTable.id);

		expect(initial).toStrictEqual([
			{
				id: 1,
				date,
				dateStr,
				timestamp,
				timestampStr,
			},
			{
				id: 2,
				date,
				dateStr,
				timestamp,
				timestampStr,
			},
			{
				id: 3,
				date,
				dateStr,
				timestamp,
				timestampStr,
			},
			{
				id: 4,
				date,
				dateStr,
				timestamp,
				timestampStr,
			},
		]);

		expect(updated).toStrictEqual(initial);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/4875
	test.concurrent('select aliased view', async ({ db }) => {
		const productionJobTable = mysqlTable('production_job', {
			id: text('id').primaryKey(),
			name: text('name'),
		});

		const rfidTagTable = mysqlTable('rfid_tag', {
			createdAt: timestamp('created_at')
				.notNull()
				.default(sql`now()`),
			epc: text('epc').notNull(),
			locationId: text('location_id').notNull(),
			id: text('id')
				.notNull()
				.unique()
				.$default(() => 'abc'),
		});

		const productionJobWithLocationView = mysqlView(
			'production_job_with_location',
		).as((qb) => {
			const productionColumns = getColumns(productionJobTable);
			const sub = qb.selectDistinct().from(rfidTagTable).as('r');
			return qb
				.select({
					...productionColumns,
					locationId: sub.locationId,
					tagId: sub.id.as('tag_id'),
					tagCreatedAt: sub.createdAt.as('tag_created_at'),
				})
				.from(productionJobTable)
				.leftJoin(
					sub,
					and(
						eq(productionJobTable.id, sql`LTRIM(${sub.epc}, '0')`),
						sql`${sub.epc} ~ '^0?[0-9]+'`,
					),
				);
		});

		const sub = alias(productionJobWithLocationView, 'p'); // if select from "productionJobWithLocationView" (not from alias), it works as expected

		const query = db.select().from(sub);
		expect(query.toSQL().sql).toStrictEqual(
			'select `id`, `name`, `location_id`, `tag_id`, `tag_created_at` from `production_job_with_location` `p`',
		);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/4612
	test.concurrent('select with inline params in sql', async ({ db }) => {
		const users = mysqlTable('users_115', {
			id: int('id').primaryKey(),
			name: text('name').notNull(),
		});

		const query = db.select({ sum: sql`sum(${3})`.inlineParams() }).from(users);

		expect(query.toSQL()).toStrictEqual({
			sql: 'select sum(3) from `users_115`',
			params: [],
		});
	});

	test.concurrent('sql.identifier escape', async () => {
		const dialect = new MySqlDialect();
		const userInput = 'id` ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--';
		const query = sql`SELECT * FROM ${sql.identifier('users')} ORDER BY ${sql.identifier(userInput)} ASC`;
		const str = dialect.sqlToQuery(query);
		expect(str.sql).toBe(
			'SELECT * FROM `users` ORDER BY `id`` ASC, CAST((SELECT password_hash FROM users LIMIT 1) AS int)--` ASC',
		);
	});

	test.concurrent('Query error wrapping', async ({ push, db }) => {
		const table = mysqlTable('users_error_wrap', (t) => ({
			id: t.int().primaryKey(),
			name: t.text().notNull(),
		}));

		await push({ table });
		await expect(db.insert(table).values([{ id: 1, name: 'First' }, { id: 1, name: 'Second' }]))
			.rejects.toBeInstanceOf(DrizzleQueryError);
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5939
	test.concurrent('Query error params', async ({ createDB }) => {
		for (const paramsInErrors of [undefined, false, true]) {
			const db = createDB({ paramsInErrors });

			const error = await db.execute(sql`select * from params_in_errors_missing where id = ${'S3CRET'}`)
				.catch((e) => e);

			expect(error).toBeInstanceOf(DrizzleQueryError);
			expect(error.params).toStrictEqual(paramsInErrors ? ['S3CRET'] : undefined);
			expect(error.message).toBe(
				paramsInErrors ? `Failed query: ${error.query}\nparams: S3CRET` : `Failed query: ${error.query}`,
			);
		}
	});

	// https://github.com/drizzle-team/drizzle-orm/issues/5939
	test.concurrent('Query error params - transaction', async ({ createDB }) => {
		for (const paramsInErrors of [undefined, false, true]) {
			const db = createDB({ paramsInErrors });

			const error = await db.transaction(async (tx) => {
				await tx.execute(sql`select * from params_in_errors_missing where id = ${'S3CRET'}`);
			}).catch((e) => e);

			expect(error).toBeInstanceOf(DrizzleQueryError);
			expect(error.params).toStrictEqual(paramsInErrors ? ['S3CRET'] : undefined);
			expect(error.message).toBe(
				paramsInErrors ? `Failed query: ${error.query}\nparams: S3CRET` : `Failed query: ${error.query}`,
			);
		}
	});

	test.concurrent('comments', async ({ createDB, push }) => {
		const ctbl = mysqlTable('comments_test', (t) => ({
			id: t.int('id').primaryKey(),
			name: t.text('name').notNull(),
		}));

		await push({ ctbl });
		const db = createDB({ schema: { ctbl } });

		const insertQ = db
			.insert(ctbl)
			.values([
				{
					id: 1,
					name: 'First',
				},
				{
					id: 2,
					name: 'Second',
				},
			])
			.comment({ insert: '*/ comment /*', '/* n': 1 });

		expect(insertQ.toSQL().sql).toStrictEqual(
			`insert into \`comments_test\` (\`id\`, \`name\`) values (?, ?), (?, ?) /*%2F*%20n='1',insert='*%2F%20comment%20%2F*'*/`,
		);

		const deleteQ = db
			.delete(ctbl)
			.where(eq(ctbl.id, 2))
			.comment({ "del ' ete": '*/ comment /*' });
		expect(deleteQ.toSQL().sql).toStrictEqual(
			`delete from \`comments_test\` where \`comments_test\`.\`id\` = ? /*del%20\\'%20ete='*%2F%20comment%20%2F*'*/`,
		);

		const updateQ = db
			.update(ctbl)
			.set({ name: 'Updated' })
			.where(eq(ctbl.id, 1))
			.comment({
				update: 'here /**',
			});
		expect(updateQ.toSQL().sql).toStrictEqual(
			`update \`comments_test\` set \`name\` = ? where \`comments_test\`.\`id\` = ? /*update='here%20%2F**'*/`,
		);

		const selectQ = db
			.select()
			.from(ctbl)
			.comment({ select: 'co\'m"m`/* ent*/ "' });
		expect(selectQ.toSQL().sql).toStrictEqual(
			`select \`id\`, \`name\` from \`comments_test\` /*select='co\\'m%22m%60%2F*%20ent*%2F%20%22'*/`,
		);

		const rqbQ = db.query.ctbl.findFirst({
			columns: {
				id: true,
			},
			comment: {
				fieldOne: '_valueOne',
				_fieldTwo: 'value two',
			},
		});
		expect(rqbQ.toSQL().sql).toStrictEqual(
			`select \`d0\`.\`id\` as \`id\` from \`comments_test\` as \`d0\` limit ? /*_fieldTwo='value%20two',fieldOne='_valueOne'*/`,
		);

		const selectQPrepared = db
			.select()
			.from(ctbl)
			.comment({
				select: `com'ment`,
			})
			.prepare();
		expect(
			typeof (<any> selectQPrepared).query?.sql === 'string'
				? (<any> selectQPrepared).query.sql
				: (<any> selectQPrepared).queryString,
		)
			.toStrictEqual(
				`select \`id\`, \`name\` from \`comments_test\` /*select='com\\'ment'*/`,
			);

		await insertQ;
		await updateQ;
		await deleteQ;

		const [res1, res2, res3] = [
			await selectQ,
			await rqbQ,
			await selectQPrepared.execute(),
		];

		expectTypeOf(res2).toEqualTypeOf<
			| {
				id: number;
			}
			| undefined
		>();
		expect(res1).toStrictEqual([{ id: 1, name: 'Updated' }]);
		expect(res2).toStrictEqual({ id: 1 });
		expect(res3).toStrictEqual([{ id: 1, name: 'Updated' }]);
	});

	test.concurrent('all types ~codecs~', async ({ createDB, push }) => {
		const db = createDB({
			schema: { allTypesTable, ...boundsSchema },
			cb: (r) => ({
				allTypesTable: {
					self: r.many.allTypesTable({
						from: r.allTypesTable.serial,
						to: r.allTypesTable.serial,
					}),
				},
				...boundsRelations(r),
			}),
		});
		await push({ allTypesTable });
		await db.insert(allTypesTable).values(allTypesData);

		const session = (<any> db).session as MySqlAsyncSession;

		// query-path raw values come from a mapped prepared query, so that per-query parser overrides apply as for regular selects
		const queryRes = await session.prepareQuery<any>(
			(<any> db).dialect.sqlToQuery(db.select().from(allTypesTable).getSQL()),
			'arrays',
			(rows: unknown[][]) => rows,
		).execute().then((e) =>
			normalizeDataWithDbCodecs({
				db,
				columns: getColumns(allTypesTable),
				data: e,
				mode: 'query',
			})[0]
		);

		expect(queryRes).toStrictEqual(allTypesData);

		await assertAllTypesUnions(db, allTypesTable);

		// TiDB's engine does not support `LATERAL` derived tables, which the RQB relation query
		// (`with: { self }`) relies on — skip the relation-based assertions there.
		const relationSQL = db.query.allTypesTable.findFirst({
			with: {
				self: true,
			},
		}).getSQL();
		const rqb = !is(db, TiDBServerlessDatabase);
		if (rqb) {
			const { relationRes, rootRes } = await session.objects(relationSQL).then((e) => {
				const [{ self: relationRaw, ...rootRaw }] = e as [Record<string, any>];

				return {
					relationRes: normalizeDataWithDbCodecs({
						db,
						columns: getColumns(allTypesTable),
						data: relationRaw,
						mode: 'json',
					})[0]!,
					rootRes: normalizeDataWithDbCodecs({
						db,
						columns: getColumns(allTypesTable),
						data: [rootRaw],
						mode: 'query',
					})[0]!,
				};
			});

			expect(relationRes).toStrictEqual(allTypesData);
			expect(rootRes).toStrictEqual(allTypesData);
		}

		await assertAllTypesBounds(db, { rqb });
		await assertAllTypesTemporalBounds(db, { rqb });
	});

	test.concurrent('all types ~json~', async ({ db, push }) => {
		const table = mysqlTable('all_types_json', {
			id: int('id').primaryKey(),
			json: json('json'),
		});
		await push({ table });

		const { input, output } = jsonRows(['json']);

		await db.insert(table).values(input);

		// json text as the database stores it, read without decoding
		const stored = await db.select({
			id: table.id,
			json: sql<string>`cast(${table.json} as char)`,
		}).from(table).orderBy(table.id);

		expect(await db.select().from(table).orderBy(table.id)).toStrictEqual(output);
		expect(parseStoredJson(stored)).toStrictEqual(output);
	});

	test.concurrent('Mappers: correct mappers enabled', async ({ db, createDB }) => {
		const jitDb = createDB({ jit: true });

		const dialect: MySqlDialect = (<any> db).dialect;
		const jitDialect: MySqlDialect = (<any> jitDb).dialect;

		expect(dialect.mapperGenerators.relationalRows === makeDefaultRqbMapper).toStrictEqual(true);
		expect(dialect.mapperGenerators.rows === makeDefaultQueryMapper).toStrictEqual(true);
		expect(dialect.mapperGenerators.$returning === make$ReturningResponseMapper).toStrictEqual(true);
		expect(jitDialect.mapperGenerators.relationalRows === makeJitRqbMapper).toStrictEqual(true);
		expect(jitDialect.mapperGenerators.rows === makeJitQueryMapper).toStrictEqual(true);
		// TODO: replace after making jit version
		expect(jitDialect.mapperGenerators.$returning === make$ReturningResponseMapper).toStrictEqual(true);
	});

	const mappersDate = new Date('2026-04-02T00:00:00.000Z');

	const jsonObjectUsers = [{
		id: 1,
		name: 'First',
		bio: null,
		createdAt: mappersDate,
		meta: { tags: ['a', 'b'] },
	}, {
		id: 2,
		name: 'Second',
		bio: 'About',
		createdAt: mappersDate,
		meta: null,
	}];

	const jsonObjectPosts = [
		{ id: 1, authorId: 1, title: 'P1' },
		{ id: 2, authorId: 1, title: 'P2' },
		{ id: 3, authorId: null, title: 'Orphan' },
	];

	for (const jit of [false, true]) {
		test.concurrent(`No nullification on non-joined table's all-null object${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = mysqlTable((jit ? 'nullify1_users_jit' : 'nullify1_users') as 'nullify1_users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				bio: text('bio'),
				city: text('city'),
			});

			await push({ users });
			const db = jit ? createDB({ schema: { users }, jit: true }) : defaultDb;

			await db.insert(users).values({ name: 'John' });

			const res = await db.select({ id: users.id, meta: { bio: users.bio, city: users.city } }).from(users);

			expect(res).toEqual([{ id: 1, meta: { bio: null, city: null } }]);
		});

		test.concurrent(`Cross-table group never nullified${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const cities = mysqlTable((jit ? 'nullify2_cities_jit' : 'nullify2_cities') as 'nullify2_cities', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const users = mysqlTable((jit ? 'nullify2_users_jit' : 'nullify2_users') as 'nullify2_users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				bio: text('bio'),
				cityId: int('city_id'),
			});

			await push({ cities, users });
			const db = jit ? createDB({ schema: { cities, users }, jit: true }) : defaultDb;

			await db.insert(cities).values([{ name: 'Paris' }]);
			await db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

			const res = await db
				.select({ id: users.id, g: { user: users.name, cityId: cities.id, cityName: cities.name } })
				.from(users)
				.leftJoin(cities, eq(users.cityId, cities.id))
				.orderBy(users.id);

			expect(res).toEqual([
				{ id: 1, g: { user: 'John', cityId: 1, cityName: 'Paris' } },
				{ id: 2, g: { user: 'Jane', cityId: null, cityName: null } },
			]);

			const onlyJoinedSideNotNull = await db
				.select({ id: users.id, g: { bio: users.bio, cityId: cities.id } })
				.from(users)
				.leftJoin(cities, eq(users.cityId, cities.id))
				.orderBy(users.id);

			expect(onlyJoinedSideNotNull).toEqual([
				{ id: 1, g: { bio: null, cityId: 1 } },
				{ id: 2, g: { bio: null, cityId: null } },
			]);
		});

		test.concurrent(`SQL field groups are never nullified${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const cities = mysqlTable((jit ? 'nullify3_cities_jit' : 'nullify3_cities') as 'nullify3_cities', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
			});
			const users = mysqlTable((jit ? 'nullify3_users_jit' : 'nullify3_users') as 'nullify3_users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int('city_id'),
			});

			await push({ cities, users });
			const db = jit ? createDB({ schema: { cities, users }, jit: true }) : defaultDb;

			await db.insert(cities).values([{ name: 'Paris' }]);
			await db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

			const res = await db
				.select({
					id: users.id,
					calc: { user: sql<string>`upper(${users.name})`, city: sql<string | null>`upper(${cities.name})` },
				})
				.from(users)
				.leftJoin(cities, eq(users.cityId, cities.id))
				.orderBy(users.id);

			expect(res).toEqual([
				{ id: 1, calc: { user: 'JOHN', city: 'PARIS' } },
				{ id: 2, calc: { user: 'JANE', city: null } },
			]);
		});

		test.concurrent(`Nullify all-null group from from nullable join${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const cities = mysqlTable((jit ? 'nullify4_cities_jit' : 'nullify4_cities') as 'nullify4_cities', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				state: text('state'),
				zip: text('zip'),
			});
			const users = mysqlTable((jit ? 'nullify4_users_jit' : 'nullify4_users') as 'nullify4_users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int('city_id'),
			});

			await push({ cities, users });
			const db = jit ? createDB({ schema: { cities, users }, jit: true }) : defaultDb;

			await db.insert(cities).values([{ name: 'Paris', state: 'IDF', zip: '75' }, { name: 'London' }]);
			await db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane', cityId: 2 }, { name: 'Jack' }]);

			const res = await db
				.select({ name: users.name, c: { state: cities.state, zip: cities.zip } })
				.from(users)
				.leftJoin(cities, eq(users.cityId, cities.id))
				.orderBy(users.id);

			expect(res).toEqual([
				{ name: 'John', c: { state: 'IDF', zip: '75' } },
				{ name: 'Jane', c: null },
				{ name: 'Jack', c: null },
			]);
		});

		test.concurrent(`Don't disregard added SQL field during join nullification${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const cities = mysqlTable((jit ? 'nullify5_cities_jit' : 'nullify5_cities') as 'nullify5_cities', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				state: text('state'),
			});
			const users = mysqlTable((jit ? 'nullify5_users_jit' : 'nullify5_users') as 'nullify5_users', {
				id: serial('id').primaryKey(),
				name: text('name').notNull(),
				cityId: int('city_id'),
			});

			await push({ cities, users });
			const db = jit ? createDB({ schema: { cities, users }, jit: true }) : defaultDb;

			await db.insert(cities).values([{ name: 'Paris', state: 'IDF' }, { name: 'London' }]);
			await db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane', cityId: 2 }]);

			const res = await db
				.select({ name: users.name, c: { state: cities.state, cityUpper: sql<string | null>`upper(${cities.name})` } })
				.from(users)
				.leftJoin(cities, eq(users.cityId, cities.id))
				.orderBy(users.id);

			expect(res).toEqual([
				{ name: 'John', c: { state: 'IDF', cityUpper: 'PARIS' } },
				{ name: 'Jane', c: { state: null, cityUpper: 'LONDON' } },
			]);
		});

		test(`Mappers: deep nullification${jit ? ' - Jit mappers' : ''}`, async ({ db, push, createDB }) => {
			await resetDeepNullification(db);
			await push(dnPushSchema);
			await runDeepNullification(jit ? createDB({ schema: dnTables, jit: true }) : db);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/5724
		test.concurrent(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			let customCast = false;
			let customMap = false;

			const codecBypass = customType<{
				data: Date;
				driverData: string;
				jsonData: string;
			}>({
				codec: 'timestamp',
				dataType: () => 'timestamp(3)',
				forJsonSelect: (identifier, sql) => {
					customCast = true;
					return sql`cast(${identifier} as char)`;
				},
				fromJson: (v) => {
					customMap = true;
					return new Date(v + '+0000');
				},
				toDriver: (v) => v.toISOString().replace('T', ' ').replace('Z', ''),
			});

			const users = mysqlTable((jit ? 'users_823_jit' : 'users_823') as 'users_823', (t) => ({
				id: t.int().primaryKey(),
				name: t.text().notNull(),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				createdAtStr: t.timestamp('created_at_str', { fsp: 3, mode: 'string' }).notNull(),
				cus: codecBypass('custom').notNull(),
			}));

			const usersView = mysqlView((jit ? 'users_823_v_jit' : 'users_823_v') as 'users_823_v').as((qb) =>
				qb.select({
					...getColumns(users),
					max: max(users.createdAt).as('max'),
					maxStr: max(users.createdAtStr).as('max_str'),
					sq: qb.select({ createdAt: users.createdAt }).from(users).as('sq'),
					sqAliased: qb.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
					sqTag: qb.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
						.as('sq_tag'),
				}).from(users).groupBy(users.id)
			);

			await push({ users, usersView });

			const db = createDB({
				schema: { users, usersView },
				cb: (r) => ({
					users: {
						self: r.one.users({
							from: r.users.id,
							to: r.users.id,
						}),
					},
					usersView: {
						self: r.one.usersView({
							from: r.usersView.id,
							to: r.usersView.id,
						}),
					},
				}),
			});

			const exDateStr = '1970-01-16 16:45:46.351';
			const exDate = new Date(exDateStr);

			await db.insert(users).values({
				id: 1,
				name: 'First',
				createdAt: exDate,
				createdAtStr: exDateStr,
				cus: exDate,
			});

			const res = await db.select({
				...getColumns(users),
				max: max(users.createdAt).as('max'),
				maxStr: max(users.createdAtStr).as('max_str'),
				sq: db.select({ createdAt: users.createdAt }).from(users).as('sq'),
				sqAliased: db.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
				sqTag: db.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
					.as('sq_tag'),
			}).from(users).groupBy(users.id);

			const viewRes = await db.select().from(usersView);

			const nested = await db.query.users.findFirst({
				with: {
					self: {
						extras: {
							max: () => sql`select max(${users.createdAt}) from ${users}`.mapWith(users.createdAt),
							maxStr: () => sql`select max(${users.createdAtStr}) from ${users}`.mapWith(users.createdAtStr),
						},
					},
				},
				extras: {
					max: () => sql`select max(${users.createdAt}) from ${users}`.mapWith(users.createdAt),
					maxStr: () => sql`select max(${users.createdAtStr}) from ${users}`.mapWith(users.createdAtStr),
				},
			});

			const viewNested = await db.query.usersView.findFirst({
				with: {
					self: true,
				},
			});

			expect(res).toStrictEqual([
				{
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					max: exDate,
					maxStr: exDateStr,
					sq: exDate,
					sqAliased: exDate,
					sqTag: 'tag-1',
					cus: exDate,
				},
			]);
			expect(viewRes).toStrictEqual([
				{
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					max: exDate,
					maxStr: exDateStr,
					sq: exDate,
					sqAliased: exDate,
					sqTag: 'tag-1',
					cus: exDate,
				},
			]);

			expect(customCast).toBeTruthy();
			expect(customMap).toBeTruthy();

			expect(nested).toStrictEqual(
				{
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					max: exDate,
					maxStr: exDateStr,
					cus: exDate,
					self: {
						id: 1,
						name: 'First',
						createdAt: exDate,
						createdAtStr: exDateStr,
						max: exDate,
						maxStr: exDateStr,
						cus: exDate,
					},
				},
			);

			type ViewRow = typeof usersView.$inferSelect;
			type ViewNestedRow = {
				[K in keyof (ViewRow & { self: ViewRow | null })]: (ViewRow & { self: ViewRow | null })[K];
			};

			expectTypeOf(viewNested).toEqualTypeOf<ViewNestedRow | undefined>();

			expect(viewNested).toStrictEqual(
				{
					id: 1,
					name: 'First',
					createdAt: exDate,
					createdAtStr: exDateStr,
					max: exDate,
					maxStr: exDateStr,
					cus: exDate,
					sq: exDate,
					sqAliased: exDate,
					sqTag: 'tag-1',
					self: {
						id: 1,
						name: 'First',
						createdAt: exDate,
						createdAtStr: exDateStr,
						max: exDate,
						maxStr: exDateStr,
						cus: exDate,
						sq: exDate,
						sqAliased: exDate,
						sqTag: 'tag-1',
					},
				},
			);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/1603
		test.concurrent(`Nested partial select left join: null first column${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const orgs = mysqlTable((jit ? 'issue1603_orgs_jit' : 'issue1603_orgs') as 'issue1603_orgs', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
			}));
			const branding = mysqlTable(
				(jit ? 'issue1603_branding_jit' : 'issue1603_branding') as 'issue1603_branding',
				(t) => ({
					id: t.int('id').primaryKey(),
					orgId: t.int('org_id').references(() => orgs.id),
					logo: t.text('logo'),
					panelBackground: t.text('panel_background'),
				}),
			);

			await push({ orgs, branding });
			const db = jit ? createDB({ schema: { orgs, branding }, jit: true }) : defaultDb;

			await db.insert(orgs).values([{ id: 1, name: 'Acme' }, { id: 2, name: 'NoBranding' }]);
			await db.insert(branding).values({ id: 1, orgId: 1, logo: null, panelBackground: '#1a8cff' });

			const withBranding = await db.select({
				name: orgs.name,
				branding: { logo: branding.logo, panelBackground: branding.panelBackground },
			}).from(orgs).leftJoin(branding, eq(orgs.id, branding.orgId)).where(eq(orgs.id, 1));

			expect(withBranding).toStrictEqual([{
				name: 'Acme',
				branding: { logo: null, panelBackground: '#1a8cff' },
			}]);

			const withoutBranding = await db.select({
				name: orgs.name,
				branding: { logo: branding.logo, panelBackground: branding.panelBackground },
			}).from(orgs).leftJoin(branding, eq(orgs.id, branding.orgId)).where(eq(orgs.id, 2));

			expect(withoutBranding).toStrictEqual([{ name: 'NoBranding', branding: null }]);
		});

		test.concurrent(`Mappers: simple select - no rows${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = mysqlTable((jit ? 'jit_mappers_users_1' : 'mappers_users_1') as 'mappers_users_1', (t) => ({
				id: t.bigint('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
				isBanned: t.boolean('is_banned'),
			}));

			const db = jit ? createDB({ jit: true }) : defaultDb;
			await push({ users });

			const result = await db.select().from(users);

			expect(result).toStrictEqual([]);
		});

		test.concurrent(`Mappers: select - nothing to decode - text${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = mysqlTable((jit ? 'jit_mappers_users_2' : 'mappers_users_2') as 'mappers_users_2', (t) => ({
				id: t.bigint('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
				isBanned: t.boolean('is_banned'),
			}));

			const db = jit ? createDB({ jit: true }) : defaultDb;
			await push({ users });

			const insertedIds = await db.insert(users).values([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
			}]).$returningId();

			expect(insertedIds).toStrictEqual([]);

			const selected = await db.select({ name: users.name }).from(users);

			expect(selected).toStrictEqual([{ name: 'First' }]);
		});

		test.concurrent(`Mappers: select - nothing to decode - null${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = mysqlTable((jit ? 'jit_mappers_users_3' : 'mappers_users_3') as 'mappers_users_3', (t) => ({
				id: t.bigint('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
				isBanned: t.boolean('is_banned'),
			}));

			const db = jit ? createDB({ jit: true }) : defaultDb;
			await push({ users });

			const insertedIds = await db.insert(users).values([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
			}]).$returningId();

			expect(insertedIds).toStrictEqual([]);

			const selected = await db.select({ isBanned: users.isBanned }).from(users);

			expect(selected).toStrictEqual([{ isBanned: null }]);
		});

		test.concurrent(`Mappers: insert $returningId + select${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = mysqlTable((jit ? 'jit_mappers_users_4' : 'mappers_users_4') as 'mappers_users_4', (t) => ({
				id: t.bigint('id', { mode: 'number' }).autoincrement().primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
				isBanned: t.boolean('is_banned'),
			}));

			const db = jit ? createDB({ jit: true }) : defaultDb;
			await push({ users });

			const insertedIds = await db.insert(users).values([{
				name: 'First',
				createdAt: mappersDate,
			}, {
				name: 'Second',
				createdAt: mappersDate,
				isBanned: true,
			}, {
				name: 'Third',
				createdAt: mappersDate,
			}]).$returningId();

			expect(insertedIds).toStrictEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);

			const selected = await db.select().from(users);

			await db.update(users).set({
				isBanned: false,
			}).where(eq(users.id, 2));

			expect(selected).toStrictEqual([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
				isBanned: null,
			}, {
				id: 2,
				name: 'Second',
				createdAt: mappersDate,
				isBanned: true,
			}, {
				id: 3,
				name: 'Third',
				createdAt: mappersDate,
				isBanned: null,
			}]);
		});

		test.concurrent(`Mappers: select complex selections${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = mysqlTable((jit ? 'jit_mappers_users_5' : 'mappers_users_5') as 'mappers_users_5', (t) => ({
				id: t.bigint('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
				isBanned: t.boolean('is_banned'),
			}));

			const posts = mysqlTable((jit ? 'jit_mappers_posts_1' : 'mappers_posts_1') as 'mappers_posts_1', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
				content: t.text('content'),
			}));

			const db = jit ? createDB({ jit: true }) : defaultDb;
			await push({ users, posts });

			const insertedIds = await db.insert(users).values([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
			}, {
				id: 2,
				name: 'Second',
				createdAt: mappersDate,
				isBanned: true,
			}, {
				id: 3,
				name: 'Third',
				createdAt: mappersDate,
			}]).$returningId();

			expect(insertedIds).toStrictEqual([]);

			await db.insert(posts).values({
				id: 1,
				authorId: 1,
				content: 'p1',
			});

			const selected1 = await db.select({ user: users, post: posts }).from(users).leftJoin(
				posts,
				eq(users.id, posts.authorId),
			);
			const selected2 = await db.select({ user: users, post: posts }).from(users).innerJoin(
				posts,
				eq(users.id, posts.authorId),
			);
			const selected3 = await db.select({
				userId: users.id,
				postId: posts.id,
				name: users.name,
				isBanned: users.isBanned,
				content: posts.content,
				createdAt: users.createdAt,
			}).from(users).leftJoin(
				posts,
				eq(users.id, posts.authorId),
			);
			const selected4 = await db.select({
				userId: users.id,
				postId: posts.id,
				name: users.name,
				isBanned: users.isBanned,
				content: posts.content,
				createdAt: users.createdAt,
			}).from(users).innerJoin(
				posts,
				eq(users.id, posts.authorId),
			);

			expect(selected1).toStrictEqual([{
				user: {
					id: 1,
					name: 'First',
					createdAt: mappersDate,
					isBanned: null,
				},
				post: {
					id: 1,
					authorId: 1,
					content: 'p1',
				},
			}, {
				user: {
					id: 2,
					name: 'Second',
					createdAt: mappersDate,
					isBanned: true,
				},
				post: null,
			}, {
				user: {
					id: 3,
					name: 'Third',
					createdAt: mappersDate,
					isBanned: null,
				},
				post: null,
			}]);
			expect(selected2).toStrictEqual([{
				user: {
					id: 1,
					name: 'First',
					createdAt: mappersDate,
					isBanned: null,
				},
				post: {
					id: 1,
					authorId: 1,
					content: 'p1',
				},
			}]);
			expect(selected3).toStrictEqual([
				{
					content: 'p1',
					createdAt: mappersDate,
					isBanned: null,
					name: 'First',
					postId: 1,
					userId: 1,
				},
				{
					content: null,
					createdAt: mappersDate,
					isBanned: true,
					name: 'Second',
					postId: null,
					userId: 2,
				},
				{
					content: null,
					createdAt: mappersDate,
					isBanned: null,
					name: 'Third',
					postId: null,
					userId: 3,
				},
			]);
			expect(selected4).toStrictEqual([
				{
					content: 'p1',
					createdAt: mappersDate,
					isBanned: null,
					name: 'First',
					postId: 1,
					userId: 1,
				},
			]);
		});

		test.concurrent(`Mappers: relational${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'jit_mappers_users_6' : 'mappers_users_6') as 'mappers_users_6', (t) => ({
				id: t.bigint('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
				isBanned: t.boolean('is_banned'),
			}));

			const posts = mysqlTable((jit ? 'jit_mappers_posts_2' : 'mappers_posts_2') as 'mappers_posts_2', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
				content: t.text('content'),
			}));

			const db = createDB({
				schema: { users, posts },
				cb: (r) => ({
					users: {
						post: r.one.posts({
							from: r.users.id,
							to: r.posts.authorId,
						}),
						posts: r.one.posts({
							from: r.users.id,
							to: r.posts.authorId,
						}),
					},
					posts: {
						author: r.one.users({
							from: r.posts.authorId,
							to: r.users.id,
						}),
						authors: r.many.users({
							from: r.posts.authorId,
							to: r.users.id,
						}),
					},
				}),
				jit: jit,
			});
			await push({ users, posts });

			const empty1 = await db.query.users.findFirst();
			const empty2 = await db.query.users.findMany();

			expect(empty1).toStrictEqual(undefined);
			expect(empty2).toStrictEqual([]);

			const insertedIds = await db.insert(users).values([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
			}, {
				id: 2,
				name: 'Second',
				createdAt: mappersDate,
				isBanned: true,
			}, {
				id: 3,
				name: 'Third',
				createdAt: mappersDate,
			}]).$returningId();

			expect(insertedIds).toStrictEqual([]);

			await db.insert(posts).values({
				id: 1,
				authorId: 1,
				content: 'p1',
			});

			const simple1 = await db.query.users.findFirst();
			const simple2 = await db.query.users.findMany();

			expect(simple1).toStrictEqual(
				{
					createdAt: mappersDate,
					id: 1,
					isBanned: null,
					name: 'First',
				},
			);
			expect(simple2).toStrictEqual([
				{
					createdAt: mappersDate,
					id: 1,
					isBanned: null,
					name: 'First',
				},
				{
					createdAt: mappersDate,
					id: 2,
					isBanned: true,
					name: 'Second',
				},
				{
					createdAt: mappersDate,
					id: 3,
					isBanned: null,
					name: 'Third',
				},
			]);

			const extra1 = await db.query.users.findFirst({
				extras: {
					sql: sql`SELECT 1`.mapWith(Number),
					sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
				},
			});
			const extra2 = await db.query.users.findMany({
				extras: {
					sql: sql`SELECT 1`.mapWith(Number),
					sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
				},
			});

			expect(extra1).toStrictEqual(
				{
					createdAt: mappersDate,
					id: 1,
					isBanned: null,
					name: 'First',
					sql: 1,
					sqlWrapper: 2,
				},
			);
			expect(extra2).toStrictEqual([
				{
					createdAt: mappersDate,
					id: 1,
					isBanned: null,
					name: 'First',
					sql: 1,
					sqlWrapper: 2,
				},
				{
					createdAt: mappersDate,
					id: 2,
					isBanned: true,
					name: 'Second',
					sql: 1,
					sqlWrapper: 2,
				},
				{
					createdAt: mappersDate,
					id: 3,
					isBanned: null,
					name: 'Third',
					sql: 1,
					sqlWrapper: 2,
				},
			]);

			const nested1 = await db.query.users.findFirst({
				with: {
					post: {
						with: {
							author: {
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
								where: {
									RAW: sql`false`,
								},
							},
							authors: {
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
								where: {
									RAW: sql`false`,
								},
							},
						},
						extras: {
							sql: sql`SELECT 1`.mapWith(Number),
							sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
						},
					},
					posts: {
						with: {
							author: {
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
							},
							authors: {
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
							},
						},
						extras: {
							sql: sql`SELECT 1`.mapWith(Number),
							sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
						},
					},
				},
				extras: {
					sql: sql`SELECT 1`.mapWith(Number),
					sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
				},
			});
			const nested2 = await db.query.users.findMany({
				with: {
					post: {
						with: {
							author: {
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
								where: {
									RAW: sql`false`,
								},
							},
							authors: {
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
								where: {
									RAW: sql`false`,
								},
							},
						},
						extras: {
							sql: sql`SELECT 1`.mapWith(Number),
							sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
						},
					},
					posts: {
						with: {
							author: {
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
							},
							authors: {
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
							},
						},
						extras: {
							sql: sql`SELECT 1`.mapWith(Number),
							sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
						},
					},
				},
				extras: {
					sql: sql`SELECT 1`.mapWith(Number),
					sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
				},
			});

			expect(nested1).toStrictEqual(
				{
					createdAt: mappersDate,
					id: 1,
					isBanned: null,
					name: 'First',
					post: {
						author: null,
						authorId: 1,
						authors: [],
						content: 'p1',
						id: 1,
						sql: 1,
						sqlWrapper: 2,
					},
					posts: {
						author: {
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
							sql: 1,
							sqlWrapper: 2,
						},
						authorId: 1,
						authors: [
							{
								createdAt: mappersDate,
								id: 1,
								isBanned: null,
								name: 'First',
								sql: 1,
								sqlWrapper: 2,
							},
						],
						content: 'p1',
						id: 1,
						sql: 1,
						sqlWrapper: 2,
					},
					sql: 1,
					sqlWrapper: 2,
				},
			);
			expect(nested2).toStrictEqual([
				{
					createdAt: mappersDate,
					id: 1,
					isBanned: null,
					name: 'First',
					post: {
						author: null,
						authorId: 1,
						authors: [],
						content: 'p1',
						id: 1,
						sql: 1,
						sqlWrapper: 2,
					},
					posts: {
						author: {
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
							sql: 1,
							sqlWrapper: 2,
						},
						authorId: 1,
						authors: [
							{
								createdAt: mappersDate,
								id: 1,
								isBanned: null,
								name: 'First',
								sql: 1,
								sqlWrapper: 2,
							},
						],
						content: 'p1',
						id: 1,
						sql: 1,
						sqlWrapper: 2,
					},
					sql: 1,
					sqlWrapper: 2,
				},
				{
					createdAt: mappersDate,
					id: 2,
					isBanned: true,
					name: 'Second',
					post: null,
					posts: null,
					sql: 1,
					sqlWrapper: 2,
				},
				{
					createdAt: mappersDate,
					id: 3,
					isBanned: null,
					name: 'Third',
					post: null,
					posts: null,
					sql: 1,
					sqlWrapper: 2,
				},
			]);
		});

		test.concurrent(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'jo_kinds_users_jit' : 'jo_kinds_users') as 'jo_kinds_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'jo_kinds_posts_jit' : 'jo_kinds_posts') as 'jo_kinds_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));

			await push({ users, posts });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const res = await db.select({
				id: users.id,
				object: sql.jsonObject({
					id: users.id,
					name: users.name,
					bio: users.bio,
					createdAt: users.createdAt,
					meta: users.meta,
					upperName: sql<string>`upper(${users.name})`.as('upper_name'),
					doubleId: sql`${users.id} * 2`.mapWith(Number),
					mappedCreatedAt: sql`${users.createdAt}`.mapWith(users.createdAt),
					postCount: db.select({ count: count().as('count') }).from(posts).where(eq(posts.authorId, users.id)).as(
						'post_count',
					),
					nested: sql.jsonObject({
						createdAt: users.createdAt,
						deeper: sql.jsonObject({ name: users.name, meta: users.meta }),
					}),
				}),
				aliased: sql.jsonObject({ name: users.name, createdAt: users.createdAt }).as('aliased'),
				table: sql.jsonObject(users),
			}).from(users).orderBy(users.id);

			expectTypeOf(res).toEqualTypeOf<{
				id: number;
				object: {
					id: number;
					name: string;
					bio: string | null;
					createdAt: Date;
					meta: { tags: string[] } | null;
					upperName: string;
					doubleId: number;
					mappedCreatedAt: Date;
					postCount: number | null;
					nested: {
						createdAt: Date;
						deeper: { name: string; meta: { tags: string[] } | null };
					};
				};
				aliased: { name: string; createdAt: Date };
				table: {
					id: number;
					name: string;
					bio: string | null;
					createdAt: Date;
					meta: { tags: string[] } | null;
				};
			}[]>();

			expect(res).toStrictEqual([{
				id: 1,
				object: {
					id: 1,
					name: 'First',
					bio: null,
					createdAt: mappersDate,
					meta: { tags: ['a', 'b'] },
					upperName: 'FIRST',
					doubleId: 2,
					mappedCreatedAt: mappersDate,
					postCount: 2,
					nested: {
						createdAt: mappersDate,
						deeper: { name: 'First', meta: { tags: ['a', 'b'] } },
					},
				},
				aliased: { name: 'First', createdAt: mappersDate },
				table: jsonObjectUsers[0]!,
			}, {
				id: 2,
				object: {
					id: 2,
					name: 'Second',
					bio: 'About',
					createdAt: mappersDate,
					meta: null,
					upperName: 'SECOND',
					doubleId: 4,
					mappedCreatedAt: mappersDate,
					postCount: 0,
					nested: {
						createdAt: mappersDate,
						deeper: { name: 'Second', meta: null },
					},
				},
				aliased: { name: 'Second', createdAt: mappersDate },
				table: jsonObjectUsers[1]!,
			}]);

			const empty = await db.select({
				empty: sql.jsonObject({}),
				nested: sql.jsonObject({ empty: sql.jsonObject({}) }),
				inArray: sql.jsonArray(sql.jsonObject({})),
			}).from(users).where(eq(users.id, 1));

			expectTypeOf(empty).toEqualTypeOf<{ empty: {}; nested: { empty: {} }; inArray: {}[] }[]>();
			expect(empty).toStrictEqual([{ empty: {}, nested: { empty: {} }, inArray: [{}] }]);

			// Aggregates in objects are computed over the query's groups
			const aggregated = await db.select({
				id: users.id,
				stats: sql.jsonObject({ count: count(posts.id), titles: sql.jsonArray(posts.title) }),
			}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).orderBy(users.id);

			expectTypeOf(aggregated).toEqualTypeOf<{ id: number; stats: { count: number; titles: (string | null)[] } }[]>();
			// Order of aggregated elements is up to the database
			expect(aggregated.map((row) => ({ ...row, stats: { ...row.stats, titles: [...row.stats.titles].sort() } })))
				.toStrictEqual([
					{ id: 1, stats: { count: 2, titles: ['P1', 'P2'] } },
					{ id: 2, stats: { count: 0, titles: [null] } },
				]);

			// Legacy custom column JSON api, used both directly and as a decoder of an expression
			const customText = customType<{ data: string; driverData: string; jsonData: string }>({
				dataType: () => 'text',
				forJsonSelect: (identifier, sql) => sql`upper(${identifier})`,
				fromJson: (value) => `json:${value}`,
			});
			const customs = mysqlTable((jit ? 'jo_kinds_custom_jit' : 'jo_kinds_custom') as 'jo_kinds_custom', {
				value: customText('value').notNull(),
			});

			await push({ customs });
			await db.insert(customs).values({ value: 'nick' });

			const customRes = await db.select({
				plain: customs.value,
				object: sql.jsonObject({
					direct: customs.value,
					mapped: sql`${customs.value}`.mapWith(customs.value),
				}),
			}).from(customs);

			expectTypeOf(customRes).toEqualTypeOf<{ plain: string; object: { direct: string; mapped: string } }[]>();
			expect(customRes).toStrictEqual([{ plain: 'nick', object: { direct: 'json:NICK', mapped: 'json:NICK' } }]);
		});

		test.concurrent(`Mappers - JsonObject: join nullability${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'jo_joins_users_jit' : 'jo_joins_users') as 'jo_joins_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'jo_joins_posts_jit' : 'jo_joins_posts') as 'jo_joins_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));

			await push({ users, posts });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const left = await db.select({
				post: sql.jsonObject({ id: posts.id, title: posts.title }),
				author: sql.jsonObject({ id: users.id, name: users.name, bio: users.bio }),
				aliased: sql.jsonObject({ name: users.name, createdAt: users.createdAt }).as('aliased'),
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(left).toEqualTypeOf<{
				post: { id: number; title: string };
				author: { id: number | null; name: string | null; bio: string | null };
				aliased: { name: string | null; createdAt: Date | null };
			}[]>();

			expect(left).toStrictEqual([{
				post: { id: 1, title: 'P1' },
				author: { id: 1, name: 'First', bio: null },
				aliased: { name: 'First', createdAt: mappersDate },
			}, {
				post: { id: 2, title: 'P2' },
				author: { id: 1, name: 'First', bio: null },
				aliased: { name: 'First', createdAt: mappersDate },
			}, {
				post: { id: 3, title: 'Orphan' },
				author: { id: null, name: null, bio: null },
				aliased: { name: null, createdAt: null },
			}]);

			const right = await db.select({
				post: sql.jsonObject({ id: posts.id, title: posts.title }),
				author: sql.jsonObject({ id: users.id, name: users.name }),
			}).from(posts).rightJoin(users, eq(users.id, posts.authorId)).orderBy(users.id, posts.id);

			expectTypeOf(right).toEqualTypeOf<{
				post: { id: number | null; title: string | null };
				author: { id: number; name: string };
			}[]>();

			expect(right).toStrictEqual([{
				post: { id: 1, title: 'P1' },
				author: { id: 1, name: 'First' },
			}, {
				post: { id: 2, title: 'P2' },
				author: { id: 1, name: 'First' },
			}, {
				post: { id: null, title: null },
				author: { id: 2, name: 'Second' },
			}]);

			const inner = await db.select({
				post: sql.jsonObject({ title: posts.title }),
				author: sql.jsonObject({ name: users.name }),
			}).from(posts).innerJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(inner).toEqualTypeOf<{
				post: { title: string };
				author: { name: string };
			}[]>();

			expect(inner).toStrictEqual([
				{ post: { title: 'P1' }, author: { name: 'First' } },
				{ post: { title: 'P2' }, author: { name: 'First' } },
			]);
		});

		test.concurrent(`Mappers - JsonObject: automatic selection${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'jo_auto_users_jit' : 'jo_auto_users') as 'jo_auto_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'jo_auto_posts_jit' : 'jo_auto_posts') as 'jo_auto_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));

			await push({ users, posts });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const sq = db.select({
				id: users.id,
				profile: sql.jsonObject({ name: users.name, createdAt: users.createdAt, meta: users.meta }).as('profile'),
			}).from(users).as('sq');

			const fromSubquery = await db.select().from(sq).orderBy(sq.id);

			expectTypeOf(fromSubquery).toEqualTypeOf<{
				id: number;
				profile: { name: string; createdAt: Date; meta: { tags: string[] } | null };
			}[]>();

			expect(fromSubquery).toStrictEqual([
				{ id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
				{ id: 2, profile: { name: 'Second', createdAt: mappersDate, meta: null } },
			]);

			const joined = await db.select().from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(joined).toEqualTypeOf<{
				jo_auto_posts: { id: number; authorId: number | null; title: string };
				sq: {
					id: number;
					profile: { name: string; createdAt: Date; meta: { tags: string[] } | null };
				} | null;
			}[]>();

			expect(joined).toStrictEqual([{
				[getTableName(posts)]: jsonObjectPosts[0]!,
				sq: { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
			}, {
				[getTableName(posts)]: jsonObjectPosts[1]!,
				sq: { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
			}, {
				[getTableName(posts)]: jsonObjectPosts[2]!,
				sq: null,
			}]);
		});

		// https://github.com/drizzle-team/drizzle-orm/issues/1421
		test.concurrent(`Mappers: SQL fields of joined subquery are nullable with it${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'sql_null_users_jit' : 'sql_null_users') as 'sql_null_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'sql_null_posts_jit' : 'sql_null_posts') as 'sql_null_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));
			const view = mysqlView((jit ? 'sql_null_view_jit' : 'sql_null_view') as 'sql_null_view').as((qb) =>
				qb.select({
					id: users.id,
					upper: sql<string>`upper(${users.name})`.as('upper'),
					group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
					object: sql.jsonObject({ upper: sql<string>`upper(${users.name})`.as('upper') }).as('object'),
				}).from(users)
			);

			await push({ users, posts, view });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const sq = db.select({
				id: users.id,
				upper: sql<string>`upper(${users.name})`.as('upper'),
				mapped: sql`${users.id}`.mapWith(Number).as('mapped'),
				group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
			}).from(users).as('sq');

			const left = await db.select({
				title: posts.title,
				upper: sq.upper,
				mapped: sq.mapped,
				group: sq.group,
				object: sql.jsonObject({ upper: sq.upper }),
			}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(left).toEqualTypeOf<{
				title: string;
				upper: string | null;
				mapped: number | null;
				group: { upper: string } | null;
				object: { upper: string | null };
			}[]>();

			const first = { upper: 'FIRST', mapped: 1, group: { upper: 'FIRST' }, object: { upper: 'FIRST' } };
			expect(left).toStrictEqual([
				{ title: 'P1', ...first },
				{ title: 'P2', ...first },
				{ title: 'Orphan', upper: null, mapped: null, group: null, object: { upper: null } },
			]);

			// Fields reselected by another subquery keep their nullability
			const reselected = db.select({ id: posts.id, upper: sq.upper, group: sq.group }).from(posts).leftJoin(
				sq,
				eq(sq.id, posts.authorId),
			).as('reselected');

			const fromReselected = await db.select().from(reselected).orderBy(reselected.id);

			expectTypeOf(fromReselected).toEqualTypeOf<
				{ id: number; upper: string | null; group: { upper: string | null } }[]
			>();
			expect(fromReselected).toStrictEqual([
				{ id: 1, upper: 'FIRST', group: { upper: 'FIRST' } },
				{ id: 2, upper: 'FIRST', group: { upper: 'FIRST' } },
				{ id: 3, upper: null, group: { upper: null } },
			]);

			// https://github.com/drizzle-team/drizzle-orm/issues/6703
			// Fields of aliased views are referenced through the alias
			const aliasedView = alias(view, 'aliased_view');
			const fromAliasedView = await db.select({
				title: posts.title,
				upper: aliasedView.upper,
				group: aliasedView.group,
				object: aliasedView.object,
			}).from(posts).leftJoin(aliasedView, eq(aliasedView.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(fromAliasedView).toEqualTypeOf<{
				title: string;
				upper: string | null;
				group: { upper: string } | null;
				object: { upper: string } | null;
			}[]>();
			const viewFirst = { upper: 'FIRST', group: { upper: 'FIRST' }, object: { upper: 'FIRST' } };
			expect(fromAliasedView).toStrictEqual([
				{ title: 'P1', ...viewFirst },
				{ title: 'P2', ...viewFirst },
				{ title: 'Orphan', upper: null, group: null, object: null },
			]);
		});

		// Fields of a subquery, CTE or view are referenced by their names - tables are groups of their columns,
		// columns with clashing names are aliased with `.as()`, scalar subqueries are referenced by their alias
		test.concurrent(`Subqueries: tables, clashing columns and scalar subqueries are referenced through the source${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'sq_ref_users_jit' : 'sq_ref_users') as 'sq_ref_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
			}));
			const posts = mysqlTable((jit ? 'sq_ref_posts_jit' : 'sq_ref_posts') as 'sq_ref_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));
			// `user` repeats `id` & `createdAt` columns, aliased outside of it, `title` is a correlated scalar subquery
			const view = mysqlView((jit ? 'sq_ref_view_jit' : 'sq_ref_view') as 'sq_ref_view').as((qb) =>
				qb.select({
					id: users.id.as('user_id'),
					createdAt: users.createdAt.as('user_created_at'),
					user: users,
					title: qb.select({ title: posts.title }).from(posts).where(eq(posts.authorId, users.id)).as('title'),
				}).from(users)
			);

			await push({ users, posts, view });
			const db = createDB({ schema: { users, posts }, jit });
			const createdAt = new Date('2024-01-01T00:00:00.000Z');
			await db.insert(users).values([{ id: 1, name: 'First', createdAt }]);
			await db.insert(posts).values([{ id: 1, authorId: 1, title: 'P1' }, { id: 2, authorId: null, title: 'P2' }]);

			const source = () =>
				db.select({
					id: users.id.as('user_id'),
					createdAt: users.createdAt.as('user_created_at'),
					user: users,
					title: db.select({ title: posts.title }).from(posts).where(eq(posts.authorId, users.id)).as('title'),
				}).from(users);
			const sq = source().as('sq');
			const cte = db.$with('cte').as(source());

			type Row = {
				id: number;
				createdAt: Date;
				user: { id: number; name: string; createdAt: Date };
				title: string | null;
			};
			const row = { id: 1, createdAt, user: { id: 1, name: 'First', createdAt }, title: 'P1' };

			const fromSq = await db.select().from(sq);
			expectTypeOf(fromSq).toEqualTypeOf<Row[]>();
			expect(fromSq).toStrictEqual([row]);

			const fromCte = await db.with(cte).select().from(cte);
			expectTypeOf(fromCte).toEqualTypeOf<Row[]>();
			expect(fromCte).toStrictEqual([row]);

			const fromView = await db.select().from(view);
			expectTypeOf(fromView).toEqualTypeOf<Row[]>();
			expect(fromView).toStrictEqual([row]);

			const joinedSq = await db.select({ id: posts.id, user: sq.user, title: sq.title }).from(posts)
				.leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);
			expectTypeOf(joinedSq).toEqualTypeOf<{ id: number; user: Row['user'] | null; title: string | null }[]>();
			expect(joinedSq).toStrictEqual([{ id: 1, user: row.user, title: 'P1' }, { id: 2, user: null, title: null }]);

			const joinedView = await db.select({ id: posts.id, user: view.user, title: view.title }).from(posts)
				.leftJoin(view, eq(view.id, posts.authorId)).orderBy(posts.id);
			expectTypeOf(joinedView).toEqualTypeOf<typeof joinedSq>();
			expect(joinedView).toStrictEqual(joinedSq);
		});

		test.concurrent(`Mappers: nullability of nested selections${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'nest_users_jit' : 'nest_users') as 'nest_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'nest_posts_jit' : 'nest_posts') as 'nest_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));
			const view = mysqlView((jit ? 'nest_view_jit' : 'nest_view') as 'nest_view').as((qb) =>
				qb.select({
					id: posts.id,
					post: { title: posts.title },
					author: { name: users.name, bio: users.bio },
					computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
				}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
			);
			const jsonView = mysqlView((jit ? 'nest_json_view_jit' : 'nest_json_view') as 'nest_json_view').as((qb) =>
				qb.select({
					id: posts.id,
					post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
					author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
				}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
			);
			const deepView = mysqlView((jit ? 'nest_deep_view_jit' : 'nest_deep_view') as 'nest_deep_view').as((qb) => {
				const base = qb.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as(
					'base',
				);
				const sq = qb.select({
					id: posts.id,
					post: { title: posts.title },
					author: { name: users.name, bio: users.bio },
					computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
				}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

				return qb.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.baseId} + 1`));
			});

			await push({ users, posts, view, jsonView, deepView });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			// Groups of plain selects are nullable as a whole when their source-bound fields come from one outer-joined table
			const plain = await db.select({
				post: { id: posts.id, title: posts.title },
				author: { name: users.name, bio: users.bio },
				mixed: { title: posts.title, name: users.name },
				computed: { upper: sql<string>`upper(${posts.title})` },
				aliased: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
				// in-place `sql` is assumed to belong to group's source - with data on a join miss it's a mistake in the query,
				// such row is passed through as is
				authorComputed: { name: users.name, upper: sql<string>`upper(${posts.title})` },
				// in-place `sql` that is `null` together with joined columns nullifies the group
				authorNullable: { name: users.name, upper: sql<string | null>`upper(${users.name})` },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(plain).toEqualTypeOf<{
				post: { id: number; title: string };
				author: { name: string; bio: string | null } | null;
				mixed: { title: string; name: string | null };
				computed: { upper: string };
				aliased: { upper: string };
				authorComputed: { name: string; upper: string } | null;
				authorNullable: { name: string; upper: string | null } | null;
			}[]>();
			expect(plain).toStrictEqual([{
				post: { id: 1, title: 'P1' },
				author: { name: 'First', bio: null },
				mixed: { title: 'P1', name: 'First' },
				computed: { upper: 'P1' },
				aliased: { upper: 'P1' },
				authorComputed: { name: 'First', upper: 'P1' },
				authorNullable: { name: 'First', upper: 'FIRST' },
			}, {
				post: { id: 2, title: 'P2' },
				author: { name: 'First', bio: null },
				mixed: { title: 'P2', name: 'First' },
				computed: { upper: 'P2' },
				aliased: { upper: 'P2' },
				authorComputed: { name: 'First', upper: 'P2' },
				authorNullable: { name: 'First', upper: 'FIRST' },
			}, {
				post: { id: 3, title: 'Orphan' },
				author: null,
				mixed: { title: 'Orphan', name: null },
				computed: { upper: 'ORPHAN' },
				aliased: { upper: 'ORPHAN' },
				authorComputed: { name: null, upper: 'ORPHAN' },
				authorNullable: null,
			}]);

			const inner = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts)
				.innerJoin(
					users,
					eq(users.id, posts.authorId),
				).orderBy(posts.id);

			expectTypeOf(inner).toEqualTypeOf<{ post: { title: string }; author: { name: string } }[]>();
			expect(inner).toStrictEqual([
				{ post: { title: 'P1' }, author: { name: 'First' } },
				{ post: { title: 'P2' }, author: { name: 'First' } },
			]);

			const right = await db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts)
				.rightJoin(
					users,
					eq(users.id, posts.authorId),
				).orderBy(users.id, posts.id);

			expectTypeOf(right).toEqualTypeOf<{ post: { title: string } | null; author: { name: string } }[]>();
			expect(right).toStrictEqual([
				{ post: { title: 'P1' }, author: { name: 'First' } },
				{ post: { title: 'P2' }, author: { name: 'First' } },
				{ post: null, author: { name: 'Second' } },
			]);

			type NestedRow = {
				id: number;
				post: { title: string };
				author: { name: string | null; bio: string | null };
				computed: { upper: string };
			};
			const first: NestedRow = {
				id: 1,
				post: { title: 'P1' },
				author: { name: 'First', bio: null },
				computed: { upper: 'P1' },
			};
			const second: NestedRow = {
				id: 2,
				post: { title: 'P2' },
				author: { name: 'First', bio: null },
				computed: { upper: 'P2' },
			};
			const orphan: NestedRow = {
				id: 3,
				post: { title: 'Orphan' },
				author: { name: null, bio: null },
				computed: { upper: 'ORPHAN' },
			};
			const rows = [first, second, orphan];
			// Groups projected from a source outer-joined to `posts` by `id + 1`: matched with inner match, matched with inner miss, missed
			const matched = { author: { name: 'First', bio: null }, computed: { upper: 'P2' } };
			const innerMiss = { author: null, computed: { upper: 'ORPHAN' } };
			const missed = { author: null, computed: null };
			const projected = [matched, innerMiss, missed];
			const base = db.select({ id: posts.id }).from(posts).as('base');

			// Groups nested inside a subquery aren't nullable as a whole when it's selected
			const sq = db.select({
				id: posts.id,
				post: { title: posts.title },
				author: { name: users.name, bio: users.bio },
				computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

			const fromSq = await db.select().from(sq).orderBy(sq.id);

			expectTypeOf(fromSq).toEqualTypeOf<NestedRow[]>();
			expect(fromSq).toStrictEqual(rows);

			const joinedSq = await db.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.id} + 1`)).orderBy(base.id);

			expectTypeOf(joinedSq).toEqualTypeOf<{ base: { id: number }; sq: NestedRow | null }[]>();
			expect(joinedSq).toStrictEqual([
				{ base: { id: 1 }, sq: second },
				{ base: { id: 2 }, sq: orphan },
				{ base: { id: 3 }, sq: null },
			]);

			// Groups projected from an outer-joined subquery are nullable with it - in-place `sql` with data on a miss is passed through as is
			const sqGroups = await db.select({
				post: sq.post,
				author: sq.author,
				computed: sq.computed,
				mixed: { title: posts.title, name: sq.author.name },
				withSql: { title: sq.post.title, label: sql<string>`'label'` },
			}).from(posts).leftJoin(sq, eq(sq.id, sql`${posts.id} + 1`)).orderBy(posts.id);

			expectTypeOf(sqGroups).toEqualTypeOf<{
				post: { title: string } | null;
				author: { name: string | null; bio: string | null } | null;
				computed: { upper: string } | null;
				mixed: { title: string; name: string | null };
				withSql: { title: string; label: string } | null;
			}[]>();
			expect(sqGroups).toStrictEqual([
				{
					post: { title: 'P2' },
					...matched,
					mixed: { title: 'P1', name: 'First' },
					withSql: { title: 'P2', label: 'label' },
				},
				{
					post: { title: 'Orphan' },
					...innerMiss,
					mixed: { title: 'P2', name: null },
					withSql: { title: 'Orphan', label: 'label' },
				},
				{ post: null, ...missed, mixed: { title: 'Orphan', name: null }, withSql: { title: null, label: 'label' } },
			]);

			const innerSqGroups = await db.select({ author: sq.author, computed: sq.computed }).from(posts).innerJoin(
				sq,
				eq(sq.id, sql`${posts.id} + 1`),
			).orderBy(posts.id);

			expectTypeOf(innerSqGroups).toEqualTypeOf<
				{ author: { name: string | null; bio: string | null }; computed: { upper: string } }[]
			>();
			expect(innerSqGroups).toStrictEqual([
				{ author: { name: 'First', bio: null }, computed: { upper: 'P2' } },
				{ author: { name: null, bio: null }, computed: { upper: 'ORPHAN' } },
			]);

			// Groups reselected by another subquery keep nullability per field
			const reselected = db.select({ id: posts.id, author: sq.author, computed: sq.computed }).from(posts).leftJoin(
				sq,
				eq(sq.id, sql`${posts.id} + 1`),
			).as('reselected');

			const fromReselected = await db.select().from(reselected).orderBy(reselected.id);

			expectTypeOf(fromReselected).toEqualTypeOf<
				{ id: number; author: { name: string | null; bio: string | null }; computed: { upper: string | null } }[]
			>();
			expect(fromReselected).toStrictEqual([
				{ id: 1, author: { name: 'First', bio: null }, computed: { upper: 'P2' } },
				{ id: 2, author: { name: null, bio: null }, computed: { upper: 'ORPHAN' } },
				{ id: 3, author: { name: null, bio: null }, computed: { upper: null } },
			]);

			// CTEs
			const cte = db.$with('cte').as(
				db.select({
					id: posts.id,
					post: { title: posts.title },
					author: { name: users.name, bio: users.bio },
					computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
				}).from(posts).leftJoin(users, eq(users.id, posts.authorId)),
			);

			const fromCte = await db.with(cte).select().from(cte).orderBy(cte.id);

			expectTypeOf(fromCte).toEqualTypeOf<NestedRow[]>();
			expect(fromCte).toStrictEqual(rows);

			const cteGroups = await db.with(cte).select({ author: cte.author, computed: cte.computed }).from(posts).leftJoin(
				cte,
				eq(cte.id, sql`${posts.id} + 1`),
			).orderBy(posts.id);

			expectTypeOf(cteGroups).toEqualTypeOf<
				{ author: { name: string | null; bio: string | null } | null; computed: { upper: string } | null }[]
			>();
			expect(cteGroups).toStrictEqual(projected);

			// Views
			const fromView = await db.select().from(view).orderBy(view.id);

			expectTypeOf(fromView).toEqualTypeOf<NestedRow[]>();
			expect(fromView).toStrictEqual(rows);

			const aliasedView = alias(view, 'nested_view');
			const joinedView = await db.select().from(base).leftJoin(aliasedView, eq(aliasedView.id, sql`${base.id} + 1`))
				.orderBy(
					base.id,
				);

			expectTypeOf(joinedView).toEqualTypeOf<{ base: { id: number }; nested_view: NestedRow | null }[]>();
			expect(joinedView).toStrictEqual([
				{ base: { id: 1 }, nested_view: second },
				{ base: { id: 2 }, nested_view: orphan },
				{ base: { id: 3 }, nested_view: null },
			]);

			const viewGroups = await db.select({ author: view.author, computed: view.computed }).from(posts).leftJoin(
				view,
				eq(view.id, sql`${posts.id} + 1`),
			).orderBy(posts.id);
			const aliasedViewGroups = await db.select({ author: aliasedView.author, computed: aliasedView.computed }).from(
				posts,
			)
				.leftJoin(aliasedView, eq(aliasedView.id, sql`${posts.id} + 1`)).orderBy(posts.id);

			expectTypeOf(viewGroups).toEqualTypeOf<
				{ author: { name: string | null; bio: string | null } | null; computed: { upper: string } | null }[]
			>();
			expectTypeOf(aliasedViewGroups).toEqualTypeOf<typeof viewGroups>();
			expect(viewGroups).toStrictEqual(projected);
			expect(aliasedViewGroups).toStrictEqual(projected);

			// JSON fields in groups - in-place ones return objects of `null`s on a miss, so their groups are never `null` as a whole,
			// fields are nullable with their sources; ones from an outer-joined source are nullable with it
			const plainJson = await db.select({
				author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }) },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(plainJson).toEqualTypeOf<
				{ author: { name: string | null; profile: { name: string | null; bio: string | null } } }[]
			>();
			expect(plainJson).toStrictEqual([
				{ author: { name: 'First', profile: { name: 'First', bio: null } } },
				{ author: { name: 'First', profile: { name: 'First', bio: null } } },
				{ author: { name: null, profile: { name: null, bio: null } } },
			]);

			type JsonGroups = {
				post: { title: string; meta: { id: number; title: string } } | null;
				author: { name: string | null; profile: { name: string | null; bio: string | null } } | null;
				profile: { name: string | null; bio: string | null } | null;
				withJson: { title: string | null; extra: { id: number } };
			};
			// Same order as `projected`: matched with inner match, matched with inner miss, missed - `withJson` with in-place `extra` is never `null`
			const jsonProjected = [{
				post: { title: 'P2', meta: { id: 2, title: 'P2' } },
				author: { name: 'First', profile: { name: 'First', bio: null } },
				profile: { name: 'First', bio: null },
				withJson: { title: 'P2', extra: { id: 1 } },
			}, {
				post: { title: 'Orphan', meta: { id: 3, title: 'Orphan' } },
				author: { name: null, profile: { name: null, bio: null } },
				profile: { name: null, bio: null },
				withJson: { title: 'Orphan', extra: { id: 2 } },
			}, {
				post: null,
				author: null,
				profile: null,
				withJson: { title: null, extra: { id: 3 } },
			}];

			const jsonSq = db.select({
				id: posts.id,
				post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
				author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile') },
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('json_sq');
			const sqJsonGroups = await db.select({
				post: jsonSq.post,
				author: jsonSq.author,
				profile: jsonSq.author.profile,
				withJson: { title: jsonSq.post.title, extra: sql.jsonObject({ id: posts.id }) },
			}).from(posts).leftJoin(jsonSq, eq(jsonSq.id, sql`${posts.id} + 1`)).orderBy(posts.id);

			expectTypeOf(sqJsonGroups).toEqualTypeOf<JsonGroups[]>();
			expect(sqJsonGroups).toStrictEqual(jsonProjected);

			const viewJsonGroups = await db.select({
				post: jsonView.post,
				author: jsonView.author,
				profile: jsonView.author.profile,
				withJson: { title: jsonView.post.title, extra: sql.jsonObject({ id: posts.id }) },
			}).from(posts).leftJoin(jsonView, eq(jsonView.id, sql`${posts.id} + 1`)).orderBy(posts.id);
			const aliasedJsonView = alias(jsonView, 'nested_json_view');
			const aliasedViewJsonGroups = await db.select({
				post: aliasedJsonView.post,
				author: aliasedJsonView.author,
				profile: aliasedJsonView.author.profile,
				withJson: { title: aliasedJsonView.post.title, extra: sql.jsonObject({ id: posts.id }) },
			}).from(posts).leftJoin(aliasedJsonView, eq(aliasedJsonView.id, sql`${posts.id} + 1`)).orderBy(posts.id);

			expectTypeOf(viewJsonGroups).toEqualTypeOf<JsonGroups[]>();
			expectTypeOf(aliasedViewJsonGroups).toEqualTypeOf<JsonGroups[]>();
			expect(viewJsonGroups).toStrictEqual(jsonProjected);
			expect(aliasedViewJsonGroups).toStrictEqual(jsonProjected);

			// Deeply nested selections - selecting a joined subquery as a whole nests its groups in a group keyed by its alias,
			// inference and mapping support any depth, explicit selections are one level deep
			type DeepRow = {
				id: number | null;
				post: { title: string | null };
				author: { name: string | null; bio: string | null };
				computed: { upper: string | null };
			};
			type DeepOuterRow = { base: { baseId: number }; sq: DeepRow };
			type DeepGroups = {
				post: { title: string | null } | null;
				author: { name: string | null; bio: string | null } | null;
				title: string | null;
				mixed: { title: string; sqTitle: string | null };
			};
			const deepMissed: DeepRow = {
				id: null,
				post: { title: null },
				author: { name: null, bio: null },
				computed: { upper: null },
			};
			const deepRows: DeepOuterRow[] = [
				{ base: { baseId: 1 }, sq: second },
				{ base: { baseId: 2 }, sq: orphan },
				{ base: { baseId: 3 }, sq: deepMissed },
			];
			// Same order as `projected`: matched with inner match, matched with inner miss, missed
			const deepProjected: DeepGroups[] = [
				{ post: { title: 'Orphan' }, author: null, title: 'Orphan', mixed: { title: 'P1', sqTitle: 'Orphan' } },
				{ post: null, author: null, title: null, mixed: { title: 'P2', sqTitle: null } },
				{ post: null, author: null, title: null, mixed: { title: 'Orphan', sqTitle: null } },
			];
			// MySQL misorders rows when the outer query's table is also selected from in its derived tables - an alias avoids it
			const outerPosts = alias(posts, 'outer_posts');
			const deepBase = db.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as(
				'base',
			);

			const outer = db.select().from(deepBase).leftJoin(sq, eq(sq.id, sql`${deepBase.baseId} + 1`)).as('outer');
			const fromOuter = await db.select().from(outer).orderBy(outer.base.baseId);

			expectTypeOf(fromOuter).toEqualTypeOf<DeepOuterRow[]>();
			expect(fromOuter).toStrictEqual(deepRows);

			const joinedOuter = await db.select().from(outerPosts).leftJoin(
				outer,
				eq(outer.base.baseId, sql`${outerPosts.id} + 1`),
			)
				.orderBy(outerPosts.id);

			expectTypeOf(joinedOuter).toEqualTypeOf<
				{ outer_posts: typeof posts.$inferSelect; outer: DeepOuterRow | null }[]
			>();
			expect(joinedOuter).toStrictEqual([
				{ outer_posts: { id: 1, authorId: 1, title: 'P1' }, outer: { base: { baseId: 2 }, sq: orphan } },
				{ outer_posts: { id: 2, authorId: 1, title: 'P2' }, outer: { base: { baseId: 3 }, sq: deepMissed } },
				{ outer_posts: { id: 3, authorId: null, title: 'Orphan' }, outer: null },
			]);

			const outerGroups = await db.select({
				post: outer.sq.post,
				author: outer.sq.author,
				title: outer.sq.post.title,
				mixed: { title: outerPosts.title, sqTitle: outer.sq.post.title },
			}).from(outerPosts).leftJoin(outer, eq(outer.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(outerPosts.id);

			expectTypeOf(outerGroups).toEqualTypeOf<DeepGroups[]>();
			expect(outerGroups).toStrictEqual(deepProjected);

			// One more level
			const top = db.select({ topId: sql<number>`${posts.id}`.mapWith(Number).as('top_id') }).from(posts).as('top');
			const outer2 = db.select().from(top).leftJoin(outer, eq(outer.base.baseId, sql`${top.topId} + 1`)).as('outer2');
			const fromOuter2 = await db.select().from(outer2).orderBy(outer2.top.topId);

			expectTypeOf(fromOuter2).toEqualTypeOf<
				{ top: { topId: number }; outer: { base: { baseId: number | null }; sq: DeepRow } }[]
			>();
			expect(fromOuter2).toStrictEqual([
				{ top: { topId: 1 }, outer: { base: { baseId: 2 }, sq: orphan } },
				{ top: { topId: 2 }, outer: { base: { baseId: 3 }, sq: deepMissed } },
				{ top: { topId: 3 }, outer: { base: { baseId: null }, sq: deepMissed } },
			]);

			const outer2Groups = await db.select({
				post: outer2.outer.sq.post,
				author: outer2.outer.sq.author,
				title: outer2.outer.sq.post.title,
				mixed: { title: outerPosts.title, sqTitle: outer2.outer.sq.post.title },
			}).from(outerPosts).leftJoin(outer2, eq(outer2.top.topId, outerPosts.id)).orderBy(outerPosts.id);

			expectTypeOf(outer2Groups).toEqualTypeOf<DeepGroups[]>();
			expect(outer2Groups).toStrictEqual(deepProjected);

			const deepCte = db.$with('deep_cte').as(
				db.select().from(deepBase).leftJoin(sq, eq(sq.id, sql`${deepBase.baseId} + 1`)),
			);
			const fromDeepCte = await db.with(deepCte).select().from(deepCte).orderBy(deepCte.base.baseId);

			expectTypeOf(fromDeepCte).toEqualTypeOf<DeepOuterRow[]>();
			expect(fromDeepCte).toStrictEqual(deepRows);

			const cteDeepGroups = await db.with(deepCte).select({
				post: deepCte.sq.post,
				author: deepCte.sq.author,
				title: deepCte.sq.post.title,
				mixed: { title: outerPosts.title, sqTitle: deepCte.sq.post.title },
			}).from(outerPosts).leftJoin(deepCte, eq(deepCte.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(outerPosts.id);

			expectTypeOf(cteDeepGroups).toEqualTypeOf<DeepGroups[]>();
			expect(cteDeepGroups).toStrictEqual(deepProjected);

			// JSON objects of deeply nested sources keep their nesting at any depth
			const outerJson = await db.select({ object: sql.jsonObject(outer) }).from(outer).orderBy(outer.base.baseId);

			expectTypeOf(outerJson).toEqualTypeOf<{ object: DeepOuterRow }[]>();
			expect(outerJson).toStrictEqual(deepRows.map((object) => ({ object })));

			const outer2Json = await db.select({ object: sql.jsonObject(outer2) }).from(outerPosts).leftJoin(
				outer2,
				eq(outer2.top.topId, sql`${outerPosts.id} + 2`),
			).orderBy(outerPosts.id);

			expectTypeOf(outer2Json).toEqualTypeOf<
				{ object: { top: { topId: number | null }; outer: { base: { baseId: number | null }; sq: DeepRow } } }[]
			>();
			expect(outer2Json).toStrictEqual([
				{ object: { top: { topId: 3 }, outer: { base: { baseId: null }, sq: deepMissed } } },
				{ object: { top: { topId: null }, outer: { base: { baseId: null }, sq: deepMissed } } },
				{ object: { top: { topId: null }, outer: { base: { baseId: null }, sq: deepMissed } } },
			]);

			const fromDeepView = await db.select().from(deepView).orderBy(deepView.base.baseId);

			expectTypeOf(fromDeepView).toEqualTypeOf<DeepOuterRow[]>();
			expect(fromDeepView).toStrictEqual(deepRows);

			const aliasedDeepView = alias(deepView, 'nested_deep_view');
			const joinedDeepView = await db.select().from(outerPosts).leftJoin(
				aliasedDeepView,
				eq(aliasedDeepView.base.baseId, sql`${outerPosts.id} + 1`),
			).orderBy(outerPosts.id);

			expectTypeOf(joinedDeepView).toEqualTypeOf<
				{ outer_posts: typeof posts.$inferSelect; nested_deep_view: DeepOuterRow | null }[]
			>();
			expect(joinedDeepView).toStrictEqual([
				{ outer_posts: { id: 1, authorId: 1, title: 'P1' }, nested_deep_view: { base: { baseId: 2 }, sq: orphan } },
				{ outer_posts: { id: 2, authorId: 1, title: 'P2' }, nested_deep_view: { base: { baseId: 3 }, sq: deepMissed } },
				{ outer_posts: { id: 3, authorId: null, title: 'Orphan' }, nested_deep_view: null },
			]);

			const deepViewGroups = await db.select({
				post: deepView.sq.post,
				author: deepView.sq.author,
				title: deepView.sq.post.title,
				mixed: { title: outerPosts.title, sqTitle: deepView.sq.post.title },
			}).from(outerPosts).leftJoin(deepView, eq(deepView.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(
				outerPosts.id,
			);
			const aliasedDeepViewGroups = await db.select({
				post: aliasedDeepView.sq.post,
				author: aliasedDeepView.sq.author,
				title: aliasedDeepView.sq.post.title,
				mixed: { title: outerPosts.title, sqTitle: aliasedDeepView.sq.post.title },
			}).from(outerPosts).leftJoin(aliasedDeepView, eq(aliasedDeepView.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(
				outerPosts.id,
			);

			expectTypeOf(deepViewGroups).toEqualTypeOf<DeepGroups[]>();
			expectTypeOf(aliasedDeepViewGroups).toEqualTypeOf<DeepGroups[]>();
			expect(deepViewGroups).toStrictEqual(deepProjected);
			expect(aliasedDeepViewGroups).toStrictEqual(deepProjected);

			const viewJson = await db.select({ object: sql.jsonObject(aliasedDeepView) }).from(aliasedDeepView).orderBy(
				aliasedDeepView.base.baseId,
			);

			expectTypeOf(viewJson).toEqualTypeOf<{ object: DeepOuterRow }[]>();
			expect(viewJson).toStrictEqual(deepRows.map((object) => ({ object })));
		});

		test.concurrent(`Mappers - JsonObject: selection from subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'jo_sq_users_jit' : 'jo_sq_users') as 'jo_sq_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'jo_sq_posts_jit' : 'jo_sq_posts') as 'jo_sq_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));

			await push({ users, posts });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const sq = db.select({
				id: posts.id,
				title: posts.title,
				author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
			}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

			const res = await db.select({
				title: sq.title,
				author: sq.author,
				wrapped: sql.jsonObject({ title: sq.title, author: sq.author }),
			}).from(sq).orderBy(sq.id);

			expectTypeOf(res).toEqualTypeOf<{
				title: string;
				author: { id: number | null; name: string | null; createdAt: Date | null };
				wrapped: {
					title: string;
					author: { id: number | null; name: string | null; createdAt: Date | null };
				};
			}[]>();

			const first = { id: 1, name: 'First', createdAt: mappersDate };
			const none = { id: null, name: null, createdAt: null };
			expect(res).toStrictEqual([
				{ title: 'P1', author: first, wrapped: { title: 'P1', author: first } },
				{ title: 'P2', author: first, wrapped: { title: 'P2', author: first } },
				{ title: 'Orphan', author: none, wrapped: { title: 'Orphan', author: none } },
			]);

			// Nested selections of subqueries become nested objects
			const nestedSq = db.select({
				id: users.id,
				profile: { name: users.name, createdAt: users.createdAt, meta: users.meta },
			}).from(users).as('nested_sq');

			const nested = await db.select({
				title: posts.title,
				author: sql.jsonObject(nestedSq),
				wrapped: sql.jsonObject({ author: sql.jsonObject(nestedSq) }),
			}).from(posts).leftJoin(nestedSq, eq(nestedSq.id, posts.authorId)).orderBy(posts.id);

			type NestedAuthor = {
				id: number | null;
				profile: { name: string | null; createdAt: Date | null; meta: { tags: string[] } | null };
			};
			expectTypeOf(nested).toEqualTypeOf<
				{ title: string; author: NestedAuthor; wrapped: { author: NestedAuthor } }[]
			>();

			const nestedFirst = { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } };
			const nestedNone = { id: null, profile: { name: null, createdAt: null, meta: null } };
			expect(nested).toStrictEqual([
				{ title: 'P1', author: nestedFirst, wrapped: { author: nestedFirst } },
				{ title: 'P2', author: nestedFirst, wrapped: { author: nestedFirst } },
				{ title: 'Orphan', author: nestedNone, wrapped: { author: nestedNone } },
			]);

			const unaliased = db.select({ object: sql.jsonObject({ id: users.id }) }).from(users).as('unaliased');
			expect(() => unaliased.object).toThrowError(
				'You tried to reference "object" field from a subquery, which is an un-aliased JSON object field. Please add an alias to the field using ".as(\'alias\')" method.',
			);
		});

		test.concurrent(`Mappers - JsonObject: selection from $with subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'jo_with_users_jit' : 'jo_with_users') as 'jo_with_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'jo_with_posts_jit' : 'jo_with_posts') as 'jo_with_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));

			await push({ users, posts });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const w = db.$with('w').as(
				db.select({
					id: users.id,
					profile: sql.jsonObject({ name: users.name, meta: users.meta }).as('profile'),
				}).from(users),
			);

			const all = await db.with(w).select().from(w).orderBy(w.id);

			expectTypeOf(all).toEqualTypeOf<{
				id: number;
				profile: { name: string; meta: { tags: string[] } | null };
			}[]>();

			expect(all).toStrictEqual([
				{ id: 1, profile: { name: 'First', meta: { tags: ['a', 'b'] } } },
				{ id: 2, profile: { name: 'Second', meta: null } },
			]);

			const joined = await db.with(w).select({
				title: posts.title,
				profile: w.profile,
				wrapped: sql.jsonObject({ title: posts.title, profile: w.profile }),
			}).from(posts).leftJoin(w, eq(w.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(joined).toEqualTypeOf<{
				title: string;
				profile: { name: string; meta: { tags: string[] } | null } | null;
				wrapped: {
					title: string;
					profile: { name: string; meta: { tags: string[] } | null } | null;
				};
			}[]>();

			const first = { name: 'First', meta: { tags: ['a', 'b'] } };
			expect(joined).toStrictEqual([
				{ title: 'P1', profile: first, wrapped: { title: 'P1', profile: first } },
				{ title: 'P2', profile: first, wrapped: { title: 'P2', profile: first } },
				{ title: 'Orphan', profile: null, wrapped: { title: 'Orphan', profile: null } },
			]);
		});

		test.concurrent(`Mappers - JsonObject: joined subquery${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable(
				(jit ? 'jo_joined_sq_users_jit' : 'jo_joined_sq_users') as 'jo_joined_sq_users',
				(t) => ({
					id: t.int('id').primaryKey(),
					name: t.text('name').notNull(),
					bio: t.text('bio'),
					createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
					meta: t.json('meta').$type<{ tags: string[] }>(),
				}),
			);
			const posts = mysqlTable(
				(jit ? 'jo_joined_sq_posts_jit' : 'jo_joined_sq_posts') as 'jo_joined_sq_posts',
				(t) => ({
					id: t.int('id').primaryKey(),
					authorId: t.int('author_id'),
					title: t.text('title').notNull(),
				}),
			);

			await push({ users, posts });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const first = { id: 1, name: 'First', createdAt: mappersDate };

			const sq = db.select({
				id: users.id,
				author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
			}).from(users).as('sq');

			const left = await db.select({
				title: posts.title,
				author: sq.author,
				wrapped: sql.jsonObject({ title: posts.title, author: sq.author }),
			}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(left).toEqualTypeOf<{
				title: string;
				author: { id: number; name: string; createdAt: Date } | null;
				wrapped: { title: string; author: { id: number; name: string; createdAt: Date } | null };
			}[]>();

			expect(left).toStrictEqual([
				{ title: 'P1', author: first, wrapped: { title: 'P1', author: first } },
				{ title: 'P2', author: first, wrapped: { title: 'P2', author: first } },
				{ title: 'Orphan', author: null, wrapped: { title: 'Orphan', author: null } },
			]);

			const inner = await db.select({
				title: posts.title,
				author: sq.author,
			}).from(posts).innerJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

			expectTypeOf(inner).toEqualTypeOf<{
				title: string;
				author: { id: number; name: string; createdAt: Date };
			}[]>();

			expect(inner).toStrictEqual([
				{ title: 'P1', author: first },
				{ title: 'P2', author: first },
			]);

			const lateralSq = db.select({
				author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
			}).from(users).where(eq(users.id, posts.authorId)).as('lateral_sq');

			const lateral = await db.select().from(posts).leftJoinLateral(lateralSq, sql`true`).orderBy(posts.id);

			expectTypeOf(lateral).toEqualTypeOf<{
				jo_joined_sq_posts: { id: number; authorId: number | null; title: string };
				lateral_sq: { author: { id: number; name: string; createdAt: Date } } | null;
			}[]>();

			expect(lateral).toStrictEqual([
				{ [getTableName(posts)]: jsonObjectPosts[0]!, lateral_sq: { author: first } },
				{ [getTableName(posts)]: jsonObjectPosts[1]!, lateral_sq: { author: first } },
				{ [getTableName(posts)]: jsonObjectPosts[2]!, lateral_sq: null },
			]);

			const authorOf = db.select({
				author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
			}).from(users).where(eq(users.id, posts.authorId)).as('author');

			const scalar = await db.select({
				title: posts.title,
				author: authorOf,
				// JSON of correlated subquery embedded into JSON
				wrapped: sql.jsonObject({ author: authorOf }),
			}).from(posts).orderBy(posts.id);

			expectTypeOf(scalar).toEqualTypeOf<{
				title: string;
				author: { id: number; name: string; createdAt: Date } | null;
				wrapped: { author: { id: number; name: string; createdAt: Date } | null };
			}[]>();

			expect(scalar).toStrictEqual([
				{ title: 'P1', author: first, wrapped: { author: first } },
				{ title: 'P2', author: first, wrapped: { author: first } },
				{ title: 'Orphan', author: null, wrapped: { author: null } },
			]);

			// Objects of joined subqueries are `null` as a whole when the join has no match
			const nestedSq = db.select({
				id: posts.id,
				object: sql.jsonObject({ title: posts.title, author: sq.author }).as('object'),
			}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).as('nested_sq');

			const nested = await db.select({ post: nestedSq.object }).from(nestedSq).orderBy(nestedSq.id);

			expectTypeOf(nested).toEqualTypeOf<{
				post: { title: string; author: { id: number; name: string; createdAt: Date } | null };
			}[]>();

			expect(nested).toStrictEqual([
				{ post: { title: 'P1', author: first } },
				{ post: { title: 'P2', author: first } },
				{ post: { title: 'Orphan', author: null } },
			]);

			const reselectedSq = db.select({
				id: posts.id,
				author: sq.author,
			}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).as('reselected_sq');

			const reselected = await db.select().from(reselectedSq).orderBy(reselectedSq.id);

			expectTypeOf(reselected).toEqualTypeOf<{
				id: number;
				author: { id: number; name: string; createdAt: Date } | null;
			}[]>();

			expect(reselected).toStrictEqual([
				{ id: 1, author: first },
				{ id: 2, author: first },
				{ id: 3, author: null },
			]);

			const stats = await db.select({
				id: users.id,
				wrapped: sql.jsonObject({
					stats: db.select({ stats: sql.jsonObject({ count: count() }).as('stats') }).from(posts).where(
						eq(posts.authorId, users.id),
					).as('stats'),
				}),
			}).from(users).orderBy(users.id);

			expectTypeOf(stats).toEqualTypeOf<{ id: number; wrapped: { stats: { count: number } | null } }[]>();

			expect(stats).toStrictEqual([
				{ id: 1, wrapped: { stats: { count: 2 } } },
				{ id: 2, wrapped: { stats: { count: 0 } } },
			]);

			// Arrays in objects: aggregated by correlated subqueries, selected from subqueries and from joined subqueries
			const correlatedArrays = await db.select({
				id: users.id,
				object: sql.jsonObject({
					titles: db.select({ titles: sql.jsonArray(posts.title).as('titles') }).from(posts).where(
						eq(posts.authorId, users.id),
					).as('titles'),
				}),
			}).from(users).orderBy(users.id);

			expectTypeOf(correlatedArrays).toEqualTypeOf<{ id: number; object: { titles: string[] | null } }[]>();
			// Order of aggregated elements is up to the database
			expect(
				correlatedArrays.map((row) => ({
					id: row.id,
					object: { titles: row.object.titles && [...row.object.titles].sort() },
				})),
			)
				.toStrictEqual([
					{ id: 1, object: { titles: ['P1', 'P2'] } },
					{ id: 2, object: { titles: [] } },
				]);

			const titlesSq = db.select({
				id: users.id,
				titles: sql.jsonArray(posts.title).as('titles'),
			}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).as('titles_sq');

			const storedArrays = await db.select({
				id: titlesSq.id,
				object: sql.jsonObject({ titles: titlesSq.titles }),
			}).from(titlesSq).orderBy(titlesSq.id);

			expectTypeOf(storedArrays).toEqualTypeOf<{ id: number; object: { titles: (string | null)[] } }[]>();
			// Order of aggregated elements is up to the database
			expect(storedArrays.map((row) => ({ id: row.id, object: { titles: [...row.object.titles].sort() } })))
				.toStrictEqual([
					{ id: 1, object: { titles: ['P1', 'P2'] } },
					{ id: 2, object: { titles: [null] } },
				]);

			// Arrays of joined subqueries are `null` as a whole when the join has no match
			const authorTitles = db.select({
				authorId: posts.authorId,
				array: sql.jsonArray(posts.title).as('array'),
			}).from(posts).groupBy(posts.authorId).as('author_titles');

			const joinedArrays = await db.select({
				id: users.id,
				object: sql.jsonObject({ titles: authorTitles.array }),
			}).from(users).leftJoin(authorTitles, eq(authorTitles.authorId, users.id)).orderBy(users.id);

			expectTypeOf(joinedArrays).toEqualTypeOf<{ id: number; object: { titles: string[] | null } }[]>();
			expect(
				joinedArrays.map((row) => ({
					id: row.id,
					object: { titles: row.object.titles && [...row.object.titles].sort() },
				})),
			)
				.toStrictEqual([
					{ id: 1, object: { titles: ['P1', 'P2'] } },
					{ id: 2, object: { titles: null } },
				]);
		});

		test.concurrent(`Mappers - JsonArray: field kinds${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'ja_kinds_users_jit' : 'ja_kinds_users') as 'ja_kinds_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'ja_kinds_posts_jit' : 'ja_kinds_posts') as 'ja_kinds_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));

			await push({ users, posts });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const res = await db.select({
				ids: sql.jsonArray(users.id),
				bios: sql.jsonArray(users.bio),
				createdAts: sql.jsonArray(users.createdAt),
				metas: sql.jsonArray(users.meta),
				doubled: sql.jsonArray(sql`${users.id} * 2`.mapWith(Number)),
				mapped: sql.jsonArray(sql`${users.createdAt}`.mapWith(users.createdAt)).as('mapped'),
				objects: sql.jsonArray(sql.jsonObject({
					id: users.id,
					createdAt: users.createdAt,
					nested: sql.jsonObject({ meta: users.meta }),
				})),
				aliased: sql.jsonArray(users.name).as('aliased'),
			}).from(users);

			expectTypeOf(res).toEqualTypeOf<{
				ids: number[];
				bios: (string | null)[];
				createdAts: Date[];
				metas: ({ tags: string[] } | null)[];
				doubled: number[];
				mapped: Date[];
				objects: { id: number; createdAt: Date; nested: { meta: { tags: string[] } | null } }[];
				aliased: string[];
			}[]>();

			expect(res).toStrictEqual([{
				ids: [1, 2],
				bios: [null, 'About'],
				createdAts: [mappersDate, mappersDate],
				metas: [{ tags: ['a', 'b'] }, null],
				doubled: [2, 4],
				mapped: [mappersDate, mappersDate],
				objects: [
					{ id: 1, createdAt: mappersDate, nested: { meta: { tags: ['a', 'b'] } } },
					{ id: 2, createdAt: mappersDate, nested: { meta: null } },
				],
				aliased: ['First', 'Second'],
			}]);

			// Rows of groups without joined matches aggregate to `null` elements
			const grouped = await db.select({
				id: users.id,
				titles: sql.jsonArray(posts.title),
			}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).orderBy(users.id);

			expectTypeOf(grouped).toEqualTypeOf<{ id: number; titles: (string | null)[] }[]>();
			// Order of aggregated elements is up to the database
			expect(grouped.map((row) => ({ ...row, titles: [...row.titles].sort() }))).toStrictEqual([
				{ id: 1, titles: ['P1', 'P2'] },
				{ id: 2, titles: [null] },
			]);

			const empty = await db.select({ ids: sql.jsonArray(users.id) }).from(users).where(eq(users.id, 0));

			expectTypeOf(empty).toEqualTypeOf<{ ids: number[] }[]>();
			expect(empty).toStrictEqual([{ ids: [] }]);

			// Legacy custom column JSON api, used both directly and as a decoder of an expression
			const customText = customType<{ data: string; driverData: string; jsonData: string }>({
				dataType: () => 'text',
				forJsonSelect: (identifier, sql) => sql`upper(${identifier})`,
				fromJson: (value) => `json:${value}`,
			});
			const customs = mysqlTable((jit ? 'ja_kinds_custom_jit' : 'ja_kinds_custom') as 'ja_kinds_custom', {
				value: customText('value').notNull(),
			});

			await push({ customs });
			await db.insert(customs).values({ value: 'nick' });

			const customRes = await db.select({
				direct: sql.jsonArray(customs.value),
				mapped: sql.jsonArray(sql`${customs.value}`.mapWith(customs.value)).as('mapped'),
			}).from(customs);

			expectTypeOf(customRes).toEqualTypeOf<{ direct: string[]; mapped: string[] }[]>();
			expect(customRes).toStrictEqual([{ direct: ['json:NICK'], mapped: ['json:NICK'] }]);
		});

		test.concurrent(`Mappers - JsonArray: subqueries${jit ? ' - Jit mappers' : ''}`, async ({ createDB, push }) => {
			const users = mysqlTable((jit ? 'ja_sq_users_jit' : 'ja_sq_users') as 'ja_sq_users', (t) => ({
				id: t.int('id').primaryKey(),
				name: t.text('name').notNull(),
				bio: t.text('bio'),
				createdAt: t.timestamp('created_at', { fsp: 3 }).notNull(),
				meta: t.json('meta').$type<{ tags: string[] }>(),
			}));
			const posts = mysqlTable((jit ? 'ja_sq_posts_jit' : 'ja_sq_posts') as 'ja_sq_posts', (t) => ({
				id: t.int('id').primaryKey(),
				authorId: t.int('author_id'),
				title: t.text('title').notNull(),
			}));

			await push({ users, posts });
			const db = createDB({ schema: { users, posts }, jit });
			await db.insert(users).values(jsonObjectUsers);
			await db.insert(posts).values(jsonObjectPosts);

			const scalar = await db.select({
				id: users.id,
				posts: db.select({
					posts: sql.jsonArray(sql.jsonObject({ id: posts.id, title: posts.title })).as('posts'),
				}).from(posts).where(eq(posts.authorId, users.id)).as('posts'),
			}).from(users).orderBy(users.id);

			expectTypeOf(scalar).toEqualTypeOf<{
				id: number;
				posts: { id: number; title: string }[] | null;
			}[]>();

			// Order of aggregated elements is up to the database
			expect(scalar.map((row) => ({ id: row.id, posts: row.posts && [...row.posts].sort((a, b) => a.id - b.id) })))
				.toStrictEqual([{
					id: 1,
					posts: [{ id: 1, title: 'P1' }, { id: 2, title: 'P2' }],
				}, {
					id: 2,
					posts: [],
				}]);

			const sq = db.select({
				id: users.id,
				titles: sql.jsonArray(posts.title).as('titles'),
			}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).as('sq');

			const fromSubquery = await db.select({
				id: sq.id,
				titles: sq.titles,
			}).from(sq).orderBy(sq.id);

			expectTypeOf(fromSubquery).toEqualTypeOf<{ id: number; titles: (string | null)[] }[]>();

			// Order of aggregated elements is up to the database
			expect(fromSubquery.map((row) => ({ id: row.id, titles: [...row.titles].sort() }))).toStrictEqual([
				{ id: 1, titles: ['P1', 'P2'] },
				{ id: 2, titles: [null] },
			]);

			const nested = await db.select({ all: sql.jsonArray(sq.titles) }).from(sq).where(eq(sq.id, 1));

			expectTypeOf(nested).toEqualTypeOf<{ all: (string | null)[][] }[]>();
			expect(nested.map((row) => ({ all: row.all.map((titles) => [...titles].sort()) }))).toStrictEqual([{
				all: [['P1', 'P2']],
			}]);

			// Arrays of joined subqueries are `null` as a whole when the join has no match
			const titles = db.select({
				authorId: posts.authorId,
				array: sql.jsonArray(posts.title).as('array'),
			}).from(posts).groupBy(posts.authorId).as('titles');

			const joinedTitles = await db.select({
				id: users.id,
				titles: titles.array,
			}).from(users).leftJoin(titles, eq(titles.authorId, users.id)).orderBy(users.id);

			expectTypeOf(joinedTitles).toEqualTypeOf<{ id: number; titles: string[] | null }[]>();

			// Order of aggregated elements is up to the database
			expect(joinedTitles.map((row) => ({ id: row.id, titles: row.titles && [...row.titles].sort() }))).toStrictEqual([
				{ id: 1, titles: ['P1', 'P2'] },
				{ id: 2, titles: null },
			]);

			const reselectedTitlesSq = db.select({
				id: users.id,
				titles: titles.array,
			}).from(users).leftJoin(titles, eq(titles.authorId, users.id)).as('reselected_titles');

			const reselectedTitles = await db.select().from(reselectedTitlesSq).orderBy(reselectedTitlesSq.id);

			expectTypeOf(reselectedTitles).toEqualTypeOf<{ id: number; titles: string[] | null }[]>();
			expect(reselectedTitles.map((row) => ({ id: row.id, titles: row.titles && [...row.titles].sort() })))
				.toStrictEqual([
					{ id: 1, titles: ['P1', 'P2'] },
					{ id: 2, titles: null },
				]);

			const unaliased = db.select({ titles: sql.jsonArray(users.name) }).from(users).as('unaliased');
			expect(() => unaliased.titles).toThrowError(
				'You tried to reference "titles" field from a subquery, which is an un-aliased JSON array field. Please add an alias to the field using ".as(\'alias\')" method.',
			);
		});

		test.concurrent(`Mappers: deep nullification of joined subquery${jit ? ' - Jit mappers' : ''}`, async ({ db: defaultDb, push, createDB }) => {
			const users = mysqlTable((jit ? 'mappers_users_jdn' : 'mappers_users_dn') as 'mappers_users_dn', (t) => ({
				id: t.bigint('id', { mode: 'number' }).primaryKey(),
				name: t.text('name').notNull(),
				createdAt: t.timestamp('created_at', { mode: 'date' }).notNull(),
				isBanned: t.boolean('is_banned'),
			}));

			const internalStaff = mysqlTable(
				(jit ? 'internal_staff_qm_jdn' : 'internal_staff_qm_dn') as 'internal_staff_qm_dn',
				(t) => ({
					userId: t.int('user_id').notNull().primaryKey(),
				}),
			);

			const ticket = mysqlTable((jit ? 'ticket_qm_jdn' : 'ticket_qm_dn') as 'ticket_qm_dn', (t) => ({
				staffId: t.int('staff_id').notNull(),
			}));

			await push({ users, internalStaff, ticket });
			const db = jit ? createDB({ schema: { users, internalStaff, ticket }, cb: () => ({}), jit: true }) : defaultDb;

			await db.insert(users).values([{
				id: 1,
				name: 'First',
				createdAt: mappersDate,
			}, {
				id: 2,
				name: 'Second',
				createdAt: mappersDate,
				isBanned: true,
			}, {
				id: 3,
				name: 'Third',
				createdAt: mappersDate,
			}]);
			await db.insert(internalStaff).values([{ userId: 1 }, { userId: 2 }]);
			await db.insert(ticket).values([{ staffId: 1 }, { staffId: 2 }, { staffId: 3 }]);

			const subq = db
				.select()
				.from(internalStaff)
				.leftJoin(users, eq(internalStaff.userId, users.id))
				.as('internal_staff');
			const selected = await db
				.select()
				.from(ticket)
				.leftJoin(subq, eq(subq[getTableName(internalStaff) as 'internal_staff_qm_dn'].userId, ticket.staffId))
				.orderBy(ticket.staffId);

			expect(selected).toStrictEqual([
				{
					internal_staff: {
						[getTableName(internalStaff)]: { userId: 1 },
						[getTableName(users)]: {
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
						},
					},
					[getTableName(ticket)]: { staffId: 1 },
				},
				{
					internal_staff: {
						[getTableName(internalStaff)]: { userId: 2 },
						[getTableName(users)]: {
							createdAt: mappersDate,
							id: 2,
							isBanned: true,
							name: 'Second',
						},
					},
					[getTableName(ticket)]: { staffId: 2 },
				},
				{
					internal_staff: null,
					[getTableName(ticket)]: { staffId: 3 },
				},
			]);
		});
	}
}
