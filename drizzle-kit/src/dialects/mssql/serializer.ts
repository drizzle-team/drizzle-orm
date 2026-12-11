import { interimToDDL } from './ddl';
import { fromDrizzleSchema, type prepareFromSchemaFiles } from './drizzle';

// Converts an mssql schema to its state. generate, export and check all call it, so they agree on what the schema
// is. `stage` names the step that failed, and `ddl` is null when the schema step failed.
export const stateOfSchema = (prepared: Awaited<ReturnType<typeof prepareFromSchemaFiles>>) => {
	const { schema, metadata, errors } = fromDrizzleSchema(prepared, () => true);
	if (errors.length > 0) {
		return { stage: 'schema', ddl: null, metadata, errors, warnings: [] as string[] };
	}
	const { ddl, errors: ddlErrors } = interimToDDL(schema);
	return { stage: 'ddl', ddl, metadata, errors: ddlErrors, warnings: [] as string[] };
};
