import type { GenerateHandler } from '../cli/commands/generate-postgres';
import { cockroachFolder, readFolder as readCockroachFolder } from '../dialects/cockroach/folder';
import { readFolder as readPostgresFolder } from '../dialects/postgres/folder';
import type { Dialect } from '../utils/schemaValidator';
import { type CheckWarning, schemaWarnings } from './check-schema';
import type { MigrationsFolder } from './history';
import type { FolderSnapshot } from './reconstruct';

// A dialect has the delta format when it reads a migrations folder itself. The commands read the format from this
// registry, and a dialect without an entry keeps the older behavior: it stores the full state in every snapshot
// and cannot fix a conflict by deleting migrations.
export type DeltaFormatCommands = {
	readFolder: (out: string) => MigrationsFolder<FolderSnapshot>;
	generate: () => Promise<{ handle: GenerateHandler }>;
	// Compares the schema files with the migrations, when `check` gets a schema path.
	schemaWarnings: (migrations: MigrationsFolder<FolderSnapshot>, filenames: string[]) => Promise<CheckWarning[]>;
};

export const deltaFormats = {
	postgresql: {
		readFolder: readPostgresFolder,
		generate: () => import('../cli/commands/generate-postgres'),
		schemaWarnings: async (migrations, filenames) => {
			const { SchemaSource } = await import('../dialects/postgres/drizzle');
			const { schemaWarnings } = await import('../cli/commands/check-postgres');
			return schemaWarnings(migrations, SchemaSource.fromFilenames(filenames));
		},
	},
	cockroach: {
		readFolder: readCockroachFolder,
		generate: () => import('../cli/commands/generate-cockroach'),
		schemaWarnings: async (migrations, filenames) => {
			const { ddlDiffDry } = await import('../dialects/cockroach/diff');
			const { prepareFromSchemaFiles } = await import('../dialects/cockroach/drizzle');
			const { stateOfSchema } = await import('../dialects/cockroach/serializer');
			return schemaWarnings({
				migrations,
				folder: cockroachFolder,
				loadSchema: async () => stateOfSchema(await prepareFromSchemaFiles(filenames)),
				diff: (from, to) => ddlDiffDry(from, to, 'default'),
			});
		},
	},
} satisfies Partial<Record<Dialect, DeltaFormatCommands>>;

export type DeltaFormatDialect = keyof typeof deltaFormats;

// The dialects with the delta format, for messages that list them.
export const deltaFormatDialects = Object.keys(deltaFormats) as DeltaFormatDialect[];

export const usesDeltaFormat = (dialect: Dialect): dialect is DeltaFormatDialect =>
	Object.hasOwn(deltaFormats, dialect);
