// Bench only: forwards to the driver, counting how many mappers came from the precompiled module.
import { type PrecompiledRow, registerPrecompiledMappers as register } from '../../src/index.ts';

export type { PrecompiledRow };
export const used = { count: 0 };

export function registerPrecompiledMappers(entries: Record<string, PrecompiledRow>): void {
	const counted: Record<string, PrecompiledRow> = {};
	for (const source in entries) {
		counted[source] = (d, P, X) => {
			used.count++;
			return entries[source]!(d, P, X);
		};
	}
	register(counted);
}
