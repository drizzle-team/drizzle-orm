// `@drizzle-team/postgres/cdc` for Node and Bun: replicate() dials through node:net / node:tls.
import { replicate as coreReplicate, type ReplicateHandle, type ReplicateOptions } from './cdc.ts';
import { nodeTransport } from './transport-node.ts';
import { withTransport } from './transport.ts';

export * from './cdc-api.ts';

/** Keeps a logical replication session going over node:net / node:tls: see {@link ReplicateOptions}. */
export function replicate(opts: ReplicateOptions): ReplicateHandle {
	return coreReplicate({ ...opts, url: withTransport(opts.url, nodeTransport) });
}
