import type {
	CustomMarker,
	JsonMarker,
	JsonSpec,
	ShapeEntries,
	ShapeSpec,
	ShapeValue,
	TableShape,
	TransformMarker,
	TypeSpec,
} from '#postgres';
import { geometry as pgGeometry } from '#postgres/geometry';
import { Collect, CollectNullable, Json, JsonArray, Nullable, Transform } from '#postgres/json';
import { getOriginalColumnFromAlias } from '~/alias.ts';
import { Column } from '~/column.ts';
import { is } from '~/entity.ts';
import type { SelectedFieldsOrdered, SelectedJsonField, SelectedJsonFieldsOrdered } from '~/operations.ts';
import type { PgCodecs, PostgresType } from '~/pg-core/codecs.ts';
import type { PgColumn } from '~/pg-core/columns/common.ts';
import type { PreparedQuerySelection } from '~/pg-core/dialect.ts';
import { isCountDecoder } from '~/sql/functions/aggregate.ts';
import { type DriverValueDecoder, noopDecoder } from '~/sql/sql.ts';
import { Table } from '~/table.ts';
import { assertUnreachable, getColumnFromDecoder, getColumns, orderSelectedFields } from '~/utils.ts';
import type { View } from '~/view.ts';

type ShapeType = [element: string, as?: string];

type WireSpec = TypeSpec | CustomMarker;

const SHAPE_TYPES: Partial<Record<PostgresType, ShapeType>> = {
	smallint: ['int2'],
	smallserial: ['int2'],
	int: ['int4'],
	serial: ['int4'],
	bigint: ['int8', 'bigint'],
	'bigint:number': ['int8', 'number'],
	'bigint:string': ['int8', 'string'],
	bigserial: ['int8', 'bigint'],
	'bigserial:number': ['int8', 'number'],
	numeric: ['numeric'],
	'numeric:number': ['numeric', 'number'],
	'numeric:bigint': ['numeric', 'bigint'],
	float4: ['float4'],
	float8: ['float8'],
	money: ['money'],
	char: ['bpchar'],
	varchar: ['varchar'],
	text: ['text'],
	bytea: ['bytea'],
	date: ['date', 'date'],
	'date:string': ['date', 'string'],
	time: ['time'],
	timestamp: ['timestamp', 'date'],
	'timestamp:string': ['timestamp', 'string'],
	timestamptz: ['timestamptz', 'date'],
	'timestamptz:string': ['timestamptz', 'string'],
	interval: ['interval'],
	'interval:tuple': ['interval'],
	bool: ['bool'],
	uuid: ['uuid'],
	json: ['json'],
	jsonb: ['jsonb'],
	oid: ['oid'],
	point: ['point', 'xy'],
	'point:tuple': ['point', 'tuple'],
	line: ['line', 'abc'],
	'line:tuple': ['line', 'tuple'],
	box: ['box'],
	vector: ['vector', 'array'],
	halfvec: ['halfvec', 'array'],
	sparsevec: ['sparsevec', 'string'],
};

/** Types Drizzle Postgres decodes only through a registry marker, which carries no spec string to name it by. */
const CUSTOM_MARKERS: Partial<Record<PostgresType, { scalar: CustomMarker; array: CustomMarker }>> = {
	'geometry(point)': {
		scalar: pgGeometry('xy'),
		array: pgGeometry.array('xy'),
	},
	'geometry(point):tuple': {
		scalar: pgGeometry('tuple'),
		array: pgGeometry.array('tuple'),
	},
};

const TEXT: ShapeType = ['text'];

/** The spec a codec type declares by name, at `dimensions` array depth. Anything unmapped reads as text. */
function namedSpecFor(codecType: PostgresType, dimensions: number | undefined): TypeSpec {
	const [element, as] = SHAPE_TYPES[codecType] ?? TEXT;
	const pg = dimensions ? `${element}[]` : element;
	return (as ? `${pg}:${as}` : pg) as TypeSpec;
}

