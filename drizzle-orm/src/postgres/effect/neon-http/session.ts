import type { DrizzlePostgresNeonHttpClient as Client } from '#postgres/effect/neon-http';
import { entityKind } from '~/entity.ts';
import type { AnyRelations } from '~/relations.ts';
import { EffectPostgresHttpBaseSession } from '../http/session.ts';

export {
	type EffectPostgresHttpBatchOptions,
	EffectPostgresHttpPreparedQuery,
	type EffectPostgresHttpQueryEffectHKT,
	type EffectPostgresHttpQueryResultHKT,
	type EffectPostgresHttpSessionOptions,
	type EffectPostgresHttpSettledResponse,
} from '../http/session.ts';

export class EffectPostgresNeonHttpSession<TRelations extends AnyRelations>
	extends EffectPostgresHttpBaseSession<TRelations, Client.DrizzlePostgresNeonHttpClient>
{
	static override readonly [entityKind]: string = 'EffectPostgresNeonHttpSession';
}
