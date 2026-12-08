// Maps each dialect with the delta format to the commands that read, generate and check its migrations.
// `usesDeltaFormat` tells whether a dialect has the delta format.

import type { GenerateHandler } from '../cli/commands/generate-postgres';
import { readMigrations as readPostgresMigrations } from '../dialects/postgres/folder';
import type { Dialect } from '../utils/schemaValidator';
import type { CheckWarning } from './check-schema';
import type { MigrationHistory } from './history';
import type { MigrationSnapshot } from './reconstruct';

// A dialect has the delta format when it reads a migrations folder itself. The commands read the format from this
// registry, and a dialect without an entry keeps the older behavior: it stores the full state in every snapshot
// and cannot fix a conflict by deleting migrations.
export type DeltaFormatCommands = {
	readMigrations: (out: string) => MigrationHistory<MigrationSnapshot>;
	generate: () => Promise<{ handle: GenerateHandler }>;
	// Compares the schema files with the migrations, when `check` gets a schema path.
	schemaWarnings: (migrations: MigrationHistory<MigrationSnapshot>, filenames: string[]) => Promise<CheckWarning[]>;
};

export const deltaFormats = {
	postgresql: {
		readMigrations: readPostgresMigrations,
		generate: () => import('../cli/commands/generate-postgres'),
		schemaWarnings: async (migrations, filenames) => {
			const { SchemaSource } = await import('../dialects/postgres/drizzle');
			const { schemaWarnings } = await import('../cli/commands/check-postgres');
			return schemaWarnings(migrations, SchemaSource.fromFilenames(filenames));
		},
	},
} satisfies Partial<Record<Dialect, DeltaFormatCommands>>;

export type DeltaFormatDialect = keyof typeof deltaFormats;

// The dialects with the delta format, for messages that list them.
export const deltaFormatDialects = Object.keys(deltaFormats) as DeltaFormatDialect[];

export const usesDeltaFormat = (dialect: Dialect): dialect is DeltaFormatDialect =>
	Object.hasOwn(deltaFormats, dialect);
