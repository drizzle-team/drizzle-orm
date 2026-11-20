import { index, integer, pgTable, uniqueIndex, varchar } from 'drizzle-orm/pg-core';
import { readFileSync } from 'fs';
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

test('a true hint moves the index statement to advance.sql with CONCURRENTLY, and a false hint keeps it in migration.sql', async () => {
	const flow = createFolderFlow();
	await flow.generate('main', v1);

	const second = await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: true },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});

	expect(flow.sql('main', second.folder)).toBe('CREATE INDEX "users_name_idx" ON "users" ("name");');
	expect(readFileSync(second.advance_path!, 'utf8')).toBe(
		'CREATE INDEX CONCURRENTLY "users_email_idx" ON "users" ("email");',
	);
});

test('only false hints write no advance.sql', async () => {
	const flow = createFolderFlow();
	await flow.generate('main', v1);

	const second = await flow.generate('main', v2, {
		hints: [
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_email_idx'], value: false },
			{ type: 'concurrently', kind: 'create_index', entity: ['public', 'users', 'users_name_idx'], value: false },
		],
	});

	expect(second.advance_path).toBeUndefined();
	expect(flow.files('main').map(([path]) => path)).not.toContain(`${second.folder}/advance.sql`);
});

test('a dropped index and a recreated index take one hint each, and a recreated index moves its drop and create together', async () => {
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

	expect(flow.sql('main', third.folder)).toBe('');
	const advance = readFileSync(third.advance_path!, 'utf8').split(BREAKPOINT);
	expect(advance).toHaveLength(3);
	expect(advance).toContain('DROP INDEX CONCURRENTLY "users_email_idx";');
	const dropName = advance.indexOf('DROP INDEX CONCURRENTLY "users_name_idx";');
	const createName = advance.indexOf('CREATE UNIQUE INDEX CONCURRENTLY "users_name_idx" ON "users" ("name");');
	expect(dropName).toBeGreaterThan(-1);
	expect(createName).toBeGreaterThan(dropName);
});
