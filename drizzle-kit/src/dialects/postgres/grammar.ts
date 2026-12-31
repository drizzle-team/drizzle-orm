import { applyEdits, ast, parseAst, readNames, tokenize } from 'open-grammar/postgres/query';
import {
	hasTimeZoneSuffix,
	isDate,
	isTime,
	parseEWKB,
	parseIntervalFields,
	possibleIntervals,
	stringifyArray,
	stringifyTuplesArray,
	trimChar,
	wrapWith,
} from '../../utils';
import { type ArrayValue, parseArray, parseExpressionArray } from '../../utils/parse-pgarray';
import { parse, stringify } from '../../utils/when-json-met-bigint';
import { hash } from '../common';
import {
	escapeForSqlDefault,
	escapeForSqlTemplate,
	escapeForTsLiteral,
	numberForTs,
	parseParams,
	unescapeFromSqlDefault,
} from '../grammar';
import type { TextNamesReader } from '../grammar';
import type { Column, DiffEntities, Index, PostgresDDL, PostgresEntities } from './ddl';
import type { Import } from './typescript';

// a constant default is stored as one quoted literal ('...'::type, the cast is trimmed on introspect),
// anything else (function call, operator, cast of an expression) is an expression
// works only for string types - text, macaddr, uuid, etc.
const isQuotedLiteral = (value: string) => /^'(?:[^']|'')*'$/s.test(value);

// The array of a default such as `'{1,2}'` as TypeScript. The default stays SQL text if it is another expression, or if
// `itemToTs` gives null for an item.
const arrayToTs = (value: string, itemToTs: (item: string) => string | null) => {
	try {
		return stringifyArray(parseArray(trimChar(trimChar(value, ['(', ')']), "'")), 'ts', (item) => {
			const text = itemToTs(item);
			if (text === null) throw new Error(`Array item '${item}' has no TypeScript form`);
			return text;
		});
	} catch {
		return `sql\`${escapeForSqlTemplate(value)}\``;
	}
};

const arrayDepth = (value: ArrayValue): number => Array.isArray(value) ? 1 + arrayDepth(value[0] ?? null) : 0;

// Postgres accepts a default array of any depth, whatever the dimensions of the column are. The TypeScript type of the
// column has the declared dimensions, so an array of another depth stays SQL text.
export const arrayDefaultToTs = (grammarType: SqlType, type: string, value: string | null, dimensions: number) => {
	const res = grammarType.toArrayTs(type, value);
	if (!value || value === "'{}'") return res;
	try {
		const array = value.startsWith('ARRAY[') ? parseExpressionArray(value) : parseArray(trimChar(value, "'"));
		if (arrayDepth(array) === dimensions) return res;
	} catch {
		return res;
	}
	return { ...res, default: `sql\`${escapeForSqlTemplate(value)}\`` };
};

export interface SqlType {
	drizzleImport(): Import;
	defaultFromDrizzle<MODE = unknown>(value: unknown, mode?: MODE, config?: unknown): Column['default'];
	defaultArrayFromDrizzle<MODE = unknown>(
		value: any[],
		dimensions: number,
		mode?: MODE,
		config?: unknown,
	): Column['default'];
	defaultFromIntrospect(value: string): Column['default'];
	defaultArrayFromIntrospect(value: string): Column['default']; // todo: remove?
	toTs(type: string, value: string | null): { options?: Record<string, unknown>; default: string; customType?: string }; // customType for Custom
	toArrayTs(
		type: string,
		value: string | null,
	): { options?: Record<string, unknown>; default: string; customType?: string };
}

export const SmallInt: SqlType = {
	drizzleImport: () => 'smallint',
	defaultFromDrizzle: (value) => {
		return String(value);
	},
	defaultArrayFromDrizzle: (value) => {
		return `'${stringifyArray(value, 'sql', (v) => String(v))}'`;
	},
	defaultFromIntrospect: (value) => {
		return trimChar(value, "'"); // 10, but '-10'
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (_, value) => {
		if (!value) return { default: '' };

		const { value: def } = numberForTs(value);

		return { default: def };
	},
	toArrayTs: (_, value) => {
		if (!value) return { default: '' };

		return { default: arrayToTs(value, (v) => `${v}`) };
	},
};

export const Int: SqlType = {
	drizzleImport: () => 'integer',
	defaultFromDrizzle: SmallInt.defaultFromDrizzle,
	defaultArrayFromDrizzle: SmallInt.defaultArrayFromDrizzle,
	defaultFromIntrospect: SmallInt.defaultFromIntrospect,
	defaultArrayFromIntrospect: SmallInt.defaultArrayFromIntrospect,
	toTs: SmallInt.toTs,
	toArrayTs: SmallInt.toArrayTs,
};

export const BigInt: SqlType = {
	drizzleImport: () => 'bigint',
	defaultFromDrizzle: (value) => {
		return String(value);
	},
	defaultArrayFromDrizzle: (value) => {
		return `'${stringifyArray(value, 'sql', (v) => String(v))}'`;
	},
	defaultFromIntrospect: (value) => {
		return trimChar(value, "'"); // 10, but '-10'
	},
	defaultArrayFromIntrospect: (value) => {
		return value;
	},
	toTs: (_, value) => {
		if (!value) return { options: { mode: 'number' }, default: '' };
		const { mode, value: def } = numberForTs(value);
		return { options: { mode }, default: def };
	},
	toArrayTs: (_, value) => {
		if (!value) return { options: { mode: 'number' }, default: '' };

		return { options: { mode: 'bigint' }, default: arrayToTs(value, (v) => `${v}n`) };
	},
};

export const Numeric: SqlType = {
	drizzleImport: () => 'numeric',
	defaultFromDrizzle: (value) => {
		return `'${value}'`;
	},
	defaultArrayFromDrizzle: (value) => {
		return `'${stringifyArray(value, 'sql', (v) => String(v))}'`;
	},
	defaultFromIntrospect: (value) => {
		// 10.123, but '9223372036854775807'
		const trimmed = trimChar(value, "'");

		// for expressions like numeric DEFAULT (random() * 10)
		// it is saved to TS file as sql``, which when is read stores in ddl plain expression without ''
		// https://github.com/drizzle-team/drizzle-orm/issues/6495
		if (isNaN(Number(trimmed))) return value;

		return `'${trimmed}'`;
	},
	defaultArrayFromIntrospect: (value) => {
		return value;
	},
	toTs: (type, value) => {
		const [precision, scale] = parseParams(type);
		const options = {} as any;
		if (precision) options['precision'] = Number(precision);
		if (scale) options['scale'] = Number(scale);

		if (!value) return { options, default: '' };

		const trimmed = trimChar(value, "'");

		const { mode, value: def } = numberForTs(trimmed);
		return { options: { mode, ...options }, default: def };
	},
	toArrayTs: (type, value) => {
		const [precision, scale] = parseParams(type);
		const options = {} as any;
		if (precision) options['precision'] = Number(precision);
		if (scale) options['scale'] = Number(scale);

		if (!value) return { options, default: '' };
		/*
			If we'd want it to be smart - we need to check if numeric array has
			any bigints recuresively, it's waaaaay easier to just do sql``
		 */
		// try {
		// 	const trimmed = trimChar(trimChar(value, ['(', ')']), "'");
		// 	const res = parseArray(trimmed);

		// 	return {
		// 		options: { mode: 'bigint', ...options },
		// 		default: stringifyArray(res, 'ts', (v) => {

		// 			return `${v}`;
		// 		}),
		// 	};
		// } catch {
		return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };
		// }
	},
};

