// The schema of `schema09.ts` written with the current drizzle-orm. It is the new side of the s09 test in
// `pg-snapshot-v7.test.ts`.

import {
	boolean,
	char,
	cidr,
	date,
	inet,
	macaddr,
	numeric,
	pgEnum,
	pgTable,
	text,
	time,
	uuid,
	varchar,
} from 'drizzle-orm/pg-core';

export const mood = pgEnum('mood', ['calm', 'wild']);

export const people = pgTable('people', {
	names: text().array().default(['Ann', 'a,b', '']),
	codes: varchar({ length: 8 }).array().default(['x1', 'y2']),
	grades: char({ length: 1 }).array().default(['a', 'b']),
	flags: boolean().array().default([true, false]),
	keys: uuid().array().default(['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11']),
	prices: numeric({ precision: 10, scale: 2 }).array().default(['1.50', '2']),
	days: date().array().default(['2024-01-02']),
	hours: time().array().default(['03:04:05']),
	hosts: inet().array().default(['127.0.0.1']),
	networks: cidr().array().default(['10.0.0.0/8']),
	devices: macaddr().array().default(['08:00:2b:01:02:03']),
	moods: mood().array().default(['calm', 'wild']),
});
