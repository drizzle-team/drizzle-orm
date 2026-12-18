// `prepare` config: server-side named prepared statements, auto-disabled behind a transaction pooler.
// DB-free (constructor only); the behavior against a server: 'prepare' in test/common/index.ts.
import { describe, expect, test } from 'bun:test';
import { Connection } from '../../src/core.ts';

describe('prepare auto-detect (no connection)', () => {
	const P = (o: Record<string, unknown>) => new Connection(o).cfg.prepare;
	test('pooler: true → off on any host', () => {
		expect(P({ host: '127.0.0.1', port: 6432, pooler: true })).toBe(false);
	});
	test('pooler: false → on, even on a detected pooler host', () => {
		expect(P({ host: 'ep-x-pooler.aws.neon.tech', pooler: false })).toBe(true);
	});
	test('Neon "-pooler" host → on: still behind a pooler, whose PgBouncer keeps named statements', () => {
		const neon = new Connection({ host: 'ep-cool-name-pooler.us-east-2.aws.neon.tech' }).cfg;
		expect([neon.isBehindPooler, neon.prepare, neon.pipelineDepth]).toEqual([true, true, 1]);
		expect(P({ host: 'ep-x-pooler.us-east-1.postgres.vercel-storage.com' })).toBe(true); // Vercel Postgres is Neon
		expect(P({ host: 'db-pooler.example.com' })).toBe(false); // a "-pooler." host elsewhere: unknown pooler, off
	});
	test('port 6543 (Supavisor transaction mode) → off; Supabase session mode (5432) is no pooler', () => {
		expect(P({ host: 'aws-0-us-east-1.pooler.supabase.com', port: 6543 })).toBe(false);
		expect(P({ host: 'anything', port: 6543 })).toBe(false);
		const session = new Connection({ host: 'aws-0-us-east-1.pooler.supabase.com', port: 5432 }).cfg;
		expect([session.isBehindPooler, session.prepare]).toEqual([false, true]);
	});
	test('port 6432 (PgBouncer) → a pooler; named statements and pipelining stay on only for PlanetScale Postgres', () => {
		const cfg = (o: Record<string, unknown>) => {
			const c = new Connection(o).cfg;
			return [c.isBehindPooler, c.prepare, c.pipelineDepth];
		};
		expect(cfg({ host: 'eu-central-2.pg.psdb.cloud', port: 6432 })).toEqual([true, true, 100]);
		expect(cfg({ host: 'eu-central-2.pg.psdb.cloud', port: 6432, pipeline: false })).toEqual([true, true, 1]);
		expect(cfg({ host: 'my-server.postgres.database.azure.com', port: 6432 })).toEqual([true, false, 1]);
		expect(cfg({ host: '127.0.0.1', port: 6432 })).toEqual([true, false, 1]);
		expect(cfg({ host: '127.0.0.1', port: 6432, pooler: false })).toEqual([false, true, 100]);
	});
	test('PlanetScale Postgres direct and Neki (port 5432) are no pooler', () => {
		const direct = new Connection({ host: 'aws-eu-central-1-1.pg.psdb.cloud', port: 5432 }).cfg;
		expect([direct.isBehindPooler, direct.prepare, direct.pipelineDepth]).toEqual([false, true, 100]);
	});
	test('Prisma Postgres: the pooled host is a pooler without named statements, the direct host is not', () => {
		const pooled = new Connection({ host: 'pooled.db.prisma.io' }).cfg;
		expect([pooled.isBehindPooler, pooled.prepare, pooled.pipelineDepth]).toEqual([true, false, 1]);
		const direct = new Connection({ host: 'db.prisma.io' }).cfg;
		expect([direct.isBehindPooler, direct.prepare]).toEqual([false, true]);
	});
	test('Vercel runtime → off (overridable)', () => {
		const prev = process.env.VERCEL;
		process.env.VERCEL = '1';
		try {
			expect(P({ host: 'db.example.com', port: 5432 })).toBe(false);
		} finally {
			if (prev === undefined) delete process.env.VERCEL;
			else process.env.VERCEL = prev;
		}
	});
	test('direct host → on', () => {
		expect(P({ host: '127.0.0.1', port: 5432 })).toBe(true);
	});
	test('explicit config always wins', () => {
		expect(P({ host: 'ep-x-pooler.aws.neon.tech', prepare: false })).toBe(false);
		expect(P({ host: 'aws-0-us-east-1.pooler.supabase.com', port: 6543, prepare: true })).toBe(true);
		expect(P({ host: 'db.example.com', port: 5432, prepare: false })).toBe(false);
	});
});
