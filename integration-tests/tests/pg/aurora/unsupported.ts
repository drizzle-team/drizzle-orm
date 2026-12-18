/**
 * Results hosted Data API rejects, with a part of the error it rejects them with. Scalar types are rejected whatever
 * their values, so they're selected as `null`s
 */
const dataApiUnsupportedResults: { query: string; error: string }[] = [
	...[
		'interval',
		'point',
		'line',
		'"char"',
		'money',
		'bit',
		'varbit',
		'macaddr',
		'macaddr8',
		'xml',
		'tsvector',
		'tsquery',
		'box',
		'circle',
		'lseg',
		'path',
		'polygon',
		'daterange',
		'tsrange',
		'tstzrange',
		'int4multirange',
		'timetz',
	].map((type) => ({ query: `select null::${type} as v`, error: `unsupported data type ${type}` })),
	{ query: `select array['(1,2)'::point] as v`, error: 'unsupported data type point[]' },
	{ query: `select array['{1,2,3}'::line] as v`, error: 'unsupported data type line[]' },
	{ query: `select array['01:02:03+05'::timetz] as v`, error: 'unsupported data type timetz[]' },
	// `bytea[]` elements are returned as UTF-8 text, other bytes can't be
	{ query: `select array['\\xff'::bytea] as v`, error: 'unsupported data type bytea[]' },
	{ query: 'select array[array[1]] as v', error: 'multidimensional array' },
	{ query: `select 'NaN'::float8 as v`, error: 'NaN and Infinity values are not supported' },
	{ query: `select 'Infinity'::float4 as v`, error: 'NaN and Infinity values are not supported' },
	{ query: `select 'NaN'::numeric as v`, error: 'BigDecimal does not support NaN values' },
	{ query: `select 'Infinity'::numeric as v`, error: 'PgNumericSign' },
	{ query: `select 'infinity'::date as v`, error: 'InternalFailure' },
	{ query: `select '-infinity'::timestamp as v`, error: 'InternalFailure' },
	{ query: `select 'infinity'::timestamptz as v`, error: 'InternalFailure' },
	{ query: `select '262143-01-01'::date as v`, error: 'InternalFailure' },
];

/** Names and messages of an error and its causes, Effect's included */
const errorText = (error: unknown): string => {
	const seen = new Set<unknown>();
	const parts: string[] = [];
	let e: any = error;
	while (e && typeof e === 'object' && !seen.has(e)) {
		seen.add(e);
		if (typeof e.name === 'string') parts.push(e.name);
		if (typeof e.message === 'string') parts.push(e.message);
		e = e.reason ?? (Array.isArray(e.cause?.reasons) ? e.cause.reasons[0]?.error : e.cause);
	}
	return parts.join('\n');
};

/**
 * Runs {@link dataApiUnsupportedResults} through `execute`, returning the queries that didn't fail as expected - when
 * Data API starts returning one, remove it from the drivers' docs and unsupported codecs
 */
export const dataApiNoLongerUnsupported = async (execute: (query: string) => Promise<unknown>): Promise<string[]> => {
	const outcomes = await Promise.all(dataApiUnsupportedResults.map(async ({ query, error }) => {
		try {
			return `${query}: returned ${JSON.stringify(await execute(query))}`;
		} catch (e) {
			const text = errorText(e);
			return text.toLowerCase().includes(error.toLowerCase()) ? undefined : `${query}: ${text}`;
		}
	}));
	return outcomes.filter((outcome) => outcome !== undefined);
};
