import type { TSESLint } from '@typescript-eslint/utils';
import { name, version } from '../package.json';
import all from './configs/all';
import recommended from './configs/recommended';
import deleteRule from './enforce-delete-with-where';
import updateRule from './enforce-update-with-where';
import numberAggregateRule from './no-number-typed-aggregate';
import inArrayRule from './no-variable-length-in-array';

export const rules = {
	'enforce-delete-with-where': deleteRule,
	'enforce-update-with-where': updateRule,
	'no-variable-length-in-array': inArrayRule,
	'no-number-typed-aggregate': numberAggregateRule,
} satisfies Record<string, TSESLint.RuleModule<string, readonly unknown[]>>;

export const configs = { all, recommended };

export const meta = { name, version };
