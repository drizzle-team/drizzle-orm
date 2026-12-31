import { type ClickHouseClient, createClient } from '@clickhouse/client';
import { DB } from '../../src/utils';

export type TestDatabase = {
	db: DB;
	client: ClickHouseClient;
	close: () => Promise<void>;
	clear: () => Promise<void>;
};

export const prepareTestDatabase = async (): Promise<TestDatabase> => {
	const url = process.env['CLICKHOUSE_URL'];
	const password = process.env['CLICKHOUSE_PASSWORD'];
	if (!url || !password) {
		throw new Error(
			'CLICKHOUSE_URL or CLICKHOUSE_PASSWORD is not set. Bring DBs up with `bash compose/dockers.sh up clickhouse` and export the connection string before running tests.',
		);
	}

	const sleep = 1000;
	let timeLeft = 20000;
	do {
		try {
			const client: ClickHouseClient = createClient({ url, password });

			const db = {
				query: async (sql: string, params: any[]) => {
					const resultSet = await client.query({
						query: sql,
						format: 'JSONEachRow',
					}).catch((e: Error) => {
						const error = new Error(`query error: ${sql}\n\n${e.message}`);
						throw error;
					});
					const rows = await resultSet.json();
					return rows as any[];
				},
			};
			const close = async () => {
				await client?.close().catch(console.error);
			};
			const clear = async () => {
				// `command` reads its response: a `query` left unread keeps its socket, and the pool runs out
				await client.command({ query: `DROP DATABASE IF EXISTS default` });
				await client.command({ query: `CREATE DATABASE default` });
				// await client.query({
				// 	query: `USE DATABASE drizzle;`,
				// });
			};
			return { db, close, clear, client };
		} catch (e) {
			console.error(e);
			await new Promise((resolve) => setTimeout(resolve, sleep));
			timeLeft -= sleep;
		}
	} while (timeLeft > 0);

	throw new Error();
};
