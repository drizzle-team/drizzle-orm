import { PostgresCommutativity } from '../postgres/commutativity';
import { builtinPolicyRoles } from './grammar';

// Two tables of a schema can share an index name in Cockroach, so DROP INDEX and RENAME INDEX name the table
// (`"s"."t"@"i"`). drizzle's cockroach-core has no serial column type.
export const cockroachCommutativity = new PostgresCommutativity({
	indexScope: 'table',
	builtinPolicyRoles,
	serial: null,
});

export const footprintsOf = cockroachCommutativity.footprintsOf;
