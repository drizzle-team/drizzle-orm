// bun --preload ./preload.ts seed.ts — creates and fills pc_users / pc_posts in the test cluster
import { sql } from 'drizzle-orm';
import { db } from './db.ts';

await db.execute(sql`drop table if exists pc_posts, pc_users`);
await db.execute(sql`create table pc_users (
	id serial primary key, name text not null, email text not null, age integer, active boolean not null,
	score double precision, created_at timestamp not null, token uuid not null)`);
await db.execute(sql`create table pc_posts (
	id serial primary key, author_id integer not null, title text not null, views integer not null)`);
await db.execute(sql`insert into pc_users (name, email, age, active, score, created_at, token)
	select 'user ' || i, 'user' || i || '@example.com', case when i % 7 = 0 then null else 20 + i % 50 end,
		i % 2 = 0, case when i % 5 = 0 then null else i * 1.5 end, timestamp '2024-01-01' + i * interval '1 hour',
		md5(i::text)::uuid
	from generate_series(1, 1000) i`);
await db.execute(sql`insert into pc_posts (author_id, title, views)
	select case when i % 10 = 0 then 100000 else 1 + i % 1000 end, 'post number ' || i, i * 3
	from generate_series(1, 1000) i`);
console.error('seeded pc_users, pc_posts (1000 rows each; every 10th post has no author)');
process.exit(0);
