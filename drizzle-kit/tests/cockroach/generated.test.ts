import { SQL, sql } from 'drizzle-orm';
import { cockroachTable, int4, text } from 'drizzle-orm/cockroach-core';
import { expect } from 'vitest';
import { diff, push, test } from './mocks';

test.concurrent('generated as callback: add column with generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				(): SQL => sql`${to.users.name} || 'hello'`,
			),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS (\"users\".\"name\" || 'hello') STORED;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as callback: add generated constraint to an exisiting column', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').notNull(),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name')
				.notNull()
				.generatedAlwaysAs((): SQL => sql`${from.users.name} || 'to add'`),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		'ALTER TABLE "users" DROP COLUMN "gen_name";',
		'ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS ("users"."name" || \'to add\') STORED NOT NULL;',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as callback: drop generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				(): SQL => sql`${from.users.name} || 'to delete'`,
			),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName1: text('gen_name'),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`ALTER TABLE \"users\" DROP COLUMN \"gen_name\";`,
		`ALTER TABLE \"users\" ADD COLUMN \"gen_name\" string;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as callback: change generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				(): SQL => sql`${from.users.name}`,
			),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				(): SQL => sql`${to.users.name} || 'hello'`,
			),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0 = [
		'ALTER TABLE "users" DROP COLUMN "gen_name";',
		'ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS ("users"."name" || \'hello\') STORED;',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual([]); // we don't trigger generated column recreate if definition change within push
});

test.concurrent('generated as sql: add column with generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				sql`\"users\".\"name\" || 'hello'`,
			),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS (\"users\".\"name\" || 'hello') STORED;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as sql: add generated constraint to an exisiting column', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').notNull(),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name')
				.notNull()
				.generatedAlwaysAs(sql`\"users\".\"name\" || 'to add'`),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		'ALTER TABLE "users" DROP COLUMN "gen_name";',
		'ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS ("users"."name" || \'to add\') STORED NOT NULL;',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as sql: drop generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				sql`\"users\".\"name\" || 'to delete'`,
			),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName1: text('gen_name'),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`ALTER TABLE \"users\" DROP COLUMN \"gen_name\";`,
		`ALTER TABLE \"users\" ADD COLUMN \"gen_name\" string;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as sql: change generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				sql`\"users\".\"name\"`,
			),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				sql`\"users\".\"name\" || 'hello'`,
			),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		'ALTER TABLE "users" DROP COLUMN "gen_name";',
		'ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS ("users"."name" || \'hello\') STORED;',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual([]); // we don't trigger generated column recreate if definition change within push
});

test.concurrent('generated as string: add column with generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				sql`\"users\".\"name\" || 'hello'`,
			),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS (\"users\".\"name\" || 'hello') STORED;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as string: add generated constraint to an exisiting column', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').notNull(),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name')
				.notNull()
				.generatedAlwaysAs(sql`\"users\".\"name\" || 'to add'`),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		'ALTER TABLE "users" DROP COLUMN "gen_name";',
		'ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS ("users"."name" || \'to add\') STORED NOT NULL;',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as string: drop generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				sql`\"users\".\"name\" || 'to delete'`,
			),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName1: text('gen_name'),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		`ALTER TABLE \"users\" DROP COLUMN \"gen_name\";`,
		`ALTER TABLE \"users\" ADD COLUMN \"gen_name\" string;`,
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
});

test.concurrent('generated as string: change generated constraint', async ({ db }) => {
	const from = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				(): SQL => sql`${from.users.name}`,
			),
		}),
	};
	const to = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs(
				sql`\"users\".\"name\" || 'hello'`,
			),
		}),
	};

	const { sqlStatements: st } = await diff(from, to, []);

	await push({ db, to: from });
	const { sqlStatements: pst } = await push({
		db,
		to,
	});

	const st0 = [
		'ALTER TABLE "users" DROP COLUMN "gen_name";',
		'ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS ("users"."name" || \'hello\') STORED;',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual([]); // we don't trigger generated column recreate if definition change within push
});

test.concurrent('alter generated constraint', async ({ db }) => {
	const schema1 = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs((): SQL => sql`${schema1.users.name}`),
		}),
	};
	const schema2 = {
		users: cockroachTable('users', {
			id: int4('id'),
			id2: int4('id2'),
			name: text('name'),
			generatedName: text('gen_name').generatedAlwaysAs((): SQL => sql`${schema2.users.name} || 'hello'`),
		}),
	};

	const { sqlStatements: st } = await diff(schema1, schema2, []);

	await push({ db, to: schema1 });
	const { sqlStatements: pst } = await push({ db, to: schema2 });

	const st0: string[] = [
		'ALTER TABLE "users" DROP COLUMN "gen_name";',
		'ALTER TABLE "users" ADD COLUMN "gen_name" string GENERATED ALWAYS AS ("users"."name" || \'hello\') STORED;',
	];

	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual([]); // push ignores definition changes
});

