import { expect, test } from 'vitest';
import * as publicSurface from '../../src/index';

test("public surface exports exactly ['defineConfig']", () => {
	const keys = Object.keys(publicSurface).filter((k) => !k.startsWith('__') && k !== 'default').sort();
	expect(keys).toEqual(['defineConfig']);
});

test('the mysql and mssql programmatic APIs export the same names as the postgres one', async () => {
	const names = (module: object) => Object.keys(module).filter((k) => !k.startsWith('__') && k !== 'default').sort();
	const mysql = names(await import('../../src/payload/mysql'));

	expect(mysql).toEqual(names(await import('../../src/ext/api-postgres')));
	expect(names(await import('../../src/payload/mssql'))).toEqual(mysql);
	expect(mysql).toEqual([
		'generateDrizzleJson',
		'generateMigration',
		'pushSchema',
		'reconstruct',
		'startStudioServer',
		'up',
	]);
});
