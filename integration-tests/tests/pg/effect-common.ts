import { assert, expect, expectTypeOf, it, Vitest } from '@effect/vitest';
import {
	and,
	asc,
	count,
	desc,
	eq,
	getColumns,
	gt,
	gte,
	inArray,
	lt,
	makeDefaultQueryMapper,
	makeDefaultRqbMapper,
	makeJitQueryMapper,
	makeJitRqbMapper,
	max,
	sql,
} from 'drizzle-orm';
import { EffectLogger, type EffectLoggerShape, QueryEffectHKTBase } from 'drizzle-orm/effect-core';
import {
	alias,
	bigint,
	boolean,
	customType,
	except,
	getMaterializedViewConfig,
	integer,
	json,
	jsonb,
	numeric,
	PgDialect,
	pgSchema,
	pgTable,
	pgView,
	primaryKey,
	serial,
	text,
	time,
	timestamp,
	union,
} from 'drizzle-orm/pg-core';
import type { PgEffectDatabase } from 'drizzle-orm/pg-core/effect/db';
import { PgEffectSession } from 'drizzle-orm/pg-core/effect/session';
import {
	AnyRelations,
	EmptyRelations,
	ExtractTablesFromSchema,
	ExtractTablesWithRelations,
	RelationsBuilder,
	RelationsBuilderConfig,
	Schema,
} from 'drizzle-orm/relations';
import * as Context from 'effect/Context';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as Fiber from 'effect/Fiber';
import * as Layer from 'effect/Layer';
import * as Predicate from 'effect/Predicate';
import * as Result from 'effect/Result';
import { SqlError } from 'effect/sql/SqlError';
import { describe } from 'vitest';
import { jsonRows, parseStoredJson } from '~/json-values';
import { expectRecentTime } from '~/recent-time';
import {
	type AllTypes,
	allTypesData,
	allTypesRelations,
	assertAllTypesBounds,
	assertAllTypesEmptyArrays,
	assertAllTypesNullArrayElements,
	assertAllTypesTemporalBounds,
	assertAllTypesUnions,
	boundsRelations,
	boundsSchema,
	makeAllTypes,
} from './all-types';
import { relations } from './relations';
import { rqbPost, rqbUser } from './schema';
import { normalizeDataWithDbCodecs } from './utils';

export class DB extends Context.Service<DB, PgEffectDatabase<any, any, typeof relations>>()('CommonEffectPgDB') {}

let _diff!: (_: {}, schema: Record<string, unknown>, renames: []) => Promise<{ sqlStatements: string[] }>;
const getDiff = async () => {
	return _diff ??= (await import('../../../drizzle-kit/tests/postgres/mocks' as string)).diff;
};

export const push = (db: PgEffectDatabase<any, any, any>, schema: Record<string, any>) =>
	Effect.gen(function*() {
		const diff = yield* Effect.promise(() => getDiff());

		const { sqlStatements } = yield* Effect.promise(() => diff({}, schema, []));

		yield* db.transaction((tx) =>
			Effect.gen(function*() {
				for (const s of sqlStatements) {
					yield* tx.execute(s);
				}
			})
		);
	});

/** The suite's default `push`, under a name the suite's own `push` option doesn't shadow */
const pushTransaction = push;

/** {@link push} for drivers with no interactive transactions (HTTP): creates the entities one statement at a time */
export const pushStatements = (db: PgEffectDatabase<any, any, any>, schema: Record<string, any>) =>
	Effect.gen(function*() {
		const diff = yield* Effect.promise(() => getDiff());

		const { sqlStatements } = yield* Effect.promise(() => diff({}, schema, []));

		for (const s of sqlStatements) {
			yield* db.execute(s);
		}
	});

const dnStaff = pgTable('dn_staff', (t) => ({ userId: t.integer('user_id').primaryKey() }));
const dnPeople = pgTable('dn_people', (t) => ({
	id: t.integer('id').primaryKey(),
	name: t.text('name').notNull(),
	nick: t.text('nick'),
}));
const dnTicket = pgTable('dn_ticket', (t) => ({
	id: t.serial('id').primaryKey(),
	staffId: t.integer('staff_id'),
}));
const dnVStaff = pgTable('dn_vstaff', (t) => ({
	id: t.integer('id').primaryKey(),
	deptId: t.integer('dept_id'),
}));
const dnDept = pgTable('dn_dept', (t) => ({
	id: t.integer('id').primaryKey(),
	name: t.text('name').notNull(),
}));
const dnEmp = pgTable('dn_emp', (t) => ({
	id: t.serial('id').primaryKey(),
	staffId: t.integer('staff_id'),
}));
const dnStaffView = pgView('dn_staff_view').as((qb) =>
	qb
		.select({
			staffId: dnVStaff.id.as('staff_id'),
			dept: { id: dnDept.id.as('dept_id'), name: dnDept.name.as('dept_name') },
		})
		.from(dnVStaff)
		.leftJoin(dnDept, eq(dnVStaff.deptId, dnDept.id))
);

const dnTables = { dnStaff, dnPeople, dnTicket, dnVStaff, dnDept, dnEmp };
const dnPushSchema = { ...dnTables, dnStaffView };

const resetDeepNullification = (db: PgEffectDatabase<any, any, any>) =>
	Effect.gen(function*() {
		yield* db.execute(sql`DROP VIEW IF EXISTS ${dnStaffView}`);
		for (const t of Object.values(dnTables)) yield* db.execute(sql`DROP TABLE IF EXISTS ${t} CASCADE`);
	});

const runDeepNullification = (db: PgEffectDatabase<any, any, any>) =>
	Effect.gen(function*() {
		yield* db.insert(dnStaff).values([{ userId: 1 }, { userId: 2 }]);
		yield* db.insert(dnPeople).values([{ id: 1, name: 'Ann', nick: null }, { id: 2, name: 'Bob', nick: 'b' }]);
		yield* db.insert(dnTicket).values([{ staffId: 1 }, { staffId: 2 }, { staffId: 3 }]); // #3 -> outer miss
		yield* db.insert(dnVStaff).values([{ id: 1, deptId: 1 }, { id: 2, deptId: 1 }]);
		yield* db.insert(dnDept).values([{ id: 1, name: 'Eng' }]);
		yield* db.insert(dnEmp).values([{ staffId: 1 }, { staffId: 2 }, { staffId: 3 }]); // #3 -> outer view miss

		const crew = db.select().from(dnStaff).leftJoin(dnPeople, eq(dnStaff.userId, dnPeople.id)).as('crew');

		const sqJoin = yield* db
			.select()
			.from(dnTicket)
			.leftJoin(crew, eq(crew.dn_staff.userId, dnTicket.staffId))
			.orderBy(dnTicket.id);
		expect(sqJoin).toStrictEqual([
			{
				dn_ticket: { id: 1, staffId: 1 },
				crew: { dn_staff: { userId: 1 }, dn_people: { id: 1, name: 'Ann', nick: null } },
			},
			{
				dn_ticket: { id: 2, staffId: 2 },
				crew: { dn_staff: { userId: 2 }, dn_people: { id: 2, name: 'Bob', nick: 'b' } },
			},
			{ dn_ticket: { id: 3, staffId: 3 }, crew: null },
		]);

		const viewJoin = yield* db
			.select()
			.from(dnEmp)
			.leftJoin(dnStaffView, eq(dnStaffView.staffId, dnEmp.staffId))
			.orderBy(dnEmp.id);
		expect(viewJoin).toStrictEqual([
			{ dn_emp: { id: 1, staffId: 1 }, dn_staff_view: { staffId: 1, dept: { id: 1, name: 'Eng' } } },
			{ dn_emp: { id: 2, staffId: 2 }, dn_staff_view: { staffId: 2, dept: { id: 1, name: 'Eng' } } },
			{ dn_emp: { id: 3, staffId: 3 }, dn_staff_view: null },
		]);

		const crewInner = db.select().from(dnStaff).innerJoin(dnPeople, eq(dnStaff.userId, dnPeople.id)).as('crew_inner');
		const innerFold = yield* db
			.select({
				ticketId: dnTicket.id,
				person: { id: crewInner.dn_people.id, name: crewInner.dn_people.name, nick: crewInner.dn_people.nick },
			})
			.from(dnTicket)
			.leftJoin(crewInner, eq(crewInner.dn_staff.userId, dnTicket.staffId))
			.orderBy(dnTicket.id);
		expect(innerFold).toStrictEqual([
			{ ticketId: 1, person: { id: 1, name: 'Ann', nick: null } },
			{ ticketId: 2, person: { id: 2, name: 'Bob', nick: 'b' } },
			{ ticketId: 3, person: null },
		]);
	});

/**
 * How the tests get their services: one layer for the whole suite, or a provider handing each test it's own (a pool of
 * databases, as the hosted suites take turns on) - the tests of a provider run concurrently
 */
type CommonEffectPgTestsProvision<TClient> =
	| { testLayer: Layer.Layer<DB | TClient, SqlError, never>; provideTest?: never }
	| {
		testLayer?: never;
		/** Runs a test with it's services, scoped to the test */
		provideTest: <A, E>(test: Effect.Effect<A, E, DB | TClient>) => Effect.Effect<A, E, never>;
	};

/**
 * `TClient` - the driver's own client tag (`PgClient`, `PgliteClient`, ...), which isn't a `SqlClient` subtype since effect
 * 4.1, and `SqlClient` for the drivers that provide it
 */
export type RunCommonEffectPgTestsOptions<TClient = never> = CommonEffectPgTestsProvision<TClient> & {
	PgDrizzle: {
		// Methods: parameters checked bivariantly, so drivers requiring config (`effect-d1`) fit
		make<TRelations extends AnyRelations = EmptyRelations>(
			config?: { relations?: TRelations } & Record<string, any>,
		): Effect.Effect<PgEffectDatabase<QueryEffectHKTBase, any, TRelations>, never, any>;
		makeWithDefaults<TRelations extends AnyRelations = EmptyRelations>(
			config?: { relations?: TRelations } & Record<string, any>,
		): Effect.Effect<PgEffectDatabase<QueryEffectHKTBase, any, TRelations>, never, any>;
		DefaultServices: Layer.Layer<any, never, any>;
	};
	createDB: <
		TSchema extends Record<string, any>,
		TConfig extends RelationsBuilderConfig<TTables>,
		TTables extends Schema = ExtractTablesFromSchema<TSchema>,
	>(
		schema: TSchema,
		relations: (helpers: RelationsBuilder<TTables>) => TConfig,
		useJitMappers?: boolean,
	) => Effect.Effect<
		PgEffectDatabase<QueryEffectHKTBase, any, ExtractTablesWithRelations<TConfig, TTables>>,
		never,
		any
	>;

	usedSchema: string;
	push?: typeof push;
	skipTests?: string[];
	addTests?: (it: Vitest.MethodsNonLive<DB | TClient>) => void;
};

const failureMessage = (failure: unknown): string => {
	const seen = new Set<unknown>();
	const messages: string[] = [];

	let e: any = failure;
	while (e && typeof e === 'object' && !seen.has(e)) {
		seen.add(e);
		messages.push(typeof e.message === 'string' ? e.message : String(e));
		e = e.cause;
	}
	if (typeof e === 'string') messages.push(e);

	return messages.join(' | ');
};

