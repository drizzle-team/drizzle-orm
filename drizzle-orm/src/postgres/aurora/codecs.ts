import { unsupportedCodec } from '~/codecs.ts';
import {
	arrayCompatNormalize,
	arrayCompatNormalizeInput,
	byteaFromPgHex,
	castToText,
	castToTextArr,
	makeBoxArray,
	makeGeometryArray,
	parseGeometryTuple,
	parseGeometryXY,
	parseLineABC,
	parseLineTuple,
	parsePgVector,
	parsePointTuple,
	parsePointXY,
	type PgCodecs,
	pgTimestampTextFromJson,
	pgTimestamptzTextFromJson,
} from '~/pg-core/codecs.ts';

const driver = 'postgres/aurora';
const timestamptzTextReason =
	'Data API converts `timestamptz` values to UTC, dropping the offset the server formats in '
	+ "the session's time zone, and accepts no per-query result formats";
const jsonStringify = (value: any) => JSON.stringify(value);

export const postgresAuroraCodecs: PgCodecs = {
	json: {
		castParam: (name) => `${name}::json`,
		castArrayParam: (name, _column, dim) => `${name}::json${'[]'.repeat(dim)}`,
		normalizeParam: jsonStringify,
		normalizeParamArray: arrayCompatNormalizeInput(jsonStringify, true),
	},
	jsonb: {
		castParam: (name) => `${name}::jsonb`,
		castArrayParam: (name, _column, dim) => `${name}::jsonb${'[]'.repeat(dim)}`,
		normalizeParam: jsonStringify,
		normalizeParamArray: arrayCompatNormalizeInput(jsonStringify, true),
	},
	bytea: {
		castParam: (name) => `${name}::bytea`,
		castArrayParam: (name, _column, dim) => `${name}::bytea${'[]'.repeat(dim)}`,
		normalizeInJson: byteaFromPgHex,
		normalizeArrayInJson: arrayCompatNormalize(byteaFromPgHex),
	},
	bit: {
		castParam: (name, column) => `${name}::bit(${column.length})`,
		castArrayParam: (name, column, dim) => `${name}::bit(${column.length})${'[]'.repeat(dim)}`,
	},
	'geometry(point)': {
		castParam: (name) => `${name}::geometry`,
		castArrayParam: (name, _column, dim) => `${name}::geometry${'[]'.repeat(dim)}`,
		normalizeParamArray: makeGeometryArray,
		castInJson: castToText,
		castArrayInJson: castToTextArr,
		normalizeInJson: parseGeometryXY,
		normalizeArrayInJson: arrayCompatNormalize(parseGeometryXY),
	},
	'geometry(point):tuple': {
		castParam: (name) => `${name}::geometry`,
		castArrayParam: (name, _column, dim) => `${name}::geometry${'[]'.repeat(dim)}`,
		normalizeParamArray: makeGeometryArray,
		castInJson: castToText,
		castArrayInJson: castToTextArr,
		normalizeInJson: parseGeometryTuple,
		normalizeArrayInJson: arrayCompatNormalize(parseGeometryTuple),
	},
	interval: {
		castParam: (name) => `${name}::interval`,
		castArrayParam: (name, _column, dim) => `${name}::interval${'[]'.repeat(dim)}`,
	},
	line: {
		castParam: (name) => `${name}::line`,
		castArrayParam: (name, _column, dim) => `${name}::line${'[]'.repeat(dim)}`,
		normalizeInJson: parseLineABC,
		normalizeArrayInJson: arrayCompatNormalize(parseLineABC),
	},
	'line:tuple': {
		castParam: (name) => `${name}::line`,
		castArrayParam: (name, _column, dim) => `${name}::line${'[]'.repeat(dim)}`,
		normalizeInJson: parseLineTuple,
		normalizeArrayInJson: arrayCompatNormalize(parseLineTuple),
	},
	macaddr: {
		castParam: (name) => `${name}::macaddr`,
		castArrayParam: (name, _column, dim) => `${name}::macaddr${'[]'.repeat(dim)}`,
	},
	macaddr8: {
		castParam: (name) => `${name}::macaddr8`,
		castArrayParam: (name, _column, dim) => `${name}::macaddr8${'[]'.repeat(dim)}`,
	},
	cidr: {
		castParam: (name) => `${name}::cidr`,
		castArrayParam: (name, _column, dim) => `${name}::cidr${'[]'.repeat(dim)}`,
	},
	inet: {
		castParam: (name) => `${name}::inet`,
		castArrayParam: (name, _column, dim) => `${name}::inet${'[]'.repeat(dim)}`,
	},
	point: {
		castParam: (name) => `${name}::point`,
		castArrayParam: (name, _column, dim) => `${name}::point${'[]'.repeat(dim)}`,
		normalizeInJson: parsePointXY,
		normalizeArrayInJson: arrayCompatNormalize(parsePointXY),
	},
	'point:tuple': {
		castParam: (name) => `${name}::point`,
		castArrayParam: (name, _column, dim) => `${name}::point${'[]'.repeat(dim)}`,
		normalizeInJson: parsePointTuple,
		normalizeArrayInJson: arrayCompatNormalize(parsePointTuple),
	},
	halfvec: {
		castParam: (name) => `${name}::halfvec`,
		castArrayParam: (name, _column, dim) => `${name}::halfvec${'[]'.repeat(dim)}`,
		normalizeInJson: parsePgVector,
		normalizeArrayInJson: arrayCompatNormalize(parsePgVector),
	},
	sparsevec: {
		castParam: (name) => `${name}::sparsevec`,
		castArrayParam: (name, _column, dim) => `${name}::sparsevec${'[]'.repeat(dim)}`,
	},
	vector: {
		castParam: (name) => `${name}::vector`,
		castArrayParam: (name, _column, dim) => `${name}::vector${'[]'.repeat(dim)}`,
		normalizeInJson: parsePgVector,
		normalizeArrayInJson: arrayCompatNormalize(parsePgVector),
	},
	bool: {
		castParam: (name) => `${name}::boolean`,
		castArrayParam: (name, _column, dim) => `${name}::boolean${'[]'.repeat(dim)}`,
	},
	box: {
		castParam: (name) => `${name}::box`,
		castArrayParam: (name, _column, dim) => `${name}::box${'[]'.repeat(dim)}`,
		normalizeParamArray: makeBoxArray,
	},
	box2d: {
		castParam: (name) => `${name}::box2d`,
		castArrayParam: (name, _column, dim) => `${name}::box2d${'[]'.repeat(dim)}`,
	},
	box3d: {
		castParam: (name) => `${name}::box3d`,
		castArrayParam: (name, _column, dim) => `${name}::box3d${'[]'.repeat(dim)}`,
	},
	char: {
		castParam: (name, column) => `${name}::${column.getSQLType()}`,
		castArrayParam: (name, column, dim) => `${name}::${column.getSQLType()}${'[]'.repeat(dim)}`,
	},
	circle: {
		castParam: (name) => `${name}::circle`,
		castArrayParam: (name, _column, dim) => `${name}::circle${'[]'.repeat(dim)}`,
	},
	datemultirange: {
		castParam: (name) => `${name}::datemultirange`,
		castArrayParam: (name, _column, dim) => `${name}::datemultirange${'[]'.repeat(dim)}`,
	},
	daterange: {
		castParam: (name) => `${name}::daterange`,
		castArrayParam: (name, _column, dim) => `${name}::daterange${'[]'.repeat(dim)}`,
	},
	float8: {
		castParam: (name) => `${name}::double precision`,
		castArrayParam: (name, _column, dim) => `${name}::double precision${'[]'.repeat(dim)}`,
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
	},
	int4range: {
		castParam: (name) => `${name}::int4range`,
		castArrayParam: (name, _column, dim) => `${name}::int4range${'[]'.repeat(dim)}`,
	},
	int8multirange: {
		castParam: (name) => `${name}::int8multirange`,
		castArrayParam: (name, _column, dim) => `${name}::int8multirange${'[]'.repeat(dim)}`,
	},
	int8range: {
		castParam: (name) => `${name}::int8range`,
		castArrayParam: (name, _column, dim) => `${name}::int8range${'[]'.repeat(dim)}`,
	},
	lseg: {
		castParam: (name) => `${name}::lseg`,
		castArrayParam: (name, _column, dim) => `${name}::lseg${'[]'.repeat(dim)}`,
	},
	money: {
		castParam: (name) => `${name}::money`,
		castArrayParam: (name, _column, dim) => `${name}::money${'[]'.repeat(dim)}`,
	},
	nummultirange: {
		castParam: (name) => `${name}::nummultirange`,
		castArrayParam: (name, _column, dim) => `${name}::nummultirange${'[]'.repeat(dim)}`,
	},
	numrange: {
		castParam: (name) => `${name}::numrange`,
		castArrayParam: (name, _column, dim) => `${name}::numrange${'[]'.repeat(dim)}`,
	},
	oid: {
		castParam: (name) => `${name}::oid`,
		castArrayParam: (name, _column, dim) => `${name}::oid${'[]'.repeat(dim)}`,
	},
	path: {
		castParam: (name) => `${name}::path`,
		castArrayParam: (name, _column, dim) => `${name}::path${'[]'.repeat(dim)}`,
	},
	polygon: {
		castParam: (name) => `${name}::polygon`,
		castArrayParam: (name, _column, dim) => `${name}::polygon${'[]'.repeat(dim)}`,
	},
	raster: {
		castParam: (name) => `${name}::raster`,
		castArrayParam: (name, _column, dim) => `${name}::raster${'[]'.repeat(dim)}`,
	},
	regclass: {
		castParam: (name) => `${name}::regclass`,
		castArrayParam: (name, _column, dim) => `${name}::regclass${'[]'.repeat(dim)}`,
	},
	regconfig: {
		castParam: (name) => `${name}::regconfig`,
		castArrayParam: (name, _column, dim) => `${name}::regconfig${'[]'.repeat(dim)}`,
	},
	regdictionary: {
		castParam: (name) => `${name}::regdictionary`,
		castArrayParam: (name, _column, dim) => `${name}::regdictionary${'[]'.repeat(dim)}`,
	},
	regnamespace: {
		castParam: (name) => `${name}::regnamespace`,
		castArrayParam: (name, _column, dim) => `${name}::regnamespace${'[]'.repeat(dim)}`,
	},
	regoper: {
		castParam: (name) => `${name}::regoper`,
		castArrayParam: (name, _column, dim) => `${name}::regoper${'[]'.repeat(dim)}`,
	},
	regoperator: {
		castParam: (name) => `${name}::regoperator`,
		castArrayParam: (name, _column, dim) => `${name}::regoperator${'[]'.repeat(dim)}`,
	},
	regproc: {
		castParam: (name) => `${name}::regproc`,
		castArrayParam: (name, _column, dim) => `${name}::regproc${'[]'.repeat(dim)}`,
	},
	regprocedure: {
		castParam: (name) => `${name}::regprocedure`,
		castArrayParam: (name, _column, dim) => `${name}::regprocedure${'[]'.repeat(dim)}`,
	},
	regrole: {
		castParam: (name) => `${name}::regrole`,
		castArrayParam: (name, _column, dim) => `${name}::regrole${'[]'.repeat(dim)}`,
	},
	regtype: {
		castParam: (name) => `${name}::regtype`,
		castArrayParam: (name, _column, dim) => `${name}::regtype${'[]'.repeat(dim)}`,
	},
	serial: {
		castParam: (name) => `${name}::integer`,
		castArrayParam: (name, _column, dim) => `${name}::integer${'[]'.repeat(dim)}`,
	},
	smallint: {
		castParam: (name) => `${name}::smallint`,
		castArrayParam: (name, _column, dim) => `${name}::smallint${'[]'.repeat(dim)}`,
	},
	smallserial: {
		castParam: (name) => `${name}::smallint`,
		castArrayParam: (name, _column, dim) => `${name}::smallint${'[]'.repeat(dim)}`,
	},
	text: {
		castParam: (name) => `${name}::text`,
		castArrayParam: (name, _column, dim) => `${name}::text${'[]'.repeat(dim)}`,
	},
	time: {
		castParam: (name) => `${name}::time`,
		castArrayParam: (name, _column, dim) => `${name}::time${'[]'.repeat(dim)}`,
	},
	timetz: {
		castParam: (name) => `${name}::timetz`,
		castArrayParam: (name, _column, dim) => `${name}::timetz${'[]'.repeat(dim)}`,
	},
	tsmultirange: {
		castParam: (name) => `${name}::tsmultirange`,
		castArrayParam: (name, _column, dim) => `${name}::tsmultirange${'[]'.repeat(dim)}`,
	},
	tsquery: {
		castParam: (name) => `${name}::tsquery`,
		castArrayParam: (name, _column, dim) => `${name}::tsquery${'[]'.repeat(dim)}`,
	},
	tsrange: {
		castParam: (name) => `${name}::tsrange`,
		castArrayParam: (name, _column, dim) => `${name}::tsrange${'[]'.repeat(dim)}`,
	},
	tstzmultirange: {
		castParam: (name) => `${name}::tstzmultirange`,
		castArrayParam: (name, _column, dim) => `${name}::tstzmultirange${'[]'.repeat(dim)}`,
	},
	tstzrange: {
		castParam: (name) => `${name}::tstzrange`,
		castArrayParam: (name, _column, dim) => `${name}::tstzrange${'[]'.repeat(dim)}`,
	},
	tsvector: {
		castParam: (name) => `${name}::tsvector`,
		castArrayParam: (name, _column, dim) => `${name}::tsvector${'[]'.repeat(dim)}`,
	},
	varbit: {
		castParam: (name) => `${name}::varbit`,
		castArrayParam: (name, _column, dim) => `${name}::varbit${'[]'.repeat(dim)}`,
	},
	varchar: {
		castParam: (name) => `${name}::varchar`,
		castArrayParam: (name, _column, dim) => `${name}::varchar${'[]'.repeat(dim)}`,
	},
	xml: {
		castParam: (name) => `${name}::xml`,
		castArrayParam: (name, _column, dim) => `${name}::xml${'[]'.repeat(dim)}`,
	},
	enum: {
		castParam: (name, column) => `${name}::${column.getSQLType()}`,
		castArrayParam: (name, column, dimensions) => `${name}::${column.getSQLType()}${'[]'.repeat(dimensions)}`,
	},
	numeric: {
		castParam: (name) => `${name}::numeric`,
		castArrayParam: (name, _column, dim) => `${name}::numeric${'[]'.repeat(dim)}`,
		castInJson: castToText,
		castArrayInJson: castToTextArr,
	},
	'numeric:number': {
		castParam: (name) => `${name}::numeric`,
		castArrayParam: (name, _column, dim) => `${name}::numeric${'[]'.repeat(dim)}`,
	},
	'numeric:bigint': {
		castParam: (name) => `${name}::numeric`,
		castArrayParam: (name, _column, dim) => `${name}::numeric${'[]'.repeat(dim)}`,
		castInJson: castToText,
		castArrayInJson: castToTextArr,
	},
	bigint: {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
	},
	'bigint:number': {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
	},
	'bigint:string': {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
	},
	bigserial: {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
	},
	'bigserial:number': {
		castParam: (name) => `${name}::bigint`,
		castArrayParam: (name, _column, dim) => `${name}::bigint${'[]'.repeat(dim)}`,
	},
	date: {
		castParam: (name) => `${name}::date`,
		castArrayParam: (name, _column, dim) => `${name}::date${'[]'.repeat(dim)}`,
	},
	'date:string': {
		castParam: (name) => `${name}::date`,
		castArrayParam: (name, _column, dim) => `${name}::date${'[]'.repeat(dim)}`,
	},
	float4: {
		castParam: (name) => `${name}::real`,
		castArrayParam: (name, _column, dim) => `${name}::real${'[]'.repeat(dim)}`,
	},
	int: {
		castParam: (name) => `${name}::integer`,
		castArrayParam: (name, _column, dim) => `${name}::integer${'[]'.repeat(dim)}`,
	},
	timestamp: {
		castParam: (name) => `${name}::timestamp`,
		castArrayParam: (name, _column, dim) => `${name}::timestamp${'[]'.repeat(dim)}`,
	},
	timestamptz: {
		castParam: (name) => `${name}::timestamptz`,
		castArrayParam: (name, _column, dim) => `${name}::timestamptz${'[]'.repeat(dim)}`,
	},
	'timestamp:string': {
		castParam: (name) => `${name}::timestamp`,
		castArrayParam: (name, _column, dim) => `${name}::timestamp${'[]'.repeat(dim)}`,
		normalizeInJson: pgTimestampTextFromJson,
		normalizeArrayInJson: arrayCompatNormalize(pgTimestampTextFromJson),
	},
	'timestamptz:string': {
		castParam: (name) => `${name}::timestamptz`,
		castArrayParam: (name, _column, dim) => `${name}::timestamptz${'[]'.repeat(dim)}`,
		normalize: unsupportedCodec('timestamp with time zone', driver, timestamptzTextReason),
		normalizeArray: unsupportedCodec('timestamp with time zone', driver, timestamptzTextReason),
		normalizeInJson: pgTimestamptzTextFromJson,
		normalizeArrayInJson: arrayCompatNormalize(pgTimestamptzTextFromJson),
	},
	uuid: {
		castParam: (name) => `${name}::uuid`,
		castArrayParam: (name, _column, dim) => `${name}::uuid${'[]'.repeat(dim)}`,
	},
};
