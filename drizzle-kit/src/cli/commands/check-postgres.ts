import { ddlDiffDry } from '../../dialects/postgres/diff';
import type { SchemaSource } from '../../dialects/postgres/drizzle';
import { postgresFolder } from '../../dialects/postgres/folder';
import { stateOfSchema } from '../../dialects/postgres/serializer';
import { type CheckWarning, schemaWarnings as sharedSchemaWarnings } from '../../folder/check-schema';
import type { MigrationsFolder } from '../../folder/history';
import type { FolderSnapshot } from '../../folder/reconstruct';

// Compares a postgres schema with a migrations folder that already passed `check`.
export const schemaWarnings = (
	migrations: MigrationsFolder<FolderSnapshot>,
	schemaSource: SchemaSource,
): Promise<CheckWarning[]> =>
	sharedSchemaWarnings({
		migrations,
		folder: postgresFolder,
		loadSchema: async () => stateOfSchema(await schemaSource.load()),
		diff: (from, to) => ddlDiffDry(from, to, 'default'),
	});
