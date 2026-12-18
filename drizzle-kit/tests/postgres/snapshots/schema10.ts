// A drizzle-orm 0.44 schema with custom types that have a space after a comma, a unique expression index with a
// `where` clause and a check. It is the old side of the s10 test in `pg-snapshot-v7.test.ts`.

import { sql } from 'orm044';
import { check, customType, pgTable, text, uniqueIndex, uuid } from 'orm044/pg-core';

const point = customType<{ data: string }>({ dataType: () => 'geography(Point, 4326)' });
const triple = customType<{ data: string }>({ dataType: () => 'triple(1, 2, 3)' });

export const items = pgTable(
	'items',
	{
		id: uuid().primaryKey(),
		companyId: uuid().notNull(),
		identifier: text(),
		location: point(),
		size: triple(),
	},
	(t) => [
		uniqueIndex('items_company_identifier_uniq').on(t.companyId, sql`lower(${t.identifier})`).where(
			sql`${t.identifier} IS NOT NULL`,
		),
		check('items_identifier_format', sql`${t.identifier} IS NULL OR ${t.identifier} ~ '^[0-9]{13}$'`),
	],
);
