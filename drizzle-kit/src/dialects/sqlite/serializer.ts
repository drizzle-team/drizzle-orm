import { interimToDDL } from './ddl';
import { fromDrizzleSchema, type PreparedSqliteSchema } from './drizzle';

// Converts a sqlite schema to its state. generate, export and check all call it, so they agree on what the schema
// is. Only `interimToDDL` reports errors, so `stage` is always 'ddl'.
export const stateOfSchema = (prepared: PreparedSqliteSchema) => {
	const { schema, metadata } = fromDrizzleSchema(prepared.tables, prepared.views);
	const { ddl, errors } = interimToDDL(schema);
	return { stage: 'ddl' as const, ddl, metadata, errors, warnings: [] as string[] };
};
