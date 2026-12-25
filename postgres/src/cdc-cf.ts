// `@drizzle-team/postgres/cdc` for Cloudflare Workers: replicate() dials through cloudflare:sockets (needs the `nodejs_compat` flag).
import { replicate as coreReplicate, type ReplicateHandle, type ReplicateOptions } from './cdc.ts';
import { cfTransport } from './cf.ts';
import { withTransport } from './transport.ts';

export * from './cdc-api.ts';

/** Keeps a logical replication session going over cloudflare:sockets (needs the `nodejs_compat` flag): see {@link ReplicateOptions}. */
export function replicate(opts: ReplicateOptions): ReplicateHandle {
	return coreReplicate({ ...opts, url: withTransport(opts.url, cfTransport) });
}
