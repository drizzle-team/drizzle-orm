import { bigintFromIntegerValue, unsupportedCodec } from '~/codecs.ts';
import { makePgArray, parsePgArray } from '~/pg-core/array.ts';
import {
	arrayCompatNormalize,
	arrayCompatNormalizeInput,
	makeBoxArray,
	makeGeometryArray,
	parseGeometryArrayAndNormalize,
	parseGeometryTuple,
	parseGeometryXY,
	parseLineABC,
	parseLineTuple,
	parsePgArrayAndNormalize,
	parsePgVector,
	parsePointTuple,
	parsePointXY,
	refineGenericPgCodecs,
	textToDate,
	textToDateWithTz,
} from '~/pg-core/codecs.ts';

const byteaFromBlob = (v: Uint8Array | Buffer): Buffer => Buffer.from(v);
// `inet::text` always appends netmask, while `inet` output omits it when it's full-width
const inetFromText = (v: string): string =>
	v.endsWith(v.includes(':') ? '/128' : '/32') ? v.slice(0, v.lastIndexOf('/')) : v;

const driver = 'aws-data-api';
const timestamptzTextReason =
	'Data API converts `timestamptz` values to UTC, dropping the offset the server formats in '
	+ "the session's time zone, and accepts no per-query result formats";
// Data API has no array type for binary values: `bytea[]` elements come as their bytes decoded as UTF-8 text, results
// holding bytes that aren't valid UTF-8 are rejected (`UnsupportedResultException`)
const byteaFromUtf8 = (v: string): Buffer => Buffer.from(v, 'utf8');
// `bytea[]` params go as an array literal of hex elements: a `Buffer`'s own text would be its bytes decoded as UTF-8
const byteaToPgHex = (v: Uint8Array): string =>
	'\\x' + (Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength)).toString('hex');

// Data API returns `int8[]` as JSON numbers, which lose precision past 2^53 - such values throw
const bigintFromLong = bigintFromIntegerValue(
	'bigint',
	driver,
	'Data API returns `bigint[]` elements as JSON numbers, select the column cast to `text[]` instead',
);
const bigintTextFromLong = (v: number | string) => String(bigintFromLong(v));

// Data API trims nothing from fractional seconds, padding them to milliseconds (`12:00:00.500`), unlike PostgreSQL
const trimFraction = (v: string): string => v.replace(/\.(\d*?)0+$/, (_, digits: string) => digits ? `.${digits}` : '');
// Data API writes years in astronomical numbering (`0000` is 1 BC, `-0001` is 2 BC) instead of with a `BC` suffix, and
// years past 9999 with a `+` sign (`+10000-01-01`)
const bcFromAstronomicalYear = (v: string): string => {
	if (v.charCodeAt(0) === 43) return v.slice(1);
	if (v.charCodeAt(0) !== 45 && !v.startsWith('0000')) return v;
	const year = Number.parseInt(v, 10);
	return `${String(1 - year).padStart(4, '0')}${v.slice(v.indexOf('-', 1))} BC`;
};
const pgTimestampText = (v: string): string => bcFromAstronomicalYear(trimFraction(v));
const dateFromTimestampText = (v: string): Date => textToDateWithTz(bcFromAstronomicalYear(v));
const dateFromDateText = (v: string): Date => textToDate(bcFromAstronomicalYear(v));

