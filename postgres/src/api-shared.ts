// The public API that needs no connection and no runtime: result shapes, JSON and custom types, decoders, the error
// class and the result types. Every entry re-exports it - wire, HTTP and Effect alike - so code that builds a shape or
// reads an error imports it from the entry it runs on, and never loads another entry's transport for it.
export { defaultDecoders } from './decode.ts';
export { PgError } from './errors.ts';
export { Collect, CollectNullable, Json, JsonArray, Jsonb, JsonbArray, Nullable, Transform } from './json.ts';
export type {
	CollectMarker,
	JsonElementSpec,
	JsonMarker,
	JsonSpec,
	JsTarget,
	NullableMarker,
	SpecEntries,
	TransformMarker,
} from './json.ts';
export {
	type CustomMarker,
	type CustomType,
	type CustomTypeDef,
	defineType,
	isCustomMarker,
	type RawCell,
} from './registry.ts';
export { Shape } from './shape.ts';
export type { ShapeMapper } from './shape.ts';
export type { PgType, ShapeEntries, ShapeSpec, ShapeValue, TypeSpec } from './spec.ts';
export type { Decoder, Field, QueryResult } from './types.ts';
