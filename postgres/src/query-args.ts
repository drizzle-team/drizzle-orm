import { type ParamType, resolveParamTypes } from './spec.ts';
import type { ResultMode } from './types.ts';

/** Every query option key an entry accepts. An object whose keys are all in here is options, not params. */
export const QUERY_OPTION_KEYS: ReadonlySet<string> = new Set([
	'name',
	'snapshot',
	'mode',
	'paramTypes',
	'shape',
	'binary',
	'metrics',
	'debug',
	'timeout',
	'signal',
	'cancel',
	'trace',
	'authToken',
]);

const ISOLATION_LEVELS: ReadonlySet<string> = new Set([
	'serializable',
	'repeatable read',
	'read committed',
	'read uncommitted',
]);

/** Throws unless `isolation` is one of Postgres's four levels. The type allows only those, but an untyped caller's
 *  value would go into the transaction's SQL (or a header) as written. `entry` names the caller in the message. */
export function checkIsolation(isolation: string, entry: string): void {
	if (!ISOLATION_LEVELS.has(isolation)) {
		throw new Error(
			`${entry}: the isolation level ${
				JSON.stringify(isolation)
			} is unknown. Use serializable, repeatable read, read committed or read uncommitted.`,
		);
	}
}

/** query(sql, opts) for untyped callers: a second argument that is not an array and whose keys are all known
 *  options (with no third argument) is the options object, not a params mistake. */
export function shiftQueryArgs<P, O extends object>(params: P, opts: O): [P | unknown[], O] {
	if (params && !Array.isArray(params) && typeof params === 'object' && Object.keys(opts).length === 0) {
		const keys = Object.keys(params);
		if (keys.length > 0 && keys.every((k) => QUERY_OPTION_KEYS.has(k))) return [[], params as unknown as O];
	}
	return [params, opts];
}

/** The error for a params argument that is not an array. */
export const paramsNotArrayError = (): TypeError =>
	new TypeError(
		'@drizzle/postgres: params must be an array — pass options as the THIRD argument: query(sql, [], opts)',
	);

/** shiftQueryArgs, then a params argument that is still not an array throws. */
export function queryArgs<O extends object>(params: unknown, opts: O): [unknown[], O] {
	const [p, o] = shiftQueryArgs(params ?? [], opts);
	if (!Array.isArray(p)) throw paramsNotArrayError();
	return [p, o];
}

const MODES: ReadonlySet<string> = new Set(['array', 'object', 'buffer', 'raw', 'wire']);

/** The result mode: a shape implies named columns (object); a mode no entry knows gives array rows. */
export const resultMode = (mode: ResultMode | undefined, shape: unknown): ResultMode =>
	mode === undefined ? (shape ? 'object' : 'array') : MODES.has(mode) ? mode : 'array';

/** The OIDs of the types declared in `paramTypes: [...]`, checked one-to-one against the values. */
export function declaredParamOids(
	declared: readonly ParamType[] | undefined,
	nParams: number,
): readonly number[] | undefined {
	if (!declared) return undefined;
	const oids = resolveParamTypes(declared); // an unknown alias fails here, before any round trip
	if (declared.length !== nParams) {
		throw new Error(
			`@drizzle/postgres: ${nParams} param value(s) but ${declared.length} type(s) declared in params:[…] — they must match one-to-one`,
		);
	}
	return oids;
}

/** The checks the wire Connection makes on a statement before any byte is sent, for the entries that send it some
 *  other way (gateway, Neon, Data API): a services' own answer to these is a generic failure ("Database request
 *  failed", an unparseable body) or a silently cut-off statement. */
export function checkStatement(sql: unknown, nParams: number): void {
	if (typeof sql !== 'string') {
		throw new TypeError(
			'@drizzle/postgres: sql must be a string — the builder-chunks array form was removed; join your fragments into one $1/$2-parameterized string',
		);
	}
	if (sql.indexOf('\0') !== -1) throw new Error('query text contains NUL byte (0x00)');
	if (nParams > 65535) throw new Error(`too many bind parameters: ${nParams} (max 65535)`);
}
