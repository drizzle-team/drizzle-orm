import { isRawParams } from './encode.ts';
import { type ParamType, resolveParamTypes } from './spec.ts';
import type { BatchRunOptions, ResultMode, TxOptions } from './types.ts';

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

/** The transaction modes of `options`, as `begin` and `set transaction` take them, or `''`. The string form is kept to
 *  letters and spaces; an object's isolation level is checked against the four. `entry`
 *  names the caller in an error. */
export function transactionModes(options: TxOptions, entry: string): string {
	if (typeof options === 'string') return options.replace(/[^a-zA-Z ]/g, '').trim();
	const parts: string[] = [];
	if (options.isolation) {
		checkIsolation(options.isolation, entry);
		parts.push('isolation level ' + options.isolation);
	}
	if (options.readOnly != null) parts.push(options.readOnly ? 'read only' : 'read write');
	if (options.deferrable != null) parts.push(options.deferrable ? 'deferrable' : 'not deferrable');
	return parts.join(' ');
}

/** The error for a params argument that is not an array. */
export const paramsNotArrayError = (): TypeError =>
	new TypeError(
		'@drizzle/postgres: params must be an array — pass options as query(sql, params, options) or query(sql, { params, ...options })',
	);

/** The params and options of `query(sql, params?, options?)`, or of `query(sql, options)`, whose options hold the
 *  params as `params`. An object in the params position is options only when no options follow it; pre-encoded
 *  params (`rawParams()`) stay params. */
export function splitArgs<P, O extends object>(
	params: P | O | undefined,
	options: O | undefined,
): [params: Exclude<P, O>, options: O] {
	if (
		options === undefined && typeof params === 'object' && params !== null && !Array.isArray(params)
		&& !isRawParams(params)
	) {
		const { params: inner, ...rest } = params as O & { params?: P };
		return [(inner ?? []) as Exclude<P, O>, rest as O];
	}
	return [(params ?? []) as Exclude<P, O>, options ?? {} as O];
}

/** `params`, `[]` for none. A value that is not an array throws. */
export function queryArgs(params: unknown): unknown[] {
	const p = params ?? [];
	if (!Array.isArray(p)) throw paramsNotArrayError();
	return p;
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
			'@drizzle/postgres: sql must be a string',
		);
	}
	if (sql.indexOf('\0') !== -1) throw new Error('query text contains NUL byte (0x00)');
	if (nParams > 65535) throw new Error(`too many bind parameters: ${nParams} (max 65535)`);
}

/** Whether `options` set anything: a savepoint takes no transaction settings. A key set to `undefined` sets
 *  nothing. */
export const hasSettings = (options: TxOptions | BatchRunOptions | undefined): boolean =>
	typeof options === 'string'
		? options.trim() !== ''
		: options !== undefined && Object.values(options).some((value) => value !== undefined);

/** `cancelTimeout` as given: a timer longer than 2^31 - 1 ms, or not positive, would fire at once */
export function cancelTimeoutOf(ms: number | undefined): number | undefined {
	if (ms === undefined || (ms > 0 && ms <= 2147483647)) return ms;
	throw new TypeError(
		`@drizzle/postgres: cancelTimeout must be a number of milliseconds from 1 to 2147483647, got ${ms}`,
	);
}

/** What an aborted query or call rejects with: the signal's reason */
export const abortReason = (signal: AbortSignal): Error =>
	(signal.reason as Error) ?? Object.assign(new Error('query aborted'), { name: 'AbortError' });

/** `p`, or the abort's reason as soon as `signal` fires */
export function untilAborted<T>(signal: AbortSignal, p: Promise<T>): Promise<T> {
	if (signal.aborted) return Promise.reject(abortReason(signal));
	let onAbort!: () => void;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => reject(abortReason(signal));
		signal.addEventListener('abort', onAbort, { once: true });
	});
	return Promise.race([p, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

/** Runs a request or a call (`run`: an HTTP entry's fetch and the reading of its body, a wire entry's batch or
 *  pipeline, a pool's wait for a connection and what runs on it) under a `timeout` combined with the caller's
 *  `signal`. The expiry aborts with the wire driver's error, tagged QUERY_TIMEOUT, so callers can tell it from
 *  their own abort. Once the request settles, the timer is cleared and the listener on the caller's signal removed, as
 *  the wire driver does: a pending timer keeps the process alive until it fires, and a listener left on a long-lived
 *  signal keeps every request's controller with it. Not AbortSignal.any (Node 20.3+; the package supports Node 18),
 *  nor AbortSignal.timeout (its DOMException TimeoutError isn't the wire driver's error). */
export async function withTimeout<T>(
	o: { timeout?: number; signal?: AbortSignal },
	run: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
	if (o.timeout == null) return run(o.signal);
	const ac = new AbortController();
	const sig = o.signal;
	const onAbort = () => ac.abort(sig!.reason);
	if (sig?.aborted) ac.abort(sig.reason);
	else sig?.addEventListener('abort', onAbort, { once: true });
	const timeout = o.timeout;
	const timer = setTimeout(
		() => ac.abort(Object.assign(new Error(`query timed out after ${timeout}ms`), { code: 'QUERY_TIMEOUT' })),
		timeout,
	);
	try {
		return await run(ac.signal);
	} finally {
		clearTimeout(timer);
		sig?.removeEventListener('abort', onAbort);
	}
}
