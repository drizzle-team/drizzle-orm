import { introspectCatalog, introspectDetails } from 'src/ext/studio-mysql';
import { expect, test } from 'vitest';
import { schema, studioOnDemandTests } from '../mysql/studio-on-demand';
import { prepareTestDatabase } from './mocks';

studioOnDemandTests(prepareTestDatabase);

// MariaDB names a check of a column after the column, and check names are unique per table only
test('checks with the same name in two tables keep their own expressions', async () => {
	const { db, close, clear } = await prepareTestDatabase();
	try {
		await clear();
		await db.query(`CREATE TABLE cheap (price int CHECK (price < 10));`);
		await db.query(`CREATE TABLE expensive (price int CHECK (price > 100));`);
		const catalog = await introspectCatalog(db, schema);
		const { checks } = await introspectDetails(db, catalog, catalog.relations);

		const byTable = (table: string) => checks.filter((it) => it.table === table).map((it) => it.value);
		expect(byTable('cheap')).toHaveLength(1);
		expect(byTable('cheap')[0]).toContain('< 10');
		expect(byTable('expensive')).toHaveLength(1);
		expect(byTable('expensive')[0]).toContain('> 100');
	} finally {
		await close();
	}
});
