// @drizzle-team/postgres/effect/deno under real Deno: the shared Effect tests (test/common/effect) on its layer, which
// dials through Deno.connect (every test runs on it), to the local cluster. Run with `bun run test:deno`.
import './globals.ts';
import { Redacted } from 'effect';
import { connect, createPool } from '../../src/deno.ts';
import { DrizzlePostgresClient } from '../../src/effect/deno.ts';
import type { ClientConfig } from '../common/effect/context.ts';
import { runEffectTests } from '../common/effect/index.ts';
import { denoRunner } from './runner.ts';

const HOST = Deno.env.get('PGTEST_HOST') ?? '127.0.0.1';
const PORT = Number(Deno.env.get('PGTEST_PORT') ?? 54329);
const CFG = { host: HOST, port: PORT, user: 'postgres', password: 'postgres', database: 'testdb' };
const clientConfig = (o: Partial<ClientConfig> = {}): ClientConfig => ({
	host: HOST,
	port: PORT,
	database: CFG.database,
	username: CFG.user,
	password: Redacted.make(CFG.password),
	...o,
});

runEffectTests({
	layer: (o) => DrizzlePostgresClient.layer(clientConfig(o) as never),
	clientConfig,
	connect: (o = {}) => connect({ ...CFG, ...o } as never),
	pool: (o = {}) => createPool({ ...CFG, ...o } as never),
	config: CFG,
	decode: 'jit',
	timeout: 10000,
}, {
	runner: denoRunner,
	skipTests: [
		// no reference connection to compare against here: test/deno/common.test.ts runs the decode settings as the cases
		// node gives
		'decode',
		// Deno.startTls can't skip verification, and its rustls refuses the local cluster's self-signed certificate
		// (CA:TRUE as an end entity, CaUsedAsEndEntity)
		'client > DrizzlePostgresClient layer > ssl: true connects to a server with a self-signed certificate, as in the async entry point',
	],
});
