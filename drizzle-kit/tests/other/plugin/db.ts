// A db whose client records each statement instead of sending it. It imports `cloudflare:workers` as a Worker's db
// module would: the build loads it with a stub.
import { env } from 'cloudflare:workers';
import { drizzle } from 'drizzle-orm/postgres';
import { relations } from './schema';

export const log: Array<{ sql: string; params: unknown[]; name?: string }> = [];

// drizzle's session sends a query with the client's `execute`
const client = {
	async execute(sql: string, params: unknown[], options?: { name?: string }) {
		log.push({ sql, params, name: options?.name });
		// what a database rejects
		if (params.includes('reject me')) throw new Error('value too long for type character varying(8)');
		return { rows: [], command: 'SELECT', rowCount: 0 };
	},
};

export const region = (env as { REGION?: string }).REGION ?? 'local';
export const db = drizzle({ client: client as never, relations });
