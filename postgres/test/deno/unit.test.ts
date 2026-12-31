// @drizzle-team/postgres/deno against scripted servers (test/common/unit/wire.ts) under real Deno: the servers listen
// through Deno's node:net, and the entry dials them with Deno.connect. Run with `bun run test:deno`.
import './globals.ts';
import { connect, createPool, replication } from '../../src/deno.ts';
import { runWireUnitTests } from '../common/unit/wire.ts';
import { denoRunner } from './runner.ts';

runWireUnitTests({
	config: (port, o = {}) => ({ host: '127.0.0.1', port, ssl: false, ...o }),
	connect: (c) => connect(c as never),
	createPool: (c) => createPool(c as never),
	replication: (c) => replication(c as never),
}, { runner: denoRunner });
