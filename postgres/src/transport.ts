// A runtime entry puts its transport in the config of each connection, pool and replication connection it creates,
// with its connect, createPool and replication, and with `new` on its Connection and Pool.
import type { Transport } from './types.ts';

/** `config`, a `postgres://…` string as `{ url }`, with `transport` unless it has a transport of its own */
export function withTransport<C extends { transport?: Transport | undefined }>(
	config: string | C,
	transport: Transport,
): C {
	const c = (typeof config === 'string' ? { url: config } : config) as C;
	return c.transport ? c : { ...c, transport };
}

/** `Class`, whose `new` takes its first argument through `config`, so that what a runtime entry's class constructs is
 *  configured as what the entry's functions create */
export function constructWith<T extends new(...args: any[]) => object>(Class: T, config: (c: any) => unknown): T {
	return new Proxy(Class, {
		construct: (target, [c, ...rest], newTarget) => Reflect.construct(target, [config(c ?? {}), ...rest], newTarget),
	});
}