export const Real: SqlType = {
	drizzleImport: () => 'real',
	defaultFromDrizzle: (value) => {
		return String(value);
	},
	defaultArrayFromDrizzle: (value) => {
		return `'${stringifyArray(value, 'sql', (v) => String(v))}'`;
	},
	defaultFromIntrospect: (value) => {
		return trimChar(value, "'"); // 10, but '-10'
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (_, value) => {
		if (!value) return { default: '' };

		const { value: def } = numberForTs(value);
		return { default: def };
	},
	toArrayTs: (_, value) => {
		if (!value) return { default: '' };

		return { default: arrayToTs(value, (v) => `${v}`) };
	},
};

export const Double: SqlType = {
	drizzleImport: () => 'doublePrecision',
	defaultFromDrizzle: Real.defaultFromDrizzle,
	defaultArrayFromDrizzle: Real.defaultArrayFromDrizzle,
	defaultFromIntrospect: Real.defaultFromIntrospect,
	defaultArrayFromIntrospect: Real.defaultArrayFromIntrospect,
	toTs: Real.toTs,
	toArrayTs: Real.toArrayTs,
};

export const Boolean: SqlType = {
	drizzleImport: () => 'boolean',
	defaultFromDrizzle: (value) => {
		return String(value);
	},
	defaultArrayFromDrizzle: (value) => {
		return `'${stringifyArray(value, 'sql', (v) => (v === true ? 't' : 'f'))}'`;
	},
	defaultFromIntrospect: (value) => {
		return trimChar(value, "'");
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (_, value) => {
		if (!value) return { default: '' };

		if (value !== 'true' && value !== 'false') {
			return { default: `sql\`${escapeForSqlTemplate(value)}\`` };
		}

		return { default: value ?? '' };
	},
	toArrayTs: (_, value) => {
		if (!value) return { default: '' };

		return { default: arrayToTs(value, (v) => (v === 't' ? 'true' : 'false')) };
	},
};

export const Char: SqlType = {
	drizzleImport: () => 'char',
	defaultFromDrizzle: (value) => {
		const escaped = escapeForSqlDefault(value as string);
		return `'${escaped}'`;
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v !== 'string') throw new Error();
			const escaped = v
				.replaceAll("'", "''")
				.replaceAll('\\', '\\\\')
				.replaceAll('"', '\\"');
			if (v.includes('\\') || v.includes('"') || v.includes(',') || v.length === 0) {
				return `"${escaped}"`;
			}
			return escaped;
		});
		return `'${res}'`;
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: any = {};
		const [length] = parseParams(type);
		if (length) options['length'] = Number(length);
		if (!value) return { options, default: '' };

		if (!isQuotedLiteral(value)) {
			return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };
		}

		const escaped = escapeForTsLiteral(unescapeFromSqlDefault(trimChar(value, "'")));
		return { options, default: escaped };
	},
	toArrayTs: (type, value) => {
		const options: any = {};
		const [length] = parseParams(type);
		if (length) options['length'] = Number(length);
		if (!value) return { options, default: '' };

		return {
			options,
			default: arrayToTs(value, (v) => escapeForTsLiteral(unescapeFromSqlDefault(trimChar(v, "'"), 'arr'))),
		};
	},
};

export const Varchar: SqlType = {
	drizzleImport: () => 'varchar',
	defaultFromDrizzle: Char.defaultFromDrizzle,
	defaultArrayFromDrizzle: Char.defaultArrayFromDrizzle,
	defaultFromIntrospect: Char.defaultFromIntrospect,
	defaultArrayFromIntrospect: Char.defaultArrayFromIntrospect,
	toTs: Char.toTs,
	toArrayTs: Char.toArrayTs,
};

export const Text: SqlType = {
	drizzleImport: () => 'text',
	defaultFromDrizzle: Char.defaultFromDrizzle,
	defaultArrayFromDrizzle: Char.defaultArrayFromDrizzle,
	defaultFromIntrospect: Char.defaultFromIntrospect,
	defaultArrayFromIntrospect: Char.defaultArrayFromIntrospect,
	toTs: Char.toTs,
	toArrayTs: Char.toArrayTs,
};

export const toDefaultArray = (
	value: any[],
	dimensions: number,
	cb: (it: unknown) => string,
	depth: number = 0,
): string => {
	if (depth === dimensions) {
		const res = cb(value);
		if (res.includes('"')) return `"${res.replaceAll('"', '\\"')}"`;
		return `"${res}"`;
	}

	if (Array.isArray(value)) {
		const inner = value.map((v) => {
			return toDefaultArray(v, dimensions, cb, depth + 1);
		}).join(',');
		if (depth === 0) return `{${inner}}`;
		return `${inner}`;
	}

	return cb(value);
};

export const Json: SqlType = {
	drizzleImport: () => 'json',
	defaultFromDrizzle: (value) => {
		const stringified = stringify(value, (_, value) => {
			if (typeof value !== 'string') return value;
			return value.replaceAll("'", "''");
		});
		return `'${stringified}'`;
	},
	defaultArrayFromDrizzle: (def, dimensions) => {
		const value = toDefaultArray(def, dimensions, (it) =>
			stringify(it, (_, value) => {
				if (typeof value !== 'string') return value;
				return value.replaceAll("'", "''");
			}));
		return `'${value}'`;
	},
	defaultFromIntrospect: (value) => value,
	defaultArrayFromIntrospect: (value) => value,
	toTs: (_, value) => {
		if (!value) return { default: '' };

		const trimmed = trimChar(value, "'");
		try {
			const parsed = parse(trimmed);
			const stringified = stringify(
				parsed,
				(_, value) => {
					if (typeof value !== 'string') return value;
					return value.replaceAll("''", "'");
				},
				undefined,
				true,
			)!;
			return { default: stringified };
		} catch {}
		return { default: `sql\`${escapeForSqlTemplate(value)}\`` };
	},
	toArrayTs: (_, def) => {
		if (!def) return { default: '' };
		return { default: `sql\`${escapeForSqlTemplate(def)}\`` };
	},
};

export const Jsonb: SqlType = {
	drizzleImport: () => 'jsonb',
	defaultFromDrizzle: (value) => {
		const stringified = stringify(value, (_, value) => {
			if (typeof value !== 'string') return value;
			return value.replaceAll("'", "''");
		});
		return `'${stringified}'`;
	},
	defaultArrayFromDrizzle: (def, dimensions) => {
		const value = toDefaultArray(def, dimensions, (it) =>
			stringify(it, (_, value) => {
				if (typeof value !== 'string') return value;
				return value.replaceAll("'", "''");
			}));
		return `'${value}'`;
	},
	/*
 		TODO: make less hacky,
 		from: `'{"key": "value"}'`,
 		to:   `'{"key":"value"}'`
 	 */
	defaultFromIntrospect: (value) => value.replaceAll(`": "`, `":"`),
	defaultArrayFromIntrospect: (value) => value,
	toTs: Json.toTs,
	toArrayTs: Json.toArrayTs,
};

export const Time: SqlType = {
	drizzleImport: () => 'time',
	defaultFromDrizzle: (value) => {
		return wrapWith(String(value), "'");
	},
	defaultArrayFromDrizzle: (value) => {
		return wrapWith(
			stringifyArray(value, 'sql', (v) => String(v)),
			"'",
		);
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);

		if (!value) return { options, default: '' };
		if (!isQuotedLiteral(value) || !isTime(value)) return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };

		return { options, default: value };
	},
	toArrayTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);

		if (!value) return { options, default: '' };

		return {
			options,
			default: arrayToTs(value, (v) => {
				const trimmed = trimChar(v, "'");
				return isTime(trimmed) ? wrapWith(v, "'") : `sql\`${trimmed}\``;
			}),
		};
	},
};
export const TimeTz: SqlType = {
	drizzleImport: () => 'time',
	defaultFromDrizzle: (value) => {
		const v = String(value);
		const def = hasTimeZoneSuffix(v) ? v : v + '+00';
		return wrapWith(def, "'");
	},
	defaultArrayFromDrizzle: (value) => {
		return wrapWith(
			stringifyArray(value, 'sql', (v) => {
				return hasTimeZoneSuffix(v) ? v : v + '+00';
			}),
			"'",
		);
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);
		options['withTimezone'] = true;

		if (!value) return { options, default: '' };
		if (!isQuotedLiteral(value) || !isTime(value)) return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };

		return { options, default: value };
	},
	toArrayTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);
		options['withTimezone'] = true;

		if (!value) return { options, default: '' };

		return { options, default: arrayToTs(value, (v) => isTime(v) ? wrapWith(v, "'") : null) };
	},
};