/** What a codec type declares on the wire, at `dimensions` array depth. Includes Markers not supported in JSON shape. */
function wireSpecFor(codecType: PostgresType, dimensions: number | undefined): WireSpec {
	const custom = CUSTOM_MARKERS[codecType];
	if (custom) return dimensions ? custom.array : custom.scalar;

	return namedSpecFor(codecType, dimensions);
}

type PlainItem = SelectedFieldsOrdered<Column>[number];
type RelationalSelection = Extract<PreparedQuerySelection, { type: 'relational' }>['fields'];
type RelationalItem = RelationalSelection[number];

type JsonObjectItem = SelectedJsonField<Column>;
type JsonNodeType = 'JsonObject' | 'JsonArray';

function getDecoder(
	item: Exclude<PlainItem | JsonObjectItem, { fieldType: JsonNodeType }>,
): DriverValueDecoder<any, any> {
	switch (item.fieldType) {
		case 'Column':
			return item.field;
		case 'SQL':
			return item.field.decoder;
		case 'SQL.Aliased':
			return item.field.sql.decoder;
		case 'Subquery':
			return item.field._.sql.decoder;
		default:
			return assertUnreachable(item, `Unknown selection field type: ${(item as PlainItem).fieldType}`);
	}
}

function getRqbDecoder(item: RelationalItem): DriverValueDecoder<any, any> {
	switch (item.fieldType) {
		case 'Column':
			return item.field;
		case 'SQL':
			return item.field.decoder;
		case 'SQL.Aliased':
			return item.field.sql.decoder;
		case 'Subquery':
			return item.subqueryDecoder ?? noopDecoder;
		case 'Nested':
			return noopDecoder;
		case 'SQLWrapper':
		case 'AggregatedField':
			return item.field.getSQL().decoder;
		default:
			return assertUnreachable(item, `Unknown relational query field type: ${(item as RelationalItem).fieldType}`);
	}
}

function getRqbColumn(item: RelationalItem): Column | undefined {
	switch (item.fieldType) {
		case 'Column':
			return item.field;
		case 'SQL':
			return is(item.field.decoder, Column) ? item.field.decoder : undefined;
		case 'SQL.Aliased':
			return is(item.field.sql.decoder, Column) ? item.field.sql.decoder : undefined;
		case 'Subquery':
			return is(item.subqueryDecoder, Column) ? item.subqueryDecoder : undefined;
		case 'Nested':
			return undefined;
		case 'SQLWrapper':
		case 'AggregatedField':
			return getColumnFromDecoder(item.field);
		default:
			return assertUnreachable(item, `Unknown relational query field type: ${(item as RelationalItem).fieldType}`);
	}
}

const transformCache = new WeakMap<object, Map<string, { codec: unknown; marker: TransformMarker }>>();

const markerKeys = new WeakMap<CustomMarker, string>();
let nextMarkerKey = 0;

/** Marker can't be stringified directly to acquire key */
function specKey(spec: WireSpec): string {
	if (typeof spec === 'string') return spec;

	let key = markerKeys.get(spec);
	if (!key) markerKeys.set(spec, key = `marker:${++nextMarkerKey}`);
	return key;
}

function memoizedTransform(
	decoderKey: object,
	spec: WireSpec,
	codec: unknown,
	dimensions: number | undefined,
	build: () => TransformMarker,
): TransformMarker {
	let byKey = transformCache.get(decoderKey);
	if (!byKey) transformCache.set(decoderKey, byKey = new Map());

	const cacheKey = `${specKey(spec)}\u0000${dimensions ?? 0}`;
	const cached = byKey.get(cacheKey);
	if (cached && cached.codec === codec) return cached.marker;

	const marker = build();
	byKey.set(cacheKey, { codec, marker });
	return marker;
}

