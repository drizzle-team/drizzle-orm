import { NO_TRANSACTION_DIRECTIVE } from 'drizzle-orm/migrator.utils';
import { index, integer, pgTable, uniqueIndex, varchar } from 'drizzle-orm/pg-core';
import { BREAKPOINT } from 'src/utils';
import { expect, test } from 'vitest';
import { createFolderFlow } from './folder-flow';

const v1 = { users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }) };
const v2 = {
	users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
		index('users_email_idx').on(t.email),
		index('users_name_idx').on(t.name),
	]),
};

test('without a terminal, generate stops with a concurrently missing hint for each new index and writes nothing', async () => {
	const flow = createFolderFlow();
	await flow.generate('main', v1);

	const result = await flow.tryGenerate('main', v2);

	expect(result).toStrictEqual({
		status: 'missing_hints',
		unresolved: expect.arrayContaining([
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'] },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'] },
		]),
	});
	expect(flow.folders('main')).toHaveLength(1);
});

test('a true hint writes the statement with CONCURRENTLY, and the migration starts with the no-transaction line', async () => {
	const flow = createFolderFlow();
	await flow.generate('main', v1);

	const second = await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});

	const sql = flow.sql('main', second.folder);
	expect(sql.startsWith(`${NO_TRANSACTION_DIRECTIVE}\n`)).toBe(true);
	const statements = sql.slice(NO_TRANSACTION_DIRECTIVE.length + 1).split(BREAKPOINT).sort();
	expect(statements).toStrictEqual([
		'CREATE INDEX "users_name_idx" ON "users" ("name");',
		'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");',
	]);
});

test('only false hints write the migration without the no-transaction line', async () => {
	const flow = createFolderFlow();
	await flow.generate('main', v1);

	const second = await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: false },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});

	const sql = flow.sql('main', second.folder);
	expect(sql).not.toContain(NO_TRANSACTION_DIRECTIVE);
	expect(sql.split(BREAKPOINT).sort()).toStrictEqual([
		'CREATE INDEX "users_email_idx" ON "users" ("email");',
		'CREATE INDEX "users_name_idx" ON "users" ("name");',
	]);
});

test('a dropped index and a recreated index take one hint each, and a recreated index drops before it creates', async () => {
	const flow = createFolderFlow();
	await flow.generate('main', v1);
	await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: false },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});
	const v3 = {
		users: pgTable('users', { id: integer(), email: varchar(), name: varchar() }, (t) => [
			uniqueIndex('users_name_idx').on(t.name),
		]),
	};

	const missing = await flow.tryGenerate('main', v3);
	expect(missing).toStrictEqual({
		status: 'missing_hints',
		unresolved: expect.arrayContaining([
			{ type: 'concurrently', kind: 'drop_index', entity: ['public', 'users', 'users_email_idx'] },
			{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'] },
		]),
	});

	const third = await flow.generate('main', v3, {
		hints: [
			{ type: 'concurrently', kind: 'drop_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			{ type: 'concurrently', kind: 'recreate_index', entity: ['public', 'users', 'users_name_idx'], value: true },
		],
	});

	const sql = flow.sql('main', third.folder);
	expect(sql.startsWith(`${NO_TRANSACTION_DIRECTIVE}\n`)).toBe(true);
	const statements = sql.slice(NO_TRANSACTION_DIRECTIVE.length + 1).split(BREAKPOINT);
	expect(statements).toHaveLength(3);
	expect(statements).toContain('DROP INDEX CONCURRENTLY "users_email_idx";');
	const dropName = statements.indexOf('DROP INDEX CONCURRENTLY "users_name_idx";');
	const createName = statements.indexOf('CREATE UNIQUE INDEX CONCURRENTLY "users_name_idx" ON "users" ("name");');
	expect(dropName).toBeGreaterThan(-1);
	expect(createName).toBeGreaterThan(dropName);
});