export const runCommonEffectPgTests = <TClient = never>(opts: RunCommonEffectPgTestsOptions<TClient>): void => {
	const { testLayer, provideTest, usedSchema, PgDrizzle, createDB, addTests, skipTests = [] } = opts;
	const push = opts.push ?? pushTransaction;

	const suite = (layerIt: Vitest.MethodsNonLive<DB | TClient>) => {
		// Run setup before each test.
		const _effect = layerIt.effect;
		// The services of a provider come with each test, not from the layer's context
		const provide: <A, E>(test: Effect.Effect<A, E, any>) => Effect.Effect<A, E, any> = provideTest ?? ((test) => test);
		const effect: typeof layerIt.effect = Object.assign(
			(testName: string, fn: () => Effect.Effect<any, any, any>, timeout?: number) =>
				_effect(testName, () =>
					provide(Effect.andThen(
						Effect.gen(function*() {
							const db = yield* DB;

							yield* db.execute(sql`DROP SCHEMA IF EXISTS ${sql.identifier(usedSchema)} CASCADE`);
							yield* db.execute(sql`DROP SCHEMA IF EXISTS ${sql.identifier(`${usedSchema}_custom`)} CASCADE`);
							yield* db.execute(sql`DROP SCHEMA IF EXISTS ${sql.identifier('drizzle')} CASCADE`);
							yield* db.execute(sql`DROP SCHEMA IF EXISTS ${sql.identifier('drzl_migrations_init')} CASCADE`);
							yield* db.execute(sql`CREATE SCHEMA IF NOT EXISTS ${sql.identifier(usedSchema)};`);
							yield* db.execute(sql`SET search_path TO ${sql.identifier(usedSchema)};`);
							yield* db.execute(sql`SET TIME ZONE 'UTC';`);
						}),
						fn(),
					)), timeout),
			layerIt.effect,
		);
		const it = new Proxy(layerIt, {
			get: (target, property, receiver) => property === 'effect' ? effect : Reflect.get(target, property, receiver),
		});

		it.beforeEach(({ task, skip }) => {
			if (skipTests.includes(task.name)) skip();
		});

		it.effect('all types', () =>
			Effect.gen(function*() {
				const { en, allTypesTable } = makeAllTypes('all_types_48_ef', 'en_48_ef');

				const db = yield* DB;
				yield* push(db, { en, allTypesTable });

				yield* db.insert(allTypesTable).values(allTypesData);

				const rawRes = yield* db.select().from(allTypesTable);

				expectTypeOf(rawRes).toEqualTypeOf<AllTypes[]>();
				expect(rawRes).toStrictEqual([allTypesData]);
			}));

		it.effect('all types ~json~', () =>
			Effect.gen(function*() {
				const table = pgTable('all_types_json', {
					id: integer('id').primaryKey(),
					json: json('json'),
					jsonb: jsonb('jsonb'),
					arrjson: json('arrjson').array(),
					arrjsonb: jsonb('arrjsonb').array(),
				});

				const db = yield* DB;
				yield* push(db, { table });

				const { input, output } = jsonRows(['json', 'jsonb'], ['arrjson', 'arrjsonb']);

				yield* db.insert(table).values(input);

				// json text as the database stores it, read without decoding
				const stored = yield* db.select({
					id: table.id,
					json: sql<string>`${table.json}::text`,
					jsonb: sql<string>`${table.jsonb}::text`,
					arrjson: sql<string>`array_to_json(${table.arrjson})::text`,
					arrjsonb: sql<string>`array_to_json(${table.arrjsonb})::text`,
				}).from(table).orderBy(table.id);

				expect(yield* db.select().from(table).orderBy(table.id)).toStrictEqual(output);
				expect(parseStoredJson(stored)).toStrictEqual(output);
			}));

		// @effect/sql-pg can't decode multidimensional arrays - skip mtx fields
		it.effect('time zones are preserved', () =>
			Effect.gen(function*() {
				const tzTypes = pgTable('tz_types_ef', {
					id: integer('id').primaryKey(),
					timetz: time('timetz', { withTimezone: true }).notNull(),
					arrtimetz: time('arrtimetz', { withTimezone: true }).array().notNull(),
					tstz: timestamp('tstz', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
					arrtstz: timestamp('arrtstz', { mode: 'string', withTimezone: true, precision: 6 }).array().notNull(),
					tstzdate: timestamp('tstzdate', { mode: 'date', withTimezone: true }).notNull(),
					arrtstzdate: timestamp('arrtstzdate', { mode: 'date', withTimezone: true }).array().notNull(),
				});

				yield* push(yield* DB, { tzTypes });
				const db = yield* createDB({ tzTypes }, (r) => ({
					tzTypes: { self: r.many.tzTypes({ from: r.tzTypes.id, to: r.tzTypes.id }) },
				}));

				yield* db.insert(tzTypes).values({
					id: 1,
					timetz: '12:00:00.5-02',
					arrtimetz: ['12:00:00.5-02', '23:59:59+05:30'],
					tstz: '2022-01-01 12:00:00.123456+02',
					arrtstz: ['2022-01-01 12:00:00.123456+02', '2022-06-01 00:00:00-05'],
					tstzdate: new Date('2022-01-01T10:00:00.123Z'),
					arrtstzdate: [new Date('2022-01-01T10:00:00.123Z'), new Date('2022-06-01T05:00:00Z')],
				});

				// `timestamptz` is stored as UTC and printed in the session time zone (documented behaviour: https://www.postgresql.org/docs/current/datatype-datetime.html#DATATYPE-DATETIME-INPUT-TIME-STAMPS),
				// `timetz` stores and prints the offset it was given (implementation behavior, the docs don't state it)
				const expected = {
					id: 1,
					timetz: '12:00:00.5-02',
					arrtimetz: ['12:00:00.5-02', '23:59:59+05:30'],
					tstz: '2022-01-01 10:00:00.123456+00',
					arrtstz: ['2022-01-01 10:00:00.123456+00', '2022-06-01 05:00:00+00'],
					tstzdate: new Date('2022-01-01T10:00:00.123Z'),
					arrtstzdate: [new Date('2022-01-01T10:00:00.123Z'), new Date('2022-06-01T05:00:00Z')],
				};

				expect(yield* db.select().from(tzTypes)).toStrictEqual([expected]);
				expect(yield* db.query.tzTypes.findFirst({ with: { self: true } })).toStrictEqual({
					...expected,
					self: [expected],
				});
			}));

		it.effect('time zones are preserved - non-UTC session', () =>
			Effect.gen(function*() {
				const tzTypes = pgTable('tz_types_session_ef', {
					id: integer('id').primaryKey(),
					timetz: time('timetz', { withTimezone: true }).notNull(),
					arrtimetz: time('arrtimetz', { withTimezone: true }).array().notNull(),
					tstz: timestamp('tstz', { mode: 'string', withTimezone: true, precision: 6 }).notNull(),
					arrtstz: timestamp('arrtstz', { mode: 'string', withTimezone: true, precision: 6 }).array().notNull(),
					tstzdate: timestamp('tstzdate', { mode: 'date', withTimezone: true }).notNull(),
					arrtstzdate: timestamp('arrtstzdate', { mode: 'date', withTimezone: true }).array().notNull(),
				});

				yield* push(yield* DB, { tzTypes });
				const db = yield* createDB({ tzTypes }, (r) => ({
					tzTypes: { self: r.many.tzTypes({ from: r.tzTypes.id, to: r.tzTypes.id }) },
				}));

				// `timetz` output doesn't depend on session time zone, `timestamptz` output does
				const expected = {
					id: 1,
					timetz: '12:00:00.5-02',
					arrtimetz: ['12:00:00.5-02', '23:59:59+05:30'],
					tstz: '2022-01-01 00:00:00.123456-10',
					arrtstz: ['2022-01-01 00:00:00.123456-10', '2022-05-31 19:00:00-10'],
					tstzdate: new Date('2022-01-01T10:00:00.123Z'),
					arrtstzdate: [new Date('2022-01-01T10:00:00.123Z'), new Date('2022-06-01T05:00:00Z')],
				};

				// `set local` keeps the setting within transaction, which also holds the session for pooled drivers
				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.execute(sql`set local time zone '-10'`);

						yield* tx.insert(tzTypes).values({
							id: 1,
							timetz: '12:00:00.5-02',
							arrtimetz: ['12:00:00.5-02', '23:59:59+05:30'],
							tstz: '2022-01-01 12:00:00.123456+02',
							arrtstz: ['2022-01-01 12:00:00.123456+02', '2022-06-01 00:00:00-05'],
							tstzdate: new Date('2022-01-01T10:00:00.123Z'),
							arrtstzdate: [new Date('2022-01-01T10:00:00.123Z'), new Date('2022-06-01T05:00:00Z')],
						});

						expect(yield* tx.select().from(tzTypes)).toStrictEqual([expected]);
						expect(yield* tx.query.tzTypes.findFirst({ with: { self: true } })).toStrictEqual({
							...expected,
							self: [expected],
						});
					})
				);
			}));

		it.effect('RQB v2 simple find first - no rows', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				yield* push(db, { rqbUser });

				const result = yield* db.query.rqbUser.findFirst();

				expect(result).toStrictEqual(undefined);
			}));

		it.effect('RQB v2 simple find first - multiple rows', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				const result = yield* db.query.rqbUser.findFirst({
					orderBy: {
						id: 'desc',
					},
				});

				expect(result).toStrictEqual({
					id: 2,
					createdAt: date,
					name: 'Second',
				});
			}));

		it.effect('RQB v2 simple find first - with relation', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				yield* push(db, { rqbUser, rqbPost });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				yield* db.insert(rqbPost).values([{
					id: 1,
					userId: 1,
					createdAt: date,
					content: null,
				}, {
					id: 2,
					userId: 1,
					createdAt: date,
					content: 'Has message this time',
				}]);

				const result = yield* db.query.rqbUser.findFirst({
					with: {
						posts: {
							orderBy: {
								id: 'asc',
							},
						},
					},
					orderBy: {
						id: 'asc',
					},
				});

				expect(result).toStrictEqual({
					id: 1,
					createdAt: date,
					name: 'First',
					posts: [{
						id: 1,
						userId: 1,
						createdAt: date,
						content: null,
					}, {
						id: 2,
						userId: 1,
						createdAt: date,
						content: 'Has message this time',
					}],
				});
			}));

		it.effect('RQB v2 simple find first - placeholders', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				const query = db.query.rqbUser.findFirst({
					where: {
						id: {
							eq: sql.placeholder('filter'),
						},
					},
					orderBy: {
						id: 'asc',
					},
				}).prepare('rqb_v2_find_first_placeholders');

				const result = yield* query.execute({
					filter: 2,
				});

				expect(result).toStrictEqual({
					id: 2,
					createdAt: date,
					name: 'Second',
				});
			}));

		it.effect('RQB v2 simple find many - no rows', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const result = yield* db.query.rqbUser.findMany();

				expect(result).toStrictEqual([]);
			}));

		it.effect('RQB v2 simple find many - multiple rows', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				const result = yield* db.query.rqbUser.findMany({
					orderBy: {
						id: 'desc',
					},
				});

				expect(result).toStrictEqual([{
					id: 2,
					createdAt: date,
					name: 'Second',
				}, {
					id: 1,
					createdAt: date,
					name: 'First',
				}]);
			}));

		it.effect('RQB v2 simple find many - with relation', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser, rqbPost });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				yield* db.insert(rqbPost).values([{
					id: 1,
					userId: 1,
					createdAt: date,
					content: null,
				}, {
					id: 2,
					userId: 1,
					createdAt: date,
					content: 'Has message this time',
				}]);

				const result = yield* db.query.rqbPost.findMany({
					with: {
						author: true,
					},
					orderBy: {
						id: 'asc',
					},
				});

				expect(result).toStrictEqual([{
					id: 1,
					userId: 1,
					createdAt: date,
					content: null,
					author: {
						id: 1,
						createdAt: date,
						name: 'First',
					},
				}, {
					id: 2,
					userId: 1,
					createdAt: date,
					content: 'Has message this time',
					author: {
						id: 1,
						createdAt: date,
						name: 'First',
					},
				}]);
			}));

		it.effect('RQB v2 simple find many - placeholders', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				const query = db.query.rqbUser.findMany({
					where: {
						id: {
							eq: sql.placeholder('filter'),
						},
					},
					orderBy: {
						id: 'asc',
					},
				}).prepare('rqb_v2_find_many_placeholders');

				const result = yield* query.execute({
					filter: 2,
				});

				expect(result).toStrictEqual([{
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);
			}));

		it.effect('RQB v2 transaction find first - no rows', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const result = yield* db.transaction((db) =>
					Effect.gen(function*() {
						const result = yield* db.query.rqbUser.findFirst();

						expect(result).toStrictEqual(undefined);

						return result;
					})
				);

				expect(result).toStrictEqual(undefined);
			}));

		it.effect('RQB v2 transaction find first - multiple rows', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				const result = yield* db.transaction((db) =>
					Effect.gen(function*() {
						const result = yield* db.query.rqbUser.findFirst({
							orderBy: {
								id: 'desc',
							},
						});

						expect(result).toStrictEqual({
							id: 2,
							createdAt: date,
							name: 'Second',
						});

						return result;
					})
				);

				expect(result).toStrictEqual({
					id: 2,
					createdAt: date,
					name: 'Second',
				});
			}));

		it.effect('RQB v2 transaction find first - with relation', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				yield* push(db, { rqbUser, rqbPost });
				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				yield* db.insert(rqbPost).values([{
					id: 1,
					userId: 1,
					createdAt: date,
					content: null,
				}, {
					id: 2,
					userId: 1,
					createdAt: date,
					content: 'Has message this time',
				}]);

				const result = yield* db.transaction((db) =>
					Effect.gen(function*() {
						const result = yield* db.query.rqbUser.findFirst({
							with: {
								posts: {
									orderBy: {
										id: 'asc',
									},
								},
							},
							orderBy: {
								id: 'asc',
							},
						});

						expect(result).toStrictEqual({
							id: 1,
							createdAt: date,
							name: 'First',
							posts: [{
								id: 1,
								userId: 1,
								createdAt: date,
								content: null,
							}, {
								id: 2,
								userId: 1,
								createdAt: date,
								content: 'Has message this time',
							}],
						});

						return result;
					})
				);

				expect(result).toStrictEqual({
					id: 1,
					createdAt: date,
					name: 'First',
					posts: [{
						id: 1,
						userId: 1,
						createdAt: date,
						content: null,
					}, {
						id: 2,
						userId: 1,
						createdAt: date,
						content: 'Has message this time',
					}],
				});
			}));

		it.effect('RQB v2 transaction find first - placeholders', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				const result = yield* db.transaction((db) =>
					Effect.gen(function*() {
						const query = db.query.rqbUser.findFirst({
							where: {
								id: {
									eq: sql.placeholder('filter'),
								},
							},
							orderBy: {
								id: 'asc',
							},
						}).prepare('rqb_v2_find_first_tx_placeholders');

						const result = yield* query.execute({
							filter: 2,
						});

						expect(result).toStrictEqual({
							id: 2,
							createdAt: date,
							name: 'Second',
						});

						return result;
					})
				);

				expect(result).toStrictEqual({
					id: 2,
					createdAt: date,
					name: 'Second',
				});
			}));

		it.effect('RQB v2 transaction find many - no rows', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const result = yield* db.transaction((db) =>
					Effect.gen(function*() {
						const result = yield* db.query.rqbUser.findMany();

						expect(result).toStrictEqual([]);
						return result;
					})
				);

				expect(result).toStrictEqual([]);
			}));

		it.effect('RQB v2 transaction find many - multiple rows', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				const result = yield* db.transaction((db) =>
					Effect.gen(function*() {
						const result = yield* db.query.rqbUser.findMany({
							orderBy: {
								id: 'desc',
							},
						});

						expect(result).toStrictEqual([{
							id: 2,
							createdAt: date,
							name: 'Second',
						}, {
							id: 1,
							createdAt: date,
							name: 'First',
						}]);

						return result;
					})
				);

				expect(result).toStrictEqual([{
					id: 2,
					createdAt: date,
					name: 'Second',
				}, {
					id: 1,
					createdAt: date,
					name: 'First',
				}]);
			}));

		it.effect('RQB v2 transaction find many - with relation', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				yield* push(db, { rqbUser, rqbPost });
				const date = new Date(120000);

				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				yield* db.insert(rqbPost).values([{
					id: 1,
					userId: 1,
					createdAt: date,
					content: null,
				}, {
					id: 2,
					userId: 1,
					createdAt: date,
					content: 'Has message this time',
				}]);

				const result = yield* db.transaction((db) =>
					Effect.gen(function*() {
						const result = yield* db.query.rqbPost.findMany({
							with: {
								author: true,
							},
							orderBy: {
								id: 'asc',
							},
						});

						expect(result).toStrictEqual([{
							id: 1,
							userId: 1,
							createdAt: date,
							content: null,
							author: {
								id: 1,
								createdAt: date,
								name: 'First',
							},
						}, {
							id: 2,
							userId: 1,
							createdAt: date,
							content: 'Has message this time',
							author: {
								id: 1,
								createdAt: date,
								name: 'First',
							},
						}]);

						return result;
					})
				);

				expect(result).toStrictEqual([{
					id: 1,
					userId: 1,
					createdAt: date,
					content: null,
					author: {
						id: 1,
						createdAt: date,
						name: 'First',
					},
				}, {
					id: 2,
					userId: 1,
					createdAt: date,
					content: 'Has message this time',
					author: {
						id: 1,
						createdAt: date,
						name: 'First',
					},
				}]);
			}));

		it.effect('RQB v2 transaction find many - placeholders', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser });

				const date = new Date(120000);
				yield* db.insert(rqbUser).values([{
					id: 1,
					createdAt: date,
					name: 'First',
				}, {
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);

				const result = yield* db.transaction((db) =>
					Effect.gen(function*() {
						const query = db.query.rqbUser.findMany({
							where: {
								id: {
									eq: sql.placeholder('filter'),
								},
							},
							orderBy: {
								id: 'asc',
							},
						}).prepare('rqb_v2_find_many_placeholders_10');

						const result = yield* query.execute({
							filter: 2,
						});

						expect(result).toStrictEqual([{
							id: 2,
							createdAt: date,
							name: 'Second',
						}]);

						return result;
					})
				);
				expect(result).toStrictEqual([{
					id: 2,
					createdAt: date,
					name: 'Second',
				}]);
			}));

		// Nothing of one relational query may leak into the next one of the same shape: each shape below is run
		// several times, with other values each time
		it.effect('RQB v2 one shape run again with other values', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser, rqbPost });

				const users = [1, 2, 3, 4].map((i) => ({ id: i, name: `user${i}`, createdAt: new Date(1e12 + i * 1000) }));
				const posts = users.flatMap((user) =>
					[1, 2, 3].map((j) => ({
						id: user.id * 10 + j,
						userId: user.id,
						content: `post${j}`,
						createdAt: new Date(1e12 + j * 1000),
					}))
				);
				yield* db.insert(rqbUser).values(users);
				yield* db.insert(rqbPost).values(posts);

				const byId = { id: 'asc' } as const;
				const check = (query: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0], i: number) =>
					Effect.gen(function*() {
						const user = users[i - 1]!;

						expect(yield* query.query.rqbUser.findFirst({ where: { id: i } })).toStrictEqual(user);
						expect(yield* query.query.rqbUser.findMany({ where: { name: { like: `%${i}` } } })).toStrictEqual([user]);
						expect(yield* query.query.rqbUser.findMany({ where: { id: { in: [i, 5 - i] } }, orderBy: byId }))
							.toStrictEqual(users.filter((row) => row.id === i || row.id === 5 - i));
						expect(
							yield* query.query.rqbUser.findMany({ where: { createdAt: { gt: user.createdAt } }, orderBy: byId }),
						).toStrictEqual(users.filter((row) => row.id > i));
						expect(yield* query.query.rqbUser.findMany({ orderBy: byId, limit: i, offset: 4 - i }))
							.toStrictEqual(users.slice(4 - i, 4));

						const content = `post${(i % 3) + 1}`;
						expect(
							yield* query.query.rqbUser.findFirst({
								where: { OR: [{ id: i }, { name: 'nobody' + i }] },
								with: { posts: { where: { content: { ne: content } }, orderBy: byId, limit: (i % 2) + 1 } },
							}),
						).toStrictEqual({
							...user,
							posts: posts.filter((row) => row.userId === i && row.content !== content).slice(0, (i % 2) + 1),
						});

						expect(
							yield* query.query.rqbPost.findFirst({ where: { id: i * 10 + 2 }, with: { author: true } }),
						).toStrictEqual({ ...posts.find((row) => row.id === i * 10 + 2)!, author: user });
					});

				for (let round = 0; round < 3; ++round) {
					for (const i of [1, 2, 3, 4]) yield* check(db, i);
				}

				// the same in a transaction
				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						for (const i of [4, 1, 3]) yield* check(tx, i);
					})
				);
			}));

		// Values that decide the query, not only its params. Each sequence was once answered with the query of the
		// value before it, so every one is run from each of its values first, and then again
		it.effect('RQB v2 values that change the query, in sequences', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				yield* push(db, { rqbUser, rqbPost });

				const createdAt = new Date(1e12);
				const posts = [1, 2, 3, 4, 5, 6].map((i) => ({
					id: i,
					userId: (i % 2) + 1,
					content: i % 2 ? null : `post${i}`,
					createdAt,
				}));
				yield* db.insert(rqbUser).values([1, 2].map((i) => ({ id: i, name: `user${i}`, createdAt })));
				yield* db.insert(rqbPost).values(posts);

				const ids = (config: Record<string, unknown>) =>
					Effect.map(
						db.query.rqbPost.findMany({ columns: { id: true }, orderBy: { id: 'asc' }, ...config } as any),
						(found) => (found as { id: number }[]).map((row) => row.id),
					);
				const idsWhere = (keep: (row: typeof posts[number]) => boolean) => posts.filter(keep).map((row) => row.id);
				const everyOrder = <T>(values: T[], check: (value: T) => Effect.Effect<void, any, any>) =>
					Effect.gen(function*() {
						for (let first = 0; first < values.length; ++first) {
							for (let i = 0; i < values.length * 2; ++i) yield* check(values[(first + i) % values.length]!);
						}
					});

				// `isNull` / `isNotNull` given a number or a string: a falsy one means no filter
				yield* everyOrder<unknown>([1, 0, 2, 0, 'x', ''], (value) =>
					Effect.gen(function*() {
						expect(yield* ids({ where: { content: { isNull: value } } }), String(value))
							.toStrictEqual(idsWhere((row) => !value || row.content === null));
						expect(yield* ids({ where: { id: { lte: 5 }, content: { isNotNull: value } } }), String(value))
							.toStrictEqual(idsWhere((row) => row.id <= 5 && (!value || row.content !== null)));
					}));

				// lists of every length, short and long
				for (const length of [1, 2, 3, 2, 33, 40, 200, 1, 33]) {
					const list = new Array(length).fill(0).map((_, i) => i + 1);
					expect(yield* ids({ where: { id: { in: list } } }), `in ${length}`)
						.toStrictEqual(idsWhere((row) => row.id <= length));
					expect(yield* ids({ where: { id: { notIn: list } } }), `notIn ${length}`)
						.toStrictEqual(idsWhere((row) => row.id > length));
				}

				// `limit` and `offset`, zero among them
				yield* everyOrder([0, 3, 0, 6, 1], (value) =>
					Effect.gen(function*() {
						expect(yield* ids({ limit: value }), `limit ${value}`)
							.toStrictEqual(posts.slice(0, value).map((row) => row.id));
						expect(yield* ids({ limit: 2, offset: value }), `offset ${value}`)
							.toStrictEqual(posts.slice(value, value + 2).map((row) => row.id));
					}));

				// the same filter with its keys in another order, and a filter on a relation
				for (const i of [1, 2, 3, 4, 5, 6, 1]) {
					const expected = idsWhere((row) => row.id >= i && row.userId !== (i % 2) + 1).slice(0, 3);
					expect(yield* ids({ where: { id: { gte: i }, userId: { ne: (i % 2) + 1 } }, limit: 3 }))
						.toStrictEqual(expected);
					expect(yield* ids({ limit: 3, where: { userId: { ne: (i % 2) + 1 }, id: { gte: i } } }))
						.toStrictEqual(expected);
					expect(yield* ids({ where: { author: { name: `user${(i % 2) + 1}` } } }))
						.toStrictEqual(idsWhere((row) => row.userId === (i % 2) + 1));
				}
			}));

		it.effect('transaction', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const users = pgTable('users_transactions', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});
				const products = pgTable('products_transactions', {
					id: serial('id').primaryKey(),
					price: integer('price').notNull(),
					stock: integer('stock').notNull(),
				});

				yield* push(db, { users, products });

				const [user] = yield* db.insert(users).values({ balance: 100 }).returning();
				const [product] = yield* db.insert(products).values({ price: 10, stock: 10 }).returning();

				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.update(users).set({ balance: user!.balance - product!.price }).where(eq(users.id, user!.id));
						yield* tx.update(products).set({ stock: product!.stock - 1 }).where(eq(products.id, product!.id));

						// Regardless if `db` or `tx` is used, every query within the transaction effect is completed in transaction
						const nonTxRes = yield* db.select().from(users);
						expect(nonTxRes).toStrictEqual([{ id: 1, balance: 90 }]);
					})
				);

				const result = yield* db.select().from(users);

				expect(result).toEqual([{ id: 1, balance: 90 }]);
			}));

		it.effect('transaction rollback', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const users = pgTable('users_transactions_rollback', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });

				const res = yield* db.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.insert(users).values({ balance: 100 });
						yield* tx.rollback();
					})
				).pipe(Effect.result);

				assert(Result.isFailure(res));
				assert(Predicate.isTagged(res.failure, 'EffectTransactionRollbackError'));

				const result = yield* db.select().from(users);

				expect(result).toEqual([]);
			}));

		it.effect('nested transaction', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const users = pgTable('users_nested_transactions', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });

				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.insert(users).values({ balance: 100 });

						yield* tx.transaction((tx) =>
							Effect.gen(function*() {
								yield* tx.update(users).set({ balance: 200 });
							})
						);
					})
				);

				const result = yield* db.select().from(users);

				expect(result).toEqual([{ id: 1, balance: 200 }]);
			}));

		it.effect('nested transaction rollback', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const users = pgTable('users_nested_transactions_rollback', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });

				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						yield* tx.insert(users).values({ balance: 100 });

						const res = yield* tx.transaction((tx) =>
							Effect.gen(function*() {
								yield* tx.update(users).set({ balance: 200 });
								yield* tx.rollback();
							})
						).pipe(Effect.result);

						assert(Result.isFailure(res));
						assert(Predicate.isTagged(res.failure, 'EffectTransactionRollbackError'));
					})
				);

				const result = yield* db.select().from(users);

				expect(result).toEqual([{ id: 1, balance: 100 }]);
			}));

		it.effect('transaction: an interrupt in the body rolls back, and the database stays usable', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const users = pgTable('users_transactions_interrupt', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });

				const inserted = yield* Deferred.make<void>();
				const fiber = yield* Effect.forkChild(
					db.transaction((tx) =>
						Effect.gen(function*() {
							yield* tx.insert(users).values({ balance: 100 });
							yield* Deferred.succeed(inserted, undefined);
							yield* Effect.never;
						})
					),
				);
				yield* Deferred.await(inserted);
				yield* Fiber.interrupt(fiber);

				// The row was never committed, and the connection the transaction held serves queries again
				expect(yield* db.select().from(users)).toEqual([]);
				yield* db.insert(users).values({ balance: 200 });
				expect(yield* db.select({ balance: users.balance }).from(users)).toEqual([{ balance: 200 }]);
			}));

		it.effect('transaction: the body runs in the caller fiber and sees its services', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const users = pgTable('users_transactions_services', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });

				class Tenant extends Context.Service<Tenant, { readonly balance: number }>()('TransactionTestTenant') {}

				const inTransaction = db.transaction((tx) =>
					Effect.gen(function*() {
						const tenant = yield* Tenant;
						return yield* tx.insert(users).values({ balance: tenant.balance }).returning({ balance: users.balance });
					})
				);

				expect(yield* Effect.provideService(inTransaction, Tenant, { balance: 42 })).toEqual([{ balance: 42 }]);
			}));

		it.effect('a query is an Effect that runs again every time it is run', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const users = pgTable('users_query_reruns', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });

				const insert = db.insert(users).values({ balance: 1 });
				yield* insert;
				yield* insert;

				const count = db.$count(users);
				expect(yield* count).toBe(2);
				yield* insert;
				expect(yield* count).toBe(3);
			}));

		it.effect('mySchema :: materialized view', () =>
			Effect.gen(function*() {
				const mySchema = pgSchema(`${usedSchema}_custom`);

				const users = mySchema.table('users_100', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').notNull(),
				});

				const cities = mySchema.table('cities_100', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { mySchema, users, cities });

				const newYorkers1 = mySchema.materializedView('new_yorkers')
					.as((qb) => qb.select().from(users).where(eq(users.cityId, 1)));

				const newYorkers2 = mySchema.materializedView('new_yorkers', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').notNull(),
				}).as(sql`select * from ${users} where ${eq(users.cityId, 1)}`);

				const newYorkers3 = mySchema.materializedView('new_yorkers', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').notNull(),
				}).existing();

				yield* db.execute(
					sql`create materialized view ${newYorkers1} as ${getMaterializedViewConfig(newYorkers1).query}`,
				);

				yield* db.insert(cities).values([{ name: 'New York' }, { name: 'Paris' }]);

				yield* db.insert(users).values([
					{ name: 'John', cityId: 1 },
					{ name: 'Jane', cityId: 1 },
					{ name: 'Jack', cityId: 2 },
				]);

				{
					const result = yield* db.select().from(newYorkers1);
					expect(result).toEqual([]);
				}

				yield* db.refreshMaterializedView(newYorkers1);

				{
					const result = yield* db.select().from(newYorkers1);
					expect(result).toEqual([
						{ id: 1, name: 'John', cityId: 1 },
						{ id: 2, name: 'Jane', cityId: 1 },
					]);
				}

				{
					const result = yield* db.select().from(newYorkers2);
					expect(result).toEqual([
						{ id: 1, name: 'John', cityId: 1 },
						{ id: 2, name: 'Jane', cityId: 1 },
					]);
				}

				{
					const result = yield* db.select().from(newYorkers3);
					expect(result).toEqual([
						{ id: 1, name: 'John', cityId: 1 },
						{ id: 2, name: 'Jane', cityId: 1 },
					]);
				}

				{
					const result = yield* db.select({ name: newYorkers1.name }).from(newYorkers1);
					expect(result).toEqual([
						{ name: 'John' },
						{ name: 'Jane' },
					]);
				}
			}));

		it.effect('update ... from with join', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const states = pgTable('states_30', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});
				const cities = pgTable('cities_30', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					stateId: integer('state_id').references(() => states.id),
				});
				const users = pgTable('users_30', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').notNull().references(() => cities.id),
				});

				yield* push(db, { states, cities, users });

				yield* db.insert(states).values([
					{ name: 'New York' },
					{ name: 'Washington' },
				]);
				yield* db.insert(cities).values([
					{ name: 'New York City', stateId: 1 },
					{ name: 'Seattle', stateId: 2 },
					{ name: 'London' },
				]);
				yield* db.insert(users).values([
					{ name: 'John', cityId: 1 },
					{ name: 'Jane', cityId: 2 },
					{ name: 'Jack', cityId: 3 },
				]);

				const result1 = yield* db
					.update(users)
					.set({
						cityId: cities.id,
					})
					.from(cities)
					.leftJoin(states, eq(cities.stateId, states.id))
					.where(and(eq(cities.name, 'Seattle'), eq(users.name, 'John')))
					.returning();
				const result2 = yield* db
					.update(users)
					.set({
						cityId: cities.id,
					})
					.from(cities)
					.leftJoin(states, eq(cities.stateId, states.id))
					.where(and(eq(cities.name, 'London'), eq(users.name, 'Jack')))
					.returning();

				expect(result1).toStrictEqual([{
					id: 1,
					name: 'John',
					cityId: 2,
					cities_30: {
						id: 2,
						name: 'Seattle',
						stateId: 2,
					},
					states_30: {
						id: 2,
						name: 'Washington',
					},
				}]);
				expect(result2).toStrictEqual([{
					id: 3,
					name: 'Jack',
					cityId: 3,
					cities_30: {
						id: 3,
						name: 'London',
						stateId: null,
					},
					states_30: null,
				}]);
			}));

		it.effect('insert into ... select', () =>
			Effect.gen(function*() {
				const notifications = pgTable('notifications_31', {
					id: serial('id').primaryKey(),
					sentAt: timestamp('sent_at').notNull().defaultNow(),
					message: text('message').notNull(),
				});
				const users = pgTable('users_31', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});
				const userNotications = pgTable('user_notifications_31', {
					userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
					notificationId: integer('notification_id').notNull().references(() => notifications.id, {
						onDelete: 'cascade',
					}),
				}, (t) => [primaryKey({ columns: [t.userId, t.notificationId] })]);

				const db = yield* DB;

				yield* push(db, { notifications, users, userNotications });

				const newNotification = (yield* db
					.insert(notifications)
					.values({ message: 'You are one of the 3 lucky winners!' })
					.returning({ id: notifications.id }))[0]!;

				yield* db.insert(users).values([
					{ name: 'Alice' },
					{ name: 'Bob' },
					{ name: 'Charlie' },
					{ name: 'David' },
					{ name: 'Eve' },
				]);

				const sentNotifications = yield* db
					.insert(userNotications)
					.select(
						db
							.select({
								userId: users.id,
								notificationId: sql`${newNotification!.id}`.as('notification_id'),
							})
							.from(users)
							.where(inArray(users.name, ['Alice', 'Charlie', 'Eve']))
							.orderBy(asc(users.id)),
					)
					.returning();

				expect(sentNotifications).toStrictEqual([
					{ userId: 1, notificationId: newNotification!.id },
					{ userId: 3, notificationId: newNotification!.id },
					{ userId: 5, notificationId: newNotification!.id },
				]);
			}));

		it.effect('$count separate', () =>
			Effect.gen(function*() {
				const countTestTable = pgTable('count_test_33', {
					id: integer('id').notNull(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { countTestTable });

				yield* db.insert(countTestTable).values([
					{ id: 1, name: 'First' },
					{ id: 2, name: 'Second' },
					{ id: 3, name: 'Third' },
					{ id: 4, name: 'Fourth' },
				]);

				const count = yield* db.$count(countTestTable);

				expect(count).toStrictEqual(4);
			}));

		it.effect('$count embedded', () =>
			Effect.gen(function*() {
				const countTestTable = pgTable('count_test_34', {
					id: integer('id').notNull(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { countTestTable });

				yield* db.insert(countTestTable).values([
					{ id: 1, name: 'First' },
					{ id: 2, name: 'Second' },
					{ id: 3, name: 'Third' },
					{ id: 4, name: 'Fourth' },
				]);

				const count = yield* db.select({
					count: db.$count(countTestTable),
				}).from(countTestTable);

				expect(count).toStrictEqual([
					{ count: 4 },
					{ count: 4 },
					{ count: 4 },
					{ count: 4 },
				]);
			}));

		it.effect('$count separate reuse', () =>
			Effect.gen(function*() {
				const countTestTable = pgTable('count_test_35', {
					id: integer('id').notNull(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { countTestTable });

				yield* db.insert(countTestTable).values([
					{ id: 1, name: 'First' },
					{ id: 2, name: 'Second' },
					{ id: 3, name: 'Third' },
					{ id: 4, name: 'Fourth' },
				]);

				const count = db.$count(countTestTable);

				const count1 = yield* count;

				yield* db.insert(countTestTable).values({ id: 5, name: 'fifth' });

				const count2 = yield* count;

				yield* db.insert(countTestTable).values({ id: 6, name: 'sixth' });

				const count3 = yield* count;

				expect(count1).toStrictEqual(4);
				expect(count2).toStrictEqual(5);
				expect(count3).toStrictEqual(6);
			}));

		it.effect('$count embedded reuse', () =>
			Effect.gen(function*() {
				const countTestTable = pgTable('count_test_36', {
					id: integer('id').notNull(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { countTestTable });

				yield* db.insert(countTestTable).values([
					{ id: 1, name: 'First' },
					{ id: 2, name: 'Second' },
					{ id: 3, name: 'Third' },
					{ id: 4, name: 'Fourth' },
				]);

				const count = db.select({
					count: db.$count(countTestTable),
				}).from(countTestTable);

				const count1 = yield* count;

				yield* db.insert(countTestTable).values({ id: 5, name: 'fifth' });

				const count2 = yield* count;

				yield* db.insert(countTestTable).values({ id: 6, name: 'sixth' });

				const count3 = yield* count;

				expect(count1).toStrictEqual([
					{ count: 4 },
					{ count: 4 },
					{ count: 4 },
					{ count: 4 },
				]);
				expect(count2).toStrictEqual([
					{ count: 5 },
					{ count: 5 },
					{ count: 5 },
					{ count: 5 },
					{ count: 5 },
				]);
				expect(count3).toStrictEqual([
					{ count: 6 },
					{ count: 6 },
					{ count: 6 },
					{ count: 6 },
					{ count: 6 },
					{ count: 6 },
				]);
			}));

		it.effect('$count separate with filters', () =>
			Effect.gen(function*() {
				const countTestTable = pgTable('count_test_37', {
					id: integer('id').notNull(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { countTestTable });

				yield* db.insert(countTestTable).values([
					{ id: 1, name: 'First' },
					{ id: 2, name: 'Second' },
					{ id: 3, name: 'Third' },
					{ id: 4, name: 'Fourth' },
				]);

				const count = yield* db.$count(countTestTable, gt(countTestTable.id, 1));
				expect(count).toStrictEqual(3);
			}));

		it.effect('$count embedded with filters', () =>
			Effect.gen(function*() {
				const countTestTable = pgTable('count_test_38', {
					id: integer('id').notNull(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { countTestTable });

				yield* db.insert(countTestTable).values([
					{ id: 1, name: 'First' },
					{ id: 2, name: 'Second' },
					{ id: 3, name: 'Third' },
					{ id: 4, name: 'Fourth' },
				]);

				const count = yield* db.select({
					count: db.$count(countTestTable, gt(countTestTable.id, 1)),
				}).from(countTestTable);

				expect(count).toStrictEqual([
					{ count: 3 },
					{ count: 3 },
					{ count: 3 },
					{ count: 3 },
				]);
			}));

		it.effect('select distinct', () =>
			Effect.gen(function*() {
				const usersDistinctTable = pgTable('users_distinct_101', {
					id: integer('id').notNull(),
					name: text('name').notNull(),
					age: integer('age').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { usersDistinctTable });

				yield* db.insert(usersDistinctTable).values([
					{ id: 1, name: 'John', age: 24 },
					{ id: 1, name: 'John', age: 24 },
					{ id: 2, name: 'John', age: 25 },
					{ id: 1, name: 'Jane', age: 24 },
					{ id: 1, name: 'Jane', age: 26 },
				]);
				const users1 = yield* db.selectDistinct().from(usersDistinctTable).orderBy(
					usersDistinctTable.id,
					usersDistinctTable.name,
				);
				const users2 = yield* db.selectDistinctOn([usersDistinctTable.id]).from(usersDistinctTable).orderBy(
					usersDistinctTable.id,
				);
				const users3 = yield* db.selectDistinctOn([usersDistinctTable.name], { name: usersDistinctTable.name }).from(
					usersDistinctTable,
				).orderBy(usersDistinctTable.name);
				const users4 = yield* db.selectDistinctOn([usersDistinctTable.id, usersDistinctTable.age]).from(
					usersDistinctTable,
				).orderBy(usersDistinctTable.id, usersDistinctTable.age);

				expect(users1).toEqual([
					{ id: 1, name: 'Jane', age: 24 },
					{ id: 1, name: 'Jane', age: 26 },
					{ id: 1, name: 'John', age: 24 },
					{ id: 2, name: 'John', age: 25 },
				]);

				expect(users2).toHaveLength(2);
				expect(users2[0]?.id).toBe(1);
				expect(users2[1]?.id).toBe(2);

				expect(users3).toHaveLength(2);
				expect(users3[0]?.name).toBe('Jane');
				expect(users3[1]?.name).toBe('John');

				expect(users4).toEqual([
					{ id: 1, name: 'John', age: 24 },
					{ id: 1, name: 'Jane', age: 26 },
					{ id: 2, name: 'John', age: 25 },
				]);
			}));

		// https://github.com/drizzle-team/drizzle-orm/issues/6673
		it.effect('select distinct ordered by cast columns', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const table = pgTable('distinct_cast_order', {
					id: integer('id').notNull(),
					createdAt: timestamp('created_at', { mode: 'date', precision: 3 }).notNull(),
					amount: numeric('amount', { mode: 'number' }).notNull(),
				});

				yield* push(db, { table });

				yield* db.insert(table).values([
					{ id: 1, createdAt: new Date('2026-10-01T12:00:00.000Z'), amount: 9 },
					{ id: 2, createdAt: new Date('2026-10-02T12:00:00.000Z'), amount: 100 },
					{ id: 2, createdAt: new Date('2026-10-02T12:00:00.000Z'), amount: 100 },
					{ id: 3, createdAt: new Date('2026-10-03T12:00:00.000Z'), amount: 10 },
				]);

				const byDate = yield* db
					.selectDistinct({ id: table.id, createdAt: table.createdAt, amount: table.amount })
					.from(table)
					.orderBy(desc(table.createdAt));
				const byAmount = yield* db
					.selectDistinct({ id: table.id, amount: table.amount })
					.from(table)
					.orderBy(desc(table.amount));

				expect(byDate).toEqual([
					{ id: 3, createdAt: new Date('2026-10-03T12:00:00.000Z'), amount: 10 },
					{ id: 2, createdAt: new Date('2026-10-02T12:00:00.000Z'), amount: 100 },
					{ id: 1, createdAt: new Date('2026-10-01T12:00:00.000Z'), amount: 9 },
				]);
				expect(byAmount).toEqual([
					{ id: 2, amount: 100 },
					{ id: 3, amount: 10 },
					{ id: 1, amount: 9 },
				]);
			}));

		// https://github.com/drizzle-team/drizzle-orm/issues/6673
		it.effect('order by aliased cast columns', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const table = pgTable('alias_cast_order', {
					id: integer('id').notNull(),
					amount: numeric('amount', { mode: 'number' }).notNull(),
				});

				yield* push(db, { table });

				yield* db.insert(table).values([
					{ id: 1, amount: 9 },
					{ id: 2, amount: 100 },
					{ id: 3, amount: 10 },
				]);

				const amountAlias = table.amount.as('amount_alias');
				const amountSql = sql<number>`${table.amount}`.mapWith(table.amount).as('amount_sql');

				const byColumnAlias = yield* db.select({ id: table.id, amount: amountAlias }).from(table).orderBy(
					desc(amountAlias),
				);
				const bySqlAlias = yield* db.select({ id: table.id, amount: amountSql }).from(table).orderBy(desc(amountSql));
				const byDistinctAlias = yield* db
					.selectDistinct({ id: table.id, amount: amountAlias })
					.from(table)
					.orderBy(desc(amountAlias));

				const expected = [
					{ id: 2, amount: 100 },
					{ id: 3, amount: 10 },
					{ id: 1, amount: 9 },
				];
				expect(byColumnAlias).toEqual(expected);
				expect(bySqlAlias).toEqual(expected);
				expect(byDistinctAlias).toEqual(expected);
			}));

		it.effect('update with returning all fields', () =>
			Effect.gen(function*() {
				const users = pgTable('users_9', {
					id: serial('id' as string).primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
					createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				const now = Date.now();

				yield* db.insert(users).values({ name: 'John' });
				const usersResult = yield* db
					.update(users)
					.set({ name: 'Jane' })
					.where(eq(users.name, 'John'))
					.returning();

				expect(usersResult[0]!.createdAt).toBeInstanceOf(Date);
				expectRecentTime(usersResult[0]!.createdAt, now);
				expect(usersResult).toEqual([
					{ id: 1, name: 'Jane', verified: false, jsonb: null, createdAt: usersResult[0]!.createdAt },
				]);
			}));

		it.effect('update with returning partial', () =>
			Effect.gen(function*() {
				const users = pgTable('users_10', {
					id: serial('id' as string).primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				yield* db.insert(users).values({ name: 'John' });
				const usersResult = yield* db
					.update(users)
					.set({ name: 'Jane' })
					.where(eq(users.name, 'John'))
					.returning({
						id: users.id,
						name: users.name,
					});

				expect(usersResult).toEqual([{ id: 1, name: 'Jane' }]);
			}));

		it.effect('delete with returning all fields', () =>
			Effect.gen(function*() {
				const users = pgTable('users_11', {
					id: serial('id' as string).primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
					createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				const now = Date.now();

				yield* db.insert(users).values({ name: 'John' });
				const usersResult = yield* db.delete(users).where(eq(users.name, 'John')).returning();

				expect(usersResult[0]!.createdAt).toBeInstanceOf(Date);
				expectRecentTime(usersResult[0]!.createdAt, now);
				expect(usersResult).toEqual([
					{ id: 1, name: 'John', verified: false, jsonb: null, createdAt: usersResult[0]!.createdAt },
				]);
			}));

		it.effect('delete with returning partial', () =>
			Effect.gen(function*() {
				const users = pgTable('users_12', {
					id: serial('id' as string).primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				yield* db.insert(users).values({ name: 'John' });
				const usersResult = yield* db.delete(users).where(eq(users.name, 'John')).returning({
					id: users.id,
					name: users.name,
				});

				expect(usersResult).toEqual([{ id: 1, name: 'John' }]);
			}));

		it.effect('insert many', () =>
			Effect.gen(function*() {
				const users = pgTable('users_19', {
					id: serial('id' as string).primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				yield* db
					.insert(users)
					.values([
						{ name: 'John' },
						{ name: 'Bruce', jsonb: ['foo', 'bar'] },
						{ name: 'Jane' },
						{ name: 'Austin', verified: true },
					]);
				const result = yield* db
					.select({
						id: users.id,
						name: users.name,
						jsonb: users.jsonb,
						verified: users.verified,
					})
					.from(users);

				expect(result).toEqual([
					{ id: 1, name: 'John', jsonb: null, verified: false },
					{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
					{ id: 3, name: 'Jane', jsonb: null, verified: false },
					{ id: 4, name: 'Austin', jsonb: null, verified: true },
				]);
			}));

		it.effect('insert with returning partial', () =>
			Effect.gen(function*() {
				const users = pgTable('users_20', {
					id: serial('id' as string).primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				const result = yield* db
					.insert(users)
					.values([
						{ name: 'John' },
						{ name: 'Bruce', jsonb: ['foo', 'bar'] },
						{ name: 'Jane' },
						{ name: 'Austin', verified: true },
					])
					.returning({
						id: users.id,
						name: users.name,
						jsonb: users.jsonb,
						verified: users.verified,
					});

				expect(result).toEqual([
					{ id: 1, name: 'John', jsonb: null, verified: false },
					{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
					{ id: 3, name: 'Jane', jsonb: null, verified: false },
					{ id: 4, name: 'Austin', jsonb: null, verified: true },
				]);
			}));

		it.effect('insert with returning all fields', () =>
			Effect.gen(function*() {
				const users = pgTable('users_20', {
					id: serial('id' as string).primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					jsonb: jsonb('jsonb').$type<string[]>(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				const result = yield* db
					.insert(users)
					.values([
						{ name: 'John' },
						{ name: 'Bruce', jsonb: ['foo', 'bar'] },
						{ name: 'Jane' },
						{ name: 'Austin', verified: true },
					])
					.returning();

				expect(result).toEqual([
					{ id: 1, name: 'John', jsonb: null, verified: false },
					{ id: 2, name: 'Bruce', jsonb: ['foo', 'bar'], verified: false },
					{ id: 3, name: 'Jane', jsonb: null, verified: false },
					{ id: 4, name: 'Austin', jsonb: null, verified: true },
				]);
			}));

		it.effect('prepared statement reuse', () =>
			Effect.gen(function*() {
				const usersTable = pgTable('users_35', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
				});

				const db = yield* DB;
				yield* push(db, { usersTable });

				const stmt = db
					.insert(usersTable)
					.values({
						verified: true,
						name: sql.placeholder('name'),
					})
					.prepare('stmt2');

				for (let i = 0; i < 10; i++) {
					yield* stmt.execute({ name: `John ${i}` });
				}

				const result = yield* db
					.select({
						id: usersTable.id,
						name: usersTable.name,
						verified: usersTable.verified,
					})
					.from(usersTable);

				expect(result).toEqual([
					{ id: 1, name: 'John 0', verified: true },
					{ id: 2, name: 'John 1', verified: true },
					{ id: 3, name: 'John 2', verified: true },
					{ id: 4, name: 'John 3', verified: true },
					{ id: 5, name: 'John 4', verified: true },
					{ id: 6, name: 'John 5', verified: true },
					{ id: 7, name: 'John 6', verified: true },
					{ id: 8, name: 'John 7', verified: true },
					{ id: 9, name: 'John 8', verified: true },
					{ id: 10, name: 'John 9', verified: true },
				]);
			}));

		it.effect('prepared statement with placeholder in .where', () =>
			Effect.gen(function*() {
				const usersTable = pgTable('users_36', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { usersTable });

				yield* db.insert(usersTable).values({ name: 'John' });
				const stmt = db
					.select({
						id: usersTable.id,
						name: usersTable.name,
					})
					.from(usersTable)
					.where(eq(usersTable.id, sql.placeholder('id')))
					.prepare('stmt3');
				const result = yield* stmt.execute({ id: 1 });

				expect(result).toEqual([{ id: 1, name: 'John' }]);
			}));

		it.effect('prepared statement with placeholder in .limit', () =>
			Effect.gen(function*() {
				const usersTable = pgTable('users_37', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { usersTable });

				yield* db.insert(usersTable).values({ name: 'John' });
				const stmt = db
					.select({
						id: usersTable.id,
						name: usersTable.name,
					})
					.from(usersTable)
					.where(eq(usersTable.id, sql.placeholder('id')))
					.limit(sql.placeholder('limit'))
					.prepare('stmt_limit');

				const result = yield* stmt.execute({ id: 1, limit: 1 });

				expect(result).toEqual([{ id: 1, name: 'John' }]);
				expect(result).toHaveLength(1);
			}));

		it.effect('prepared statement with placeholder in .offset', () =>
			Effect.gen(function*() {
				const usersTable = pgTable('users_38', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { usersTable });

				yield* db.insert(usersTable).values([{ name: 'John' }, { name: 'John1' }]);
				const stmt = db
					.select({
						id: usersTable.id,
						name: usersTable.name,
					})
					.from(usersTable)
					.offset(sql.placeholder('offset'))
					.prepare('stmt_offset');

				const result = yield* stmt.execute({ offset: 1 });

				expect(result).toEqual([{ id: 2, name: 'John1' }]);
			}));

		it.effect('prepared statement built using $dynamic', () =>
			Effect.gen(function*() {
				const usersTable = pgTable('users_39', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { usersTable });

				function withLimitOffset(qb: any) {
					return qb.limit(sql.placeholder('limit')).offset(sql.placeholder('offset'));
				}

				yield* db.insert(usersTable).values([{ name: 'John' }, { name: 'John1' }]);
				const stmt = db
					.select({
						id: usersTable.id,
						name: usersTable.name,
					})
					.from(usersTable)
					.$dynamic();
				withLimitOffset(stmt).prepare('stmt_limit');

				const result = yield* stmt.execute({ limit: 1, offset: 1 });

				expect(result).toEqual([{ id: 2, name: 'John1' }]);
				expect(result).toHaveLength(1);
			}));

		it.effect('with ... select', () =>
			Effect.gen(function*() {
				const orders = pgTable('orders_55', {
					region: text('region').notNull(),
					product: text('product').notNull(),
					amount: integer('amount').notNull(),
					quantity: integer('quantity').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { orders });

				yield* db.insert(orders).values([
					{ region: 'Europe', product: 'A', amount: 10, quantity: 1 },
					{ region: 'Europe', product: 'A', amount: 20, quantity: 2 },
					{ region: 'Europe', product: 'B', amount: 20, quantity: 2 },
					{ region: 'Europe', product: 'B', amount: 30, quantity: 3 },
					{ region: 'US', product: 'A', amount: 30, quantity: 3 },
					{ region: 'US', product: 'A', amount: 40, quantity: 4 },
					{ region: 'US', product: 'B', amount: 40, quantity: 4 },
					{ region: 'US', product: 'B', amount: 50, quantity: 5 },
				]);

				const regionalSales = db
					.$with('regional_sales')
					.as(
						db
							.select({
								region: orders.region,
								totalSales: sql<number>`sum(${orders.amount})`.as('total_sales'),
							})
							.from(orders)
							.groupBy(orders.region),
					);

				const topRegions = db
					.$with('top_regions')
					.as(
						db
							.select({
								region: regionalSales.region,
							})
							.from(regionalSales)
							.where(
								gt(
									regionalSales.totalSales,
									db.select({ sales: sql`sum(${regionalSales.totalSales})/10` }).from(regionalSales),
								),
							),
					);

				const result1 = yield* db
					.with(regionalSales, topRegions)
					.select({
						region: orders.region,
						product: orders.product,
						productUnits: sql<number>`sum(${orders.quantity})::int`,
						productSales: sql<number>`sum(${orders.amount})::int`,
					})
					.from(orders)
					.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
					.groupBy(orders.region, orders.product)
					.orderBy(orders.region, orders.product);
				const result2 = yield* db
					.with(regionalSales, topRegions)
					.selectDistinct({
						region: orders.region,
						product: orders.product,
						productUnits: sql<number>`sum(${orders.quantity})::int`,
						productSales: sql<number>`sum(${orders.amount})::int`,
					})
					.from(orders)
					.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
					.groupBy(orders.region, orders.product)
					.orderBy(orders.region, orders.product);
				const result3 = yield* db
					.with(regionalSales, topRegions)
					.selectDistinctOn([orders.region], {
						region: orders.region,
						productUnits: sql<number>`sum(${orders.quantity})::int`,
						productSales: sql<number>`sum(${orders.amount})::int`,
					})
					.from(orders)
					.where(inArray(orders.region, db.select({ region: topRegions.region }).from(topRegions)))
					.groupBy(orders.region)
					.orderBy(orders.region);

				expect(result1).toEqual([
					{
						region: 'Europe',
						product: 'A',
						productUnits: 3,
						productSales: 30,
					},
					{
						region: 'Europe',
						product: 'B',
						productUnits: 5,
						productSales: 50,
					},
					{
						region: 'US',
						product: 'A',
						productUnits: 7,
						productSales: 70,
					},
					{
						region: 'US',
						product: 'B',
						productUnits: 9,
						productSales: 90,
					},
				]);
				expect(result2).toEqual(result1);
				expect(result3).toEqual([
					{
						region: 'Europe',
						productUnits: 8,
						productSales: 80,
					},
					{
						region: 'US',
						productUnits: 16,
						productSales: 160,
					},
				]);
			}));

		it.effect('with ... update', () =>
			Effect.gen(function*() {
				const products = pgTable('products_56', {
					id: serial('id').primaryKey(),
					price: numeric('price').notNull(),
					cheap: boolean('cheap').notNull().default(false),
				});

				const db = yield* DB;
				yield* push(db, { products });

				yield* db.insert(products).values([
					{ price: '10.99' },
					{ price: '25.85' },
					{ price: '32.99' },
					{ price: '2.50' },
					{ price: '4.59' },
				]);

				const averagePrice = db
					.$with('average_price')
					.as(
						db
							.select({
								value: sql`avg(${products.price})`.as('value'),
							})
							.from(products),
					);

				const result = yield* db
					.with(averagePrice)
					.update(products)
					.set({
						cheap: true,
					})
					.where(lt(products.price, sql`(select * from ${averagePrice})`))
					.returning({
						id: products.id,
					});

				expect(result).toEqual([
					{ id: 1 },
					{ id: 4 },
					{ id: 5 },
				]);
			}));

		it.effect('with ... insert', () =>
			Effect.gen(function*() {
				const users = pgTable('users_57', {
					username: text('username').notNull(),
					admin: boolean('admin').notNull().default(false),
				});

				const db = yield* DB;
				yield* push(db, { users });

				const userCount = db
					.$with('user_count')
					.as(
						db
							.select({
								value: sql`count(*)`.as('value'),
							})
							.from(users),
					);

				const result = yield* db
					.with(userCount)
					.insert(users)
					.values([
						{ username: 'user1', admin: sql`((select * from ${userCount}) = 0)` },
					])
					.returning({
						admin: users.admin,
					});

				expect(result).toEqual([{ admin: true }]);
			}));

		it.effect('with ... delete', () =>
			Effect.gen(function*() {
				const orders = pgTable('orders_58', {
					id: serial('id').primaryKey(),
					region: text('region').notNull(),
					product: text('product').notNull(),
					amount: integer('amount').notNull(),
					quantity: integer('quantity').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { orders });

				yield* db.insert(orders).values([
					{ region: 'Europe', product: 'A', amount: 10, quantity: 1 },
					{ region: 'Europe', product: 'A', amount: 20, quantity: 2 },
					{ region: 'Europe', product: 'B', amount: 20, quantity: 2 },
					{ region: 'Europe', product: 'B', amount: 30, quantity: 3 },
					{ region: 'US', product: 'A', amount: 30, quantity: 3 },
					{ region: 'US', product: 'A', amount: 40, quantity: 4 },
					{ region: 'US', product: 'B', amount: 40, quantity: 4 },
					{ region: 'US', product: 'B', amount: 50, quantity: 5 },
				]);

				const averageAmount = db
					.$with('average_amount')
					.as(
						db
							.select({
								value: sql`avg(${orders.amount})`.as('value'),
							})
							.from(orders),
					);

				const result = yield* db
					.with(averageAmount)
					.delete(orders)
					.where(gt(orders.amount, sql`(select * from ${averageAmount})`))
					.returning({
						id: orders.id,
					});

				expect(result).toEqual([
					{ id: 6 },
					{ id: 7 },
					{ id: 8 },
				]);
			}));

		it.effect('partial join with alias', () =>
			Effect.gen(function*() {
				const users = pgTable('users_29', {
					id: serial('id' as string).primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				const customerAlias = alias(users, 'customer');

				yield* db.insert(users).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]);
				const result = yield* db
					.select({
						user: {
							id: users.id,
							name: users.name,
						},
						customer: {
							id: customerAlias.id,
							name: customerAlias.name,
						},
					})
					.from(users)
					.leftJoin(customerAlias, eq(customerAlias.id, 11))
					.where(eq(users.id, 10));

				expect(result).toEqual([
					{
						user: { id: 10, name: 'Ivan' },
						customer: { id: 11, name: 'Hans' },
					},
				]);
			}));

		it.effect('full join with alias', () =>
			Effect.gen(function*() {
				const users = pgTable('prefixed_users_30', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				const customers = alias(users, 'customer');

				yield* db.insert(users).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]);
				const result = yield* db
					.select()
					.from(users)
					.leftJoin(customers, eq(customers.id, 11))
					.where(eq(users.id, 10));

				expect(result).toEqual([{
					prefixed_users_30: {
						id: 10,
						name: 'Ivan',
					},
					customer: {
						id: 11,
						name: 'Hans',
					},
				}]);
			}));

		it.effect('select from alias', () =>
			Effect.gen(function*() {
				const users = pgTable('prefixed_users_31', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const db = yield* DB;
				yield* push(db, { users });

				const user = alias(users, 'user');
				const customers = alias(users, 'customer');

				yield* db.insert(users).values([{ id: 10, name: 'Ivan' }, { id: 11, name: 'Hans' }]);
				const result = yield* db
					.select()
					.from(user)
					.leftJoin(customers, eq(customers.id, 11))
					.where(eq(user.id, 10));

				expect(result).toEqual([{
					user: {
						id: 10,
						name: 'Ivan',
					},
					customer: {
						id: 11,
						name: 'Hans',
					},
				}]);
			}));

		it.effect('set operations (mixed) from query builder with subquery', () =>
			Effect.gen(function*() {
				const cities2Table = pgTable('cities_1', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const users2Table = pgTable('users2_1', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').references(() => cities2Table.id),
				});

				const db = yield* DB;
				yield* push(db, { cities2Table, users2Table });

				yield* db.insert(cities2Table).values([
					{ id: 1, name: 'New York' },
					{ id: 2, name: 'London' },
					{ id: 3, name: 'Tampa' },
				]);

				yield* db.insert(users2Table).values([
					{ id: 1, name: 'John', cityId: 1 },
					{ id: 2, name: 'Jane', cityId: 2 },
					{ id: 3, name: 'Jack', cityId: 3 },
					{ id: 4, name: 'Peter', cityId: 3 },
					{ id: 5, name: 'Ben', cityId: 2 },
					{ id: 6, name: 'Jill', cityId: 1 },
					{ id: 7, name: 'Mary', cityId: 2 },
					{ id: 8, name: 'Sally', cityId: 1 },
				]);

				const sq = db
					.select()
					.from(cities2Table).where(gt(cities2Table.id, 1)).as('sq');

				const result = yield* db
					.select()
					.from(cities2Table).except(
						({ unionAll }) =>
							unionAll(
								db.select().from(sq),
								db.select().from(cities2Table).where(eq(cities2Table.id, 2)),
							),
					);

				expect(result).toHaveLength(1);

				expect(result).toEqual([
					{ id: 1, name: 'New York' },
				]);

				let err: unknown;
				try {
					yield* db
						.select()
						.from(cities2Table).except(
							({ unionAll }) =>
								unionAll(
									db
										.select({ name: cities2Table.name, id: cities2Table.id })
										.from(cities2Table).where(gt(cities2Table.id, 1)),
									db.select().from(cities2Table).where(eq(cities2Table.id, 2)),
								),
						);
				} catch (error) {
					err = error;
				}

				expect(err).toBeInstanceOf(Error);
			}));

		it.effect('set operations (mixed all) as function', () =>
			Effect.gen(function*() {
				const cities2Table = pgTable('cities_2', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				const users2Table = pgTable('users2_2', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					cityId: integer('city_id').references(() => cities2Table.id),
				});

				const db = yield* DB;
				yield* push(db, { cities2Table, users2Table });

				yield* db.insert(cities2Table).values([
					{ id: 1, name: 'New York' },
					{ id: 2, name: 'London' },
					{ id: 3, name: 'Tampa' },
				]);

				yield* db.insert(users2Table).values([
					{ id: 1, name: 'John', cityId: 1 },
					{ id: 2, name: 'Jane', cityId: 2 },
					{ id: 3, name: 'Jack', cityId: 3 },
					{ id: 4, name: 'Peter', cityId: 3 },
					{ id: 5, name: 'Ben', cityId: 2 },
					{ id: 6, name: 'Jill', cityId: 1 },
					{ id: 7, name: 'Mary', cityId: 2 },
					{ id: 8, name: 'Sally', cityId: 1 },
				]);

				const result = yield* union(
					db
						.select({ id: users2Table.id, name: users2Table.name })
						.from(users2Table).where(eq(users2Table.id, 1)),
					except(
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table).where(gte(users2Table.id, 5)),
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table).where(eq(users2Table.id, 7)),
					),
					db
						.select().from(cities2Table).where(gt(cities2Table.id, 1)),
				).orderBy(asc(sql`id`));

				expect(result).toHaveLength(6);

				expect(result).toEqual([
					{ id: 1, name: 'John' },
					{ id: 2, name: 'London' },
					{ id: 3, name: 'Tampa' },
					{ id: 5, name: 'Ben' },
					{ id: 6, name: 'Jill' },
					{ id: 8, name: 'Sally' },
				]);

				let err: unknown;
				try {
					yield* union(
						db
							.select({ id: users2Table.id, name: users2Table.name })
							.from(users2Table).where(eq(users2Table.id, 1)),
						except(
							db
								.select({ id: users2Table.id, name: users2Table.name })
								.from(users2Table).where(gte(users2Table.id, 5)),
							db
								.select({ name: users2Table.name, id: users2Table.id })
								.from(users2Table).where(eq(users2Table.id, 7)),
						),
						db
							.select().from(cities2Table).where(gt(cities2Table.id, 1)),
					);
				} catch (error) {
					err = error;
				}

				expect(err).toBeInstanceOf(Error);
			}));

		it.effect('custom EffectLogger override - user provided logger takes precedence over default', () =>
			Effect.gen(function*() {
				const loggedQueries: Array<{ query: string; params: unknown[] }> = [];

				const customLogger: EffectLoggerShape = {
					logQuery: (query: string, params: unknown[]) =>
						Effect.sync(() => {
							loggedQueries.push({ query, params });
						}),
				};
				const customLoggerLayer = Layer.succeed(EffectLogger, customLogger);

				const db = yield* PgDrizzle.make({ relations }).pipe(
					Effect.provide(customLoggerLayer),
					Effect.provide(PgDrizzle.DefaultServices),
				);

				const users = pgTable('users_custom_logger', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				yield* push(db, { users });
				yield* db.insert(users).values({ name: 'John' });
				yield* db.select().from(users);

				expect(loggedQueries.length).toBeGreaterThanOrEqual(2);
				expect(loggedQueries.some((q) => q.query.toLowerCase().includes('insert'))).toBe(true);
				expect(loggedQueries.some((q) => q.query.toLowerCase().includes('select'))).toBe(true);
			}));

		it.effect('makeWithDefaults - convenience function that includes DefaultServices', () =>
			Effect.gen(function*() {
				const db = yield* PgDrizzle.makeWithDefaults({ relations });

				const users = pgTable('users_make_with_defaults', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
				});

				yield* push(db, { users });
				yield* db.insert(users).values({ name: 'Alice' });
				const result = yield* db.select().from(users);

				expect(result).toEqual([{ id: 1, name: 'Alice' }]);
			}));

		it.effect(
			'all types ~codecs~',
			() =>
				Effect.gen(function*() {
					const { en, allTypesTable } = makeAllTypes('all_types_cdc_ef', 'en_48');

					const db = yield* DB;
					yield* push(db, {
						en,
						allTypesTable,
					});

					yield* db.insert(allTypesTable).values(allTypesData);
					const session = (<any> db).session as PgEffectSession;

					const queryRes = yield* session.arrays<unknown[]>(db.select().from(allTypesTable).getSQL())
						.pipe(
							Effect.map((e) =>
								normalizeDataWithDbCodecs({
									db,
									columns: getColumns(allTypesTable),
									data: e,
									mode: 'query',
								})[0]
							),
						);

					const relDb = yield* createDB({ allTypesTable, ...boundsSchema }, (r) => ({
						...allTypesRelations(r),
						...boundsRelations(r),
					}));

					const { relationRes, rootRes } = yield* session.objects<AllTypes & { self: AllTypes[] }>(
						relDb.query.allTypesTable.findFirst({
							with: {
								self: true,
							},
						}).getSQL(),
					).pipe(Effect.map((e) => {
						const { self: relationRaw, ...rootRaw } = e[0]!;

						return {
							relationRes: normalizeDataWithDbCodecs({
								db,
								columns: getColumns(allTypesTable),
								data: relationRaw,
								mode: 'json',
							})[0]!,
							rootRes: normalizeDataWithDbCodecs({
								db,
								columns: getColumns(allTypesTable),
								data: [rootRaw],
								mode: 'query',
							})[0]!,
						};
					}));

					expect(queryRes).toStrictEqual(allTypesData);
					expect(relationRes).toStrictEqual(allTypesData);
					expect(rootRes).toStrictEqual(allTypesData);

					const context = yield* Effect.context<never>();
					yield* Effect.promise(() =>
						assertAllTypesUnions(relDb as any, allTypesTable, (query) => Effect.runPromiseWith(context)(query))
					);
					yield* Effect.promise(() =>
						assertAllTypesBounds(relDb as any, { run: (query) => Effect.runPromiseWith(context)(query), rqb: true })
					);
					yield* Effect.promise(() =>
						assertAllTypesNullArrayElements(relDb as any, {
							run: (query) => Effect.runPromiseWith(context)(query),
							rqb: true,
						})
					);
					yield* Effect.promise(() =>
						assertAllTypesTemporalBounds(relDb as any, {
							run: (query) => Effect.runPromiseWith(context)(query),
							rqb: true,
						})
					);
					yield* Effect.promise(() =>
						assertAllTypesEmptyArrays(relDb as any, allTypesTable, {
							run: (query) => Effect.runPromiseWith(context)(query),
							rqb: true,
						})
					);
				}),
		);

		it.effect('Mappers: - correct mappers enabled', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const jitDb = yield* createDB({}, () => ({}), true);

				const dialect: PgDialect = (<any> db).dialect;
				const jitDialect: PgDialect = (<any> jitDb).dialect;

				expect(dialect.mapperGenerators.relationalRows === makeDefaultRqbMapper).toStrictEqual(true);
				expect(dialect.mapperGenerators.rows === makeDefaultQueryMapper).toStrictEqual(true);
				expect(jitDialect.mapperGenerators.relationalRows === makeJitRqbMapper).toStrictEqual(true);
				expect(jitDialect.mapperGenerators.rows === makeJitQueryMapper).toStrictEqual(true);
			}));

		const mappersDate = new Date('2026-04-02T00:00:00.000Z');

		const jsonObjectUsers = [{
			id: 1,
			name: 'First',
			bio: null,
			createdAt: mappersDate,
			meta: { tags: ['a', 'b'] },
		}, {
			id: 2,
			name: 'Second',
			bio: 'About',
			createdAt: mappersDate,
			meta: null,
		}];

		const jsonObjectPosts = [
			{ id: 1, authorId: 1, title: 'P1' },
			{ id: 2, authorId: 1, title: 'P2' },
			{ id: 3, authorId: null, title: 'Orphan' },
		];

		for (const jit of [false, true]) {
			it.effect(`No nullification on non-joined table's all-null object${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('nullify1_users', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						city: t.text('city'),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { users });

					yield* db.insert(users).values({ name: 'John' });

					const res = yield* db.select({ id: users.id, meta: { bio: users.bio, city: users.city } }).from(users);

					expect(res).toStrictEqual([{ id: 1, meta: { bio: null, city: null } }]);
				}));

			it.effect(`Cross-table group never nullified${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const cities = pgTable('nullify2_cities', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
					}));
					const users = pgTable('nullify2_users', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						cityId: t.integer('city_id').references(() => cities.id),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { cities, users });

					yield* db.insert(cities).values([{ name: 'Paris' }]);
					yield* db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

					const res = yield* db
						.select({ id: users.id, g: { user: users.name, cityId: cities.id, cityName: cities.name } })
						.from(users)
						.leftJoin(cities, eq(users.cityId, cities.id))
						.orderBy(users.id);

					expect(res).toStrictEqual([
						{ id: 1, g: { user: 'John', cityId: 1, cityName: 'Paris' } },
						{ id: 2, g: { user: 'Jane', cityId: null, cityName: null } },
					]);

					const onlyJoinedSideNotNull = yield* db
						.select({ id: users.id, g: { bio: users.bio, cityId: cities.id } })
						.from(users)
						.leftJoin(cities, eq(users.cityId, cities.id))
						.orderBy(users.id);

					expect(onlyJoinedSideNotNull).toStrictEqual([
						{ id: 1, g: { bio: null, cityId: 1 } },
						{ id: 2, g: { bio: null, cityId: null } },
					]);
				}));

			it.effect(`SQL field groups are never nullified${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const cities = pgTable('nullify3_cities', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
					}));
					const users = pgTable('nullify3_users', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
						cityId: t.integer('city_id').references(() => cities.id),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { cities, users });

					yield* db.insert(cities).values([{ name: 'Paris' }]);
					yield* db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane' }]);

					const res = yield* db
						.select({
							id: users.id,
							calc: { user: sql<string>`upper(${users.name})`, city: sql<string | null>`upper(${cities.name})` },
						})
						.from(users)
						.leftJoin(cities, eq(users.cityId, cities.id))
						.orderBy(users.id);

					expect(res).toStrictEqual([
						{ id: 1, calc: { user: 'JOHN', city: 'PARIS' } },
						{ id: 2, calc: { user: 'JANE', city: null } },
					]);
				}));

			it.effect(`Nullify all-null group from from nullable join${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const cities = pgTable('nullify4_cities', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
						state: t.text('state'),
						zip: t.text('zip'),
					}));
					const users = pgTable('nullify4_users', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
						cityId: t.integer('city_id').references(() => cities.id),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { cities, users });

					yield* db.insert(cities).values([
						{ name: 'Paris', state: 'IDF', zip: '75' },
						{ name: 'London' },
					]);
					yield* db.insert(users).values([
						{ name: 'John', cityId: 1 },
						{ name: 'Jane', cityId: 2 },
						{ name: 'Jack' },
					]);

					const res = yield* db
						.select({ name: users.name, c: { state: cities.state, zip: cities.zip } })
						.from(users)
						.leftJoin(cities, eq(users.cityId, cities.id))
						.orderBy(users.id);

					expect(res).toStrictEqual([
						{ name: 'John', c: { state: 'IDF', zip: '75' } },
						{ name: 'Jane', c: null },
						{ name: 'Jack', c: null },
					]);
				}));

			it.effect(`Don't disregard added SQL field during join nullification${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const cities = pgTable('nullify5_cities', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
						state: t.text('state'),
					}));
					const users = pgTable('nullify5_users', (t) => ({
						id: t.serial('id').primaryKey(),
						name: t.text('name').notNull(),
						cityId: t.integer('city_id').references(() => cities.id),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { cities, users });

					yield* db.insert(cities).values([{ name: 'Paris', state: 'IDF' }, { name: 'London' }]);
					yield* db.insert(users).values([{ name: 'John', cityId: 1 }, { name: 'Jane', cityId: 2 }]);

					const res = yield* db
						.select({
							name: users.name,
							c: { state: cities.state, cityUpper: sql<string | null>`upper(${cities.name})` },
						})
						.from(users)
						.leftJoin(cities, eq(users.cityId, cities.id))
						.orderBy(users.id);

					// Jane's city (London) matched but has no `state`; the added `cityUpper` sql field is non-null, so
					// the all-null rule keeps the object rather than nullifying it on the lone column.
					expect(res).toStrictEqual([
						{ name: 'John', c: { state: 'IDF', cityUpper: 'PARIS' } },
						{ name: 'Jane', c: { state: null, cityUpper: 'LONDON' } },
					]);
				}));

			it.effect(`Mappers: deep nullification${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const db = yield* createDB({}, () => ({}), jit);
					yield* resetDeepNullification(db);
					yield* push(db, dnPushSchema);
					yield* runDeepNullification(db);
				}));

			it.effect(`Mappers: simple select - no rows${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('mappers_users_1', (t) => ({
						id: t.bigint('id', { mode: 'number' }).primaryKey(),
						name: t.text('name').notNull(),
						createdAt: t.timestamp('created_at', {
							withTimezone: true,
							mode: 'date',
						}).notNull(),
						isBanned: t.boolean('is_banned'),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { users });

					const result = yield* db.select().from(users);

					expect(result).toStrictEqual([]);
				}));

			it.effect(`Mappers: select - nothing to decode - text${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('mappers_users_2', (t) => ({
						id: t.bigint('id', { mode: 'number' }).primaryKey(),
						name: t.text('name').notNull(),
						createdAt: t.timestamp('created_at', {
							withTimezone: true,
							mode: 'date',
						}).notNull(),
						isBanned: t.boolean('is_banned'),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { users });

					yield* db.insert(users).values([{
						id: 1,
						name: 'First',
						createdAt: mappersDate,
					}]).returning();

					const selected = yield* db.select({ name: users.name }).from(users);

					expect(selected).toStrictEqual([{ name: 'First' }]);
				}));

			it.effect(`Mappers: select - nothing to decode - null${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('mappers_users_3', (t) => ({
						id: t.bigint('id', { mode: 'number' }).primaryKey(),
						name: t.text('name').notNull(),
						createdAt: t.timestamp('created_at', {
							withTimezone: true,
							mode: 'date',
						}).notNull(),
						isBanned: t.boolean('is_banned'),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { users });

					yield* db.insert(users).values([{
						id: 1,
						name: 'First',
						createdAt: mappersDate,
					}]).returning();

					const selected = yield* db.select({ isBanned: users.isBanned }).from(users);

					expect(selected).toStrictEqual([{ isBanned: null }]);
				}));

			it.effect(`Mappers: insert returning all + select + update returning + delete returning${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('mappers_users_4', (t) => ({
						id: t.bigint('id', { mode: 'number' }).primaryKey(),
						name: t.text('name').notNull(),
						createdAt: t.timestamp('created_at', {
							withTimezone: true,
							mode: 'date',
						}).notNull(),
						isBanned: t.boolean('is_banned'),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { users });

					const inserted = yield* db.insert(users).values([{
						id: 1,
						name: 'First',
						createdAt: mappersDate,
					}, {
						id: 2,
						name: 'Second',
						createdAt: mappersDate,
						isBanned: true,
					}, {
						id: 3,
						name: 'Third',
						createdAt: mappersDate,
					}]).returning();

					const selected = yield* db.select().from(users);

					const updated = yield* db.update(users).set({
						isBanned: false,
					}).where(eq(users.id, 2)).returning();

					const deleted = yield* db.delete(users).returning();

					expect(inserted).toStrictEqual([{
						id: 1,
						name: 'First',
						createdAt: mappersDate,
						isBanned: null,
					}, {
						id: 2,
						name: 'Second',
						createdAt: mappersDate,
						isBanned: true,
					}, {
						id: 3,
						name: 'Third',
						createdAt: mappersDate,
						isBanned: null,
					}]);
					expect(selected).toStrictEqual([{
						id: 1,
						name: 'First',
						createdAt: mappersDate,
						isBanned: null,
					}, {
						id: 2,
						name: 'Second',
						createdAt: mappersDate,
						isBanned: true,
					}, {
						id: 3,
						name: 'Third',
						createdAt: mappersDate,
						isBanned: null,
					}]);
					expect(updated).toStrictEqual([{
						id: 2,
						name: 'Second',
						createdAt: mappersDate,
						isBanned: false,
					}]);
					expect(deleted).toStrictEqual(expect.arrayContaining([{
						id: 1,
						name: 'First',
						createdAt: mappersDate,
						isBanned: null,
					}, {
						id: 2,
						name: 'Second',
						createdAt: mappersDate,
						isBanned: false,
					}, {
						id: 3,
						name: 'Third',
						createdAt: mappersDate,
						isBanned: null,
					}]));
				}));

			it.effect(`Mappers: select complex selections${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('mappers_users_5', (t) => ({
						id: t.bigint('id', { mode: 'number' }).primaryKey(),
						name: t.text('name').notNull(),
						createdAt: t.timestamp('created_at', {
							withTimezone: true,
							mode: 'date',
						}).notNull(),
						isBanned: t.boolean('is_banned'),
					}));

					const posts = pgTable('mappers_posts_1', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
						content: t.text('content'),
					}));

					const db = yield* createDB({}, () => ({}), jit);
					yield* push(db, { users, posts });

					yield* db.insert(users).values([{
						id: 1,
						name: 'First',
						createdAt: mappersDate,
					}, {
						id: 2,
						name: 'Second',
						createdAt: mappersDate,
						isBanned: true,
					}, {
						id: 3,
						name: 'Third',
						createdAt: mappersDate,
					}]).returning();
					yield* db.insert(posts).values({
						id: 1,
						authorId: 1,
						content: 'p1',
					});

					const selected1 = yield* db.select({ user: users, post: posts }).from(users).leftJoin(
						posts,
						eq(users.id, posts.authorId),
					);
					const selected2 = yield* db.select({ user: users, post: posts }).from(users).innerJoin(
						posts,
						eq(users.id, posts.authorId),
					);
					const selected3 = yield* db.select({
						userId: users.id,
						postId: posts.id,
						name: users.name,
						isBanned: users.isBanned,
						content: posts.content,
						createdAt: users.createdAt,
					}).from(users).leftJoin(
						posts,
						eq(users.id, posts.authorId),
					);
					const selected4 = yield* db.select({
						userId: users.id,
						postId: posts.id,
						name: users.name,
						isBanned: users.isBanned,
						content: posts.content,
						createdAt: users.createdAt,
					}).from(users).innerJoin(
						posts,
						eq(users.id, posts.authorId),
					);

					expect(selected1).toStrictEqual([{
						user: {
							id: 1,
							name: 'First',
							createdAt: mappersDate,
							isBanned: null,
						},
						post: {
							id: 1,
							authorId: 1,
							content: 'p1',
						},
					}, {
						user: {
							id: 2,
							name: 'Second',
							createdAt: mappersDate,
							isBanned: true,
						},
						post: null,
					}, {
						user: {
							id: 3,
							name: 'Third',
							createdAt: mappersDate,
							isBanned: null,
						},
						post: null,
					}]);
					expect(selected2).toStrictEqual([{
						user: {
							id: 1,
							name: 'First',
							createdAt: mappersDate,
							isBanned: null,
						},
						post: {
							id: 1,
							authorId: 1,
							content: 'p1',
						},
					}]);
					expect(selected3).toStrictEqual([
						{
							content: 'p1',
							createdAt: mappersDate,
							isBanned: null,
							name: 'First',
							postId: 1,
							userId: 1,
						},
						{
							content: null,
							createdAt: mappersDate,
							isBanned: true,
							name: 'Second',
							postId: null,
							userId: 2,
						},
						{
							content: null,
							createdAt: mappersDate,
							isBanned: null,
							name: 'Third',
							postId: null,
							userId: 3,
						},
					]);
					expect(selected4).toStrictEqual([
						{
							content: 'p1',
							createdAt: mappersDate,
							isBanned: null,
							name: 'First',
							postId: 1,
							userId: 1,
						},
					]);
				}));

			it.effect(`Mappers: relational${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('mappers_users_6', (t) => ({
						id: t.bigint('id', { mode: 'number' }).primaryKey(),
						name: t.text('name').notNull(),
						createdAt: t.timestamp('created_at', {
							withTimezone: true,
							mode: 'date',
						}).notNull(),
						isBanned: t.boolean('is_banned'),
					}));

					const posts = pgTable('mappers_posts_2', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.bigint('author_id', { mode: 'number' }).references(() => users.id),
						content: t.text('content'),
					}));

					const db = yield* createDB(
						{ users, posts },
						(r) => ({
							users: {
								post: r.one.posts({
									from: r.users.id,
									to: r.posts.authorId,
								}),
								posts: r.one.posts({
									from: r.users.id,
									to: r.posts.authorId,
								}),
							},
							posts: {
								author: r.one.users({
									from: r.posts.authorId,
									to: r.users.id,
								}),
								authors: r.many.users({
									from: r.posts.authorId,
									to: r.users.id,
								}),
							},
						}),
						jit,
					);
					yield* push(db, { users, posts });

					const empty1 = yield* db.query.users.findFirst();
					const empty2 = yield* db.query.users.findMany();

					expect(empty1).toStrictEqual(undefined);
					expect(empty2).toStrictEqual([]);

					yield* db.insert(users).values([{
						id: 1,
						name: 'First',
						createdAt: mappersDate,
					}, {
						id: 2,
						name: 'Second',
						createdAt: mappersDate,
						isBanned: true,
					}, {
						id: 3,
						name: 'Third',
						createdAt: mappersDate,
					}]).returning();
					yield* db.insert(posts).values({
						id: 1,
						authorId: 1,
						content: 'p1',
					});

					const simple1 = yield* db.query.users.findFirst();
					const simple2 = yield* db.query.users.findMany();

					expect(simple1).toStrictEqual(
						{
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
						},
					);
					expect(simple2).toStrictEqual([
						{
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
						},
						{
							createdAt: mappersDate,
							id: 2,
							isBanned: true,
							name: 'Second',
						},
						{
							createdAt: mappersDate,
							id: 3,
							isBanned: null,
							name: 'Third',
						},
					]);

					const extra1 = yield* db.query.users.findFirst({
						extras: {
							sql: sql`SELECT 1`.mapWith(Number),
							sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
						},
					});
					const extra2 = yield* db.query.users.findMany({
						extras: {
							sql: sql`SELECT 1`.mapWith(Number),
							sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
						},
					});

					expect(extra1).toStrictEqual(
						{
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
							sql: 1,
							sqlWrapper: 2,
						},
					);
					expect(extra2).toStrictEqual([
						{
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
							sql: 1,
							sqlWrapper: 2,
						},
						{
							createdAt: mappersDate,
							id: 2,
							isBanned: true,
							name: 'Second',
							sql: 1,
							sqlWrapper: 2,
						},
						{
							createdAt: mappersDate,
							id: 3,
							isBanned: null,
							name: 'Third',
							sql: 1,
							sqlWrapper: 2,
						},
					]);

					const nested1 = yield* db.query.users.findFirst({
						with: {
							post: {
								with: {
									author: {
										extras: {
											sql: sql`SELECT 1`.mapWith(Number),
											sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
										},
										where: {
											RAW: sql`false`,
										},
									},
									authors: {
										extras: {
											sql: sql`SELECT 1`.mapWith(Number),
											sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
										},
										where: {
											RAW: sql`false`,
										},
									},
								},
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
							},
							posts: {
								with: {
									author: {
										extras: {
											sql: sql`SELECT 1`.mapWith(Number),
											sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
										},
									},
									authors: {
										extras: {
											sql: sql`SELECT 1`.mapWith(Number),
											sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
										},
									},
								},
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
							},
						},
						extras: {
							sql: sql`SELECT 1`.mapWith(Number),
							sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
						},
					});
					const nested2 = yield* db.query.users.findMany({
						with: {
							post: {
								with: {
									author: {
										extras: {
											sql: sql`SELECT 1`.mapWith(Number),
											sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
										},
										where: {
											RAW: sql`false`,
										},
									},
									authors: {
										extras: {
											sql: sql`SELECT 1`.mapWith(Number),
											sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
										},
										where: {
											RAW: sql`false`,
										},
									},
								},
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
							},
							posts: {
								with: {
									author: {
										extras: {
											sql: sql`SELECT 1`.mapWith(Number),
											sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
										},
									},
									authors: {
										extras: {
											sql: sql`SELECT 1`.mapWith(Number),
											sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
										},
									},
								},
								extras: {
									sql: sql`SELECT 1`.mapWith(Number),
									sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
								},
							},
						},
						extras: {
							sql: sql`SELECT 1`.mapWith(Number),
							sqlWrapper: { getSQL: () => sql`SELECT 2`.mapWith(Number) },
						},
					});

					expect(nested1).toStrictEqual(
						{
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
							post: {
								author: null,
								authorId: 1,
								authors: [],
								content: 'p1',
								id: 1,
								sql: 1,
								sqlWrapper: 2,
							},
							posts: {
								author: {
									createdAt: mappersDate,
									id: 1,
									isBanned: null,
									name: 'First',
									sql: 1,
									sqlWrapper: 2,
								},
								authorId: 1,
								authors: [
									{
										createdAt: mappersDate,
										id: 1,
										isBanned: null,
										name: 'First',
										sql: 1,
										sqlWrapper: 2,
									},
								],
								content: 'p1',
								id: 1,
								sql: 1,
								sqlWrapper: 2,
							},
							sql: 1,
							sqlWrapper: 2,
						},
					);
					expect(nested2).toStrictEqual([
						{
							createdAt: mappersDate,
							id: 1,
							isBanned: null,
							name: 'First',
							post: {
								author: null,
								authorId: 1,
								authors: [],
								content: 'p1',
								id: 1,
								sql: 1,
								sqlWrapper: 2,
							},
							posts: {
								author: {
									createdAt: mappersDate,
									id: 1,
									isBanned: null,
									name: 'First',
									sql: 1,
									sqlWrapper: 2,
								},
								authorId: 1,
								authors: [
									{
										createdAt: mappersDate,
										id: 1,
										isBanned: null,
										name: 'First',
										sql: 1,
										sqlWrapper: 2,
									},
								],
								content: 'p1',
								id: 1,
								sql: 1,
								sqlWrapper: 2,
							},
							sql: 1,
							sqlWrapper: 2,
						},
						{
							createdAt: mappersDate,
							id: 2,
							isBanned: true,
							name: 'Second',
							post: null,
							posts: null,
							sql: 1,
							sqlWrapper: 2,
						},
						{
							createdAt: mappersDate,
							id: 3,
							isBanned: null,
							name: 'Third',
							post: null,
							posts: null,
							sql: 1,
							sqlWrapper: 2,
						},
					]);
				}));

			it.effect(`Mappers - JsonObject: field kinds${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('jo_kinds_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('jo_kinds_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const res = yield* db.select({
						id: users.id,
						object: sql.jsonObject({
							id: users.id,
							name: users.name,
							bio: users.bio,
							createdAt: users.createdAt,
							meta: users.meta,
							upperName: sql<string>`upper(${users.name})`.as('upper_name'),
							doubleId: sql`${users.id} * 2`.mapWith(Number),
							mappedCreatedAt: sql`${users.createdAt}`.mapWith(users.createdAt),
							postCount: db.select({ count: count().as('count') }).from(posts).where(eq(posts.authorId, users.id)).as(
								'post_count',
							),
							nested: sql.jsonObject({
								createdAt: users.createdAt,
								deeper: sql.jsonObject({ name: users.name, meta: users.meta }),
							}),
						}),
						aliased: sql.jsonObject({ name: users.name, createdAt: users.createdAt }).as('aliased'),
						table: sql.jsonObject(users),
					}).from(users).orderBy(users.id);

					expectTypeOf(res).toEqualTypeOf<{
						id: number;
						object: {
							id: number;
							name: string;
							bio: string | null;
							createdAt: Date;
							meta: { tags: string[] } | null;
							upperName: string;
							doubleId: number;
							mappedCreatedAt: Date;
							postCount: number | null;
							nested: {
								createdAt: Date;
								deeper: { name: string; meta: { tags: string[] } | null };
							};
						};
						aliased: { name: string; createdAt: Date };
						table: {
							id: number;
							name: string;
							bio: string | null;
							createdAt: Date;
							meta: { tags: string[] } | null;
						};
					}[]>();

					expect(res).toStrictEqual([{
						id: 1,
						object: {
							id: 1,
							name: 'First',
							bio: null,
							createdAt: mappersDate,
							meta: { tags: ['a', 'b'] },
							upperName: 'FIRST',
							doubleId: 2,
							mappedCreatedAt: mappersDate,
							postCount: 2,
							nested: {
								createdAt: mappersDate,
								deeper: { name: 'First', meta: { tags: ['a', 'b'] } },
							},
						},
						aliased: { name: 'First', createdAt: mappersDate },
						table: jsonObjectUsers[0]!,
					}, {
						id: 2,
						object: {
							id: 2,
							name: 'Second',
							bio: 'About',
							createdAt: mappersDate,
							meta: null,
							upperName: 'SECOND',
							doubleId: 4,
							mappedCreatedAt: mappersDate,
							postCount: 0,
							nested: {
								createdAt: mappersDate,
								deeper: { name: 'Second', meta: null },
							},
						},
						aliased: { name: 'Second', createdAt: mappersDate },
						table: jsonObjectUsers[1]!,
					}]);

					const empty = yield* db.select({
						empty: sql.jsonObject({}),
						nested: sql.jsonObject({ empty: sql.jsonObject({}) }),
						inArray: sql.jsonArray(sql.jsonObject({})),
					}).from(users).where(eq(users.id, 1));

					expectTypeOf(empty).toEqualTypeOf<{ empty: {}; nested: { empty: {} }; inArray: {}[] }[]>();
					expect(empty).toStrictEqual([{ empty: {}, nested: { empty: {} }, inArray: [{}] }]);

					// Aggregates in objects are computed over the query's groups
					const aggregated = yield* db.select({
						id: users.id,
						stats: sql.jsonObject({ count: count(posts.id), titles: sql.jsonArray(posts.title) }),
					}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).orderBy(users.id);

					expectTypeOf(aggregated).toEqualTypeOf<
						{ id: number; stats: { count: number; titles: (string | null)[] } }[]
					>();
					// Order of aggregated elements is up to the database
					expect(aggregated.map((row) => ({ ...row, stats: { ...row.stats, titles: [...row.stats.titles].sort() } })))
						.toStrictEqual([
							{ id: 1, stats: { count: 2, titles: ['P1', 'P2'] } },
							{ id: 2, stats: { count: 0, titles: [null] } },
						]);

					// Legacy custom column JSON api, used both directly and as a decoder of an expression
					const customText = customType<{ data: string; driverData: string; jsonData: string }>({
						dataType: () => 'text',
						forJsonSelect: (identifier, sql) => sql`upper(${identifier})`,
						fromJson: (value) => `json:${value}`,
					});
					const customs = pgTable('jo_kinds_custom', { value: customText('value').notNull() });

					yield* push(db, { customs });
					yield* db.insert(customs).values({ value: 'nick' });

					const customRes = yield* db.select({
						plain: customs.value,
						object: sql.jsonObject({
							direct: customs.value,
							mapped: sql`${customs.value}`.mapWith(customs.value),
						}),
					}).from(customs);

					expectTypeOf(customRes).toEqualTypeOf<{ plain: string; object: { direct: string; mapped: string } }[]>();
					expect(customRes).toStrictEqual([{ plain: 'nick', object: { direct: 'json:NICK', mapped: 'json:NICK' } }]);
				}));

			it.effect(`Mappers - JsonObject: join nullability${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('jo_joins_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('jo_joins_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const left = yield* db.select({
						post: sql.jsonObject({ id: posts.id, title: posts.title }),
						author: sql.jsonObject({ id: users.id, name: users.name, bio: users.bio }),
						aliased: sql.jsonObject({ name: users.name, createdAt: users.createdAt }).as('aliased'),
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(left).toEqualTypeOf<{
						post: { id: number; title: string };
						author: { id: number | null; name: string | null; bio: string | null };
						aliased: { name: string | null; createdAt: Date | null };
					}[]>();

					expect(left).toStrictEqual([{
						post: { id: 1, title: 'P1' },
						author: { id: 1, name: 'First', bio: null },
						aliased: { name: 'First', createdAt: mappersDate },
					}, {
						post: { id: 2, title: 'P2' },
						author: { id: 1, name: 'First', bio: null },
						aliased: { name: 'First', createdAt: mappersDate },
					}, {
						post: { id: 3, title: 'Orphan' },
						author: { id: null, name: null, bio: null },
						aliased: { name: null, createdAt: null },
					}]);

					const right = yield* db.select({
						post: sql.jsonObject({ id: posts.id, title: posts.title }),
						author: sql.jsonObject({ id: users.id, name: users.name }),
					}).from(posts).rightJoin(users, eq(users.id, posts.authorId)).orderBy(users.id, posts.id);

					expectTypeOf(right).toEqualTypeOf<{
						post: { id: number | null; title: string | null };
						author: { id: number; name: string };
					}[]>();

					expect(right).toStrictEqual([{
						post: { id: 1, title: 'P1' },
						author: { id: 1, name: 'First' },
					}, {
						post: { id: 2, title: 'P2' },
						author: { id: 1, name: 'First' },
					}, {
						post: { id: null, title: null },
						author: { id: 2, name: 'Second' },
					}]);

					const inner = yield* db.select({
						post: sql.jsonObject({ title: posts.title }),
						author: sql.jsonObject({ name: users.name }),
					}).from(posts).innerJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(inner).toEqualTypeOf<{
						post: { title: string };
						author: { name: string };
					}[]>();

					expect(inner).toStrictEqual([
						{ post: { title: 'P1' }, author: { name: 'First' } },
						{ post: { title: 'P2' }, author: { name: 'First' } },
					]);

					const full = yield* db.select({
						post: sql.jsonObject({ title: posts.title }),
						author: sql.jsonObject({ name: users.name }),
					}).from(posts).fullJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id, users.id);

					expectTypeOf(full).toEqualTypeOf<{
						post: { title: string | null };
						author: { name: string | null };
					}[]>();

					expect(full).toStrictEqual([
						{ post: { title: 'P1' }, author: { name: 'First' } },
						{ post: { title: 'P2' }, author: { name: 'First' } },
						{ post: { title: 'Orphan' }, author: { name: null } },
						{ post: { title: null }, author: { name: 'Second' } },
					]);
				}));

			it.effect(`Mappers - JsonObject: automatic selection${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('jo_auto_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('jo_auto_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const sq = db.select({
						id: users.id,
						profile: sql.jsonObject({ name: users.name, createdAt: users.createdAt, meta: users.meta }).as('profile'),
					}).from(users).as('sq');

					const fromSubquery = yield* db.select().from(sq).orderBy(sq.id);

					expectTypeOf(fromSubquery).toEqualTypeOf<{
						id: number;
						profile: { name: string; createdAt: Date; meta: { tags: string[] } | null };
					}[]>();

					expect(fromSubquery).toStrictEqual([
						{ id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
						{ id: 2, profile: { name: 'Second', createdAt: mappersDate, meta: null } },
					]);

					const joined = yield* db.select().from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(joined).toEqualTypeOf<{
						jo_auto_posts: { id: number; authorId: number | null; title: string };
						sq: {
							id: number;
							profile: { name: string; createdAt: Date; meta: { tags: string[] } | null };
						} | null;
					}[]>();

					expect(joined).toStrictEqual([{
						jo_auto_posts: jsonObjectPosts[0]!,
						sq: { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
					}, {
						jo_auto_posts: jsonObjectPosts[1]!,
						sq: { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } },
					}, {
						jo_auto_posts: jsonObjectPosts[2]!,
						sq: null,
					}]);
				}));

			// https://github.com/drizzle-team/drizzle-orm/issues/1421
			it.effect(`Mappers: SQL fields of joined subquery are nullable with it${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('sql_null_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('sql_null_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));
					const view = pgView('sql_null_view').as((qb) =>
						qb.select({
							id: users.id,
							upper: sql<string>`upper(${users.name})`.as('upper'),
							group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
							object: sql.jsonObject({ upper: sql<string>`upper(${users.name})`.as('upper') }).as('object'),
						}).from(users)
					);

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts, view });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const sq = db.select({
						id: users.id,
						upper: sql<string>`upper(${users.name})`.as('upper'),
						mapped: sql`${users.id}`.mapWith(Number).as('mapped'),
						group: { upper: sql<string>`upper(${users.name})`.as('group_upper') },
					}).from(users).as('sq');

					const left = yield* db.select({
						title: posts.title,
						upper: sq.upper,
						mapped: sq.mapped,
						group: sq.group,
						object: sql.jsonObject({ upper: sq.upper }),
					}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(left).toEqualTypeOf<{
						title: string;
						upper: string | null;
						mapped: number | null;
						group: { upper: string } | null;
						object: { upper: string | null };
					}[]>();

					const first = { upper: 'FIRST', mapped: 1, group: { upper: 'FIRST' }, object: { upper: 'FIRST' } };
					expect(left).toStrictEqual([
						{ title: 'P1', ...first },
						{ title: 'P2', ...first },
						{ title: 'Orphan', upper: null, mapped: null, group: null, object: { upper: null } },
					]);

					// Fields reselected by another subquery keep their nullability
					const reselected = db.select({ id: posts.id, upper: sq.upper, group: sq.group }).from(posts).leftJoin(
						sq,
						eq(sq.id, posts.authorId),
					).as('reselected');

					const fromReselected = yield* db.select().from(reselected).orderBy(reselected.id);

					expectTypeOf(fromReselected).toEqualTypeOf<
						{ id: number; upper: string | null; group: { upper: string | null } }[]
					>();
					expect(fromReselected).toStrictEqual([
						{ id: 1, upper: 'FIRST', group: { upper: 'FIRST' } },
						{ id: 2, upper: 'FIRST', group: { upper: 'FIRST' } },
						{ id: 3, upper: null, group: { upper: null } },
					]);

					// https://github.com/drizzle-team/drizzle-orm/issues/6703
					// Fields of aliased views are referenced through the alias
					const aliasedView = alias(view, 'aliased_view');
					const fromAliasedView = yield* db.select({
						title: posts.title,
						upper: aliasedView.upper,
						group: aliasedView.group,
						object: aliasedView.object,
					}).from(posts).leftJoin(aliasedView, eq(aliasedView.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(fromAliasedView).toEqualTypeOf<{
						title: string;
						upper: string | null;
						group: { upper: string } | null;
						object: { upper: string } | null;
					}[]>();
					const viewFirst = { upper: 'FIRST', group: { upper: 'FIRST' }, object: { upper: 'FIRST' } };
					expect(fromAliasedView).toStrictEqual([
						{ title: 'P1', ...viewFirst },
						{ title: 'P2', ...viewFirst },
						{ title: 'Orphan', upper: null, group: null, object: null },
					]);
				}));

			it.effect(`Mappers: nullability of nested selections${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('nest_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('nest_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));
					const view = pgView('nest_view').as((qb) =>
						qb.select({
							id: posts.id,
							post: { title: posts.title },
							author: { name: users.name, bio: users.bio },
							computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
						}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
					);
					const jsonView = pgView('nest_json_view').as((qb) =>
						qb.select({
							id: posts.id,
							post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
							author: {
								name: users.name,
								profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile'),
							},
						}).from(posts).leftJoin(users, eq(users.id, posts.authorId))
					);
					const deepView = pgView('nest_deep_view').as((qb) => {
						const base = qb.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as(
							'base',
						);
						const sq = qb.select({
							id: posts.id,
							post: { title: posts.title },
							author: { name: users.name, bio: users.bio },
							computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
						}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

						return qb.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.baseId} + 1`));
					});

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts, view, jsonView, deepView });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					// Groups of plain selects are nullable as a whole when their source-bound fields come from one outer-joined table
					const plain = yield* db.select({
						post: { id: posts.id, title: posts.title },
						author: { name: users.name, bio: users.bio },
						mixed: { title: posts.title, name: users.name },
						computed: { upper: sql<string>`upper(${posts.title})` },
						aliased: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
						// in-place `sql` is assumed to belong to group's source - with data on a join miss it's a mistake in the query,
						// such row is passed through as is
						authorComputed: { name: users.name, upper: sql<string>`upper(${posts.title})` },
						// in-place `sql` that is `null` together with joined columns nullifies the group
						authorNullable: { name: users.name, upper: sql<string | null>`upper(${users.name})` },
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(plain).toEqualTypeOf<{
						post: { id: number; title: string };
						author: { name: string; bio: string | null } | null;
						mixed: { title: string; name: string | null };
						computed: { upper: string };
						aliased: { upper: string };
						authorComputed: { name: string; upper: string } | null;
						authorNullable: { name: string; upper: string | null } | null;
					}[]>();
					expect(plain).toStrictEqual([{
						post: { id: 1, title: 'P1' },
						author: { name: 'First', bio: null },
						mixed: { title: 'P1', name: 'First' },
						computed: { upper: 'P1' },
						aliased: { upper: 'P1' },
						authorComputed: { name: 'First', upper: 'P1' },
						authorNullable: { name: 'First', upper: 'FIRST' },
					}, {
						post: { id: 2, title: 'P2' },
						author: { name: 'First', bio: null },
						mixed: { title: 'P2', name: 'First' },
						computed: { upper: 'P2' },
						aliased: { upper: 'P2' },
						authorComputed: { name: 'First', upper: 'P2' },
						authorNullable: { name: 'First', upper: 'FIRST' },
					}, {
						post: { id: 3, title: 'Orphan' },
						author: null,
						mixed: { title: 'Orphan', name: null },
						computed: { upper: 'ORPHAN' },
						aliased: { upper: 'ORPHAN' },
						authorComputed: { name: null, upper: 'ORPHAN' },
						authorNullable: null,
					}]);

					const inner = yield* db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts)
						.innerJoin(
							users,
							eq(users.id, posts.authorId),
						).orderBy(posts.id);

					expectTypeOf(inner).toEqualTypeOf<{ post: { title: string }; author: { name: string } }[]>();
					expect(inner).toStrictEqual([
						{ post: { title: 'P1' }, author: { name: 'First' } },
						{ post: { title: 'P2' }, author: { name: 'First' } },
					]);

					const right = yield* db.select({ post: { title: posts.title }, author: { name: users.name } }).from(posts)
						.rightJoin(
							users,
							eq(users.id, posts.authorId),
						).orderBy(users.id, posts.id);

					expectTypeOf(right).toEqualTypeOf<{ post: { title: string } | null; author: { name: string } }[]>();
					expect(right).toStrictEqual([
						{ post: { title: 'P1' }, author: { name: 'First' } },
						{ post: { title: 'P2' }, author: { name: 'First' } },
						{ post: null, author: { name: 'Second' } },
					]);

					type NestedRow = {
						id: number;
						post: { title: string };
						author: { name: string | null; bio: string | null };
						computed: { upper: string };
					};
					const first: NestedRow = {
						id: 1,
						post: { title: 'P1' },
						author: { name: 'First', bio: null },
						computed: { upper: 'P1' },
					};
					const second: NestedRow = {
						id: 2,
						post: { title: 'P2' },
						author: { name: 'First', bio: null },
						computed: { upper: 'P2' },
					};
					const orphan: NestedRow = {
						id: 3,
						post: { title: 'Orphan' },
						author: { name: null, bio: null },
						computed: { upper: 'ORPHAN' },
					};
					const rows = [first, second, orphan];
					// Groups projected from a source outer-joined to `posts` by `id + 1`: matched with inner match, matched with inner miss, missed
					const matched = { author: { name: 'First', bio: null }, computed: { upper: 'P2' } };
					const innerMiss = { author: null, computed: { upper: 'ORPHAN' } };
					const missed = { author: null, computed: null };
					const projected = [matched, innerMiss, missed];
					const base = db.select({ id: posts.id }).from(posts).as('base');

					// Groups nested inside a subquery aren't nullable as a whole when it's selected
					const sq = db.select({
						id: posts.id,
						post: { title: posts.title },
						author: { name: users.name, bio: users.bio },
						computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

					const fromSq = yield* db.select().from(sq).orderBy(sq.id);

					expectTypeOf(fromSq).toEqualTypeOf<NestedRow[]>();
					expect(fromSq).toStrictEqual(rows);

					const joinedSq = yield* db.select().from(base).leftJoin(sq, eq(sq.id, sql`${base.id} + 1`)).orderBy(base.id);

					expectTypeOf(joinedSq).toEqualTypeOf<{ base: { id: number }; sq: NestedRow | null }[]>();
					expect(joinedSq).toStrictEqual([
						{ base: { id: 1 }, sq: second },
						{ base: { id: 2 }, sq: orphan },
						{ base: { id: 3 }, sq: null },
					]);

					// Groups projected from an outer-joined subquery are nullable with it - in-place `sql` with data on a miss is passed through as is
					const sqGroups = yield* db.select({
						post: sq.post,
						author: sq.author,
						computed: sq.computed,
						mixed: { title: posts.title, name: sq.author.name },
						withSql: { title: sq.post.title, label: sql<string>`'label'` },
					}).from(posts).leftJoin(sq, eq(sq.id, sql`${posts.id} + 1`)).orderBy(posts.id);

					expectTypeOf(sqGroups).toEqualTypeOf<{
						post: { title: string } | null;
						author: { name: string | null; bio: string | null } | null;
						computed: { upper: string } | null;
						mixed: { title: string; name: string | null };
						withSql: { title: string; label: string } | null;
					}[]>();
					expect(sqGroups).toStrictEqual([
						{
							post: { title: 'P2' },
							...matched,
							mixed: { title: 'P1', name: 'First' },
							withSql: { title: 'P2', label: 'label' },
						},
						{
							post: { title: 'Orphan' },
							...innerMiss,
							mixed: { title: 'P2', name: null },
							withSql: { title: 'Orphan', label: 'label' },
						},
						{ post: null, ...missed, mixed: { title: 'Orphan', name: null }, withSql: { title: null, label: 'label' } },
					]);

					const innerSqGroups = yield* db.select({ author: sq.author, computed: sq.computed }).from(posts).innerJoin(
						sq,
						eq(sq.id, sql`${posts.id} + 1`),
					).orderBy(posts.id);

					expectTypeOf(innerSqGroups).toEqualTypeOf<
						{ author: { name: string | null; bio: string | null }; computed: { upper: string } }[]
					>();
					expect(innerSqGroups).toStrictEqual([
						{ author: { name: 'First', bio: null }, computed: { upper: 'P2' } },
						{ author: { name: null, bio: null }, computed: { upper: 'ORPHAN' } },
					]);

					// Groups reselected by another subquery keep nullability per field
					const reselected = db.select({ id: posts.id, author: sq.author, computed: sq.computed }).from(posts).leftJoin(
						sq,
						eq(sq.id, sql`${posts.id} + 1`),
					).as('reselected');

					const fromReselected = yield* db.select().from(reselected).orderBy(reselected.id);

					expectTypeOf(fromReselected).toEqualTypeOf<
						{ id: number; author: { name: string | null; bio: string | null }; computed: { upper: string | null } }[]
					>();
					expect(fromReselected).toStrictEqual([
						{ id: 1, author: { name: 'First', bio: null }, computed: { upper: 'P2' } },
						{ id: 2, author: { name: null, bio: null }, computed: { upper: 'ORPHAN' } },
						{ id: 3, author: { name: null, bio: null }, computed: { upper: null } },
					]);

					// CTEs
					const cte = db.$with('cte').as(
						db.select({
							id: posts.id,
							post: { title: posts.title },
							author: { name: users.name, bio: users.bio },
							computed: { upper: sql<string>`upper(${posts.title})`.as('ns_upper') },
						}).from(posts).leftJoin(users, eq(users.id, posts.authorId)),
					);

					const fromCte = yield* db.with(cte).select().from(cte).orderBy(cte.id);

					expectTypeOf(fromCte).toEqualTypeOf<NestedRow[]>();
					expect(fromCte).toStrictEqual(rows);

					const cteGroups = yield* db.with(cte).select({ author: cte.author, computed: cte.computed }).from(posts)
						.leftJoin(
							cte,
							eq(cte.id, sql`${posts.id} + 1`),
						).orderBy(posts.id);

					expectTypeOf(cteGroups).toEqualTypeOf<
						{ author: { name: string | null; bio: string | null } | null; computed: { upper: string } | null }[]
					>();
					expect(cteGroups).toStrictEqual(projected);

					// Views
					const fromView = yield* db.select().from(view).orderBy(view.id);

					expectTypeOf(fromView).toEqualTypeOf<NestedRow[]>();
					expect(fromView).toStrictEqual(rows);

					const aliasedView = alias(view, 'nested_view');
					const joinedView = yield* db.select().from(base).leftJoin(
						aliasedView,
						eq(aliasedView.id, sql`${base.id} + 1`),
					).orderBy(
						base.id,
					);

					expectTypeOf(joinedView).toEqualTypeOf<{ base: { id: number }; nested_view: NestedRow | null }[]>();
					expect(joinedView).toStrictEqual([
						{ base: { id: 1 }, nested_view: second },
						{ base: { id: 2 }, nested_view: orphan },
						{ base: { id: 3 }, nested_view: null },
					]);

					const viewGroups = yield* db.select({ author: view.author, computed: view.computed }).from(posts).leftJoin(
						view,
						eq(view.id, sql`${posts.id} + 1`),
					).orderBy(posts.id);
					const aliasedViewGroups = yield* db.select({ author: aliasedView.author, computed: aliasedView.computed })
						.from(posts)
						.leftJoin(aliasedView, eq(aliasedView.id, sql`${posts.id} + 1`)).orderBy(posts.id);

					expectTypeOf(viewGroups).toEqualTypeOf<
						{ author: { name: string | null; bio: string | null } | null; computed: { upper: string } | null }[]
					>();
					expectTypeOf(aliasedViewGroups).toEqualTypeOf<typeof viewGroups>();
					expect(viewGroups).toStrictEqual(projected);
					expect(aliasedViewGroups).toStrictEqual(projected);

					// JSON fields in groups - in-place ones return objects of `null`s on a miss, so their groups are never `null` as a whole,
					// fields are nullable with their sources; ones from an outer-joined source are nullable with it
					const plainJson = yield* db.select({
						author: { name: users.name, profile: sql.jsonObject({ name: users.name, bio: users.bio }) },
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(plainJson).toEqualTypeOf<
						{ author: { name: string | null; profile: { name: string | null; bio: string | null } } }[]
					>();
					expect(plainJson).toStrictEqual([
						{ author: { name: 'First', profile: { name: 'First', bio: null } } },
						{ author: { name: 'First', profile: { name: 'First', bio: null } } },
						{ author: { name: null, profile: { name: null, bio: null } } },
					]);

					type JsonGroups = {
						post: { title: string; meta: { id: number; title: string } } | null;
						author: { name: string | null; profile: { name: string | null; bio: string | null } } | null;
						profile: { name: string | null; bio: string | null } | null;
						withJson: { title: string | null; extra: { id: number } };
					};
					// Same order as `projected`: matched with inner match, matched with inner miss, missed - `withJson` with in-place `extra` is never `null`
					const jsonProjected = [{
						post: { title: 'P2', meta: { id: 2, title: 'P2' } },
						author: { name: 'First', profile: { name: 'First', bio: null } },
						profile: { name: 'First', bio: null },
						withJson: { title: 'P2', extra: { id: 1 } },
					}, {
						post: { title: 'Orphan', meta: { id: 3, title: 'Orphan' } },
						author: { name: null, profile: { name: null, bio: null } },
						profile: { name: null, bio: null },
						withJson: { title: 'Orphan', extra: { id: 2 } },
					}, {
						post: null,
						author: null,
						profile: null,
						withJson: { title: null, extra: { id: 3 } },
					}];

					const jsonSq = db.select({
						id: posts.id,
						post: { title: posts.title, meta: sql.jsonObject({ id: posts.id, title: posts.title }).as('ns_meta') },
						author: {
							name: users.name,
							profile: sql.jsonObject({ name: users.name, bio: users.bio }).as('ns_profile'),
						},
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('json_sq');
					const sqJsonGroups = yield* db.select({
						post: jsonSq.post,
						author: jsonSq.author,
						profile: jsonSq.author.profile,
						withJson: { title: jsonSq.post.title, extra: sql.jsonObject({ id: posts.id }) },
					}).from(posts).leftJoin(jsonSq, eq(jsonSq.id, sql`${posts.id} + 1`)).orderBy(posts.id);

					expectTypeOf(sqJsonGroups).toEqualTypeOf<JsonGroups[]>();
					expect(sqJsonGroups).toStrictEqual(jsonProjected);

					const viewJsonGroups = yield* db.select({
						post: jsonView.post,
						author: jsonView.author,
						profile: jsonView.author.profile,
						withJson: { title: jsonView.post.title, extra: sql.jsonObject({ id: posts.id }) },
					}).from(posts).leftJoin(jsonView, eq(jsonView.id, sql`${posts.id} + 1`)).orderBy(posts.id);
					const aliasedJsonView = alias(jsonView, 'nested_json_view');
					const aliasedViewJsonGroups = yield* db.select({
						post: aliasedJsonView.post,
						author: aliasedJsonView.author,
						profile: aliasedJsonView.author.profile,
						withJson: { title: aliasedJsonView.post.title, extra: sql.jsonObject({ id: posts.id }) },
					}).from(posts).leftJoin(aliasedJsonView, eq(aliasedJsonView.id, sql`${posts.id} + 1`)).orderBy(posts.id);

					expectTypeOf(viewJsonGroups).toEqualTypeOf<JsonGroups[]>();
					expectTypeOf(aliasedViewJsonGroups).toEqualTypeOf<JsonGroups[]>();
					expect(viewJsonGroups).toStrictEqual(jsonProjected);
					expect(aliasedViewJsonGroups).toStrictEqual(jsonProjected);

					// Deeply nested selections - selecting a joined subquery as a whole nests its groups in a group keyed by its alias,
					// inference and mapping support any depth, explicit selections are one level deep
					type DeepRow = {
						id: number | null;
						post: { title: string | null };
						author: { name: string | null; bio: string | null };
						computed: { upper: string | null };
					};
					type DeepOuterRow = { base: { baseId: number }; sq: DeepRow };
					type DeepGroups = {
						post: { title: string | null } | null;
						author: { name: string | null; bio: string | null } | null;
						title: string | null;
						mixed: { title: string; sqTitle: string | null };
					};
					const deepMissed: DeepRow = {
						id: null,
						post: { title: null },
						author: { name: null, bio: null },
						computed: { upper: null },
					};
					const deepRows: DeepOuterRow[] = [
						{ base: { baseId: 1 }, sq: second },
						{ base: { baseId: 2 }, sq: orphan },
						{ base: { baseId: 3 }, sq: deepMissed },
					];
					// Same order as `projected`: matched with inner match, matched with inner miss, missed
					const deepProjected: DeepGroups[] = [
						{ post: { title: 'Orphan' }, author: null, title: 'Orphan', mixed: { title: 'P1', sqTitle: 'Orphan' } },
						{ post: null, author: null, title: null, mixed: { title: 'P2', sqTitle: null } },
						{ post: null, author: null, title: null, mixed: { title: 'Orphan', sqTitle: null } },
					];
					const outerPosts = alias(posts, 'outer_posts');
					const deepBase = db.select({ baseId: sql<number>`${posts.id}`.mapWith(Number).as('base_id') }).from(posts).as(
						'base',
					);

					const outer = db.select().from(deepBase).leftJoin(sq, eq(sq.id, sql`${deepBase.baseId} + 1`)).as('outer');
					const fromOuter = yield* db.select().from(outer).orderBy(outer.base.baseId);

					expectTypeOf(fromOuter).toEqualTypeOf<DeepOuterRow[]>();
					expect(fromOuter).toStrictEqual(deepRows);

					const joinedOuter = yield* db.select().from(outerPosts).leftJoin(
						outer,
						eq(outer.base.baseId, sql`${outerPosts.id} + 1`),
					)
						.orderBy(outerPosts.id);

					expectTypeOf(joinedOuter).toEqualTypeOf<
						{ outer_posts: typeof posts.$inferSelect; outer: DeepOuterRow | null }[]
					>();
					expect(joinedOuter).toStrictEqual([
						{ outer_posts: { id: 1, authorId: 1, title: 'P1' }, outer: { base: { baseId: 2 }, sq: orphan } },
						{ outer_posts: { id: 2, authorId: 1, title: 'P2' }, outer: { base: { baseId: 3 }, sq: deepMissed } },
						{ outer_posts: { id: 3, authorId: null, title: 'Orphan' }, outer: null },
					]);

					const outerGroups = yield* db.select({
						post: outer.sq.post,
						author: outer.sq.author,
						title: outer.sq.post.title,
						mixed: { title: outerPosts.title, sqTitle: outer.sq.post.title },
					}).from(outerPosts).leftJoin(outer, eq(outer.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(outerPosts.id);

					expectTypeOf(outerGroups).toEqualTypeOf<DeepGroups[]>();
					expect(outerGroups).toStrictEqual(deepProjected);

					// One more level
					const top = db.select({ topId: sql<number>`${posts.id}`.mapWith(Number).as('top_id') }).from(posts).as('top');
					const outer2 = db.select().from(top).leftJoin(outer, eq(outer.base.baseId, sql`${top.topId} + 1`)).as(
						'outer2',
					);
					const fromOuter2 = yield* db.select().from(outer2).orderBy(outer2.top.topId);

					expectTypeOf(fromOuter2).toEqualTypeOf<
						{ top: { topId: number }; outer: { base: { baseId: number | null }; sq: DeepRow } }[]
					>();
					expect(fromOuter2).toStrictEqual([
						{ top: { topId: 1 }, outer: { base: { baseId: 2 }, sq: orphan } },
						{ top: { topId: 2 }, outer: { base: { baseId: 3 }, sq: deepMissed } },
						{ top: { topId: 3 }, outer: { base: { baseId: null }, sq: deepMissed } },
					]);

					const outer2Groups = yield* db.select({
						post: outer2.outer.sq.post,
						author: outer2.outer.sq.author,
						title: outer2.outer.sq.post.title,
						mixed: { title: outerPosts.title, sqTitle: outer2.outer.sq.post.title },
					}).from(outerPosts).leftJoin(outer2, eq(outer2.top.topId, outerPosts.id)).orderBy(outerPosts.id);

					expectTypeOf(outer2Groups).toEqualTypeOf<DeepGroups[]>();
					expect(outer2Groups).toStrictEqual(deepProjected);

					const deepCte = db.$with('deep_cte').as(
						db.select().from(deepBase).leftJoin(sq, eq(sq.id, sql`${deepBase.baseId} + 1`)),
					);
					const fromDeepCte = yield* db.with(deepCte).select().from(deepCte).orderBy(deepCte.base.baseId);

					expectTypeOf(fromDeepCte).toEqualTypeOf<DeepOuterRow[]>();
					expect(fromDeepCte).toStrictEqual(deepRows);

					const cteDeepGroups = yield* db.with(deepCte).select({
						post: deepCte.sq.post,
						author: deepCte.sq.author,
						title: deepCte.sq.post.title,
						mixed: { title: outerPosts.title, sqTitle: deepCte.sq.post.title },
					}).from(outerPosts).leftJoin(deepCte, eq(deepCte.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(
						outerPosts.id,
					);

					expectTypeOf(cteDeepGroups).toEqualTypeOf<DeepGroups[]>();
					expect(cteDeepGroups).toStrictEqual(deepProjected);

					// JSON objects of deeply nested sources keep their nesting at any depth
					const outerJson = yield* db.select({ object: sql.jsonObject(outer) }).from(outer).orderBy(outer.base.baseId);

					expectTypeOf(outerJson).toEqualTypeOf<{ object: DeepOuterRow }[]>();
					expect(outerJson).toStrictEqual(deepRows.map((object) => ({ object })));

					const outer2Json = yield* db.select({ object: sql.jsonObject(outer2) }).from(outerPosts).leftJoin(
						outer2,
						eq(outer2.top.topId, sql`${outerPosts.id} + 2`),
					).orderBy(outerPosts.id);

					expectTypeOf(outer2Json).toEqualTypeOf<
						{ object: { top: { topId: number | null }; outer: { base: { baseId: number | null }; sq: DeepRow } } }[]
					>();
					expect(outer2Json).toStrictEqual([
						{ object: { top: { topId: 3 }, outer: { base: { baseId: null }, sq: deepMissed } } },
						{ object: { top: { topId: null }, outer: { base: { baseId: null }, sq: deepMissed } } },
						{ object: { top: { topId: null }, outer: { base: { baseId: null }, sq: deepMissed } } },
					]);

					const fromDeepView = yield* db.select().from(deepView).orderBy(deepView.base.baseId);

					expectTypeOf(fromDeepView).toEqualTypeOf<DeepOuterRow[]>();
					expect(fromDeepView).toStrictEqual(deepRows);

					const aliasedDeepView = alias(deepView, 'nested_deep_view');
					const joinedDeepView = yield* db.select().from(outerPosts).leftJoin(
						aliasedDeepView,
						eq(aliasedDeepView.base.baseId, sql`${outerPosts.id} + 1`),
					).orderBy(outerPosts.id);

					expectTypeOf(joinedDeepView).toEqualTypeOf<
						{ outer_posts: typeof posts.$inferSelect; nested_deep_view: DeepOuterRow | null }[]
					>();
					expect(joinedDeepView).toStrictEqual([
						{ outer_posts: { id: 1, authorId: 1, title: 'P1' }, nested_deep_view: { base: { baseId: 2 }, sq: orphan } },
						{
							outer_posts: { id: 2, authorId: 1, title: 'P2' },
							nested_deep_view: { base: { baseId: 3 }, sq: deepMissed },
						},
						{ outer_posts: { id: 3, authorId: null, title: 'Orphan' }, nested_deep_view: null },
					]);

					const deepViewGroups = yield* db.select({
						post: deepView.sq.post,
						author: deepView.sq.author,
						title: deepView.sq.post.title,
						mixed: { title: outerPosts.title, sqTitle: deepView.sq.post.title },
					}).from(outerPosts).leftJoin(deepView, eq(deepView.base.baseId, sql`${outerPosts.id} + 1`)).orderBy(
						outerPosts.id,
					);
					const aliasedDeepViewGroups = yield* db.select({
						post: aliasedDeepView.sq.post,
						author: aliasedDeepView.sq.author,
						title: aliasedDeepView.sq.post.title,
						mixed: { title: outerPosts.title, sqTitle: aliasedDeepView.sq.post.title },
					}).from(outerPosts).leftJoin(aliasedDeepView, eq(aliasedDeepView.base.baseId, sql`${outerPosts.id} + 1`))
						.orderBy(outerPosts.id);

					expectTypeOf(deepViewGroups).toEqualTypeOf<DeepGroups[]>();
					expectTypeOf(aliasedDeepViewGroups).toEqualTypeOf<DeepGroups[]>();
					expect(deepViewGroups).toStrictEqual(deepProjected);
					expect(aliasedDeepViewGroups).toStrictEqual(deepProjected);

					const viewJson = yield* db.select({ object: sql.jsonObject(aliasedDeepView) }).from(aliasedDeepView).orderBy(
						aliasedDeepView.base.baseId,
					);

					expectTypeOf(viewJson).toEqualTypeOf<{ object: DeepOuterRow }[]>();
					expect(viewJson).toStrictEqual(deepRows.map((object) => ({ object })));
				}));

			it.effect(`Mappers - JsonObject: selection from subquery${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('jo_sq_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('jo_sq_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const sq = db.select({
						id: posts.id,
						title: posts.title,
						author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
					}).from(posts).leftJoin(users, eq(users.id, posts.authorId)).as('sq');

					const res = yield* db.select({
						title: sq.title,
						author: sq.author,
						wrapped: sql.jsonObject({ title: sq.title, author: sq.author }),
					}).from(sq).orderBy(sq.id);

					expectTypeOf(res).toEqualTypeOf<{
						title: string;
						author: { id: number | null; name: string | null; createdAt: Date | null };
						wrapped: {
							title: string;
							author: { id: number | null; name: string | null; createdAt: Date | null };
						};
					}[]>();

					const first = { id: 1, name: 'First', createdAt: mappersDate };
					const none = { id: null, name: null, createdAt: null };
					expect(res).toStrictEqual([
						{ title: 'P1', author: first, wrapped: { title: 'P1', author: first } },
						{ title: 'P2', author: first, wrapped: { title: 'P2', author: first } },
						{ title: 'Orphan', author: none, wrapped: { title: 'Orphan', author: none } },
					]);

					// Nested selections of subqueries become nested objects
					const nestedSq = db.select({
						id: users.id,
						profile: { name: users.name, createdAt: users.createdAt, meta: users.meta },
					}).from(users).as('nested_sq');

					const nested = yield* db.select({
						title: posts.title,
						author: sql.jsonObject(nestedSq),
						wrapped: sql.jsonObject({ author: sql.jsonObject(nestedSq) }),
					}).from(posts).leftJoin(nestedSq, eq(nestedSq.id, posts.authorId)).orderBy(posts.id);

					type NestedAuthor = {
						id: number | null;
						profile: { name: string | null; createdAt: Date | null; meta: { tags: string[] } | null };
					};
					expectTypeOf(nested).toEqualTypeOf<
						{ title: string; author: NestedAuthor; wrapped: { author: NestedAuthor } }[]
					>();

					const nestedFirst = { id: 1, profile: { name: 'First', createdAt: mappersDate, meta: { tags: ['a', 'b'] } } };
					const nestedNone = { id: null, profile: { name: null, createdAt: null, meta: null } };
					expect(nested).toStrictEqual([
						{ title: 'P1', author: nestedFirst, wrapped: { author: nestedFirst } },
						{ title: 'P2', author: nestedFirst, wrapped: { author: nestedFirst } },
						{ title: 'Orphan', author: nestedNone, wrapped: { author: nestedNone } },
					]);

					const unaliased = db.select({ object: sql.jsonObject({ id: users.id }) }).from(users).as('unaliased');
					expect(() => unaliased.object).toThrowError(
						'You tried to reference "object" field from a subquery, which is an un-aliased JSON object field. Please add an alias to the field using ".as(\'alias\')" method.',
					);
				}));

			it.effect(`Mappers - JsonObject: selection from $with subquery${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('jo_with_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('jo_with_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const w = db.$with('w').as(
						db.select({
							id: users.id,
							profile: sql.jsonObject({ name: users.name, meta: users.meta }).as('profile'),
						}).from(users),
					);

					const all = yield* db.with(w).select().from(w).orderBy(w.id);

					expectTypeOf(all).toEqualTypeOf<{
						id: number;
						profile: { name: string; meta: { tags: string[] } | null };
					}[]>();

					expect(all).toStrictEqual([
						{ id: 1, profile: { name: 'First', meta: { tags: ['a', 'b'] } } },
						{ id: 2, profile: { name: 'Second', meta: null } },
					]);

					const joined = yield* db.with(w).select({
						title: posts.title,
						profile: w.profile,
						wrapped: sql.jsonObject({ title: posts.title, profile: w.profile }),
					}).from(posts).leftJoin(w, eq(w.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(joined).toEqualTypeOf<{
						title: string;
						profile: { name: string; meta: { tags: string[] } | null } | null;
						wrapped: {
							title: string;
							profile: { name: string; meta: { tags: string[] } | null } | null;
						};
					}[]>();

					const first = { name: 'First', meta: { tags: ['a', 'b'] } };
					expect(joined).toStrictEqual([
						{ title: 'P1', profile: first, wrapped: { title: 'P1', profile: first } },
						{ title: 'P2', profile: first, wrapped: { title: 'P2', profile: first } },
						{ title: 'Orphan', profile: null, wrapped: { title: 'Orphan', profile: null } },
					]);
				}));

			it.effect(`Mappers - JsonObject: joined subquery${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('jo_joined_sq_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('jo_joined_sq_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const first = { id: 1, name: 'First', createdAt: mappersDate };

					const sq = db.select({
						id: users.id,
						author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
					}).from(users).as('sq');

					const left = yield* db.select({
						title: posts.title,
						author: sq.author,
						wrapped: sql.jsonObject({ title: posts.title, author: sq.author }),
					}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(left).toEqualTypeOf<{
						title: string;
						author: { id: number; name: string; createdAt: Date } | null;
						wrapped: { title: string; author: { id: number; name: string; createdAt: Date } | null };
					}[]>();

					expect(left).toStrictEqual([
						{ title: 'P1', author: first, wrapped: { title: 'P1', author: first } },
						{ title: 'P2', author: first, wrapped: { title: 'P2', author: first } },
						{ title: 'Orphan', author: null, wrapped: { title: 'Orphan', author: null } },
					]);

					const inner = yield* db.select({
						title: posts.title,
						author: sq.author,
					}).from(posts).innerJoin(sq, eq(sq.id, posts.authorId)).orderBy(posts.id);

					expectTypeOf(inner).toEqualTypeOf<{
						title: string;
						author: { id: number; name: string; createdAt: Date };
					}[]>();

					expect(inner).toStrictEqual([
						{ title: 'P1', author: first },
						{ title: 'P2', author: first },
					]);

					const lateralSq = db.select({
						author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
					}).from(users).where(eq(users.id, posts.authorId)).as('lateral_sq');

					const lateral = yield* db.select().from(posts).leftJoinLateral(lateralSq, sql`true`).orderBy(posts.id);

					expectTypeOf(lateral).toEqualTypeOf<{
						jo_joined_sq_posts: { id: number; authorId: number | null; title: string };
						lateral_sq: { author: { id: number; name: string; createdAt: Date } } | null;
					}[]>();

					expect(lateral).toStrictEqual([
						{ jo_joined_sq_posts: jsonObjectPosts[0]!, lateral_sq: { author: first } },
						{ jo_joined_sq_posts: jsonObjectPosts[1]!, lateral_sq: { author: first } },
						{ jo_joined_sq_posts: jsonObjectPosts[2]!, lateral_sq: null },
					]);

					const authorOf = db.select({
						author: sql.jsonObject({ id: users.id, name: users.name, createdAt: users.createdAt }).as('author'),
					}).from(users).where(eq(users.id, posts.authorId)).as('author');

					const scalar = yield* db.select({
						title: posts.title,
						author: authorOf,
						// JSON of correlated subquery embedded into JSON
						wrapped: sql.jsonObject({ author: authorOf }),
					}).from(posts).orderBy(posts.id);

					expectTypeOf(scalar).toEqualTypeOf<{
						title: string;
						author: { id: number; name: string; createdAt: Date } | null;
						wrapped: { author: { id: number; name: string; createdAt: Date } | null };
					}[]>();

					expect(scalar).toStrictEqual([
						{ title: 'P1', author: first, wrapped: { author: first } },
						{ title: 'P2', author: first, wrapped: { author: first } },
						{ title: 'Orphan', author: null, wrapped: { author: null } },
					]);

					// Objects of joined subqueries are `null` as a whole when the join has no match
					const nestedSq = db.select({
						id: posts.id,
						object: sql.jsonObject({ title: posts.title, author: sq.author }).as('object'),
					}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).as('nested_sq');

					const nested = yield* db.select({ post: nestedSq.object }).from(nestedSq).orderBy(nestedSq.id);

					expectTypeOf(nested).toEqualTypeOf<{
						post: { title: string; author: { id: number; name: string; createdAt: Date } | null };
					}[]>();

					expect(nested).toStrictEqual([
						{ post: { title: 'P1', author: first } },
						{ post: { title: 'P2', author: first } },
						{ post: { title: 'Orphan', author: null } },
					]);

					const reselectedSq = db.select({
						id: posts.id,
						author: sq.author,
					}).from(posts).leftJoin(sq, eq(sq.id, posts.authorId)).as('reselected_sq');

					const reselected = yield* db.select().from(reselectedSq).orderBy(reselectedSq.id);

					expectTypeOf(reselected).toEqualTypeOf<{
						id: number;
						author: { id: number; name: string; createdAt: Date } | null;
					}[]>();

					expect(reselected).toStrictEqual([
						{ id: 1, author: first },
						{ id: 2, author: first },
						{ id: 3, author: null },
					]);

					const stats = yield* db.select({
						id: users.id,
						wrapped: sql.jsonObject({
							stats: db.select({ stats: sql.jsonObject({ count: count() }).as('stats') }).from(posts).where(
								eq(posts.authorId, users.id),
							).as('stats'),
						}),
					}).from(users).orderBy(users.id);

					expectTypeOf(stats).toEqualTypeOf<{ id: number; wrapped: { stats: { count: number } | null } }[]>();

					expect(stats).toStrictEqual([
						{ id: 1, wrapped: { stats: { count: 2 } } },
						{ id: 2, wrapped: { stats: { count: 0 } } },
					]);

					// Arrays in objects: aggregated by correlated subqueries, selected from subqueries and from joined subqueries
					const correlatedArrays = yield* db.select({
						id: users.id,
						object: sql.jsonObject({
							titles: db.select({ titles: sql.jsonArray(posts.title).as('titles') }).from(posts).where(
								eq(posts.authorId, users.id),
							).as('titles'),
						}),
					}).from(users).orderBy(users.id);

					expectTypeOf(correlatedArrays).toEqualTypeOf<{ id: number; object: { titles: string[] | null } }[]>();
					// Order of aggregated elements is up to the database
					expect(
						correlatedArrays.map((row) => ({
							id: row.id,
							object: { titles: row.object.titles && [...row.object.titles].sort() },
						})),
					)
						.toStrictEqual([
							{ id: 1, object: { titles: ['P1', 'P2'] } },
							{ id: 2, object: { titles: [] } },
						]);

					const titlesSq = db.select({
						id: users.id,
						titles: sql.jsonArray(posts.title).as('titles'),
					}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).as('titles_sq');

					const storedArrays = yield* db.select({
						id: titlesSq.id,
						object: sql.jsonObject({ titles: titlesSq.titles }),
					}).from(titlesSq).orderBy(titlesSq.id);

					expectTypeOf(storedArrays).toEqualTypeOf<{ id: number; object: { titles: (string | null)[] } }[]>();
					// Order of aggregated elements is up to the database
					expect(storedArrays.map((row) => ({ id: row.id, object: { titles: [...row.object.titles].sort() } })))
						.toStrictEqual([
							{ id: 1, object: { titles: ['P1', 'P2'] } },
							{ id: 2, object: { titles: [null] } },
						]);

					// Arrays of joined subqueries are `null` as a whole when the join has no match
					const authorTitles = db.select({
						authorId: posts.authorId,
						array: sql.jsonArray(posts.title).as('array'),
					}).from(posts).groupBy(posts.authorId).as('author_titles');

					const joinedArrays = yield* db.select({
						id: users.id,
						object: sql.jsonObject({ titles: authorTitles.array }),
					}).from(users).leftJoin(authorTitles, eq(authorTitles.authorId, users.id)).orderBy(users.id);

					expectTypeOf(joinedArrays).toEqualTypeOf<{ id: number; object: { titles: string[] | null } }[]>();
					expect(
						joinedArrays.map((row) => ({
							id: row.id,
							object: { titles: row.object.titles && [...row.object.titles].sort() },
						})),
					)
						.toStrictEqual([
							{ id: 1, object: { titles: ['P1', 'P2'] } },
							{ id: 2, object: { titles: null } },
						]);
				}));

			it.effect(`Mappers - JsonArray: field kinds${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('ja_kinds_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('ja_kinds_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const res = yield* db.select({
						ids: sql.jsonArray(users.id),
						bios: sql.jsonArray(users.bio),
						createdAts: sql.jsonArray(users.createdAt),
						metas: sql.jsonArray(users.meta),
						doubled: sql.jsonArray(sql`${users.id} * 2`.mapWith(Number)),
						mapped: sql.jsonArray(sql`${users.createdAt}`.mapWith(users.createdAt)).as('mapped'),
						objects: sql.jsonArray(sql.jsonObject({
							id: users.id,
							createdAt: users.createdAt,
							nested: sql.jsonObject({ meta: users.meta }),
						})),
						aliased: sql.jsonArray(users.name).as('aliased'),
					}).from(users);

					expectTypeOf(res).toEqualTypeOf<{
						ids: number[];
						bios: (string | null)[];
						createdAts: Date[];
						metas: ({ tags: string[] } | null)[];
						doubled: number[];
						mapped: Date[];
						objects: { id: number; createdAt: Date; nested: { meta: { tags: string[] } | null } }[];
						aliased: string[];
					}[]>();

					expect(res).toStrictEqual([{
						ids: [1, 2],
						bios: [null, 'About'],
						createdAts: [mappersDate, mappersDate],
						metas: [{ tags: ['a', 'b'] }, null],
						doubled: [2, 4],
						mapped: [mappersDate, mappersDate],
						objects: [
							{ id: 1, createdAt: mappersDate, nested: { meta: { tags: ['a', 'b'] } } },
							{ id: 2, createdAt: mappersDate, nested: { meta: null } },
						],
						aliased: ['First', 'Second'],
					}]);

					// Rows of groups without joined matches aggregate to `null` elements
					const grouped = yield* db.select({
						id: users.id,
						titles: sql.jsonArray(posts.title),
					}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).orderBy(users.id);

					expectTypeOf(grouped).toEqualTypeOf<{ id: number; titles: (string | null)[] }[]>();
					// Order of aggregated elements is up to the database
					expect(grouped.map((row) => ({ ...row, titles: [...row.titles].sort() }))).toStrictEqual([
						{ id: 1, titles: ['P1', 'P2'] },
						{ id: 2, titles: [null] },
					]);

					const empty = yield* db.select({ ids: sql.jsonArray(users.id) }).from(users).where(eq(users.id, 0));

					expectTypeOf(empty).toEqualTypeOf<{ ids: number[] }[]>();
					expect(empty).toStrictEqual([{ ids: [] }]);

					// Legacy custom column JSON api, used both directly and as a decoder of an expression
					const customText = customType<{ data: string; driverData: string; jsonData: string }>({
						dataType: () => 'text',
						forJsonSelect: (identifier, sql) => sql`upper(${identifier})`,
						fromJson: (value) => `json:${value}`,
					});
					const customs = pgTable('ja_kinds_custom', { value: customText('value').notNull() });

					yield* push(db, { customs });
					yield* db.insert(customs).values({ value: 'nick' });

					const customRes = yield* db.select({
						direct: sql.jsonArray(customs.value),
						mapped: sql.jsonArray(sql`${customs.value}`.mapWith(customs.value)).as('mapped'),
					}).from(customs);

					expectTypeOf(customRes).toEqualTypeOf<{ direct: string[]; mapped: string[] }[]>();
					expect(customRes).toStrictEqual([{ direct: ['json:NICK'], mapped: ['json:NICK'] }]);
				}));

			it.effect(`Mappers - JsonArray: subqueries${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					const users = pgTable('ja_sq_users', (t) => ({
						id: t.integer('id').primaryKey(),
						name: t.text('name').notNull(),
						bio: t.text('bio'),
						createdAt: t.timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
						meta: t.jsonb('meta').$type<{ tags: string[] }>(),
					}));
					const posts = pgTable('ja_sq_posts', (t) => ({
						id: t.integer('id').primaryKey(),
						authorId: t.integer('author_id'),
						title: t.text('title').notNull(),
					}));

					const db = yield* createDB({ users, posts }, () => ({}), jit);
					yield* push(db, { users, posts });
					yield* db.insert(users).values(jsonObjectUsers);
					yield* db.insert(posts).values(jsonObjectPosts);

					const scalar = yield* db.select({
						id: users.id,
						posts: db.select({
							posts: sql.jsonArray(sql.jsonObject({ id: posts.id, title: posts.title })).as('posts'),
						}).from(posts).where(eq(posts.authorId, users.id)).as('posts'),
					}).from(users).orderBy(users.id);

					expectTypeOf(scalar).toEqualTypeOf<{
						id: number;
						posts: { id: number; title: string }[] | null;
					}[]>();

					// Order of aggregated elements is up to the database
					expect(scalar.map((row) => ({ id: row.id, posts: row.posts && [...row.posts].sort((a, b) => a.id - b.id) })))
						.toStrictEqual([{
							id: 1,
							posts: [{ id: 1, title: 'P1' }, { id: 2, title: 'P2' }],
						}, {
							id: 2,
							posts: [],
						}]);

					const sq = db.select({
						id: users.id,
						titles: sql.jsonArray(posts.title).as('titles'),
					}).from(users).leftJoin(posts, eq(posts.authorId, users.id)).groupBy(users.id).as('sq');

					const fromSubquery = yield* db.select({
						id: sq.id,
						titles: sq.titles,
					}).from(sq).orderBy(sq.id);

					expectTypeOf(fromSubquery).toEqualTypeOf<{ id: number; titles: (string | null)[] }[]>();

					// Order of aggregated elements is up to the database
					expect(fromSubquery.map((row) => ({ id: row.id, titles: [...row.titles].sort() }))).toStrictEqual([
						{ id: 1, titles: ['P1', 'P2'] },
						{ id: 2, titles: [null] },
					]);

					const nested = yield* db.select({ all: sql.jsonArray(sq.titles) }).from(sq).where(eq(sq.id, 1));

					expectTypeOf(nested).toEqualTypeOf<{ all: (string | null)[][] }[]>();
					expect(nested.map((row) => ({ all: row.all.map((titles) => [...titles].sort()) }))).toStrictEqual([{
						all: [['P1', 'P2']],
					}]);

					// Arrays of joined subqueries are `null` as a whole when the join has no match
					const titles = db.select({
						authorId: posts.authorId,
						array: sql.jsonArray(posts.title).as('array'),
					}).from(posts).groupBy(posts.authorId).as('titles');

					const joinedTitles = yield* db.select({
						id: users.id,
						titles: titles.array,
					}).from(users).leftJoin(titles, eq(titles.authorId, users.id)).orderBy(users.id);

					expectTypeOf(joinedTitles).toEqualTypeOf<{ id: number; titles: string[] | null }[]>();

					// Order of aggregated elements is up to the database
					expect(joinedTitles.map((row) => ({ id: row.id, titles: row.titles && [...row.titles].sort() })))
						.toStrictEqual([
							{ id: 1, titles: ['P1', 'P2'] },
							{ id: 2, titles: null },
						]);

					const reselectedTitlesSq = db.select({
						id: users.id,
						titles: titles.array,
					}).from(users).leftJoin(titles, eq(titles.authorId, users.id)).as('reselected_titles');

					const reselectedTitles = yield* db.select().from(reselectedTitlesSq).orderBy(reselectedTitlesSq.id);

					expectTypeOf(reselectedTitles).toEqualTypeOf<{ id: number; titles: string[] | null }[]>();
					expect(reselectedTitles.map((row) => ({ id: row.id, titles: row.titles && [...row.titles].sort() })))
						.toStrictEqual([
							{ id: 1, titles: ['P1', 'P2'] },
							{ id: 2, titles: null },
						]);

					const unaliased = db.select({ titles: sql.jsonArray(users.name) }).from(users).as('unaliased');
					expect(() => unaliased.titles).toThrowError(
						'You tried to reference "titles" field from a subquery, which is an un-aliased JSON array field. Please add an alias to the field using ".as(\'alias\')" method.',
					);
				}));

			// https://github.com/drizzle-team/drizzle-orm/issues/5724
			it.effect(`Column as decoder applies codecs${jit ? ' - Jit mappers' : ''}`, () =>
				Effect.gen(function*() {
					let customCast = false;
					let customMap = false;

					const codecBypass = customType<{
						data: Date;
						driverData: string;
						jsonData: string;
					}>({
						codec: 'timestamptz',
						dataType: () => 'timestamptz(3)',
						forJsonSelect: (identifier, sql, arrayDimensions) => {
							customCast = true;
							return sql`${identifier}::text${arrayDimensions ? sql.raw('[]'.repeat(arrayDimensions)) : undefined}`;
						},
						fromJson: (v) => {
							customMap = true;
							return new Date(v);
						},
						toDriver: (v) => v.toISOString(),
					});

					const users = pgTable('users_823', (t) => ({
						id: t.integer().primaryKey(),
						name: t.text().notNull(),
						createdAt: t.timestamp('created_at').notNull(),
						createdAtStr: t.timestamp('created_at_str', { mode: 'string' }).notNull(),
						arrCreatedAt: t.timestamp('arr_created_at').notNull().array(),
						arrCreatedAtStr: t.timestamp('arr_created_at_str', { mode: 'string' }).notNull().array(),
						cus: codecBypass('custom').notNull(),
						arrCus: codecBypass('arr_custom').notNull().array(),
					}));

					const usersView = pgView('users_823_v').as((qb) =>
						qb.select({
							...getColumns(users),
							max: max(users.createdAt).as('max'),
							maxStr: max(users.createdAtStr).as('max_str'),
							arrMax: max(users.arrCreatedAt).as('arr_max'),
							arrMaxStr: max(users.arrCreatedAtStr).as('arr_max_str'),
							sq: qb.select({ createdAt: users.createdAt }).from(users).as('sq'),
							sqAliased: qb.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
							sqTag: qb.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
								.as('sq_tag'),
						}).from(users).groupBy(users.id)
					);

					const db = yield* createDB({ users, usersView }, (r) => ({
						users: {
							self: r.one.users({
								from: r.users.id,
								to: r.users.id,
							}),
						},
						usersView: {
							self: r.one.usersView({
								from: r.usersView.id,
								to: r.usersView.id,
							}),
						},
					}), jit);
					yield* push(db, { users, usersView });

					const exDateStr = '1970-01-16 16:45:46.351';
					const exDate = new Date(exDateStr);

					yield* db.insert(users).values({
						id: 1,
						name: 'First',
						createdAt: exDate,
						createdAtStr: exDateStr,
						arrCreatedAt: [exDate],
						arrCreatedAtStr: [exDateStr],
						cus: exDate,
						arrCus: [exDate],
					});

					const res = yield* db.select({
						...getColumns(users),
						max: max(users.createdAt).as('max'),
						maxStr: max(users.createdAtStr).as('max_str'),
						arrMax: max(users.arrCreatedAt).as('arr_max'),
						arrMaxStr: max(users.arrCreatedAtStr).as('arr_max_str'),
						sq: db.select({ createdAt: users.createdAt }).from(users).as('sq'),
						sqAliased: db.select({ createdAt: users.createdAt }).from(users).as('sq_aliased'),
						sqTag: db.select({ tag: sql`${users.id}`.mapWith((v): string => `tag-${v}`).as('tag') }).from(users)
							.as('sq_tag'),
					}).from(users).groupBy(users.id);

					const viewRes = yield* db.select().from(usersView);

					const nested = yield* db.query.users.findFirst({
						with: {
							self: {
								extras: {
									max: () => sql`select max(${users.createdAt}) from ${users}`.mapWith(users.createdAt),
									maxStr: () => sql`select max(${users.createdAtStr}) from ${users}`.mapWith(users.createdAtStr),
									arrMax: () => sql`select max(${users.arrCreatedAt}) from ${users}`.mapWith(users.arrCreatedAt),
									arrMaxStr: () =>
										sql`select max(${users.arrCreatedAtStr}) from ${users}`.mapWith(users.arrCreatedAtStr),
								},
							},
						},
						extras: {
							max: () => sql`select max(${users.createdAt}) from ${users}`.mapWith(users.createdAt),
							maxStr: () => sql`select max(${users.createdAtStr}) from ${users}`.mapWith(users.createdAtStr),
							arrMax: () => sql`select max(${users.arrCreatedAt}) from ${users}`.mapWith(users.arrCreatedAt),
							arrMaxStr: () => sql`select max(${users.arrCreatedAtStr}) from ${users}`.mapWith(users.arrCreatedAtStr),
						},
					});

					const viewNested = yield* db.query.usersView.findFirst({
						with: {
							self: true,
						},
					});

					expect(res).toStrictEqual([
						{
							id: 1,
							name: 'First',
							createdAt: exDate,
							createdAtStr: exDateStr,
							arrCreatedAt: [exDate],
							arrCreatedAtStr: [exDateStr],
							max: exDate,
							maxStr: exDateStr,
							arrMax: [exDate],
							arrMaxStr: [exDateStr],
							sq: exDate,
							sqAliased: exDate,
							sqTag: 'tag-1',
							cus: exDate,
							arrCus: [exDate],
						},
					]);
					expect(viewRes).toStrictEqual([
						{
							id: 1,
							name: 'First',
							createdAt: exDate,
							createdAtStr: exDateStr,
							arrCreatedAt: [exDate],
							arrCreatedAtStr: [exDateStr],
							max: exDate,
							maxStr: exDateStr,
							arrMax: [exDate],
							arrMaxStr: [exDateStr],
							sq: exDate,
							sqAliased: exDate,
							sqTag: 'tag-1',
							cus: exDate,
							arrCus: [exDate],
						},
					]);

					expect(customCast).toBeTruthy();
					expect(customMap).toBeTruthy();

					expect(nested).toStrictEqual(
						{
							id: 1,
							name: 'First',
							createdAt: exDate,
							createdAtStr: exDateStr,
							arrCreatedAt: [exDate],
							arrCreatedAtStr: [exDateStr],
							max: exDate,
							maxStr: exDateStr,
							arrMax: [exDate],
							arrMaxStr: [exDateStr],
							cus: exDate,
							arrCus: [exDate],
							self: {
								id: 1,
								name: 'First',
								createdAt: exDate,
								createdAtStr: exDateStr,
								arrCreatedAt: [exDate],
								arrCreatedAtStr: [exDateStr],
								max: exDate,
								maxStr: exDateStr,
								arrMax: [exDate],
								arrMaxStr: [exDateStr],
								cus: exDate,
								arrCus: [exDate],
							},
						},
					);

					type ViewRow = typeof usersView.$inferSelect;
					type ViewNestedRow = {
						[K in keyof (ViewRow & { self: ViewRow | null })]: (ViewRow & { self: ViewRow | null })[K];
					};

					expectTypeOf(viewNested).toEqualTypeOf<ViewNestedRow | undefined>();

					expect(viewNested).toStrictEqual(
						{
							id: 1,
							name: 'First',
							createdAt: exDate,
							createdAtStr: exDateStr,
							arrCreatedAt: [exDate],
							arrCreatedAtStr: [exDateStr],
							max: exDate,
							maxStr: exDateStr,
							arrMax: [exDate],
							arrMaxStr: [exDateStr],
							cus: exDate,
							sq: exDate,
							sqAliased: exDate,
							sqTag: 'tag-1',
							arrCus: [exDate],
							self: {
								id: 1,
								name: 'First',
								createdAt: exDate,
								createdAtStr: exDateStr,
								arrCreatedAt: [exDate],
								arrCreatedAtStr: [exDateStr],
								max: exDate,
								maxStr: exDateStr,
								arrMax: [exDate],
								arrMaxStr: [exDateStr],
								cus: exDate,
								sq: exDate,
								sqAliased: exDate,
								sqTag: 'tag-1',
								arrCus: [exDate],
							},
						},
					);
				}));
		}

		// https://github.com/drizzle-team/drizzle-orm/issues/4464
		it.effect('db.execute modes', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const users = pgTable('users_execute_modes_1', (t) => ({
					id: t.integer().primaryKey(),
					name: t.text().notNull(),
				}));

				yield* push(db, { users });

				yield* db.insert(users).values([
					{
						id: 1,
						name: 'First',
					},
					{
						id: 2,
						name: 'Second',
					},
				]);

				const rObj = yield* db.execute<{ id: number; name: string }>(
					sql`select ${users.id}, ${users.name} from ${users} order by ${users.id}`,
					'objects',
				);
				const rArr = yield* db.execute<[number, string]>(
					sql`select ${users.id}, ${users.name} from ${users} order by ${users.id}`,
					'arrays',
				);

				expectTypeOf(rObj).toEqualTypeOf<{ id: number; name: string }[]>();
				expectTypeOf(rArr).toEqualTypeOf<[number, string][]>();

				expect(rObj).toStrictEqual([
					{
						id: 1,
						name: 'First',
					},
					{
						id: 2,
						name: 'Second',
					},
				]);
				expect(rArr).toStrictEqual([[1, 'First'], [2, 'Second']]);
			}));

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		it.effect('insert with explicit column list', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const table = pgTable('column_selection', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
					note: text('note'),
				});

				yield* push(db, { table });

				yield* db.insert(table, 'name').values([{ name: 'John' }, { name: 'Jane' }]);
				yield* db.insert(table, 'name', 'note').values({ name: 'Jack' });
				yield* db.insert(table, 'note', 'name').values({ name: 'Jill', note: 'hi' });

				const result = yield* db.select().from(table).orderBy(table.id);
				expect(result).toEqual([
					{ id: 1, name: 'John', verified: false, note: null },
					{ id: 2, name: 'Jane', verified: false, note: null },
					{ id: 3, name: 'Jack', verified: false, note: null },
					{ id: 4, name: 'Jill', verified: false, note: 'hi' },
				]);
			}));

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		it.effect('insert with explicit column list - select', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const src = pgTable('column_selection_select_src', {
					id: integer('id').primaryKey(),
					name: text('name').notNull(),
				});
				const dst = pgTable('column_selection_select_dst', {
					id: serial('id').primaryKey(),
					name: text('name').notNull(),
					verified: boolean('verified').notNull().default(false),
				});

				yield* push(db, { src, dst });

				yield* db.insert(src).values([{ id: 1, name: 'John' }, { id: 2, name: 'Jane' }]);

				yield* db.insert(dst, 'name').select(db.select({ name: src.name }).from(src).orderBy(src.id));

				const result = yield* db.select().from(dst).orderBy(dst.id);
				expect(result).toEqual([
					{ id: 1, name: 'John', verified: false },
					{ id: 2, name: 'Jane', verified: false },
				]);
			}));

		// https://github.com/drizzle-team/drizzle-orm/issues/5001
		// https://github.com/drizzle-team/drizzle-orm/issues/5309
		it.effect('insert with explicit column list - on conflict', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const table = pgTable('column_selection_conflict', {
					id: integer('id').primaryKey(),
					name: text('name').notNull(),
					note: text('note'),
				});

				yield* push(db, { table });

				yield* db.insert(table, 'id', 'name').values({ id: 1, name: 'John' });
				yield* db
					.insert(table, 'id', 'name')
					.values({ id: 1, name: 'Jane' })
					.onConflictDoUpdate({ target: table.id, set: { name: 'Updated' } });

				const result = yield* db.select().from(table);
				expect(result).toEqual([{ id: 1, name: 'Updated', note: null }]);
			}));

		it.effect('transaction with options (set isolationLevel)', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const users = pgTable('users_tx_cfg_iso_ef', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});
				const products = pgTable('products_tx_cfg_iso_ef', {
					id: serial('id').primaryKey(),
					price: integer('price').notNull(),
					stock: integer('stock').notNull(),
				});

				yield* push(db, { users, products });

				const [user] = yield* db.insert(users).values({ balance: 100 }).returning();
				const [product] = yield* db.insert(products).values({ price: 10, stock: 10 }).returning();

				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						const [row] = yield* tx.execute(sql`show transaction_isolation`, 'objects');
						expect(row!['transaction_isolation']).toBe('serializable');

						yield* tx.update(users).set({ balance: user!.balance - product!.price }).where(eq(users.id, user!.id));
						yield* tx.update(products).set({ stock: product!.stock - 1 }).where(eq(products.id, product!.id));
					}), { isolationLevel: 'serializable' });

				expect(yield* db.select().from(users)).toEqual([{ id: 1, balance: 90 }]);

				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						const [row] = yield* tx.execute(sql`show transaction_isolation`, 'objects');
						expect(row!['transaction_isolation']).toBe('repeatable read');
					}), { isolationLevel: 'repeatable read' });
			}));

		it.effect('transaction with options (accessMode read only)', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const users = pgTable('users_tx_cfg_ro_ef', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });
				yield* db.insert(users).values({ balance: 100 });

				const res = yield* db.transaction((tx) => tx.insert(users).values({ balance: 200 }), {
					accessMode: 'read only',
				}).pipe(Effect.result);

				assert(Result.isFailure(res));
				expect(failureMessage(res.failure)).toContain('read-only transaction');

				const read = yield* db.transaction((tx) =>
					Effect.gen(function*() {
						const [row] = yield* tx.execute(sql`show transaction_read_only`, 'objects');
						expect(row!['transaction_read_only']).toBe('on');
						return yield* tx.select().from(users);
					}), { accessMode: 'read only' });
				expect(read).toEqual([{ id: 1, balance: 100 }]);

				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						const [row] = yield* tx.execute(sql`show transaction_read_only`, 'objects');
						expect(row!['transaction_read_only']).toBe('off');
					}), { accessMode: 'read write' });
			}));

		it.effect('transaction with options (deferrable)', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const users = pgTable('users_tx_cfg_deferrable_ef', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });
				yield* db.insert(users).values({ balance: 100 });

				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						const [row] = yield* tx.execute(sql`show transaction_deferrable`, 'objects');
						expect(row!['transaction_deferrable']).toBe('on');
					}), {
					isolationLevel: 'serializable',
					accessMode: 'read only',
					deferrable: true,
				});

				yield* db.transaction((tx) =>
					Effect.gen(function*() {
						const [row] = yield* tx.execute(sql`show transaction_deferrable`, 'objects');
						expect(row!['transaction_deferrable']).toBe('off');
					}), {
					isolationLevel: 'serializable',
					accessMode: 'read only',
					deferrable: false,
				});
			}));

		// https://github.com/drizzle-team/drizzle-orm/issues/1772
		it.effect('transaction with an empty options object', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const users = pgTable('users_tx_cfg_empty_ef', {
					id: serial('id').primaryKey(),
					balance: integer('balance').notNull(),
				});

				yield* push(db, { users });
				yield* db.insert(users).values({ balance: 100 });

				const read = yield* db.transaction((tx) => tx.select().from(users), {});
				expect(read).toEqual([{ id: 1, balance: 100 }]);
			}));

		it.effect('transaction snapshot: rejects a malformed id', () =>
			Effect.gen(function*() {
				const db = yield* DB;

				const res = yield* db.transaction(() => Effect.void, {
					isolationLevel: 'repeatable read',
					snapshot: 'not-a-snapshot',
				}).pipe(Effect.result);

				assert(Result.isFailure(res));
				expect(failureMessage(res.failure)).toContain('invalid snapshot identifier: "not-a-snapshot"');
			}));

		it.effect('transaction snapshot: does not let the id inject SQL', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const table = pgTable('tx_snapshot_injection_ef', { id: integer('id').primaryKey() });

				yield* push(db, { table });

				const payload = `x'; drop table tx_snapshot_injection_ef; --`;
				const res = yield* db.transaction(() => Effect.void, {
					isolationLevel: 'repeatable read',
					snapshot: payload,
				}).pipe(Effect.result);

				assert(Result.isFailure(res));
				expect(failureMessage(res.failure)).toContain(`invalid snapshot identifier: "${payload}"`);

				expect(yield* db.select().from(table)).toEqual([]);
			}));

		it.effect('Default value priority', () =>
			Effect.gen(function*() {
				const db = yield* DB;
				const exTbl = pgTable('no_default_override', (t) => ({
					id: t.integer().primaryKey(),
					defSql: t.integer().default(sql`1`),
					defNum: t.integer().default(1),
					defFn: t.integer().$defaultFn(() => 1),
					defUpdFn: t.integer().$onUpdateFn(() => 1),
					defMix1: t.integer().default(1).$defaultFn(() => 2).$onUpdateFn(() => 3),
					defMix2: t.integer().$defaultFn(() => 2).$onUpdateFn(() => 3),
					defMix3: t.integer().default(1).$defaultFn(() => 2),
					defMix4: t.integer().default(sql`1`).$onUpdateFn(() => 3),
				}));

				yield* db.execute(sql`DROP TABLE IF EXISTS ${exTbl} CASCADE`);
				yield* push(db, { exTbl });

				yield* db.insert(exTbl).values({ id: 1 });

				const res = yield* db.select().from(exTbl);

				expect(res).toStrictEqual([{
					id: 1,
					defSql: 1,
					defNum: 1,
					defFn: 1,
					defUpdFn: 1,
					defMix1: 2,
					defMix2: 2,
					defMix3: 2,
					defMix4: 1,
				}]);
			}));

		// https://github.com/drizzle-team/drizzle-orm/issues/6162
		// https://github.com/drizzle-team/drizzle-orm/issues/5939
		it.effect('Query error params', () =>
			Effect.gen(function*() {
				for (const paramsInErrors of [undefined, false, true]) {
					const db = yield* PgDrizzle.make({ paramsInErrors }).pipe(Effect.provide(PgDrizzle.DefaultServices));

					const error: any = yield* db.execute(sql`select * from params_in_errors_missing where id = ${'S3CRET'}`).pipe(
						Effect.flip,
					);

					expect(error._tag).toBe('EffectDrizzleQueryError');
					expect(error.params).toStrictEqual(paramsInErrors ? ['S3CRET'] : undefined);
					expect(error.message).toBe(
						paramsInErrors ? `Failed query: ${error.query}\nparams: S3CRET` : `Failed query: ${error.query}`,
					);
				}
			}));

		// https://github.com/drizzle-team/drizzle-orm/issues/5939
		it.effect('Query error params - transaction', () =>
			Effect.gen(function*() {
				for (const paramsInErrors of [undefined, false, true]) {
					const db = yield* PgDrizzle.make({ paramsInErrors }).pipe(Effect.provide(PgDrizzle.DefaultServices));

					const error: any = yield* db.transaction((tx) =>
						tx.execute(sql`select * from params_in_errors_missing where id = ${'S3CRET'}`)
					).pipe(Effect.flip);

					expect(error._tag).toBe('EffectDrizzleQueryError');
					expect(error.params).toStrictEqual(paramsInErrors ? ['S3CRET'] : undefined);
					expect(error.message).toBe(
						paramsInErrors ? `Failed query: ${error.query}\nparams: S3CRET` : `Failed query: ${error.query}`,
					);
				}
			}));

		addTests?.(it);
	};

	if (testLayer) it.layer(testLayer)('common', suite);
	// No layer: each test's services come from `provideTest`
	else describe.concurrent('common', () => suite(it as unknown as Vitest.MethodsNonLive<DB | TClient>));
};

export { relations } from './relations';
export { rqbPost, rqbUser } from './schema';