function codecNormalizer(
	codecs: PgCodecs | undefined,
	codecType: PostgresType | undefined,
	arrayDimensions: number | undefined,
): ((value: any) => unknown) | undefined {
	const codec = codecType ? codecs?.[codecType] : undefined;
	if (!codec) return;

	if (arrayDimensions) {
		const { normalizeArray } = codec;
		return normalizeArray ? (value: any) => normalizeArray(value, arrayDimensions) : undefined;
	}

	return codec.normalize;
}

function wireLeaf(
	decoder: DriverValueDecoder<any, any>,
	column: Column | undefined,
	codecOverride: string | undefined,
	arrayDimensions: number | undefined,
	codecs: PgCodecs | undefined,
): WireSpec | TransformMarker {
	if (!column && isCountDecoder(decoder)) {
		// count() is int8 in Postgres and in the databases that speak its protocol. A bigint is what the driver
		// returns for 'int8:bigint' as it is; a number goes through the decoder, which throws past 2^53 - 1
		if (decoder.count === 'bigint') return 'int8:bigint';
		const fn = decoder.mapFromDriverValue;
		return memoizedTransform(fn, 'int8:number', undefined, undefined, () => Transform('int8:number', fn));
	}
	const codecType = column ? (codecOverride ?? column.codec) as PostgresType | undefined : undefined;
	const normalize = codecNormalizer(codecs, codecType, arrayDimensions);
	const spec: WireSpec = !normalize && codecType ? wireSpecFor(codecType, arrayDimensions) : 'unknown';
	const isNoop = decoder.mapFromDriverValue.isNoop;

	if (isNoop && !normalize) return spec;

	const key = is(decoder, Column) ? getOriginalColumnFromAlias(decoder) : decoder.mapFromDriverValue;
	const decode = decoder.mapFromDriverValue.bind(decoder);
	const fn = isNoop ? normalize! : normalize ? (value: any) => decode(normalize(value)) : decode;

	return memoizedTransform(
		key,
		spec,
		normalize ? codecs : undefined,
		arrayDimensions,
		() => Transform(spec as TypeSpec, fn),
	);
}

type ShapeEntry = ShapeValue;

interface PlainLeaf {
	path: readonly string[];
	leaf: WireSpec | TransformMarker | JsonMarker;
}

function assembleGroupBody(
	leaves: PlainLeaf[],
	depth: number,
	nullableLeaves: boolean,
): ShapeEntries {
	const order: string[] = [];
	const directLeaves = new Map<string, ShapeEntry>();
	const groups = new Map<string, PlainLeaf[]>();

	for (const leaf of leaves) {
		const key = leaf.path[depth]!;
		if (leaf.path.length === depth + 1) {
			if (!directLeaves.has(key)) order.push(key);
			directLeaves.set(key, nullableLeaves ? Nullable(leaf.leaf) : leaf.leaf);
			continue;
		}
		let nested = groups.get(key);
		if (!nested) {
			groups.set(key, nested = []);
			order.push(key);
		}
		nested.push(leaf);
	}

	const spec: [string, ShapeEntry][] = [];
	for (const key of order) {
		const nested = groups.get(key);
		if (!nested) {
			spec.push([key, directLeaves.get(key)!]);
			continue;
		}
		spec.push([key, Collect(assembleGroupBody(nested, depth + 1, nullableLeaves))]);
	}
	return spec;
}

const JSON_LEAF: TypeSpec = 'unknown';

function jsonSpecForColumn(column: Column | undefined, arrayDimensions: number | undefined): TypeSpec {
	const codecType = column?.codec as PostgresType | undefined;

	if (!codecType) return JSON_LEAF;
	// Parse jsons of unknown shape as 'unknown' type
	if (codecType === 'json' || codecType === 'jsonb') return JSON_LEAF;

	return namedSpecFor(codecType, arrayDimensions);
}

function jsonLeafFor(item: RelationalItem): TypeSpec | TransformMarker {
	return jsonLeaf(item, getRqbDecoder(item), getRqbColumn(item));
}

