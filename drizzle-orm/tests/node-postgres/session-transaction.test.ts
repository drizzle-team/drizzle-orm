import { describe, expect, it } from 'vitest';
import { DrizzleQueryError } from '~/errors.ts';
import { NodePgSession } from '~/node-postgres/session.ts';
import { PgDialect } from '~/pg-core/dialect.ts';

class MockPoolClient {
	releaseCalls: unknown[] = [];
	queryCalls: string[] = [];
	failQuery: ((text: string) => Error | undefined) | undefined;

	async query(config: { text: string }, _params: unknown[]) {
		this.queryCalls.push(config.text);
		const error = this.failQuery?.(config.text);
		if (error) throw error;
		return { rows: [] };
	}

	release(err?: unknown) {
		this.releaseCalls.push(err);
	}
}

class MockPool {
	readonly client = new MockPoolClient();

	async connect(): Promise<MockPoolClient> {
		return this.client;
	}
}

function makeSession(pool: MockPool) {
	return new NodePgSession(
		pool as unknown as import('~/node-postgres/session.ts').NodePgClient,
		new PgDialect(),
		undefined,
	);
}

describe('NodePgSession.transaction', () => {
	it('releases the pooled client when BEGIN fails', async () => {
		const pool = new MockPool();
		pool.client.failQuery = (text) =>
			text.startsWith('begin') ? new Error('Connection terminated unexpectedly') : undefined;

		const session = makeSession(pool);
		let callbackCalled = false;
		const error: unknown = await session.transaction(async () => {
			callbackCalled = true;
		}).catch((e) => e);

		expect(error).toBeInstanceOf(DrizzleQueryError);
		const drizzleError = error as DrizzleQueryError;
		expect((drizzleError.cause as Error).message).toBe('Connection terminated unexpectedly');
		expect(callbackCalled).toBe(false);
		expect(pool.client.queryCalls).toEqual(['begin']);
		// Do not return a client with unknown transaction state to the pool.
		expect(pool.client.releaseCalls).toEqual([error]);
	});

	it('destroys the pooled client when ROLLBACK fails', async () => {
		const pool = new MockPool();
		pool.client.failQuery = (text) => text.startsWith('rollback') ? new Error('connection is closed') : undefined;

		const session = makeSession(pool);
		await expect(session.transaction(async () => {
			throw new Error('boom');
		})).rejects.toThrow('boom');

		// release(err) tells pg-pool to destroy the client instead of recycling a dead one.
		expect(pool.client.releaseCalls).toHaveLength(1);
		expect(pool.client.releaseCalls[0]).toBeInstanceOf(Error);
	});

	it('releases the pooled client normally on success', async () => {
		const pool = new MockPool();
		const session = makeSession(pool);

		const result = await session.transaction(async () => 42);

		expect(result).toBe(42);
		expect(pool.client.releaseCalls).toEqual([undefined]);
	});

	it('rolls back after a callback failure and releases the healthy client', async () => {
		const pool = new MockPool();
		const session = makeSession(pool);
		const error = new Error('callback failed');
		await expect(session.transaction(async () => {
			throw error;
		})).rejects.toBe(error);
		expect(pool.client.queryCalls).toEqual(['begin', 'rollback']);
		expect(pool.client.releaseCalls).toEqual([undefined]);
	});

	it('preserves the commit failure if the rollback also fails', async () => {
		const pool = new MockPool();
		const commitFailure = new Error('commit failed');
		const rollbackFailure = new Error('rollback failed');
		pool.client.failQuery = (text) =>
			text.startsWith('commit')
				? commitFailure
				: text.startsWith('rollback')
				? rollbackFailure
				: undefined;
		const session = makeSession(pool);
		const error = await session.transaction(async () => 42).catch((e) => e);
		expect(error).toBeInstanceOf(DrizzleQueryError);
		expect(error.cause).toBe(commitFailure);
		expect(pool.client.queryCalls).toEqual(['begin', 'commit', 'rollback']);
		expect(pool.client.releaseCalls).toHaveLength(1);
		expect((pool.client.releaseCalls[0] as DrizzleQueryError).cause).toBe(rollbackFailure);
	});
});