export const awsDataApiPgCodecs = refineGenericPgCodecs({
	json: {
		castParam: (name) => `${name}::json`,
		castArrayParam: (name, _column, dim) => `${name}::json${'[]'.repeat(dim)}`,
		normalize: (v) => JSON.parse(v),
		normalizeArray: arrayCompatNormalize((v: string) => JSON.parse(v)),
		normalizeParam: (v) => JSON.stringify(v),
		normalizeParamArray: arrayCompatNormalizeInput((v) => JSON.stringify(v), true),
	},
	jsonb: {
		castParam: (name) => `${name}::jsonb`,
		castArrayParam: (name, _column, dim) => `${name}::jsonb${'[]'.repeat(dim)}`,
		normalize: (v) => JSON.parse(v),
		// Data API returns `jsonb[]` elements in the binary format: text prefixed with the format version byte (`\x01`)
		normalizeArray: arrayCompatNormalize((v: string) => JSON.parse(v.slice(1))),
		normalizeParam: (v) => JSON.stringify(v),
		normalizeParamArray: arrayCompatNormalizeInput((v) => JSON.stringify(v), true),
	},
	bytea: {
		castParam: (name) => `${name}::bytea`,
		castArrayParam: (name, _column, dim) => `${name}::bytea${'[]'.repeat(dim)}`,
		normalize: byteaFromBlob,
		normalizeParamArray: arrayCompatNormalizeInput(byteaToPgHex, true),
		normalizeArray: arrayCompatNormalize(byteaFromUtf8),
	},
	bit: {
		castParam: (name, column) => `${name}::bit(${column.length})`,
		castArrayParam: (name, column, dim) => `${name}::bit(${column.length})${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	'geometry(point)': {
		castParam: (name) => `${name}::geometry`,
		castArrayParam: (name, _column, dim) => `${name}::geometry${'[]'.repeat(dim)}`,
		normalize: parseGeometryXY,
		normalizeArray: parseGeometryArrayAndNormalize(parseGeometryXY),
		normalizeParamArray: makeGeometryArray,
	},
	'geometry(point):tuple': {
		castParam: (name) => `${name}::geometry`,
		castArrayParam: (name, _column, dim) => `${name}::geometry${'[]'.repeat(dim)}`,
		normalize: parseGeometryTuple,
		normalizeArray: parseGeometryArrayAndNormalize(parseGeometryTuple),
		normalizeParamArray: makeGeometryArray,
	},
	interval: {
		castParam: (name) => `${name}::interval`,
		castArrayParam: (name, _column, dim) => `${name}::interval${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	line: {
		castParam: (name) => `${name}::line`,
		castArrayParam: (name, _column, dim) => `${name}::line${'[]'.repeat(dim)}`,
		normalize: parseLineABC,
		normalizeArray: arrayCompatNormalize(parseLineABC),
		normalizeParamArray: (v) => makePgArray(v),
	},
	'line:tuple': {
		castParam: (name) => `${name}::line`,
		castArrayParam: (name, _column, dim) => `${name}::line${'[]'.repeat(dim)}`,
		normalize: parseLineTuple,
		normalizeArray: arrayCompatNormalize(parseLineTuple),
		normalizeParamArray: (v) => makePgArray(v),
	},
	macaddr: {
		castParam: (name) => `${name}::macaddr`,
		castArrayParam: (name, _column, dim) => `${name}::macaddr${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	macaddr8: {
		castParam: (name) => `${name}::macaddr8`,
		castArrayParam: (name, _column, dim) => `${name}::macaddr8${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	cidr: {
		castParam: (name) => `${name}::cidr`,
		castArrayParam: (name, _column, dim) => `${name}::cidr${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	inet: {
		castParam: (name) => `${name}::inet`,
		castArrayParam: (name, _column, dim) => `${name}::inet${'[]'.repeat(dim)}`,
		normalize: inetFromText,
		normalizeArray: arrayCompatNormalize(inetFromText),
		normalizeParamArray: (v) => makePgArray(v),
	},
	point: {
		castParam: (name) => `${name}::point`,
		castArrayParam: (name, _column, dim) => `${name}::point${'[]'.repeat(dim)}`,
		normalize: parsePointXY,
		normalizeArray: arrayCompatNormalize(parsePointXY),
		normalizeParamArray: (v) => makePgArray(v),
	},
	'point:tuple': {
		castParam: (name) => `${name}::point`,
		castArrayParam: (name, _column, dim) => `${name}::point${'[]'.repeat(dim)}`,
		normalize: parsePointTuple,
		normalizeArray: arrayCompatNormalize(parsePointTuple),
		normalizeParamArray: (v) => makePgArray(v),
	},
	halfvec: {
		castParam: (name) => `${name}::halfvec`,
		castArrayParam: (name, _column, dim) => `${name}::halfvec${'[]'.repeat(dim)}`,
		normalize: parsePgVector,
		normalizeArray: parsePgArrayAndNormalize(parsePgVector),
		normalizeParamArray: (v) => makePgArray(v),
	},
	sparsevec: {
		castParam: (name) => `${name}::sparsevec`,
		castArrayParam: (name, _column, dim) => `${name}::sparsevec${'[]'.repeat(dim)}`,
		normalizeArray: (v) => parsePgArray(v),
		normalizeParamArray: (v) => makePgArray(v),
	},
	vector: {
		castParam: (name) => `${name}::vector`,
		castArrayParam: (name, _column, dim) => `${name}::vector${'[]'.repeat(dim)}`,
		normalize: parsePgVector,
		normalizeArray: parsePgArrayAndNormalize(parsePgVector),
		normalizeParamArray: (v) => makePgArray(v),
	},

	bool: {
		castParam: (name) => `${name}::boolean`,
		castArrayParam: (name, _column, dim) => `${name}::boolean${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	box: {
		castParam: (name) => `${name}::box`,
		castArrayParam: (name, _column, dim) => `${name}::box${'[]'.repeat(dim)}`,
		normalizeParamArray: makeBoxArray,
	},
	box2d: {
		castParam: (name) => `${name}::box2d`,
		castArrayParam: (name, _column, dim) => `${name}::box2d${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	box3d: {
		castParam: (name) => `${name}::box3d`,
		castArrayParam: (name, _column, dim) => `${name}::box3d${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	char: {
		castParam: (name, column) => `${name}::${column.getSQLType()}`,
		castArrayParam: (name, column, dim) => `${name}::${column.getSQLType()}${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	circle: {
		castParam: (name) => `${name}::circle`,
		castArrayParam: (name, _column, dim) => `${name}::circle${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	datemultirange: {
		castParam: (name) => `${name}::datemultirange`,
		castArrayParam: (name, _column, dim) => `${name}::datemultirange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	daterange: {
		castParam: (name) => `${name}::daterange`,
		castArrayParam: (name, _column, dim) => `${name}::daterange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	float8: {
		castParam: (name) => `${name}::double precision`,
		castArrayParam: (name, _column, dim) => `${name}::double precision${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	'geography(point)': {
		castParam: (name) => `${name}::geography`,
		castArrayParam: (name, _column, dim) => `${name}::geography${'[]'.repeat(dim)}`,
		normalizeParamArray: makeGeometryArray,
	},
	'geography(point):tuple': {
		castParam: (name) => `${name}::geography`,
		castArrayParam: (name, _column, dim) => `${name}::geography${'[]'.repeat(dim)}`,
		normalizeParamArray: makeGeometryArray,
	},
	int4multirange: {
		castParam: (name) => `${name}::int4multirange`,
		castArrayParam: (name, _column, dim) => `${name}::int4multirange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	int4range: {
		castParam: (name) => `${name}::int4range`,
		castArrayParam: (name, _column, dim) => `${name}::int4range${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	int8multirange: {
		castParam: (name) => `${name}::int8multirange`,
		castArrayParam: (name, _column, dim) => `${name}::int8multirange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	int8range: {
		castParam: (name) => `${name}::int8range`,
		castArrayParam: (name, _column, dim) => `${name}::int8range${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	lseg: {
		castParam: (name) => `${name}::lseg`,
		castArrayParam: (name, _column, dim) => `${name}::lseg${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	money: {
		castParam: (name) => `${name}::money`,
		castArrayParam: (name, _column, dim) => `${name}::money${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	nummultirange: {
		castParam: (name) => `${name}::nummultirange`,
		castArrayParam: (name, _column, dim) => `${name}::nummultirange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	numrange: {
		castParam: (name) => `${name}::numrange`,
		castArrayParam: (name, _column, dim) => `${name}::numrange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	oid: {
		castParam: (name) => `${name}::oid`,
		castArrayParam: (name, _column, dim) => `${name}::oid${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	path: {
		castParam: (name) => `${name}::path`,
		castArrayParam: (name, _column, dim) => `${name}::path${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	polygon: {
		castParam: (name) => `${name}::polygon`,
		castArrayParam: (name, _column, dim) => `${name}::polygon${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	raster: {
		castParam: (name) => `${name}::raster`,
		castArrayParam: (name, _column, dim) => `${name}::raster${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regclass: {
		castParam: (name) => `${name}::regclass`,
		castArrayParam: (name, _column, dim) => `${name}::regclass${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regconfig: {
		castParam: (name) => `${name}::regconfig`,
		castArrayParam: (name, _column, dim) => `${name}::regconfig${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regdictionary: {
		castParam: (name) => `${name}::regdictionary`,
		castArrayParam: (name, _column, dim) => `${name}::regdictionary${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regnamespace: {
		castParam: (name) => `${name}::regnamespace`,
		castArrayParam: (name, _column, dim) => `${name}::regnamespace${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regoper: {
		castParam: (name) => `${name}::regoper`,
		castArrayParam: (name, _column, dim) => `${name}::regoper${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regoperator: {
		castParam: (name) => `${name}::regoperator`,
		castArrayParam: (name, _column, dim) => `${name}::regoperator${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regproc: {
		castParam: (name) => `${name}::regproc`,
		castArrayParam: (name, _column, dim) => `${name}::regproc${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regprocedure: {
		castParam: (name) => `${name}::regprocedure`,
		castArrayParam: (name, _column, dim) => `${name}::regprocedure${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regrole: {
		castParam: (name) => `${name}::regrole`,
		castArrayParam: (name, _column, dim) => `${name}::regrole${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	regtype: {
		castParam: (name) => `${name}::regtype`,
		castArrayParam: (name, _column, dim) => `${name}::regtype${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	serial: {
		castParam: (name) => `${name}::integer`,
		castArrayParam: (name, _column, dim) => `${name}::integer${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		// `longReturnType: 'STRING'` returns integer scalars as text, arrays stay JSON numbers
		normalize: Number,
	},
	smallint: {
		castParam: (name) => `${name}::smallint`,
		castArrayParam: (name, _column, dim) => `${name}::smallint${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		// `longReturnType: 'STRING'` returns integer scalars as text, arrays stay JSON numbers
		normalize: Number,
	},
	smallserial: {
		castParam: (name) => `${name}::smallint`,
		castArrayParam: (name, _column, dim) => `${name}::smallint${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		// `longReturnType: 'STRING'` returns integer scalars as text, arrays stay JSON numbers
		normalize: Number,
	},
	text: {
		castParam: (name) => `${name}::text`,
		castArrayParam: (name, _column, dim) => `${name}::text${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	time: {
		castParam: (name) => `${name}::time`,
		castArrayParam: (name, _column, dim) => `${name}::time${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		normalize: trimFraction,
		normalizeArray: arrayCompatNormalize(trimFraction),
	},
	// Data API rejects `timetz` results (`UnsupportedResultException`) - no value reaches a decoder
	timetz: {
		castParam: (name) => `${name}::timetz`,
		castArrayParam: (name, _column, dim) => `${name}::timetz${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	tsmultirange: {
		castParam: (name) => `${name}::tsmultirange`,
		castArrayParam: (name, _column, dim) => `${name}::tsmultirange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	tsquery: {
		castParam: (name) => `${name}::tsquery`,
		castArrayParam: (name, _column, dim) => `${name}::tsquery${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	tsrange: {
		castParam: (name) => `${name}::tsrange`,
		castArrayParam: (name, _column, dim) => `${name}::tsrange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	tstzmultirange: {
		castParam: (name) => `${name}::tstzmultirange`,
		castArrayParam: (name, _column, dim) => `${name}::tstzmultirange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	tstzrange: {
		castParam: (name) => `${name}::tstzrange`,
		castArrayParam: (name, _column, dim) => `${name}::tstzrange${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	tsvector: {
		castParam: (name) => `${name}::tsvector`,
		castArrayParam: (name, _column, dim) => `${name}::tsvector${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	varbit: {
		castParam: (name) => `${name}::varbit`,
		castArrayParam: (name, _column, dim) => `${name}::varbit${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	varchar: {
		castParam: (name) => `${name}::varchar`,
		castArrayParam: (name, _column, dim) => `${name}::varchar${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	xml: {
		castParam: (name) => `${name}::xml`,
		castArrayParam: (name, _column, dim) => `${name}::xml${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	enum: {
		castParam: (name, column) => `${name}::${column.getSQLType()}`,
		castArrayParam: (name, column, dimensions) => `${name}::${column.getSQLType()}${'[]'.repeat(dimensions)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	numeric: {
		castParam: (name) => `${name}::numeric`,
		castArrayParam: (name, _column, dim) => `${name}::numeric${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	'numeric:number': {
		castParam: (name) => `${name}::numeric`,
		castArrayParam: (name, _column, dim) => `${name}::numeric${'[]'.repeat(dim)}`,
		normalize: Number,
		normalizeArray: arrayCompatNormalize(Number),
		normalizeParamArray: (v) => makePgArray(v),
	},
	'numeric:bigint': {
		castParam: (name) => `${name}::numeric`,
		castArrayParam: (name, _column, dim) => `${name}::numeric${'[]'.repeat(dim)}`,
		normalize: BigInt,
		normalizeArray: arrayCompatNormalize(BigInt),
		normalizeParamArray: (v) => makePgArray(v),
	},
	bigint: {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		normalize: BigInt,
		normalizeArray: arrayCompatNormalize(bigintFromLong),
	},
	'bigint:number': {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
		normalize: Number,
		normalizeArray: arrayCompatNormalize(Number),
		normalizeParamArray: (v) => makePgArray(v),
	},
	'bigint:string': {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		// scalars are text already
		normalizeArray: arrayCompatNormalize(bigintTextFromLong),
	},
	bigserial: {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		normalize: BigInt,
		normalizeArray: arrayCompatNormalize(bigintFromLong),
	},
	'bigserial:number': {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
		normalize: Number,
		normalizeArray: arrayCompatNormalize(Number),
		normalizeParamArray: (v) => makePgArray(v),
	},
	date: {
		castParam: (name) => `${name}::date`,
		castArrayParam: (name, _column, dim) => `${name}::date${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		normalize: dateFromDateText,
		normalizeArray: arrayCompatNormalize(dateFromDateText),
	},
	'date:string': {
		castParam: (name) => `${name}::date`,
		castArrayParam: (name, _column, dim) => `${name}::date${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		normalize: bcFromAstronomicalYear,
		normalizeArray: arrayCompatNormalize(bcFromAstronomicalYear),
	},
	float4: {
		castParam: (name) => `${name}::real`,
		castArrayParam: (name, _column, dim) => `${name}::real${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
	int: {
		castParam: (name) => `${name}::integer`,
		castArrayParam: (name, _column, dim) => `${name}::integer${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		// `longReturnType: 'STRING'` returns integer scalars as text, arrays stay JSON numbers
		normalize: Number,
	},
	timestamp: {
		castParam: (name) => `${name}::timestamp`,
		castArrayParam: (name, _column, dim) => `${name}::timestamp${'[]'.repeat(dim)}`,
		normalizeParam: (value) => value.replace('T', ' ').replace('Z', ''),
		normalizeParamArray: (v) => makePgArray(v),
		normalize: dateFromTimestampText,
		normalizeArray: arrayCompatNormalize(dateFromTimestampText),
	},
	// Data API returns `timestamptz` in UTC without an offset
	timestamptz: {
		castParam: (name) => `${name}::timestamptz`,
		castArrayParam: (name, _column, dim) => `${name}::timestamptz${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		normalize: dateFromTimestampText,
		normalizeArray: arrayCompatNormalize(dateFromTimestampText),
	},
	'timestamp:string': {
		castParam: (name) => `${name}::timestamp`,
		castArrayParam: (name, _column, dim) => `${name}::timestamp${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		normalize: pgTimestampText,
		normalizeArray: arrayCompatNormalize(pgTimestampText),
	},
	'timestamptz:string': {
		castParam: (name) => `${name}::timestamptz`,
		castArrayParam: (name, _column, dim) => `${name}::timestamptz${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
		normalize: unsupportedCodec('timestamp with time zone', driver, timestamptzTextReason),
		normalizeArray: unsupportedCodec('timestamp with time zone', driver, timestamptzTextReason),
	},
	uuid: {
		castParam: (name) => `${name}::uuid`,
		castArrayParam: (name, _column, dim) => `${name}::uuid${'[]'.repeat(dim)}`,
		normalizeParamArray: (v) => makePgArray(v),
	},
});
