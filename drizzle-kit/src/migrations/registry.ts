// Maps each dialect with the delta format to its `DeltaFormat` object. `usesDeltaFormat` tells whether a
// dialect has the delta format.

import { cockroachFormat } from '../dialects/cockroach/format';
import { mssqlFormat } from '../dialects/mssql/format';
import { mysqlFormat } from '../dialects/mysql/format';
import { postgresFormat } from '../dialects/postgres/format';
import { sqliteFormat, tursoFormat } from '../dialects/sqlite/format';
import type { Dialect } from '../utils/schemaValidator';
import type { DeltaFormat } from './delta-format';

// A dialect has the delta format when it has an entry here. A dialect without an entry keeps the older behavior:
// it stores the full state in every snapshot and cannot fix a conflict by deleting migrations.
const formats = {
	postgresql: postgresFormat,
	cockroach: cockroachFormat,
	mysql: mysqlFormat,
	sqlite: sqliteFormat,
	turso: tursoFormat,
	mssql: mssqlFormat,
};

export type DeltaFormatDialect = keyof typeof formats;

export const deltaFormats: Record<DeltaFormatDialect, DeltaFormat> = formats;

// The dialects with the delta format, for messages that list them.
export const deltaFormatDialects = Object.keys(deltaFormats) as DeltaFormatDialect[];

// Lists the dialects with the delta format as English text, for example "postgresql, cockroach and mysql".
export const listDeltaFormatDialects = (conjunction: 'and' | 'or') =>
	`${deltaFormatDialects.slice(0, -1).join(', ')} ${conjunction} ${deltaFormatDialects.at(-1)}`;

export const usesDeltaFormat = (dialect: Dialect): dialect is DeltaFormatDialect =>
	Object.hasOwn(deltaFormats, dialect);