export const DateType: SqlType = {
	drizzleImport: () => 'date',
	defaultFromDrizzle: (value) => {
		if (typeof value === 'string') return wrapWith(value, "'");
		if (!(value instanceof Date)) {
			throw new Error(
				'"date" default value must be instance of Date or String',
			);
		}

		const mapped = value.toISOString().split('T')[0];
		return wrapWith(mapped, "'");
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v === 'string') return v;
			if (v instanceof Date) {
				return v.toISOString().split('T')[0];
			}
			throw new Error(
				'Unexpected default value for "date", must be String or Date',
			);
		});
		return wrapWith(res, "'");
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		if (!value) return { default: '' };
		const trimmed = trimChar(value, "'");
		if (!isDate(trimmed)) return { default: `sql\`${escapeForSqlTemplate(value)}\`` };

		return { default: value };
	},
	toArrayTs: (type, value) => {
		if (!value) return { default: '' };

		// `defaultArrayFromDrizzle` does not quote an item, so an item with a space, such as `0044-03-15 BC`, stays SQL text.
		return { default: arrayToTs(value, (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) ? wrapWith(v, "'") : null) };
	},
};

export const Timestamp: SqlType = {
	drizzleImport: () => 'timestamp',
	defaultFromDrizzle: (value, _type) => {
		if (typeof value === 'string') return wrapWith(value, "'");
		if (!(value instanceof Date)) {
			throw new Error(
				'Timestamp default value must be instance of Date or String',
			);
		}

		const mapped = value
			.toISOString()
			.replace('T', ' ')
			.replace('Z', ' ')
			.slice(0, 23);
		return wrapWith(mapped, "'");
	},
	defaultArrayFromDrizzle: (value, _type) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v === 'string') return wrapWith(v, '"');

			if (v instanceof Date) {
				return wrapWith(
					v.toISOString().replace('T', ' ').replace('Z', ' ').slice(0, 23),
					'"',
				);
			}
			throw new Error(
				'Unexpected default value for Timestamp, must be String or Date',
			);
		});
		return wrapWith(res, "'");
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);

		if (!value) return { options, default: '' };
		let patched = trimChar(value, "'");
		patched = patched.includes('T') ? patched : patched.replace(' ', 'T') + 'Z';

		const test = new Date(patched);

		if (isNaN(test.getTime())) return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };

		return { options, default: `new Date('${patched}')` };
	},
	toArrayTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);

		if (!value) return { options, default: '' };

		return {
			options,
			default: arrayToTs(value, (v) => {
				const patched = v.includes('T') ? v : v.replace(' ', 'T') + 'Z';
				return isNaN(new Date(patched).getTime()) ? null : `new Date("${patched}")`;
			}),
		};
	},
};
export const TimestampTz: SqlType = {
	drizzleImport: () => 'timestamp',
	defaultFromDrizzle: (value, _type) => {
		if (typeof value === 'string') {
			const mapped = hasTimeZoneSuffix(value) ? value : value + '+00';
			return wrapWith(mapped, "'");
		}

		if (!(value instanceof Date)) {
			throw new Error(
				'Timestamp default value must be instance of Date or String',
			);
		}

		const mapped = value.toISOString().replace('T', ' ').replace('Z', '+00');

		return wrapWith(mapped, "'");
	},
	defaultArrayFromDrizzle: (value, _type) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v === 'string') {
				const mapped = hasTimeZoneSuffix(v) ? v : v + '+00';
				return wrapWith(mapped, '"');
			}

			if (v instanceof Date) {
				return wrapWith(
					v.toISOString().replace('T', ' ').replace('Z', '+00'),
					'"',
				);
			}
			throw new Error(
				'Unexpected default value for Timestamp, must be String or Date',
			);
		});

		return wrapWith(res, "'");
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);
		options['withTimezone'] = true;

		if (!value) return { options, default: '' };
		let patched = trimChar(value, "'");

		const test = new Date(patched);

		if (isNaN(test.getTime())) return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };

		return { options, default: `new Date('${patched}')` };
	},
	toArrayTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);
		options['withTimezone'] = true;

		if (!value) return { options, default: '' };

		return {
			options,
			default: arrayToTs(value, (v) => {
				const trimmed = trimChar(v, "'");
				return isNaN(new Date(trimmed).getTime()) ? null : `new Date("${trimmed}")`;
			}),
		};
	},
};

export const Uuid: SqlType = {
	drizzleImport: () => 'uuid',
	defaultFromDrizzle: (value) => {
		return `'${value}'`;
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v !== 'string') throw new Error();
			return v;
		});
		return `'${res}'`;
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: any = {};
		if (!value) return { options, default: '' };

		// Do not trim here
		// all expressions are without '' already
		// just check for expression

		if (value === 'gen_random_uuid()') return { options, default: '.defaultRandom()' };

		if (!isQuotedLiteral(value)) {
			return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };
		}

		return { options, default: `"${trimChar(value, "'")}"` };
	},
	toArrayTs: (type, value) => {
		const options: any = {};
		if (!value) return { options, default: '' };

		return { options, default: arrayToTs(value, (v) => `"${v}"`) };
	},
};

export const Interval: SqlType = {
	drizzleImport: () => 'interval',
	defaultFromDrizzle: (value) => {
		return `'${value}'`;
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v !== 'string') throw new Error();
			return `"${v}"`;
		});

		return `'${res}'`;
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: { precision?: number; fields?: typeof possibleIntervals[number] } = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);
		const fields = parseIntervalFields(type);
		if (fields.fields) options['fields'] = fields.fields;

		if (!value) return { options, default: '' };

		if (!isQuotedLiteral(value)) {
			return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };
		}

		return { options, default: `"${trimChar(value, "'")}"` };
	},
	toArrayTs: (type, value) => {
		const options: any = {};
		const [precision] = parseParams(type);
		if (precision) options['precision'] = Number(precision);
		const fields = parseIntervalFields(type);
		if (fields.fields) options['fields'] = fields.fields;

		if (!value) return { options, default: '' };

		return { options, default: arrayToTs(value, (v) => `"${v}"`) };
	},
};

export const Inet: SqlType = {
	drizzleImport: () => 'inet',
	defaultFromDrizzle: (value) => {
		return `'${value}'`;
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v !== 'string') throw new Error();
			return v;
		});

		return wrapWith(res, "'");
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (_, value) => {
		if (!value) return { default: '' };

		if (!isQuotedLiteral(value)) {
			return { default: `sql\`${escapeForSqlTemplate(value)}\`` };
		}

		return { default: `"${trimChar(value, "'")}"` };
	},
	toArrayTs: (_, value) => {
		if (!value) return { default: '' };

		return { default: arrayToTs(value, (v) => `"${v}"`) };
	},
};

export const Cidr: SqlType = {
	drizzleImport: () => 'cidr',
	defaultFromDrizzle: (value) => {
		return `'${value}'`;
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v !== 'string') throw new Error();
			return v;
		});

		return wrapWith(res, "'");
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (_, value) => {
		if (!value) return { default: '' };

		if (!isQuotedLiteral(value)) {
			return { default: `sql\`${escapeForSqlTemplate(value)}\`` };
		}

		return { default: `"${trimChar(value, "'")}"` };
	},
	toArrayTs: (_, value) => {
		if (!value) return { default: '' };

		return { default: arrayToTs(value, (v) => `"${v}"`) };
	},
};

