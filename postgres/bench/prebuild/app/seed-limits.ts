// The tables only limits.ts uses: `bun --preload ../precompile/preload.ts app/seed-limits.ts`. Safe to rerun.
import { sql } from 'drizzle-orm';
import { db } from '../../precompile/db.ts';

await db.execute(sql`create table if not exists pb_places (id serial primary key, at point)`);
await db.execute(
	sql`insert into pb_places (id, at) values (1, '(1.5,2)'), (2, '(-3,4.25)') on conflict (id) do nothing`,
);
console.log(await db.execute(sql`select count(*)::int as n from pb_places`));
process.exit(0);
