import { and, asc, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { db } from './db';
import { users } from './schema';

const ADULT = 18;

export async function byId(id: number | undefined) {
	return db.select().from(users).where(eq(users.id, id!));
}

export async function search(name: string | undefined, minAge: number, dir: 'asc' | 'desc') {
	return db
		.select({ id: users.id })
		.from(users)
		.where(and(name ? eq(users.name, name) : undefined, gt(users.age, minAge)))
		.orderBy(dir === 'asc' ? asc(users.id) : desc(users.id))
		.limit(10);
}

export async function adults() {
	return db.select({ id: users.id }).from(users).where(gt(users.age, ADULT));
}

export async function add(name: string, age: number) {
	return db.insert(users).values({ name, age }).returning({ id: users.id });
}

export async function rename(id: number, name: string) {
	await db.update(users).set({ name }).where(eq(users.id, id));
}

export async function withPosts(id: number) {
	return db.query.users.findFirst({ where: { id }, with: { posts: true } });
}

export async function pair(a: number, b: number) {
	return db.select({ id: users.id }).from(users).where(inArray(users.id, [a, b]));
}

export async function anyOf(ids: number[]) {
	return db.select({ id: users.id }).from(users).where(sql`${users.id} = any(${sql.param(ids)})`);
}

export async function many(ids: number[]) {
	return db.select({ id: users.id }).from(users).where(inArray(users.id, ids));
}

export async function sorted(byName: boolean) {
	const col = byName ? users.name : users.id;
	return db.select({ id: users.id }).from(users).orderBy(col);
}

export let parsed = 0;
const parse = (raw: string) => (parsed++, Number(raw));

export async function byRawId(raw: string) {
	const rows = await db.select({ id: users.id }).from(users).where(eq(users.id, parse(raw)));
	return rows;
}

export async function named(name: string | undefined) {
	return db.select({ id: users.id }).from(users).where(name ? eq(users.name, name.trim()) : undefined);
}

export const older = async (age: number) => db.select({ id: users.id }).from(users).where(gt(users.age, age + 1));

const everyone = db.select({ id: users.id }).from(users).prepare('everyone');

export async function all() {
	return everyone.execute();
}

export const order: string[] = [];
const step = (name: string, v: number) => (order.push(name), v);

export async function both(id: number, raw: string) {
	return Promise.all([
		db.select({ id: users.id }).from(users).where(eq(users.id, id)),
		step('between', 0),
		db.select({ name: users.name }).from(users).where(eq(users.id, step('second', Number(raw)))),
	]);
}

export async function settled(id: number) {
	return Promise.allSettled([
		db.select({ id: users.id }).from(users).where(eq(users.id, await Promise.resolve(id))),
		db.update(users).set({ age: 1 }).where(eq(users.id, id)),
	]);
}

const boom = (): number => {
	throw new Error('boom');
};

export async function thrown(id: number) {
	return Promise.all([db.update(users).set({ age: 2 }).where(eq(users.id, id)), boom()]);
}

export async function aliased(n: number) {
	return db.select({ id: users.id, next: sql<number>`${users.age} + ${n}`.as('next') }).from(users);
}

export async function nested(min: number, name: string) {
	return db.select({ id: users.id }).from(users).where(sql`${eq(users.name, name)} and ${sql`${users.age} > ${min}`}`);
}

export async function bump(id: number, by: number) {
	await db.update(users).set({ age: sql`${users.age} + ${by}` }).where(eq(users.id, sql`${id}::int`));
}

const olderThan = (min: number) => sql`${users.age} > ${min}`;

export async function held(min: number) {
	const named = sql`${users.name} is not null`;
	return db.select({ id: users.id }).from(users).where(sql`${named} and ${olderThan(min)}`);
}
