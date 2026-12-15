// Checks the cockroach footprints that real diffs produce. The cases cover renames against new indexes and views,
// index drops on two tables, and equal or different defaults on two branches.

import { sql } from 'drizzle-orm';
import {
	cockroachTable,
	cockroachView,
	default as cockroachDefault,
	index,
	int4,
	text,
} from 'drizzle-orm/cockroach-core';
import { findConflict } from 'src/commutativity/engine';
import { footprintsOf } from 'src/dialects/cockroach/commutativity';
import { expect, test } from 'vitest';
import { diff } from './mocks';

const base = { users: cockroachTable('users', { id: int4('id'), name: text('name') }) };

const footprints = async (to: Parameters<typeof diff>[1], renames: string[] = []) => {
	const { groupedStatements } = await diff(base, to, renames);
	return footprintsOf(groupedStatements);
};

test('a column rename conflicts with a new index on the renamed column', async () => {
	const rename = await footprints({
		users: cockroachTable('users', { id: int4('id'), fullName: text('full_name') }),
	}, ['public.users.name->public.users.full_name']);
	const indexOnName = await footprints({
		users: cockroachTable('users', { id: int4('id'), name: text('name') }, (t) => [index('users_name').on(t.name)]),
	});

	expect(findConflict(rename, indexOnName)).toBeDefined();
});

test('two index drops on two tables do not conflict', async () => {
	const from = {
		users: cockroachTable('users', { id: int4('id') }, (t) => [index('users_id').on(t.id)]),
		posts: cockroachTable('posts', { id: int4('id') }, (t) => [index('posts_id').on(t.id)]),
	};
	const dropsOfUsers = await diff(from, {
		users: cockroachTable('users', { id: int4('id') }),
		posts: from.posts,
	}, []);
	const dropsOfPosts = await diff(from, {
		users: from.users,
		posts: cockroachTable('posts', { id: int4('id') }),
	}, []);

	const a = footprintsOf(dropsOfUsers.groupedStatements);
	const b = footprintsOf(dropsOfPosts.groupedStatements);

	expect(a.map((it) => it.statementType)).toStrictEqual(['drop_index']);
	expect(b.map((it) => it.statementType)).toStrictEqual(['drop_index']);
	expect(findConflict(a, b)).toBeUndefined();
});

test('the same default on two branches does not conflict', async () => {
	const defaulted = {
		users: cockroachTable('users', { id: int4('id'), name: text('name').default(sql`'unknown'`) }),
	};

	const a = await footprints(defaulted);
	const b = await footprints(defaulted);

	expect(a).not.toHaveLength(0);
	expect(findConflict(a, b)).toBeUndefined();
});

test('two different defaults on one column conflict', async () => {
	const a = await footprints({ users: cockroachTable('users', { id: int4('id'), name: text('name').default('a') }) });
	const b = await footprints({ users: cockroachTable('users', { id: int4('id'), name: text('name').default('b') }) });

	expect(findConflict(a, b)).toBeDefined();
});

test('a table rename conflicts with a new view that reads the table', async () => {
	const rename = await footprints({
		accounts: cockroachTable('accounts', { id: int4('id'), name: text('name') }),
	}, ['public.users->public.accounts']);
	const viewOfUsers = await footprints({
		...base,
		usersView: cockroachView('users_view').as((qb) => qb.select().from(base.users)),
	});

	expect(viewOfUsers.map((it) => it.statementType)).toStrictEqual(['create_view']);
	expect(findConflict(rename, viewOfUsers)).toBeDefined();
});

test('a column rename conflicts with a new index whose expression reads the column', async () => {
	const rename = await footprints({
		users: cockroachTable('users', { id: int4('id'), fullName: text('full_name') }),
	}, ['public.users.name->public.users.full_name']);
	const expressionIndex = await footprints({
		users: cockroachTable('users', { id: int4('id'), name: text('name') }, (t) => [
			index('users_lower_name').on(sql`lower(${t.name})`),
		]),
	});

	expect(expressionIndex.map((it) => it.statementType)).toStrictEqual(['create_index']);
	expect(findConflict(rename, expressionIndex)).toBeDefined();
});
