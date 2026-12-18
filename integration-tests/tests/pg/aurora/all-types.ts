import { type AllTypes, type AllTypesReplacements, temporalBoundsData, type TemporalBoundsRow } from '../all-types';

/** Column types hosted Data API rejects in results whatever their values (`UnsupportedResultException`) */
export const dataApiRejectedColumns = [
	'interval',
	'line',
	'linetuple',
	'macaddr',
	'macaddr8',
	'point',
	'pointtuple',
] as const satisfies readonly (keyof AllTypes)[];

/**
 * Temporal bounds with replacements: no string-mode `timestamptz` (see {@link dataApiReplacements}) or `time` `24:00:00`,
 * which Data API returns as `00:00:00`; Data API fails with an
 * `InternalFailure` on years past 262142, so the last instant a JS `Date` can hold is replaced with the last year Data
 * API returns, and on `infinity` values, which are replaced with `null`s
 */
export const dataApiTemporalBoundsData: TemporalBoundsRow[] = temporalBoundsData.map((row) => {
	const replaced = { ...row, timestampTzStr: null, time: row.time === '24:00:00' ? null : row.time };
	if (row.dateStr === '275760-09-13') {
		const last = new Date('+262142-01-01T00:00:00.000Z');
		return {
			...replaced,
			date: last,
			dateStr: '262142-01-01',
			timestamp: last,
			timestampTz: last,
			timestampStr: '262142-01-01 00:00:00',
			arrTimestampTz: [last],
		};
	}
	if (row.dateStr === 'infinity') return { ...replaced, dateStr: null, timestampStr: null };
	return replaced;
});

/** Replacements shared by Data API drivers */
export const dataApiReplacements = {
	// Data API rejects `line[]`, `point[]` results and returns `interval[]`, `macaddr[]`, `macaddr8[]` elements in PG's
	// binary format decoded as text, rejecting ones that aren't valid UTF-8; `null`s and empty arrays pass
	arrinterval: null,
	arrline: null,
	arrlinetuple: null,
	arrmacaddr: null,
	arrmacaddr8: null,
	arrpoint: null,
	arrpointtuple: null,
	// Data API rejects multidimensional arrays in results, `null`s pass
	mtxbytea: null,
	// Data API converts `timestamptz` to UTC dropping the session's offset: string mode throws an unsupported column type error
	timestampTzstr: null,
	arrtimestampTzstr: null,
} satisfies AllTypesReplacements;
