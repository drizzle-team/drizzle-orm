// Type checks for stream() options: the query options that apply to rows as they arrive, and none that ride on a
// result. `bun run typecheck` fails when an expectation breaks. Nothing here runs.
import type { Connection } from '../../src/core.ts';

declare const conn: Connection;

export function streamOptions() {
	conn.stream('select 1', [], {
		name: 'n',
		mode: 'object',
		shape: { a: 'int4' },
		paramTypes: ['int8'],
		binary: true,
		snapshot: 's',
		timeout: 1,
		signal: new AbortController().signal,
		cancel: false,
		trace: true,
		highWaterMark: 10,
	});
	conn.stream('select 1', [], { mode: 'buffer' });
	conn.stream('select 1', [], { mode: 'raw' });
	// @ts-expect-error - metrics ride on a query's result, which a stream doesn't have
	conn.stream('select 1', [], { metrics: true });
	// @ts-expect-error - so does debug
	conn.stream('select 1', [], { debug: true });
	// @ts-expect-error - 'wire' returns frames, not rows
	conn.stream('select 1', [], { mode: 'wire' });
	// @ts-expect-error - a shape's values are checked
	conn.stream('select 1', [], { shape: { a: 'bignt' } });
}
