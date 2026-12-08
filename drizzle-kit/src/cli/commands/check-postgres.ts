import { ddlDiffDry } from '../../dialects/postgres/diff';
import type { SchemaSource } from '../../dialects/postgres/drizzle';
import { postgresMigrationDialect } from '../../dialects/postgres/folder';
import { stateOfSchema } from '../../dialects/postgres/serializer';
import { type CheckWarning, schemaWarnings as sharedSchemaWarnings } from '../../migrations/check-schema';
import type { MigrationHistory } from '../../migrations/history';
import type { MigrationSnapshot } from '../../migrations/reconstruct';

// Compares a postgres schema with a migrations folder that already passed `check`.
export const schemaWarnings = (
	migrations: MigrationHistory<MigrationSnapshot>,
	schemaSource: SchemaSource,
): Promise<CheckWarning[]> =>
	sharedSchemaWarnings({
		migrations,
		dialect: postgresMigrationDialect,
		loadSchema: async () => stateOfSchema(await schemaSource.load()),
		diff: (from, to) => ddlDiffDry(from, to, 'default'),
	});