// The SQL creates the foreign key again in both cases, because cockroach drops the foreign keys of a column
// together with the column.
test.concurrent.for(
	[
		{ name: 'keeps the foreign key of the column', onDelete: 'no action', action: '' },
		{ name: 'creates a changed foreign key of the column', onDelete: 'restrict', action: ' ON DELETE RESTRICT' },
	] as const,
)('a new expression of a generated column $name', async ({ onDelete, action }, { db }) => {
	const owners = cockroachTable('owners', { id: int4().primaryKey() });
	const cats = (expression: SQL, onDelete: 'no action' | 'restrict') =>
		cockroachTable('cats', {
			id: int4(),
			ownerId: int4().generatedAlwaysAs(expression).references(() => owners.id, { onDelete }),
		});
	const from = { owners, cats: cats(sql`"id" + 1`, 'no action') };
	const to = { owners, cats: cats(sql`"id" + 2`, onDelete) };

	const { sqlStatements: st } = await diff(from, to, []);
	await push({ db, to: from });
	// The `st` statements run directly, because push does not compare the expression of a generated column.
	for (const statement of st) await db.query(statement);

	expect(st).toStrictEqual([
		'ALTER TABLE "cats" DROP COLUMN "ownerId";',
		'ALTER TABLE "cats" ADD COLUMN "ownerId" int4 GENERATED ALWAYS AS ("id" + 2) STORED;',
		`ALTER TABLE "cats" ADD CONSTRAINT "cats_ownerId_owners_id_fkey" FOREIGN KEY ("ownerId") REFERENCES "owners"("id")${action};`,
	]);
	expect((await push({ db, to })).sqlStatements).toStrictEqual([]);
});

// The expressions are written in the form that the database prints, because push skips a generated column
// whose expression is printed in another form.
// https://github.com/drizzle-team/drizzle-orm/issues/6750
test.concurrent('a not null generated column added to an existing table gets NOT NULL', async ({ db }) => {
	const from = { users: cockroachTable('users', { name: text() }) };
	const to = {
		users: cockroachTable('users', { name: text(), nameLower: text().notNull().generatedAlwaysAs(sql`lower(name)`) }),
	};

	const { sqlStatements: st } = await diff(from, to, []);
	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0 = ['ALTER TABLE "users" ADD COLUMN "nameLower" string GENERATED ALWAYS AS (lower(name)) STORED NOT NULL;'];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
	await expect(db.query(`INSERT INTO "users" ("name") VALUES (NULL);`)).rejects.toThrow();
});

// https://github.com/drizzle-team/drizzle-orm/issues/6750
test.concurrent('a generated column that becomes not null gets SET NOT NULL', async ({ db }) => {
	const from = {
		users: cockroachTable('users', { name: text(), nameLower: text().generatedAlwaysAs(sql`lower(name)`) }),
	};
	const to = {
		users: cockroachTable('users', { name: text(), nameLower: text().notNull().generatedAlwaysAs(sql`lower(name)`) }),
	};

	const { sqlStatements: st } = await diff(from, to, []);
	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0 = ['ALTER TABLE "users" ALTER COLUMN "nameLower" SET NOT NULL;'];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
	await expect(db.query(`INSERT INTO "users" ("name") VALUES (NULL);`)).rejects.toThrow();
});

// https://github.com/drizzle-team/drizzle-orm/issues/6750
test.concurrent('a nullable column that becomes a not null generated column gets NOT NULL one time', async ({ db }) => {
	const from = { users: cockroachTable('users', { name: text(), nameLower: text() }) };
	const to = {
		users: cockroachTable('users', { name: text(), nameLower: text().notNull().generatedAlwaysAs(sql`lower(name)`) }),
	};

	const { sqlStatements: st } = await diff(from, to, []);
	await push({ db, to: from });
	const { sqlStatements: pst } = await push({ db, to });

	const st0 = [
		'ALTER TABLE "users" DROP COLUMN "nameLower";',
		'ALTER TABLE "users" ADD COLUMN "nameLower" string GENERATED ALWAYS AS (lower(name)) STORED NOT NULL;',
	];
	expect(st).toStrictEqual(st0);
	expect(pst).toStrictEqual(st0);
	await expect(db.query(`INSERT INTO "users" ("name") VALUES (NULL);`)).rejects.toThrow();
});
