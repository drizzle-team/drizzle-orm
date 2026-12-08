import { sql } from 'drizzle-orm';
import {
	check,
	foreignKey,
	index,
	integer,
	pgEnum,
	pgPolicy,
	pgRole,
	pgSchema,
	pgSequence,
	pgTable,
	pgView,
	primaryKey,
	unique,
	varchar,
} from 'drizzle-orm/pg-core';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { postgresCommutativity } from 'src/dialects/postgres/commutativity';
import type { JsonStatement } from 'src/dialects/postgres/statements';
import { expect, test } from 'vitest';
import { expectCommittedMatrix, generateMatrix } from '../other/commutativity-matrix';
import { build, footprintsOfStatements, rows } from './commutativity-statements';
import { diff } from './mocks';

// Verifies that the committed `commutativity-matrix.json` matches the verdicts of the footprint rules for every pair
// of statements in `commutativity-statements.ts`. It also verifies that each rename or move that the real diff
// writes has a matrix row whose footprint names the same kinds of nodes.

// The first test keeps `commutativity-matrix.json` equal to the verdicts of the rules, because the
// ground-truth test checks that file against postgres. Rewrite the file after a rule change:
//   UPDATE_MATRIX=1 pnpm vitest run tests/postgres/commutativity.matrix-gen.test.ts
// Write the matrix with `family` and `reasons` for the visualizer page:
//   GEN_MATRIX=<out.json> pnpm vitest run tests/postgres/commutativity.matrix-gen.test.ts
const matrixPath = join(import.meta.dirname, 'commutativity-matrix.json');

const catalog = rows();
const TYPES = Object.keys(catalog);

const generate = () => generateMatrix(catalog, footprintsOfStatements, postgresCommutativity);

test('committed matrix matches the rules', () => {
	expectCommittedMatrix(matrixPath, 'tests/postgres/commutativity.matrix-gen.test.ts', generate());
});

// The fixtures of the rename test below. `schemaWith` builds a schema with one entity of every kind that the
// diff can rename or move. In `RENAMES`, `renamed` gives the names after one rename, and `hint` is the rename
// decision for it.
type Names = Partial<{
	schema: string;
	table: string;
	postsSchema: string;
	column: string;
	index: string;
	pk: string;
	unique: string;
	fk: string;
	check: string;
	enum: string;
	enumSchema: string;
	sequence: string;
	sequenceSchema: string;
	view: string;
	viewSchema: string;
	policy: string;
	role: string;
}>;
const schemaWith = (n: Names = {}) => {
	const archive = pgSchema(n.schema ?? 'archive');
	const mood = n.enumSchema ? archive.enum(n.enum ?? 'mood', ['a', 'b']) : pgEnum(n.enum ?? 'mood', ['a', 'b']);
	const role = pgRole(n.role ?? 'r');
	const users = pgTable(n.table ?? 'users', {
		id: integer().notNull(),
		email: varchar(n.column ?? 'email'),
		n: integer(),
		m: mood(),
	}, (t) => [
		primaryKey({ name: n.pk ?? 'users_pk', columns: [t.id] }),
		unique(n.unique ?? 'users_email_uq').on(t.email),
		index(n.index ?? 'users_email_ix').on(t.email),
		check(n.check ?? 'users_n_ck', sql`${t.n} > 0`),
		pgPolicy(n.policy ?? 'users_pol', { for: 'select', to: role, using: sql`true` }),
	]);
	const postsColumns = { id: integer(), userId: integer('user_id') };
	const postsConstraints = (t: any) => [
		foreignKey({ name: n.fk ?? 'posts_user_fk', columns: [t.userId], foreignColumns: [users.id] }),
	];
	const posts = n.postsSchema
		? archive.table('posts', postsColumns, postsConstraints)
		: pgTable('posts', postsColumns, postsConstraints);
	const sequence = n.sequenceSchema ? archive.sequence(n.sequence ?? 'seq') : pgSequence(n.sequence ?? 'seq');
	const view =
		(n.viewSchema ? archive.view(n.view ?? 'v', { id: integer() }) : pgView(n.view ?? 'v', { id: integer() }))
			.as(sql`select 1 as id`);
	return { archive, mood, role, users, posts, sequence, view };
};
const RENAMES: Record<string, { renamed: Names; hint: string }> = {
	schema: { renamed: { schema: 'archive2' }, hint: 'archive->archive2' },
	table: { renamed: { table: 'people' }, hint: 'public.users->public.people' },
	'table to schema': { renamed: { postsSchema: 'archive' }, hint: 'public.posts->archive.posts' },
	column: { renamed: { column: 'mail' }, hint: 'public.users.email->public.users.mail' },
	index: { renamed: { index: 'users_email_ix2' }, hint: 'public.users.users_email_ix->public.users.users_email_ix2' },
	'primary key': { renamed: { pk: 'users_pk2' }, hint: 'public.users.users_pk->public.users.users_pk2' },
	unique: { renamed: { unique: 'users_email_uq2' }, hint: 'public.users.users_email_uq->public.users.users_email_uq2' },
	'foreign key': { renamed: { fk: 'posts_user_fk2' }, hint: 'public.posts.posts_user_fk->public.posts.posts_user_fk2' },
	check: { renamed: { check: 'users_n_ck2' }, hint: 'public.users.users_n_ck->public.users.users_n_ck2' },
	enum: { renamed: { enum: 'mood2' }, hint: 'public.mood->public.mood2' },
	'enum to schema': { renamed: { enumSchema: 'archive' }, hint: 'public.mood->archive.mood' },
	sequence: { renamed: { sequence: 'seq2' }, hint: 'public.seq->public.seq2' },
	'sequence to schema': { renamed: { sequenceSchema: 'archive' }, hint: 'public.seq->archive.seq' },
	view: { renamed: { view: 'v2' }, hint: 'public.v->public.v2' },
	'view to schema': { renamed: { viewSchema: 'archive' }, hint: 'public.v->archive.v' },
	policy: { renamed: { policy: 'users_pol2' }, hint: 'public.users.users_pol->public.users.users_pol2' },
	role: { renamed: { role: 'r2' }, hint: 'r->r2' },
};

