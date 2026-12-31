import { sql } from 'drizzle-orm';
import { check, index, pgSchema, pgTable, text } from 'drizzle-orm/pg-core';

export const auditSchema = pgSchema('audit');

export const docs = pgTable(
	'docs',
	{
		product: text().notNull(),
	},
	(t) => [
		check('docs_all_set', sql`"docs".* IS NOT NULL`),
		check('docs_literal', sql`"product" <> '"docs".x'`),
		check('docs_column_and_literal', sql`${t.product} <> '"docs".x'`),
		index('docs_product_idx').on(t.product).where(sql`${t.product} <> '"docs".x'`),
	],
);

export const audit = pgTable(
	'audit',
	{
		label: text().notNull(),
	},
	(t) => [
		check('audit_label_valid', sql`"audit"."is_valid"("label")`),
		index('audit_label_idx').on(t.label).where(sql`"audit"."is_valid"("label")`),
	],
);

export const items = pgTable(
	'items',
	{
		label: text().notNull(),
	},
	(t) => [
		check('items_label_score', sql`"items"."fn"(${t.label}) > 0`),
	],
);
