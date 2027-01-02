import { customType, pgTable, serial, uuid } from 'drizzle-orm/pg-core';

const point = customType<{ data: { x: number; y: number }; driverData: string }>({
	dataType: () => 'point',
	fromDriver: (v) => {
		const [x, y] = v.slice(1, -1).split(',').map(Number);
		return { x: x!, y: y! };
	},
	toDriver: (v) => `(${v.x},${v.y})`,
});

export const places = pgTable('pb_places', { id: serial().primaryKey(), at: point() });
export const tokens = pgTable('pb_tokens', {
	id: serial().primaryKey(),
	token: uuid().$defaultFn(() => crypto.randomUUID()),
});
