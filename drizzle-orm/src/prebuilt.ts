// What a query prebuilt at build time (drizzle-kit's bundler plugin) checks before it runs. The build put a
// placeholder where each per-call value goes and recorded the SQL that came out; a call may use that SQL only when
// drizzle would bind each of its values as that one parameter. Where drizzle does something else with a value
// (leaves an undefined field out, lists an array a sql`` template holds, writes a column or sql`` into the text,
// reads an object in a relational filter as a filter, throws), the SQL isn't this call's, and the call site runs the
// chain as written instead: it builds, or rejects, the query exactly as it always did.
//
// The slots are the places a value can go, named by the operator or method that takes it. Each rule restates what
// that place does with a value; tests/prebuilt.test.ts builds every slot with every kind of value through drizzle
// itself and checks the rule against what drizzle wrote.
import { EmptyFilter } from './relations.ts';
import { chunkKindOf, chunkKinds, isSQLWrapper } from './sql/sql.ts';

/** bindIfParam: anything but a drizzle object becomes a parameter the column encodes, undefined included */
const bindsAsParam = (v: unknown): boolean => {
	if (isSQLWrapper(v)) return false;
	const k = chunkKindOf(v);
	return k !== chunkKinds.param && k !== chunkKinds.placeholder && k !== chunkKinds.column
		&& k !== chunkKinds.table && k !== chunkKinds.view;
};

/** a value written straight into a sql`` template: undefined writes nothing, an array a list, a drizzle object or
 *  a pg enum its own SQL; anything else is a parameter */
const sqlValue = (v: unknown): boolean =>
	v !== undefined && !Array.isArray(v) && chunkKindOf(v) === chunkKinds.other && !isSQLWrapper(v)
	&& !(typeof v === 'function' && 'enumName' in v);

/** the array operators throw on an empty list */
const arrayOperand = (v: unknown): boolean => bindsAsParam(v) && !(Array.isArray(v) && v.length === 0);

/** a relational filter's operator value: EmptyFilter skips the filter, undefined throws */
const relational = (rule: (v: unknown) => boolean) => (v: unknown): boolean =>
	v !== undefined && v !== EmptyFilter && rule(v);

const rules = {
	// operators on a column: eq(users.id, value)
	eq: bindsAsParam,
	ne: bindsAsParam,
	gt: bindsAsParam,
	gte: bindsAsParam,
	lt: bindsAsParam,
	lte: bindsAsParam,
	between: bindsAsParam,
	notBetween: bindsAsParam,
	// an element of a list written out: inArray(users.id, [a, b])
	inArray: bindsAsParam,
	notInArray: bindsAsParam,
	// like() writes its value as a sql`` template does, without the column
	like: sqlValue,
	notLike: sqlValue,
	ilike: sqlValue,
	notIlike: sqlValue,
	// a sql`` substitution, and an operator whose left side isn't a column (bindIfParam leaves the value as it is)
	sql: sqlValue,
	// sql.param(value): one parameter, an array too; sql`` inside is SQL, a placeholder a placeholder
	param: (v: unknown): boolean => {
		const k = chunkKindOf(v);
		return k !== chunkKinds.sql && k !== chunkKinds.placeholder;
	},
	limit: sqlValue,
	offset: sqlValue,
	// .set({ k: value }): mapUpdateSet leaves undefined out and writes sql`` and a column as SQL
	set: (v: unknown): boolean => {
		if (v === undefined) return false;
		const k = chunkKindOf(v);
		return k !== chunkKinds.sql && k !== chunkKinds.column && k !== chunkKinds.placeholder;
	},
	// .values({ k: value }): undefined is the column's default, sql`` and a string chunk are SQL
	values: (v: unknown): boolean => {
		if (v === undefined) return false;
		const k = chunkKindOf(v);
		return k !== chunkKinds.sql && k !== chunkKinds.string && k !== chunkKinds.placeholder;
	},
	// a relational query's filter: { id: value }, { age: { gt: value } }, { id: { in: [a, b] } }
	'rel.column': (v: unknown): boolean =>
		v !== undefined && v !== EmptyFilter && typeof v !== 'object' && bindsAsParam(v),
	'rel.eq': relational(bindsAsParam),
	'rel.ne': relational(bindsAsParam),
	'rel.gt': relational(bindsAsParam),
	'rel.gte': relational(bindsAsParam),
	'rel.lt': relational(bindsAsParam),
	'rel.lte': relational(bindsAsParam),
	'rel.like': relational(sqlValue),
	'rel.notLike': relational(sqlValue),
	'rel.ilike': relational(sqlValue),
	'rel.notIlike': relational(sqlValue),
	'rel.arrayOverlaps': relational(arrayOperand),
	'rel.arrayContained': relational(arrayOperand),
	'rel.arrayContains': relational(arrayOperand),
	'rel.in': bindsAsParam,
	'rel.notIn': bindsAsParam,
	'rel.limit': sqlValue,
	'rel.offset': sqlValue,
} satisfies Record<string, (v: unknown) => boolean>;

export type PrebuiltSlot = keyof typeof rules;

/** Every slot $assert knows */
export const prebuiltSlots = Object.keys(rules) as PrebuiltSlot[];

/** Whether drizzle binds `value`, put in `slot`, as the one parameter a prebuilt query has there. False when drizzle
 *  would write different SQL for it, or throw: the call then runs the query as written. `encoder`: the custom type
 *  that encodes the value, whose toDriver may write SQL for it (sql`point(${x}, ${y})`), which is query text. */
export function $assert(
	slot: PrebuiltSlot,
	value: unknown,
	encoder?: { mapToDriverValue(value: unknown): unknown },
): boolean {
	if (!rules[slot](value)) return false;
	if (encoder === undefined || value === null) return true;
	try {
		return chunkKindOf(encoder.mapToDriverValue(value)) !== chunkKinds.sql;
	} catch {
		return false; // the query as written throws it, from where it always did
	}
}
