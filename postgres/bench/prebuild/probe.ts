// Feasibility probes for the limitations: what drizzle hands the session for each, against drizzle.mock().
//   bun --preload ../precompile/preload.ts probe.ts
import { eq, sql } from 'drizzle-orm';
import { drizzle, PostgresSession } from 'drizzle-orm/postgres';
import { users } from '../precompile/schema.ts';
import { places } from './app/limits-schema.ts';
import { relations } from './app/relations.ts';

const proto = PostgresSession.prototype as unknown as { prepareQuery: (...a: unknown[]) => unknown };
const original = proto.prepareQuery;
let seen: unknown[] = [];
proto.prepareQuery = function(this: unknown, ...a: unknown[]) {
	seen.push(a);
	return original.apply(this, a);
};
const show = (label: string, f: () => unknown) => {
	seen = [];
	try {
		const r = f() as { catch?: (cb: (e: unknown) => void) => void };
		r?.catch?.(() => {}); // a query that runs: the mock's client fails it, after the capture
	} catch (e) {
		console.log(`${label}: threw ${(e as Error).message}`);
		return;
	}
	for (const [query, mode, name, mapper, shape] of seen as unknown[][]) {
		const q = query as { sql: string; params: unknown[] };
		console.log(
			`${label}\n  sql:    ${q.sql}\n  params: ${q.params.map((p) => p?.constructor?.name ?? String(p)).join(', ')}`,
		);
		console.log(`  mode: ${mode}, name: ${String(name)}, mapper: ${typeof mapper}`);
		console.log(`  shape:  ${JSON.stringify(shape, (_k, v) => (typeof v === 'function' ? `[fn ${v.name}]` : v))}`);
	}
	if (!seen.length) console.log(`${label}: never reached the session`);
};

const mock = drizzle.mock({ relations });
show(
	'relational findFirst',
	() =>
		mock.query.users.findFirst({ where: { id: sql.placeholder('id') }, with: { posts: { limit: 3 } } }).prepare('x'),
);
show('custom type select', () => mock.select().from(places).where(eq(places.id, 1)).prepare('y'));
show('db.execute', () => mock.execute(sql`select 1 where ${1} = 1`));
show('$count', () => mock.$count(users, eq(users.active, true)));
show(
	'inArray as = any',
	() => mock.select({ id: users.id }).from(users).where(sql`${users.id} = any(${sql.placeholder('ids')})`).prepare('z'),
);
process.exit(0);
