import { footprintBuilder } from '../postgres-family/commutativity-rules';
import { builtinPolicyRoles, isSerialType } from './grammar';

export const footprintsOf = footprintBuilder({ indexScope: 'schema', builtinPolicyRoles, serial: { isSerialType } });
