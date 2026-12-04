import { type CockroachDDL, type CockroachEntity, fromEntities } from '../../dialects/cockroach/ddl';
import {
	type CockroachSnapshot,
	type CockroachSnapshotV1,
	snapshotValidator,
	snapshotValidatorV1,
} from '../../dialects/cockroach/snapshot';
import { upToDeltaFormat } from './up-postgres';

export const upCockroachHandler = (out: string): Promise<string[]> =>
	upToDeltaFormat<CockroachEntity, CockroachDDL, CockroachSnapshot, CockroachSnapshotV1>(out, {
		dialect: 'cockroach',
		version: '2',
		oldVersion: '1',
		readSnapshot: (raw) => {
			if (raw.version !== '1') return raw as CockroachSnapshot;
			return snapshotValidatorV1.parse(raw).data ?? undefined;
		},
		convert: async (files) => (await import('../../dialects/cockroach/versions')).upToV2(files),
		snapshotValidator,
		fromEntities,
	});
