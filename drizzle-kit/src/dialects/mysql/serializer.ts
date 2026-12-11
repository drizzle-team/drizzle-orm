import { interimToDDL } from './ddl';
import { fromDrizzleSchema, type prepareFromSchemaFiles } from './drizzle';

// Converts a mysql schema to its state. generate, export and check all call it, so they agree on what the schema
// is. Only `interimToDDL` reports errors, so `stage` is always 'ddl'.
export const stateOfSchema = (prepared: Awaited<ReturnType<typeof prepareFromSchemaFiles>>) => {
	const { schema, metadata } = fromDrizzleSchema(prepared.tables, prepared.views);
	const { ddl, errors } = interimToDDL(schema);
	return { stage: 'ddl' as const, ddl, metadata, errors, warnings: [] as string[] };
};
