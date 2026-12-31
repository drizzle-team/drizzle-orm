// @drizzle-team/postgres/aurora: the shared driver tests over the RDS Data API, and the Data API's own: named binds,
// BatchExecuteStatement, its UTC temporal text, errors without a SQLSTATE. Runs against, by its env (or .env, which Bun
// auto-loads):
//   - a real Aurora Serverless v2 cluster (Data API enabled), OR
//   - koxudaxi/local-data-api (a Docker emulator over a local Postgres: compose/aws-data-api.yml), with
//     AURORA_RESOURCE_ARN, AURORA_SECRET_ARN, AURORA_DATABASE (from `sst deploy`, or the emulator's dummies),
//     AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (+ AWS_REGION) (real for AWS; any value works for the emulator) and
//     AURORA_DATA_API_ENDPOINT=http://localhost:8081 (ONLY when using local-data-api);
//   - else a fake of the Data API over the local cluster (test/helpers/fakes.ts).
// The shared tests write `$n` params: the driver hands them to the client as `:pn` (test/helpers/services.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type AuroraClient, bind, PgError } from '../../src/aurora.ts';
import { runCommonTests } from '../common/index.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
import { auroraDriver } from '../helpers/services.ts';
import { skipTests } from './skips/aurora.ts';

const driver = auroraDriver();
const TBL = `postgres_aurora_test_${Math.random().toString(36).slice(2, 8)}`;

runCommonTests(driver, {
	runner: bunRunner,
	skipTests,
	addTests: () => {
		describe('the Data API', () => {
			let db: AuroraClient;
			beforeAll(async () => {
				db = (await driver.connect()) as unknown as AuroraClient;
				await db.query(`drop table if exists ${TBL}`);
				await db.query(`create table ${TBL} (id bigint primary key, name text)`);
			}, 30000); // generous: a cold local-data-api JVM can be slow on the first calls
			afterAll(async () => {
				await db?.query(`drop table if exists ${TBL}`).catch(() => {});
				await db?.end();
			}, 30000);

			test('named bind params (:name)', async () => {
				const r = await db.query(
					'select :id::int as id, :label as label',
					[bind.int(7, 'id'), bind.text('x', 'label')],
					{
						mode: 'object',
					},
				);
				expect(r.rows[0]).toEqual({ id: 7, label: 'x' });
			});

			test('errors surface as PgError, without a SQLSTATE: the Data API carries none', async () => {
				let err: unknown;
				try {
					await db.query('select * from a_table_that_does_not_exist');
				} catch (e) {
					err = e;
				}
				expect(err).toBeInstanceOf(PgError);
			});

			test("temporal:'string' timestamptz/timetz carry the UTC offset: the Data API sends both in UTC", async () => {
				const s = (await driver.connect({ temporal: 'string' })) as unknown as AuroraClient;
				const r = await s.query(
					`select '2022-01-01 00:00:00.123456-02'::timestamptz as tstz, array['2022-01-01 00:00:00-02']::timestamptz[] as arr, '10:00:00+02'::timetz as ttz`,
					[],
					{ mode: 'object' },
				);
				expect(r.rows[0]).toEqual({
					tstz: '2022-01-01 02:00:00.123456+00',
					arr: ['2022-01-01 02:00:00+00'],
					ttz: '08:00:00+00',
				});
			});

			test('every bind() type writes into a column of its type', async () => {
				const t = `${TBL}_bind`;
				await db.query(
					`create table ${t} (i int4, b int8, f float8, n numeric, t text, o bool, u uuid, j jsonb, d date, tm time, ts timestamp, y bytea)`,
				);
				try {
					await db.query(
						`insert into ${t} values (:i, :b, :f, :n, :t, :o, :u, :j, :d, :tm, :ts, :y)`,
						[
							bind.int(7, 'i'),
							bind.bigint(9007199254740993n, 'b'),
							bind.float(1.5, 'f'),
							bind.numeric('12345678901234567890.5', 'n'),
							bind.text('x', 't'),
							bind.bool(true, 'o'),
							bind.uuid('a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', 'u'),
							bind.json({ k: [1] }, 'j'),
							bind.date('2024-01-02', 'd'),
							bind.time('03:04:05', 'tm'),
							bind.timestamp(new Date('2024-01-02T03:04:05.678Z'), 'ts'),
							bind.bytea(Buffer.from([1, 2, 255]), 'y'),
						],
					);
					const r = await db.query(`select i, b, f, n, t, o, u, j, d::text, tm::text, ts::text, y from ${t}`, [], {
						mode: 'object',
						shape: {
							i: 'int4',
							b: 'int8',
							f: 'float8',
							n: 'numeric',
							t: 'text',
							o: 'bool',
							u: 'uuid',
							j: 'jsonb',
							d: 'text',
							tm: 'text',
							ts: 'text',
							y: 'bytea',
						},
					});
					expect(r.rows).toEqual([{
						i: 7,
						b: 9007199254740993n,
						f: 1.5,
						n: '12345678901234567890.5',
						t: 'x',
						o: true,
						u: 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11',
						j: { k: [1] },
						d: '2024-01-02',
						tm: '03:04:05',
						ts: '2024-01-02 03:04:05.678',
						y: Buffer.from([1, 2, 255]),
					}]);
				} finally {
					await db.query(`drop table if exists ${t}`);
				}
			});

			test('batch insert (BatchExecuteStatement)', async () => {
				await db.batch(`insert into ${TBL} (id, name) values (:id, :nm)`, [
					[bind.bigint(10n, 'id'), bind.text('x', 'nm')],
					[bind.bigint(11n, 'id'), bind.text('y', 'nm')],
				]);
				expect(
					((await db.query(`select count(*)::int as n from ${TBL} where id >= 10`, [], { mode: 'object' })).rows[0] as {
						n: number;
					}).n,
				).toBe(2);
			});
		});
	},
});
