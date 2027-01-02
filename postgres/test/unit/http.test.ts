// @drizzle-team/postgres/http against an injected fetch (test/common/unit/stateless.ts): the gateway answers with the
// statements' own wire frames.
import { client, type HttpClient } from '../../src/http.ts';
import { runStatelessUnitTests } from '../common/unit/stateless.ts';
import { bunRunner } from '../helpers/bun-runner.ts';
import { dataRow, frame, rowDescription } from '../helpers/wire.ts';

const cstr = (s: string) => Buffer.from(s + '\0', 'utf8');
const pgwire = (parts: Buffer[]) =>
	new Response(new Uint8Array(Buffer.concat(parts)), { headers: { 'Content-Type': 'application/vnd.minipg.pgwire' } });

runStatelessUnitTests({
	entry: '@drizzle-team/postgres/http',
	client: async (fetch, o = {}) => client({ url: 'https://gw.example/query', fetch, ...o }),
	rows: (columns, rows) =>
		pgwire([
			frame('T', rowDescription(columns)),
			...rows.map((r) => frame('D', dataRow(r))),
			frame('C', cstr(`SELECT ${rows.length}`)),
		]),
	// a statement's error is an E frame in the gateway's answer, as the server sent it
	pgError: (code, message) =>
		pgwire([
			frame('E', Buffer.concat([cstr('SERROR'), cstr('VERROR'), cstr(`C${code}`), cstr(`M${message}`), cstr('')])),
		]),
	transaction: (db, sqls, options) => (db as HttpClient).batch(sqls.map((sql) => ({ sql })), options),
	batch: (db, statements) => (db as HttpClient).batch(statements as never),
}, { runner: bunRunner });