// Finds the matrix row of a statement that the diff writes. `rename_constraint` has one row for each
// constraint kind.
const rowOf = (statement: JsonStatement) =>
	statement.type === 'rename_constraint' ? `${statement.type}:${statement.entityType}` : statement.type;
const isRename = (statement: JsonStatement) =>
	statement.type.startsWith('rename_') || statement.type.startsWith('move_');
// The kinds of nodes (`pk`, `col`, etc.) that the footprint of a statement names, so that the rename test can
// compare a matrix row with a real rename.
const nodeKinds = (statement: JsonStatement) => {
	const [{ writes, reads = [] }] = footprintsOfStatements([statement]);
	const kinds = (keys: string[]) => [...new Set(keys.map((key) => key.split('|')[1]))].sort();
	return { writes: kinds(writes), reads: kinds(reads) };
};

test('every rename that the diff writes has a matrix row whose footprint names the same kinds of nodes', async () => {
	const seen = new Set<string>();
	for (const [name, { renamed, hint }] of Object.entries(RENAMES)) {
		const { statements } = await diff(schemaWith(), schemaWith(renamed), [hint]);
		const renames = statements.filter(isRename);
		expect(renames, `the ${name} rename writes no rename statement`).not.toEqual([]);
		for (const statement of renames) {
			const row = rowOf(statement);
			seen.add(row);
			expect(TYPES, `the ${name} rename writes ${row}, which has no matrix row`).toContain(row);
			expect(
				nodeKinds(build(row)),
				`the footprints of matrix row ${row} and of the ${name} rename name other kinds of nodes`,
			)
				.toEqual(nodeKinds(statement));
		}
	}
	const stale = TYPES.filter((row) => (row.startsWith('rename_') || row.startsWith('move_')) && !seen.has(row));
	expect(stale, 'matrix rows that no rename of the fixture schema writes').toEqual([]);
});

test.runIf(process.env.GEN_MATRIX)('generate conflict matrix json', async () => {
	writeFileSync(process.env.GEN_MATRIX!, JSON.stringify(generate()));
});