function jsonLeaf(
	item: RelationalItem | Exclude<JsonObjectItem, { fieldType: JsonNodeType }>,
	decoder: DriverValueDecoder<any, any>,
	column: Column | undefined,
): TypeSpec | TransformMarker {
	const { codec, arrayDimensions } = item;

	const mapFromJsonValue = (<{ mapFromJsonValue?: (value: unknown) => unknown }> decoder).mapFromJsonValue;
	const isNoop = decoder.mapFromDriverValue.isNoop;

	if (!mapFromJsonValue && !codec && isNoop) {
		return jsonSpecForColumn(column, arrayDimensions);
	}

	const spec = codec ? JSON_LEAF : jsonSpecForColumn(column, arrayDimensions);
	const key = item.fieldType === 'Column'
		? getOriginalColumnFromAlias(item.field)
		: (mapFromJsonValue ?? decoder.mapFromDriverValue);
	return memoizedTransform(key, spec, mapFromJsonValue ?? codec, arrayDimensions, () => {
		const fn = mapFromJsonValue
			? (value: any) => mapFromJsonValue(value)
			: isNoop
			? (value: any) => codec!(value, arrayDimensions!)
			: codec
			? (value: any) => decoder.mapFromDriverValue(codec(value, arrayDimensions!))
			: (value: any) => decoder.mapFromDriverValue(value);

		return Transform(spec, fn);
	});
}

function jsonSpecFor(selection: RelationalSelection): JsonSpec {
	const spec: [string, TypeSpec | JsonMarker | TransformMarker][] = new Array(selection.length);

	for (let i = 0; i < selection.length; ++i) {
		const item = selection[i]!;
		spec[i] = [item.key, item.selection ? jsonMarkerFor(item) : jsonLeafFor(item)];
	}

	return spec;
}

interface JsonInternNode {
	next?: Map<unknown, JsonInternNode>;
	marker?: JsonMarker;
}

/**
 * Structurally equal JSON nodes share a marker - JSON objects are usually built anew per query call,
 * while shapes are memoized by their leaves' identity
 */
interface JsonInterner {
	objects: JsonInternNode;
	arrays: JsonInternNode;
}

function internStep(node: JsonInternNode, part: unknown): JsonInternNode {
	const next = node.next ??= new Map();
	let child = next.get(part);
	if (child === undefined) next.set(part, child = {});
	return child;
}

type JsonValueSpec = TypeSpec | JsonMarker | TransformMarker;

function jsonValueSpecFor(item: JsonObjectItem, interner: JsonInterner | undefined): JsonValueSpec {
	return isJsonNodeItem(item)
		? jsonNodeSpecFor(item, interner)
		: jsonLeaf(item, getDecoder(item as Exclude<JsonObjectItem, { fieldType: JsonNodeType }>), item.column);
}

function jsonObjectMarkerFor(
	selection: SelectedJsonFieldsOrdered<Column>,
	interner: JsonInterner | undefined,
): JsonMarker {
	const { length } = selection;
	const values = new Array<JsonValueSpec>(length);
	// Keys and values alternate along the path, so a key can't be mistaken for a value
	let node = interner?.objects;
	for (let i = 0; i < length; ++i) {
		const item = selection[i]!;
		const value = values[i] = jsonValueSpecFor(item, interner);
		if (node) node = internStep(internStep(node, item.key), value);
	}

	if (node?.marker) return node.marker;

	const spec: [string, JsonValueSpec][] = new Array(length);
	for (let i = 0; i < length; ++i) spec[i] = [selection[i]!.key, values[i]!];
	const marker = Json(spec);
	if (node) node.marker = marker;
	return marker;
}

function isJsonNodeItem<TItem extends PlainItem | JsonObjectItem>(
	item: TItem,
): item is TItem & ({ selection: SelectedJsonFieldsOrdered<Column> } | { element: JsonObjectItem }) {
	return item.fieldType === 'JsonObject' || item.fieldType === 'JsonArray'
		|| (item.fieldType === 'Subquery' && (!!item.selection || !!item.element));
}

