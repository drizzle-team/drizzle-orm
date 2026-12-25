// Maps each dialect with the delta format to its `DeltaFormat` object. `usesDeltaFormat` tells whether a
// dialect has the delta format.

import { cockroachFormat } from '../dialects/cockroach/format';
import { postgresFormat } from '../dialects/postgres/format';
import type { Dialect } from '../utils/schemaValidator';
import type { DeltaFormat } from './delta-format';

// A dialect has the delta format when it has an entry here. A dialect without an entry keeps the older behavior:
// it stores the full state in every snapshot and cannot fix a conflict by deleting migrations.
const formats = { postgresql: postgresFormat, cockroach: cockroachFormat };

export type DeltaFormatDialect = keyof typeof formats;

export const deltaFormats: Record<DeltaFormatDialect, DeltaFormat> = formats;

// The dialects with the delta format, for messages that list them.
export const deltaFormatDialects = Object.keys(deltaFormats) as DeltaFormatDialect[];

export const usesDeltaFormat = (dialect: Dialect): dialect is DeltaFormatDialect =>
	Object.hasOwn(deltaFormats, dialect);
