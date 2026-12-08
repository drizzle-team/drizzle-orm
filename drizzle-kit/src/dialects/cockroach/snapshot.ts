import { randomUUID } from 'crypto';
import { originUUID } from '../../utils';
import { array, validator } from '../simpleValidator';
import type { CockroachDDL } from './ddl';
import { createDDL } from './ddl';

export const toJsonSnapshot = (ddl: CockroachDDL, prevIds: string[], renames: string[]): CockroachSnapshot => {
	return { dialect: 'cockroach', id: randomUUID(), prevIds, version: '1', ddl: ddl.entities.list(), renames };
};

const ddl = createDDL();
export const snapshotValidator = validator({
	version: ['1'],
	dialect: ['cockroach'],
	id: 'string',
	prevIds: array<string>((_) => true),
	ddl: array((it) => {
		const res = ddl.entities.validate(it);
		if (!res) {
			console.error(JSON.stringify(it));
		}
		return res;
	}),
	renames: array<string>((_) => true),
});

export type CockroachSnapshot = typeof snapshotValidator.shape;

export const drySnapshot = snapshotValidator.strict(
	{
		version: '1',
		dialect: 'cockroach',
		id: originUUID,
		prevIds: [],
		ddl: [],
		renames: [],
	} satisfies CockroachSnapshot,
);
