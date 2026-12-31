// Builds the footprints of cockroach statements from the rule that postgres and cockroach share. The cockroach
// profile scopes index names to the table and lists the built-in roles of policies.

import { footprintBuilder } from '../../commutativity/footprint';
import { familyRule } from '../postgres-family/commutativity-rules';
import { builtinPolicyRoles } from './grammar';

// Two tables of a schema can share an index name in Cockroach, so DROP INDEX and RENAME INDEX name the table
// (`"s"."t"@"i"`).
export const footprintsOf = footprintBuilder(familyRule({ indexScope: 'table', builtinPolicyRoles }));