export const MacAddr: SqlType = {
	drizzleImport: () => 'macaddr',
	defaultFromDrizzle: (value) => {
		return `'${value}'`;
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v !== 'string') throw new Error();
			return v;
		});

		return wrapWith(res, "'");
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (_, value) => {
		if (!value) return { default: '' };

		if (!isQuotedLiteral(value)) {
			return { default: `sql\`${escapeForSqlTemplate(value)}\`` };
		}

		return { default: `"${trimChar(value, "'")}"` };
	},
	toArrayTs: (_, value) => {
		if (!value) return { default: '' };

		return { default: arrayToTs(value, (v) => `"${v}"`) };
	},
};
export const MacAddr8: SqlType = {
	drizzleImport: () => 'macaddr8',
	defaultFromDrizzle: MacAddr.defaultFromDrizzle,
	defaultArrayFromDrizzle: MacAddr.defaultArrayFromDrizzle,
	defaultFromIntrospect: MacAddr.defaultFromIntrospect,
	defaultArrayFromIntrospect: MacAddr.defaultArrayFromIntrospect,
	toTs: MacAddr.toTs,
	toArrayTs: MacAddr.toArrayTs,
};

export const Vector: SqlType = {
	drizzleImport: () => 'vector',
	defaultFromDrizzle: (value) => {
		return `'[${String(value).replaceAll(' ', '')}]'`;
	},
	defaultArrayFromDrizzle: (value, _dimensions) => {
		const res = stringifyTuplesArray(value, 'sql', (v: number[]) => {
			const res = v.length > 0 ? `"[${String(v).replaceAll(' ', '')}]"` : '"[]"';
			return res;
		});

		return wrapWith(res.replaceAll(' ', ''), "'");
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value;
	},
	toTs: (type, value) => {
		const options: { dimensions?: number } = {};
		const [dimensions] = parseParams(type);
		if (dimensions) options['dimensions'] = Number(dimensions);

		if (!value) return { options, default: '' };

		if (!isQuotedLiteral(value)) return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };

		return { options, default: trimChar(value, "'") };
	},
	toArrayTs: (type, value) => {
		const options: { dimensions?: number } = {};
		const [dimensions] = parseParams(type);
		if (dimensions) options['dimensions'] = Number(dimensions);
		if (!value) return { options, default: '' };

		return { options, default: arrayToTs(value, (v) => v) };
	},
};
export const HalfVec: SqlType = {
	drizzleImport: () => 'halfvec',
	defaultFromDrizzle: Vector.defaultFromDrizzle,
	defaultArrayFromDrizzle: Vector.defaultArrayFromDrizzle,
	defaultFromIntrospect: Vector.defaultFromIntrospect,
	defaultArrayFromIntrospect: Vector.defaultArrayFromIntrospect,
	toTs: Vector.toTs,
	toArrayTs: Vector.toArrayTs,
};
export const SparseVec: SqlType = {
	drizzleImport: () => 'sparsevec',
	defaultFromDrizzle: (value) => {
		return wrapWith(String(value), "'");
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			return `"${String(v).replaceAll(' ', '')}"`;
		});

		return wrapWith(res, "'");
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value;
	},
	toTs: (type, value) => {
		const options: { dimensions?: number } = {};
		const [dimensions] = parseParams(type);
		if (dimensions) options['dimensions'] = Number(dimensions);

		if (!value) return { options, default: '' };

		if (!isQuotedLiteral(value)) return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };

		return { options, default: value };
	},
	toArrayTs: (type, value) => {
		const options: { dimensions?: number } = {};
		const [dimensions] = parseParams(type);
		if (dimensions) options['dimensions'] = Number(dimensions);
		if (!value) return { options, default: '' };

		return { options, default: arrayToTs(value, (v) => wrapWith(v, "'")) };
	},
};

export const Bit: SqlType = {
	drizzleImport: () => 'bit',
	defaultFromDrizzle: (value, _) => {
		return `'${value}'`;
	},
	defaultArrayFromDrizzle: (value, _type) => {
		return `'${stringifyArray(value, 'sql', (v) => String(v))}'`;
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const [dimensions] = parseParams(type);
		const options = dimensions ? { dimensions: Number(dimensions) } : {};

		if (!value) return { options, default: '' };

		if (/^'[01]+'$/.test(value)) {
			return { options, default: value };
		}

		return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };
	},
	toArrayTs: (type, value) => {
		const [dimensions] = parseParams(type);
		const options = dimensions ? { dimensions: Number(dimensions) } : {};

		if (!value) return { default: '' };

		return { options, default: arrayToTs(value, (v) => /^[01]+$/.test(v) ? `"${v}"` : null) };
	},
};

export const Point: SqlType = {
	drizzleImport: () => 'point',
	defaultFromDrizzle: (value, mode) => {
		if (!value) return '';

		if (mode === 'xy') {
			const v: { x: number; y: number } = value as { x: number; y: number };
			return Object.values(v).length > 0 ? `'(${v.x},${v.y})'` : '';
		}
		if (mode === 'tuple') {
			const v: number[] = value as number[];
			return v.length > 0 ? `'(${v[0]},${v[1]})'` : '';
		}

		throw new Error('unknown point type');
	},
	defaultArrayFromDrizzle: function(value: any[], dimensions: number, mode): Column['default'] {
		let res;

		if (mode === 'tuple') {
			res = stringifyTuplesArray(value, 'sql', (x: number[]) => {
				const res = x.length > 0 ? `(${x[0]},${x[1]})` : '{}';
				return `"${res}"`;
			});
		} else if (mode === 'xy') {
			res = stringifyArray(value, 'sql', (x: { x: number; y: number }, _depth: number) => {
				const res = Object.values(x).length > 0 ? `(${x.x},${x.y})` : '{}';
				return `"${res}"`;
			});
		} else throw new Error('unknown point type');

		return wrapWith(res, "'");
	},
	defaultFromIntrospect: function(value: string): string {
		return value;
	},
	defaultArrayFromIntrospect: function(value: string): string {
		return value;
	},
	toTs: function(
		type: string,
		value: string | null,
	): { options?: Record<string, unknown>; default: string } {
		if (!value) return { default: '' };

		if (/^'\(\d+,\d+\)'$/.test(value)) {
			return { default: trimChar(value, "'").replace('(', '[').replace(')', ']'), options: {} };
		}

		return { default: `sql\`${escapeForSqlTemplate(value)}\``, options: {} };
	},
	toArrayTs: function(type: string, value: string | null): { options?: Record<string, unknown>; default: string } {
		if (!value) return { default: '' };

		return { default: arrayToTs(value, (v) => /^\(\d+,\d+\)$/.test(v) ? v.replace('(', '[').replace(')', ']') : null) };
	},
};

