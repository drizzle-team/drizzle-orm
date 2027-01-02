import type { QualifiedName } from 'open-grammar/postgres/query';

/** The name without its schema or its table. */
export const lastPartOf = (name: QualifiedName): string => name[name.length - 1];

/** The name without the schema `pg_catalog`: `pg_catalog.lower` -> `lower`. */
export const withoutCatalogSchema = (name: QualifiedName): QualifiedName =>
	name.length === 2 && name[0] === 'pg_catalog' ? [name[1]] : name;