function jsonNodeSpecFor(
	item: { selection?: SelectedJsonFieldsOrdered<Column>; element?: JsonObjectItem },
	interner: JsonInterner | undefined,
): JsonMarker {
	if (item.selection) return jsonObjectMarkerFor(item.selection, interner);

	const element = jsonValueSpecFor(item.element!, interner);
	if (!interner) return JsonArray(element);

	const node = internStep(interner.arrays, element);
	return node.marker ??= JsonArray(element);
}

function jsonMarkerFor(item: RelationalItem): JsonMarker {
	const spec = jsonSpecFor(item.selection!);
	return item.isArray ? JsonArray(spec) : Json(spec);
}

function relationalShape(selection: RelationalSelection, codecs: PgCodecs | undefined): ShapeEntries {
	const root: [string, ShapeEntry][] = new Array(selection.length);

	for (let i = 0; i < selection.length; ++i) {
		const item = selection[i]!;
		root[i] = [
			item.key,
			item.selection
				? jsonMarkerFor(item)
				: wireLeaf(getRqbDecoder(item), getRqbColumn(item), undefined, item.arrayDimensions, codecs),
		];
	}

	return root;
}

export function buildShape(
	selection: PreparedQuerySelection,
	nullableObjectPaths?: string[],
	codecs?: PgCodecs,
): ShapeSpec {
	if (selection.type === 'relational') return relationalShape(selection.fields, codecs);

	const { fields } = selection;
	const leaves = new Array<PlainLeafSpec>(fields.length);
	for (let i = 0; i < fields.length; ++i) leaves[i] = plainLeaf(fields[i]!, codecs);
	return plainShape(fields, leaves, nullableObjectPaths);
}

type PlainLeafSpec = WireSpec | TransformMarker | JsonMarker;

function plainLeaf(item: PlainItem, codecs: PgCodecs | undefined): PlainLeafSpec {
	if (isJsonNodeItem(item)) return jsonNodeSpecFor(item, undefined);

	return wireLeaf(
		getDecoder(item as Exclude<PlainItem, { fieldType: JsonNodeType }>),
		item.column,
		item.codecOverride,
		item.arrayDimensions,
		codecs,
	);
}

function plainShape(
	fields: readonly PlainItem[],
	leaves: readonly PlainLeafSpec[],
	nullableObjectPaths: string[] | undefined,
): ShapeSpec {
	const nullableKeys = new Set(nullableObjectPaths ?? []);

	const order: string[] = [];
	const rootLeaves = new Map<string, ShapeEntry>();
	const groups = new Map<string, PlainLeaf[]>();

	for (let i = 0; i < fields.length; ++i) {
		const { path } = fields[i]!;
		const leaf = leaves[i]!;

		const key = path[0]!;
		if (path.length === 1) {
			if (!rootLeaves.has(key)) order.push(key);
			rootLeaves.set(key, leaf);
			continue;
		}

		let group = groups.get(key);
		if (!group) {
			groups.set(key, group = []);
			order.push(key);
		}
		group.push({ path, leaf });
	}

	const root: [string, ShapeEntry][] = [];
	for (const key of order) {
		const group = groups.get(key);
		if (!group) {
			root.push([key, rootLeaves.get(key)!]);
			continue;
		}

		const nullable = nullableKeys.has(key);
		const body = assembleGroupBody(group, 1, nullable);
		root.push([key, nullable ? CollectNullable(body) : Collect(body)]);
	}

	return root;
}

// Shape memo for plain selections, one per generator (= per drizzle instance, since leaves depend on its
// codecs). The driver caches its decode plan by the shape object's identity, so handing back the SAME
// object for the same selection lets a query builder created per call skip that work too.
//
// A shape is fully determined by, per field in order, its output path and its leaf, plus the nullable
// join paths. Leaves are stable values: spec strings, constant markers, or Transform markers memoized by
// memoizedTransform. The memo is a trie walked by those values: each path segment through `segs`, then the
// field's leaf through `leaves` (separate maps, so a segment can never be mistaken for a leaf), and the
// nullable paths select the shape at the end.
interface ShapeNode {
	segs?: Map<string, ShapeNode>;
	leaves?: Map<PlainLeafSpec, ShapeNode>;
	shapes?: Map<string, ShapeSpec>;
}