export const Line: SqlType = {
	drizzleImport: () => 'line',
	defaultFromDrizzle: (value, mode) => {
		if (!value) return '';

		if (mode === 'tuple') {
			const v: number[] = value as number[];
			return v.length > 0 ? `'{${v[0]},${v[1]},${v[2]}}'` : '';
		}

		if (mode === 'abc') {
			const v: { a: number; b: number; c: number } = value as {
				a: number;
				b: number;
				c: number;
			};
			return Object.values(v).length > 0 ? `'{${v.a},${v.b},${v.c}}'` : '';
		}

		throw new Error('unknown line type');
	},
	defaultArrayFromDrizzle: function(value: any[], dimensions: number, mode): Column['default'] {
		let res;

		if (mode === 'tuple') {
			res = stringifyTuplesArray(value, 'sql', (x: number[]) => {
				const res = x.length > 0 ? `{${x[0]},${x[1]},${x[2]}}` : '{}';
				return `"${res}"`;
			});
		} else if (mode === 'abc') {
			res = stringifyArray(value, 'sql', (x: { a: number; b: number; c: number }, _depth: number) => {
				const res = Object.values(x).length > 0 ? `{${x.a},${x.b},${x.c}}` : '{}';
				return `"${res}"`;
			});
		} else throw new Error('unknown line type');

		return wrapWith(res, "'");
	},
	defaultFromIntrospect: function(value: string): string {
		return value;
	},
	defaultArrayFromIntrospect: function(value: string): string {
		return value;
	},
	toTs: function(
		type: string,
		value: string | null,
	): { options?: Record<string, unknown>; default: string } {
		if (!value) return { default: '' };

		if (/^'\{\d+,\d+,\d+\}'$/.test(value)) {
			return { default: trimChar(value, "'").replace('{', '[').replace('}', ']'), options: {} };
		}

		return { default: `sql\`${escapeForSqlTemplate(value)}\``, options: {} };
	},
	toArrayTs: function(type: string, value: string | null): { options?: Record<string, unknown>; default: string } {
		if (!value) return { default: '' };

		return {
			default: arrayToTs(value, (v) => /^\{\d+,\d+,\d+\}$/.test(v) ? v.replace('{', '[').replace('}', ']') : null),
		};
	},
};

export const GeometryPoint: SqlType = {
	drizzleImport: () => 'geometry',
	defaultFromDrizzle: (value, mode, config) => {
		if (!value) return '';

		const srid: number | undefined = config ? Number(config) : undefined;
		let sridPrefix = srid ? `SRID=${srid};` : '';
		if (mode === 'tuple') {
			const v: number[] = value as number[];
			return v.length > 0 ? `'${sridPrefix}POINT(${v[0]} ${v[1]})'` : '';
		}

		if (mode === 'object') {
			const v: { x: number; y: number } = value as { x: number; y: number };
			return Object.values(v).length > 0
				? `'${sridPrefix}POINT(${v.x} ${v.y})'`
				: '';
		}

		throw new Error('unknown geometry type');
	},
	defaultArrayFromDrizzle: function(
		value: any[],
		dimensions: number,
		mode,
		config,
	): string {
		// Parse to ARRAY[]
		let res;
		const srid: number | undefined = config ? Number(config) : undefined;
		let sridPrefix = srid ? `SRID=${srid};` : '';
		if (mode === 'tuple') {
			res = stringifyTuplesArray(value, 'geometry-sql', (x: number[]) => {
				const res = `${sridPrefix}POINT(${x[0]} ${x[1]})`;
				return `'${res}'`;
			});
		} else if (mode === 'object') {
			res = stringifyArray(value, 'geometry-sql', (x: { x: number; y: number }, _depth: number) => {
				const res = `${sridPrefix}POINT(${x.x} ${x.y})`;
				return `'${res}'`;
			});
		} else throw new Error('unknown geometry type');

		return res;
	},
	defaultFromIntrospect: function(value: string): Column['default'] {
		let def: string;

		try {
			const { srid, point } = parseEWKB(trimChar(value, "'"));
			let sridPrefix = srid ? `SRID=${srid};` : '';
			def = `'${sridPrefix}POINT(${point[0]} ${point[1]})'`;
		} catch {
			def = value;
		}

		return def;
	},
	defaultArrayFromIntrospect: function(value: string): Column['default'] {
		// If {} array - parse to ARRAY[]

		/**
		 * Potential values here are:
		 * DEFAULT {'POINT(10 10)'} -> '{010100000000000000000024400000000000002440}'::geometry(Point,435)[]
		 * DEFAULT ARRAY['POINT(10 10)'] -> ARRAY['POINT(10 10)'::text]
		 * DEFAULT ARRAY['POINT(10 10)']::geometry(point) -> ARRAY['010100000000000000000024400000000000002440'::geometry(Point)]
		 * DEFAULT ARRAY['POINT(10 10)'::text]::geometry(point) -> ARRAY[('POINT(10 10)'::text)::geometry(Point)]
		 */
		let def = value;

		if (def === "'{}'") return def;

		try {
			if (value.startsWith("'{") && value.endsWith("}'")) {
				const parsed = parseArray(trimChar(value, "'"));

				def = stringifyArray(parsed, 'geometry-sql', (v) => {
					try {
						const { srid, point } = parseEWKB(v);
						let sridPrefix = srid ? `SRID=${srid};` : '';
						return `'${sridPrefix}POINT(${point[0]} ${point[1]})'`;
					} catch {
						return v;
					}
				});
			} else {
				const parsed = parseExpressionArray(value);
				def = stringifyArray(parsed, 'geometry-sql', (v) => {
					const literal = trimDefaultValueSuffix(trimDefaultValueSuffix(v).replace(/^\((.*)\)$/, '$1'));
					if (!isQuotedLiteral(literal)) return v;
					try {
						const { srid, point } = parseEWKB(trimChar(literal, "'"));
						let sridPrefix = srid ? `SRID=${srid};` : '';
						return `'${sridPrefix}POINT(${point[0]} ${point[1]})'`;
					} catch {
						return literal;
					}
				});
			}
		} catch {}

		return def;
	},
	toTs: function(type: string, value: string | null): { options?: Record<string, unknown>; default: string } {
		if (!value) return { default: '' };

		const options: { srid?: number; type: 'point' } = { type: 'point' };
		const srid = sridOf(type);
		if (srid !== undefined) options.srid = srid;

		if (!isQuotedLiteral(value) || !value.includes('POINT(')) {
			return { default: `sql\`${escapeForSqlTemplate(value)}\``, options };
		}

		const sridInDef = value.startsWith("'SRID=") ? Number(value.split('SRID=')[1].split(';')[0]) : undefined;
		if (srid === undefined && sridInDef) {
			return { default: `sql\`${escapeForSqlTemplate(value)}\``, options };
		}

		const [res1, res2] = value.split('POINT(')[1].split(')')[0].split(' ');

		return { default: `[${res1},${res2}]`, options };
	},
	toArrayTs: function(type: string, value: string | null): { options?: Record<string, unknown>; default: string } {
		if (!value) return { default: '' };

		const options: { srid?: number; type: 'point' } = { type: 'point' };
		const srid = sridOf(type);
		if (srid !== undefined) options.srid = srid;

		if (!value) return { default: '', options };

		if (value === "'{}'") return { default: '[]', options };

		let isDrizzleSql;
		const srids: number[] = [];
		try {
			const trimmed = trimChar(trimChar(value, ['(', ')']), "'");
			const res = parseExpressionArray(trimmed);

			const def = stringifyArray(res, 'ts', (v) => {
				if (v.includes('SRID=')) {
					srids.push(Number(v.split('SRID=')[1].split(';')[0]));
				}
				if (!isQuotedLiteral(v)) isDrizzleSql = true;
				const [res1, res2] = v.split('POINT(')[1].split(')')[0].split(' ');

				return `[${res1}, ${res2}]`;
			});

			if (!isDrizzleSql) isDrizzleSql = srids.some((it) => it !== srids[0]);
			// if there is no srid in type and user defines srids in default
			// we need to return point with srids
			if (!isDrizzleSql && srid === undefined && srids.length > 0) isDrizzleSql = true;

			return {
				options,
				default: isDrizzleSql ? `sql\`${escapeForSqlTemplate(value)}\`` : def,
			};
		} catch {
			return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };
		}
	},
};

