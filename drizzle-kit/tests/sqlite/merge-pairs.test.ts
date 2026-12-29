import Database from 'better-sqlite3';
import { interimToDDL } from 'src/dialects/sqlite/ddl';
import { ddlDiffDry } from 'src/dialects/sqlite/diff';
import { fromDatabaseForDrizzle } from 'src/dialects/sqlite/introspect';
import { deltaFormats } from 'src/migrations/registry';
import { expect, onTestFinished, test } from 'vitest';
import { marker, markerSql, type Row, rows, runs } from './merge-pairs';
import { forkFlow, schemaFile } from './migration-flow';
import { dbFrom } from './mocks';

// Verifies `check` and `generate` on a sqlite migration folder that holds the merged migrations of two or more
// branches. For a row of `rows` with `merged`, `check` passes and `generate` writes a merge migration with one
// parent for each branch. That migration holds only the marker table, because the branches together already give
// `merged`. The migrations of the merged folder then run on an in-memory SQLite database, and the database matches
// `merged`. For a row without `merged`, `check` reports a conflict. Each row runs once with each branch as the first
// parent of the merge.

const expectMerge = async (row: Row) => {
	const { flow } = await forkFlow(row);
	const merged = `${row.merged}\n${marker}`;

	expect(await flow.check('main')).toStrictEqual({ status: 'passed' });
	const { status, folder } = await flow.generate('main', merged);
	expect(status).toBe('ok');
	expect(flow.sql('main', folder)).toBe(markerSql);
	expect(flow.snapshot('main', folder).prevIds).toHaveLength(row.branches.length);
	expect(flow.leaves('main')).toStrictEqual([folder]);
	expect(flow.state('main', folder)).toStrictEqual(await flow.schemaState(merged));
};

// Runs every migration of the folder in the order of the folder names, as migrate does, then compares the
// database with the schema the way push does. An empty list of statements means that they match.
const expectMergeAppliesToSqlite = async (row: Row) => {
	const { flow } = await forkFlow(row);
	const merged = `${row.merged}\n${marker}`;
	await flow.generate('main', merged);
	const client = new Database(':memory:');
	onTestFinished(() => {
		client.close();
	});

	for (const folder of flow.folders('main')) {
		for (const statement of flow.sql('main', folder).split('--> statement-breakpoint')) {
			if (statement.trim()) client.exec(statement);
		}
	}

	const migrations = { table: '__drizzle_migrations', schema: '' };
	const { ddl: database } = interimToDDL(
		await fromDatabaseForDrizzle(dbFrom(client), () => true, () => {}, migrations),
	);
	const { ddl: schema, metadata } = await deltaFormats.sqlite.loadSchema([schemaFile(merged)]);
	const { sqlStatements } = await ddlDiffDry(database, schema!, 'push', metadata);
	expect(sqlStatements).toStrictEqual([]);
};

test.each(runs(rows.filter((it) => it.merged)))(
	'$name: the branches merge, with branch $first as the first parent',
	expectMerge,
);

test.each(runs(rows.filter((it) => !it.merged)))(
	'$name: check reports a conflict, with branch $first as the first parent',
	async (row) => {
		const { flow } = await forkFlow(row);

		expect(await flow.check('main')).toMatchObject({ status: 'conflicts' });
	},
);

test.each(runs(rows.filter((it) => it.merged)))(
	'$name: the merge applies to SQLite, with branch $first as the first parent',
	expectMergeAppliesToSqlite,
);
