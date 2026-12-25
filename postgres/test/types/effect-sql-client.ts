// Type checks that the Effect clients are SqlClients: each entry's service is `DrizzleX & SqlClient`,
// an intersection, so a member of DrizzleX whose type isn't SqlClient's would intersect into one no call fits instead
// of failing. `bun run typecheck` fails when an expectation breaks. Nothing here runs.
import type * as Context from 'effect/Context';
import type { SqlClient } from 'effect/sql/SqlClient';
import type { DrizzleAuroraClient } from '../../src/effect/aurora.ts';
import type { DrizzlePostgresClient as CfClient } from '../../src/effect/cf.ts';
import type { DrizzlePostgresClient as CoreClient } from '../../src/effect/core.ts';
import type { DrizzlePostgresClient as DenoClient } from '../../src/effect/deno.ts';
import type { DrizzlePostgresHttpClient as GatewayClient } from '../../src/effect/http.ts';
import type { DrizzlePostgresClient as NodeEntryClient } from '../../src/effect/index.ts';
import type { DrizzlePostgresNeonHttpClient as NeonHttpClient } from '../../src/effect/neon-http.ts';
import type { DrizzlePostgresClient as NeonWsClient } from '../../src/effect/neon-ws.ts';
import type { DrizzlePostgresClient as NodeClient } from '../../src/effect/node.ts';
import type { DrizzlePostgresClient as PgliteClient } from '../../src/effect/pglite.ts';

/** SqlClient's members typed by `this`, which on a client is the client's own type */
type ThisTyped = 'safe' | 'withoutTransforms';
/** The members `Own` shares with SqlClient whose type isn't SqlClient's */
type Clashing<Own> = {
	[K in Exclude<keyof Own & keyof SqlClient, ThisTyped>]: Own[K] extends SqlClient[K] ? never : K;
}[Exclude<keyof Own & keyof SqlClient, ThisTyped>];
/** The members of `T` that are `never`: what an intersection of clashing members collapses to */
type Collapsed<T> = { [K in keyof T]-?: [T[K]] extends [never] ? K : never }[keyof T];

type Check<Own, Service> = [Clashing<Own>, Collapsed<Service>, Service extends SqlClient ? true : false];
type Ok = [never, never, true];

const ok = <_T extends Ok>() => {};

ok<Check<NodeEntryClient.DrizzlePostgresClient, Context.Service.Shape<typeof NodeEntryClient.DrizzlePostgresClient>>>();
ok<Check<NodeClient.DrizzlePostgresClient, Context.Service.Shape<typeof NodeClient.DrizzlePostgresClient>>>();
ok<Check<CoreClient.DrizzlePostgresClient, Context.Service.Shape<typeof CoreClient.DrizzlePostgresClient>>>();
ok<Check<CfClient.DrizzlePostgresClient, Context.Service.Shape<typeof CfClient.DrizzlePostgresClient>>>();
ok<Check<DenoClient.DrizzlePostgresClient, Context.Service.Shape<typeof DenoClient.DrizzlePostgresClient>>>();
ok<Check<NeonWsClient.DrizzlePostgresClient, Context.Service.Shape<typeof NeonWsClient.DrizzlePostgresClient>>>();
ok<Check<PgliteClient.DrizzlePostgresClient, Context.Service.Shape<typeof PgliteClient.DrizzlePostgresClient>>>();
ok<
	Check<DrizzleAuroraClient.DrizzleAuroraClient, Context.Service.Shape<typeof DrizzleAuroraClient.DrizzleAuroraClient>>
>();

ok<
	Check<GatewayClient.DrizzlePostgresHttpClient, Context.Service.Shape<typeof GatewayClient.DrizzlePostgresHttpClient>>
>();
ok<
	Check<
		NeonHttpClient.DrizzlePostgresNeonHttpClient,
		Context.Service.Shape<typeof NeonHttpClient.DrizzlePostgresNeonHttpClient>
	>
>();