export const Enum: SqlType = {
	drizzleImport: () => 'pgEnum',
	defaultFromDrizzle: (value) => {
		if (!value) return '';
		const escaped = (value as string).replaceAll("'", "''");
		return `'${escaped}'`;
	},
	defaultArrayFromDrizzle: (value) => {
		const res = stringifyArray(value, 'sql', (v) => {
			if (typeof v !== 'string') throw new Error();
			const escaped = escapeForSqlDefault(v, 'pg-arr');
			if (v.includes('\\') || v.includes('"') || v.includes(',')) {
				return `"${escaped}"`;
			}
			return escaped;
		});
		return `'${res}'`;
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: any = {};
		const [length] = parseParams(type);
		if (length) options['length'] = Number(length);
		if (!value) return { options, default: '' };
		if (!isQuotedLiteral(value)) return { options, default: `sql\`${escapeForSqlTemplate(value)}\`` };
		const escaped = escapeForTsLiteral(
			trimChar(value, "'").replaceAll("''", "'"),
		);
		return { options, default: escaped };
	},
	toArrayTs: (type, value) => {
		if (!value) return { default: '' };

		return { default: arrayToTs(value, (v) => escapeForTsLiteral(unescapeFromSqlDefault(trimChar(v, "'")))) };
	},
};

