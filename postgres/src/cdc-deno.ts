// `@drizzle-team/postgres/cdc` for Deno: replicate() dials through Deno.connect.
import { replicate as coreReplicate, type ReplicateHandle, type ReplicateOptions } from './cdc.ts';
import { denoTransport } from './deno.ts';
import { withTransport } from './transport.ts';

export * from './cdc-api.ts';

/** Keeps a logical replication session going over Deno.connect: see {@link ReplicateOptions}. */
export function replicate(opts: ReplicateOptions): ReplicateHandle {
	return coreReplicate({ ...opts, url: withTransport(opts.url, denoTransport) });
}
