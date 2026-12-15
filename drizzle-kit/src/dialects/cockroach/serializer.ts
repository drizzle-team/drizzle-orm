import { interimToDDL } from './ddl';
import { fromDrizzleSchema, type prepareFromSchemaFiles } from './drizzle';

// Converts a cockroach schema to its state. generate, export and check all call it, so they agree on what the
// schema is. `stage` names the step that gave the errors, and `ddl` is null when `fromDrizzleSchema` fails.
export const stateOfSchema = (prepared: Awaited<ReturnType<typeof prepareFromSchemaFiles>>) => {
	// TODO: do we want to export everything or ignore .existing and respect entity filters in config
	const { schema, metadata, errors, warnings } = fromDrizzleSchema(prepared, () => true);
	if (errors.length > 0) return { stage: 'schema' as const, ddl: null, metadata, errors, warnings };
	const { ddl, errors: ddlErrors } = interimToDDL(schema);
	return { stage: 'ddl' as const, ddl, metadata, errors: ddlErrors, warnings };
};