export const Serial: SqlType = {
	drizzleImport: () => 'serial',
	defaultFromDrizzle: (value) => {
		throw new Error(`Unexpected default for serial type: ${value}`);
	},
	defaultArrayFromDrizzle: (v) => {
		throw new Error(`Unexpected default for serial type: ${v}`);
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: function(value: string): string {
		return value;
	},
	toTs: () => {
		return { default: '' };
	},
	toArrayTs: () => {
		return { default: '' };
	},
};

export const BigSerial: SqlType = {
	drizzleImport: () => 'bigserial',
	defaultFromDrizzle: Serial.defaultFromDrizzle,
	defaultArrayFromDrizzle: Serial.defaultArrayFromDrizzle,
	defaultFromIntrospect: Serial.defaultFromIntrospect,
	defaultArrayFromIntrospect: Serial.defaultArrayFromIntrospect,
	toTs: () => {
		return { options: { mode: 'number' }, default: '' };
	},
	toArrayTs: () => {
		return { options: { mode: 'number' }, default: '' };
	},
};
export const SmallSerial: SqlType = {
	drizzleImport: () => 'smallserial',
	defaultFromDrizzle: Serial.defaultFromDrizzle,
	defaultArrayFromDrizzle: Serial.defaultArrayFromDrizzle,
	defaultFromIntrospect: Serial.defaultFromIntrospect,
	defaultArrayFromIntrospect: Serial.defaultArrayFromIntrospect,
	toTs: Serial.toTs,
	toArrayTs: Serial.toArrayTs,
};

export const Custom: SqlType = {
	drizzleImport: () => 'customType',
	defaultFromDrizzle: (value) => {
		return String(value);
	},
	defaultArrayFromDrizzle: (value) => {
		return String(value);
	},
	defaultFromIntrospect: (value) => {
		return value;
	},
	defaultArrayFromIntrospect: (value) => {
		return value as string;
	},
	toTs: (type, value) => {
		const options: any = {};
		if (!value) return { options, default: '', customType: type };
		const escaped = escapeForTsLiteral(value);
		return { default: escaped, customType: type };
	},
	toArrayTs: (type, value) => {
		if (!value) return { default: '', customType: type };

		return { default: arrayToTs(value, escapeForTsLiteral), customType: type };
	},
};

const sqlTypes = new Map<string, SqlType>([
	['smallint', SmallInt],
	['integer', Int],
	['bigint', BigInt],
	['numeric', Numeric],
	['decimal', Numeric],
	['real', Real],
	['double', Double],
	['double precision', Double],
	['boolean', Boolean],
	['char', Char],
	['character', Char],
	['varchar', Varchar],
	['char varying', Varchar],
	['character varying', Varchar],
	['text', Text],
	['json', Json],
	['jsonb', Jsonb],
	['time', Time],
	['time with time zone', TimeTz],
	['timestamp', Timestamp],
	['timestamp with time zone', TimestampTz],
	['date', DateType],
	['uuid', Uuid],
	['interval', Interval],
	...possibleIntervals.map((fields): [string, SqlType] => [`interval ${fields}`, Interval]),
	['inet', Inet],
	['cidr', Cidr],
	['macaddr', MacAddr],
	['macaddr8', MacAddr8],
	['vector', Vector],
	['halfvec', HalfVec],
	['sparsevec', SparseVec],
	['bit', Bit],
	['point', Point],
	['line', Line],
	['geometry point', GeometryPoint],
	['serial', Serial],
	['smallserial', SmallSerial],
	['bigserial', BigSerial],
]);

export const typeFor = (type: string, isEnum: boolean): SqlType => {
	if (isEnum) return Enum;
	// `timestamp(3) with time zone[]` has the words `timestamp with time zone`, and `geometry(point,4326)` has the
	// words `geometry point`. A parsed type has one name for `int4` and `integer`, but `int4` is a custom type here.
	// An array of a fixed size, such as `text[3]`, is a custom type too, so the size counts as a word.
	const words = tokenize(type).tokens
		.map((token) => type.slice(token.start, token.end).toLowerCase())
		.filter((word, index, all) => /^[a-z]/.test(word) || (all[index - 1] === '[' && word !== ']'));
	return sqlTypes.get(words.join(' ')) ?? Custom;
};

// drizzle-orm 0.x writes `timestamp (3)`, the current drizzle-orm writes `timestamp(3)`
export const trimTimestampPrecisionSpace = (type: string) => type.replace(/^timestamp \(/, 'timestamp(');

// The SRID of `geometry(point,4326)`.
const sridOf = (type: string) => {
	const srid = parseAst(type, ast.columnDefinition.parts.type).ast?.modifiers[1];
	return srid?.kind === 'integerLiteral' ? srid.value : undefined;
};

export const vectorOps = [
	'vector_l2_ops',
	'vector_ip_ops',
	'vector_cosine_ops',
	'vector_l1_ops',
	'bit_hamming_ops',
	'bit_jaccard_ops',
	'halfvec_l2_ops',
	'sparsevec_l2_ops',
];

export const indexName = (tableName: string, columns: string[]) => {
	return `${tableName}_${columns.join('_')}_index`;
};

export function stringFromIdentityProperty(field: string | number | undefined): string | undefined {
	return typeof field === 'string' ? (field as string) : typeof field === 'undefined' ? undefined : String(field);
}

export function maxRangeForIdentityBasedOn(columnType: string) {
	return columnType === 'integer' ? '2147483647' : columnType === 'bigint' ? '9223372036854775807' : '32767';
}

export function minRangeForIdentityBasedOn(columnType: string) {
	return columnType === 'integer' ? '-2147483648' : columnType === 'bigint' ? '-9223372036854775808' : '-32768';
}

/*
	we can't check for `nextval('${schemaPrefix}${table}_${column}_seq'::regclass)` perfect match
	since table or column might be renamed, while sequence preserve name and it will trigger
	subsequent ddl diffs
 */
export const isSerialExpression = (expr: string, schema: string) => {
	const call = parseAst(expr, ast.columnDefinition.parts.default.parts.expression).ast;
	if (call?.kind !== 'functionCall' || call.name.join('.') !== 'nextval') return false;
	const [argument] = call.arguments;
	if (argument?.kind !== 'cast' || argument.expression.kind !== 'stringLiteral') return false;

	// The text holds the name of the sequence as Postgres prints it, with or without its schema.
	const sequence = parseAst(argument.expression.value, ast.expression).ast;
	if (sequence?.kind !== 'columnReference') return false;
	// Postgres appends a numeric suffix on name collision (`_seq`, `_seq1`, `_seq2`, and so on)
	return (schema === 'public' || sequence.name[0] === schema) && /_seq\d*$/.test(sequence.name.at(-1)!);
};

export function stringFromDatabaseIdentityProperty(field: any): string | null {
	return typeof field === 'string'
		? (field as string)
		: typeof field === 'undefined' || field === null
		? null
		: typeof field === 'bigint'
		? field.toString()
		: String(field);
}

export function buildArrayString(array: any[], sqlType: string): string {
	// we check if array consists only of empty arrays down to 5th dimension
	if (array.flat(5).length === 0) {
		return '{}';
	}

	const values = array
		.map((value) => {
			if (typeof value === 'number' || typeof value === 'bigint') {
				return value.toString();
			}

			if (typeof value === 'boolean') {
				return value ? 't' : 'f';
			}

			if (Array.isArray(value)) {
				return buildArrayString(value, sqlType);
			}

			if (sqlType.startsWith('numeric')) {
				return String(value);
			}

			if (value instanceof Date) {
				if (sqlType === 'date') {
					return `${value.toISOString().split('T')[0]}`;
				} else if (sqlType === 'timestamp') {
					return `"${value.toISOString().replace('T', ' ').replace('Z', ' ').slice(0, 23)}"`;
				} else {
					return `"${value.toISOString().replace('T', ' ').replace('Z', '')}"`;
				}
			}

			if (typeof value === 'object') {
				return `"${JSON.stringify(value).replaceAll('"', '\\"')}"`;
			}

			if (typeof value === 'string') {
				if (/^[a-zA-Z0-9./_':-]+$/.test(value)) return value.replaceAll("'", "''");
				return `"${value.replaceAll("'", "''").replaceAll('"', '\\"')}"`;
			}

			return `"${value}"`;
		})
		.join(',');

	return `{${values}}`;
}

export type OnAction = PostgresEntities['fks']['onUpdate'];
export const parseOnType = (type: string): OnAction => {
	switch (type) {
		case 'a':
			return 'NO ACTION';
		case 'r':
			return 'RESTRICT';
		case 'n':
			return 'SET NULL';
		case 'c':
			return 'CASCADE';
		case 'd':
			return 'SET DEFAULT';
		default:
			throw new Error(`Unknown foreign key type: ${type}`);
	}
};

export const planetscaleNamespaces = ['pscale_extensions', '__neki'];
export const dsqlNamespaces = ['sys'];
export const systemNamespaceNames = [
	'pg_toast',
	'pg_catalog',
	'information_schema',
	...planetscaleNamespaces,
	...dsqlNamespaces,
];
export const isSystemNamespace = (name: string) => {
	return name.startsWith('pg_toast') || name === 'pg_default' || name === 'pg_global' || name.startsWith('pg_temp_')
		|| systemNamespaceNames.indexOf(name) >= 0;
};

// Keywords that a policy can list in place of a role. The convertor writes them without quotes, and the
// conflict check skips them, because no schema can rename or drop them.
export const builtinPolicyRoles = ['current_user', 'current_role', 'session_user', 'public'];

export const isSystemRole = (name: string) => {
	return name === 'postgres' || name.startsWith('pg_');
};

type DefaultMapper<IN> = (value: IN | IN[]) => Column['default'];

export const defaultForVector: DefaultMapper<[number, number, number]> = (
	value,
) => {
	const res = stringifyTuplesArray(
		value,
		'sql',
		(x: number[], depth: number) => {
			const res = x.length > 0 ? `[${x[0]},${x[1]},${x[2]}]` : '{}';
			return depth === 0 ? res : `"${res}"`;
		},
	);
	return `'${res}'`;
};

// TODO: check
// export const splitExpressions = (input: string | null): string[] => {
// 	if (!input) return [];

// 	const wrapped = input.startsWith('(') && input.endsWith(')');
// 	input = wrapped ? input.slice(1, input.length - 1) : input;

// 	// This regex uses three alternatives:
// 	// 1. Quoted strings that allow escaped quotes: '([^']*(?:''[^']*)*)'
// 	// 2. Parenthesized expressions that support one level of nesting:
// 	//      \((?:[^()]+|\([^()]*\))*\)
// 	// 3. Any character that is not a comma, quote, or parenthesis: [^,'()]
// 	//
// 	// It also trims optional whitespace before and after each token,
// 	// requiring that tokens are followed by a comma or the end of the string.
// 	// const regex = /\s*((?:'[^']*(?:''[^']*)*'|\((?:[^()]+|\([^()]*\))*\)|[^,'()])+)\s*(?:,|$)/g;
// 	const regex = /\s*((?:'(?:[^']|'')*'|\((?:[^()]+|\([^()]*\))*\)|[^,'()])+)\s*(?:,|$)/g;
// 	const result: string[] = [];
// 	let match: RegExpExecArray | null;

// 	while ((match = regex.exec(input)) !== null) {
// 		result.push(match[1].trim());
// 	}

// 	return result;
// };

// TODO: write a test for view in postgres security_invoker = on ???
export const wrapRecord = (it: Record<string, string>) => {
	return {
		bool: (key: string) => {
			if (key in it) {
				const value = it[key];
				if (value === 'true' || value === '1' || value === 'on' || value === 'yes') {
					return true;
				}
				if (value === 'false' || value === '0' || value === 'off' || value === 'no') {
					return false;
				}

				throw new Error(`Invalid options boolean value for ${key}: ${it[key]}`);
			}
			return null;
		},
		num: (key: string) => {
			if (key in it) {
				const value = Number(it[key]);
				if (isNaN(value)) {
					throw new Error(`Invalid options number value for ${key}: ${it[key]}`);
				}
				return value;
			}
			return null;
		},
		str: (key: string) => {
			if (key in it) {
				return it[key];
			}
			return null;
		},
		literal: <T extends string>(key: string, allowed: T[]): T | null => {
			if (!(key in it)) return null;
			const value = it[key];

			if (allowed.includes(value as T)) {
				return value as T;
			}
			throw new Error(`Invalid options literal value for ${key}: ${it[key]}`);
		},
	};
};

// The names in a SQL text of the schema, for `dependencyReader`. A text of a table is one expression or one
// column of an index, and the other texts are view definitions. A text with a syntax error gives no names.
export const namesOfText: TextNamesReader = (text, isOfTable) =>
	readNames(isOfTable ? 'expression' : 'query', text) ?? { relations: [], columns: [], sequences: [] };

// The columns of table `schema`.`table` that a CHECK expression names, in the order of the expression.
export const columnsOfCheck = (
	value: string,
	ddl: { columns: { list: (where: { schema: string; table: string }) => { name: string }[] } },
	schema: string,
	table: string,
): string[] => {
	const columns = new Set(ddl.columns.list({ schema, table }).map((it) => it.name));
	return [...new Set(namesOfText(value, true).columns.flat())].filter((it) => columns.has(it));
};

// The function replaces each run of white space with one space and removes each `;`. It does not change the text of a
// string.
export const parseViewDefinition = (value: string | null | undefined): string | null => {
	if (!value) return null;
	const edits = tokenize(value).tokens
		.filter((token) => token.kind === 'whitespace' || token.kind === ';')
		.map((token) => ({ start: token.start, end: token.end, text: token.kind === ';' ? '' : ' ' }));
	return applyEdits(value, edits).trim();
};

export const defaultNameForIdentitySequence = (table: string, column: string) => {
	return `${table}_${column}_seq`;
};

export const defaultNameForPK = (table: string) => {
	return `${table}_pkey`;
};

export const defaultNameForFK = (table: string, columns: string[], tableTo: string, columnsTo: string[]) => {
	const desired = `${table}_${columns.join('_')}_${tableTo}_${columnsTo.join('_')}_fkey`;
	const res = desired.length > 63
		? table.length < 63 - 18 // _{hash(12)}_fkey
			? `${table}_${hash(desired)}_fkey`
			: `${hash(desired)}_fkey` // 1/~3e21 collision chance within single schema, it's fine
		: desired;
	return res;
};

export const defaultNameForUnique = (table: string, ...columns: string[]) => {
	return `${table}_${columns.join('_')}_key`;
};

export const defaultNameForIndex = (table: string, columns: string[]) => {
	return `${table}_${columns.join('_')}_idx`;
};

// Removes the casts at the end of a default: `'abc'::character varying` gives `'abc'`.
export const trimDefaultValueSuffix = (value: string) => {
	const { ast: expression } = parseAst(value, ast.columnDefinition.parts.default.parts.expression);
	// A json default of an old snapshot can hold a single quote that is not doubled, such as `'{"a":"it's"}'::jsonb`.
	if (!expression) return value.replace(/::jsonb?(\[\])*$/, '');

	let text = value;
	// The parser reads `-5::integer` as a minus before the cast `5::integer`.
	let node = expression.kind === 'unaryExpression' ? expression.operand : expression;
	// The type does not end the text in `CAST(a AS text)`, `date '2020-01-01'` and `(a::text)`, which stay as they are.
	while (node.kind === 'cast' && node.type.start > node.expression.end && node.type.end === text.trimEnd().length) {
		text = text.slice(0, text.lastIndexOf('::', node.type.start));
		node = node.expression;
	}
	return text;
};

export const defaultForColumn = (
	type: string,
	def: string | boolean | number | null | undefined,
	dimensions: number,
	isEnum: boolean,
): Column['default'] => {
	if (
		def === null
		|| def === undefined
		|| type === 'serial'
		|| type === 'smallserial'
		|| type === 'bigserial'
	) {
		return null;
	}

	if (typeof def === 'boolean') {
		return String(def);
	}

	if (typeof def === 'number') {
		return String(def);
	}

	let value = trimDefaultValueSuffix(def);
	const grammarType = typeFor(type, isEnum);
	if (dimensions > 0) return grammarType.defaultArrayFromIntrospect(value);
	return grammarType.defaultFromIntrospect(String(value));
};

export const defaultToSQL = (
	it: Pick<Column, 'default' | 'dimensions' | 'type' | 'typeSchema'>,
) => {
	if (!it.default) return '';

	const { type: columnType, dimensions, typeSchema } = it;
	const value = it.default;

	if (typeSchema) {
		const schemaPrefix = typeSchema && typeSchema !== 'public' ? `"${typeSchema}".` : '';
		return `${value}::${schemaPrefix}"${columnType}"${dimensions > 0 ? '[]' : ''}`;
	}

	const suffix = dimensions > 0 ? `::${columnType}[]` : '';

	const defaultValue = it.default ?? '';
	return `${defaultValue}${suffix}`;
};

export const isDefaultAction = (action: string) => {
	return action.toLowerCase() === 'no action';
};

export const isSerialType = (type: string) => {
	return /^(?:serial|bigserial|smallserial)$/i.test(type);
};

export const mapSerialToInt = (type: string) => {
	switch (type) {
		case 'smallserial':
			return 'smallint';
		case 'serial':
			return 'int';
		case 'bigserial':
			return 'bigint';
		default:
			throw new Error(`Unsupported type: ${type}`);
	}
};

export const defaultsCommutative = (
	diffDef: DiffEntities['columns']['default'],
	type: string,
): boolean => {
	if (!diffDef) return false;

	const { from, to } = diffDef;

	if (from === to) return true;

	// if define '[4.0]', psql will store it as '[4]'
	if (type.startsWith('vector')) {
		if (from?.replaceAll('.0', '') === to) return true;
	}

	return false;
};

// The type of a column as SQL text. The name of an enum can need quotes.
export const typeTextOf = (it: Pick<Column, 'type' | 'typeSchema' | 'dimensions'>): string =>
	(it.typeSchema ? `"${it.type.replaceAll('"', '""')}"` : it.type) + '[]'.repeat(it.dimensions);

// A schema can give an index column as one `sql` text with its order: `lower(email) desc`. The database gives the
// order in `asc` and `nullsFirst`, and the operator class in `opclass`. The function moves the order and the operator
// class from the text to these fields, and replaces the text of a plain column with its name.
export const parseIndexColumn = (
	column: Index['columns'][number],
	mode: 'default' | 'push',
): Index['columns'][number] => {
	if (!column.isExpression) return column;
	const { ast: element } = parseAst(column.value, ast.indexElement);
	if (!element) return column;
	const { collation, operatorClass, operatorClassOptions } = element;
	// The database gives no collation and no operator class in the text of an expression, so push compares
	// without them. A snapshot keeps the whole text if the fields of a column have no place for a part of it: a
	// collation, or the schema or the options of an operator class.
	const hasPartWithoutField = collation || operatorClassOptions.length > 0
		|| (operatorClass && operatorClass.length > 1);
	if (mode === 'default' && hasPartWithoutField) return column;

	const asc = element.direction !== 'desc';
	// Postgres puts nulls first in a descending order if the text does not say where they go.
	const order = element.direction || element.nulls
		? { asc, nullsFirst: element.nulls ? element.nulls === 'first' : !asc }
		: {};
	const opclass = operatorClass ? { name: operatorClass.at(-1)!, default: false } : column.opclass;
	if (!element.expression) return { ...column, ...order, opclass, value: element.column!, isExpression: false };

	const text = column.value.slice(element.expression.start, element.expression.end);
	// An expression that does not start the text is inside parentheses, and an index column needs them.
	return { ...column, ...order, opclass, value: element.expression.start === 0 ? text : `(${text})` };
};

export const parseIndexExpressionsForPush = (ddl: PostgresDDL) => {
	for (const index of ddl.indexes.list()) {
		if (!index.columns.some((column) => column.isExpression)) continue;
		ddl.indexes.update({
			set: { columns: index.columns.map((column) => parseIndexColumn(column, 'push')) },
			where: { schema: index.schema, name: index.name },
		});
	}
};

export const defaults = {
	/*
			By default, PostgreSQL uses the cluster’s default tablespace (which is named 'pg_default')

			This operation requires an exclusive lock on the materialized view (it rewrites the data file),
			and you must have CREATE privilege on the target tablespace.
			If you have indexes on the materialized view, note that moving the base table does not automatically move its indexes.
			Each index is a separate object and retains its original tablespace.

			You should move indexes individually, for example:
			sql`ALTER INDEX my_matview_idx1 SET TABLESPACE pg_default`;
			sql`ALTER INDEX my_matview_idx2 SET TABLESPACE pg_default`;
		*/
	tablespace: 'pg_default',

	/*
		The table access method (the storage engine format) is chosen when the materialized view is created,
		 using the optional USING <method> clause.
		 If no method is specified, it uses the default access method (typically the regular heap storage)

		sql`
			CREATE MATERIALIZED VIEW my_matview
			USING heap  -- storage access method; "heap" is the default
			AS SELECT ...;
		`

		Starting with PostgreSQL 15, you can alter a materialized view’s access method in-place.
		PostgreSQL 15 introduced support for ALTER MATERIALIZED VIEW ... SET ACCESS METHOD new_method
		*/
	accessMethod: 'heap',

	/*
		By default, NULL values are treated as distinct entries.
		Specifying NULLS NOT DISTINCT on unique indexes / constraints will cause NULL to be treated as not distinct,
		or in other words, equivalently.

		https://www.postgresql.org/about/featurematrix/detail/392/
	*/
	nullsNotDistinct: false,

	identity: {
		startWith: '1',
		increment: '1',
		min: '1',
		maxFor: (type: string) => {
			if (type === 'smallint') return '32767';
			if (type === 'integer') return '2147483647';
			if (type === 'bigint') return '9223372036854775807';
			throw new Error(`Unknow identity column type: ${type}`);
		},
		cache: 1,
		cycle: false,
	},

	index: {
		method: 'btree',
	},

	types: {
		geometry: {
			defSrid: 0,
		},
	},
} as const;