// Bound on memoized shapes per generator. Selections are normally a fixed set; dynamically built ones
// (column lists from user input) could otherwise grow it forever. Past the bound it starts over.
const MAX_MEMOIZED_SHAPES = 2048;

export const createShapeGenerator = (codecs: PgCodecs) => {
	// A column's leaf depends only on the column and the codecs (its arrayDimensions is column.dimensions).
	const columnLeaves = new WeakMap<Column, PlainLeafSpec>();
	// Reused JSON object or array skips interning
	const jsonNodeLeaves = new WeakMap<object, PlainLeafSpec>();
	let jsonInterner: JsonInterner = { objects: {}, arrays: {} };
	let root: ShapeNode = {};
	let memoized = 0;

	const leafOf = (item: PlainItem): PlainLeafSpec => {
		if (isJsonNodeItem(item)) {
			let leaf = jsonNodeLeaves.get(item.field);
			if (leaf === undefined) jsonNodeLeaves.set(item.field, leaf = jsonNodeSpecFor(item, jsonInterner));
			return leaf;
		}
		if (item.fieldType !== 'Column' || item.codecOverride !== undefined) return plainLeaf(item, codecs);
		let leaf = columnLeaves.get(item.field);
		if (leaf === undefined) columnLeaves.set(item.field, leaf = plainLeaf(item, codecs));
		return leaf;
	};

	return (selection: PreparedQuerySelection, nullableObjectPaths: string[] | undefined): ShapeSpec => {
		if (selection.type === 'relational') return buildShape(selection, nullableObjectPaths, codecs);

		if (memoized >= MAX_MEMOIZED_SHAPES) {
			root = {};
			jsonInterner = { objects: {}, arrays: {} };
			memoized = 0;
		}
		const { fields } = selection;
		const leaves = new Array<PlainLeafSpec>(fields.length);
		let node = root;
		for (let i = 0; i < fields.length; ++i) {
			const item = fields[i]!;
			for (const seg of item.path) {
				let next = (node.segs ??= new Map()).get(seg);
				if (next === undefined) node.segs.set(seg, next = {});
				node = next;
			}
			const leaf = leaves[i] = leafOf(item);
			let next = (node.leaves ??= new Map()).get(leaf);
			if (next === undefined) node.leaves.set(leaf, next = {});
			node = next;
		}

		const nullableKey = nullableObjectPaths?.length ? nullableObjectPaths.join('\u0000') : '';
		let shape = node.shapes?.get(nullableKey);
		if (shape === undefined) {
			shape = plainShape(fields, leaves, nullableObjectPaths);
			(node.shapes ??= new Map()).set(nullableKey, shape);
			memoized++;
		}
		return shape;
	};
};

export namespace buildShape {
	export function fromTableOrView(source: Table): TableShape;
	export function fromTableOrView(source: View): TableShape;
	export function fromTableOrView(
		source: Table | View,
	): TableShape {
		const columns = getColumns(source);
		const fields = orderSelectedFields<PgColumn>(columns);
		const jsDbNameMap = is(source, Table)
			? Object.fromEntries(
				Object.entries(columns as Record<string, Column>).reduce<[string, string][]>((p, [k, c]) => {
					const { name } = c;
					if (k === name) return p;

					p.push([k, name]);
					return p;
				}, []),
			)
			: undefined;

		return {
			shape: buildShape({ type: 'plain', fields }) as TableShape['shape'],
			schema: source[Table.Symbol.Schema],
			table: source[Table.Symbol.OriginalName],
			columns: jsDbNameMap,
		};
	}
}
