import { footprintBuilder } from '../../commutativity/footprint';
import { familyRule } from '../postgres-family/commutativity-rules';
import { builtinPolicyRoles } from './grammar';

export const footprintsOf = footprintBuilder(familyRule({ indexScope: 'schema', builtinPolicyRoles }));
