import type { CockroachDDL, CockroachEntity } from '../../dialects/cockroach/ddl';
import { cockroachFolder } from '../../dialects/cockroach/folder';
import {
	type CockroachSnapshot,
	type CockroachSnapshotV1,
	snapshotValidatorV1,
} from '../../dialects/cockroach/snapshot';
import { upToDeltaFormat } from './up-postgres';

export const upCockroachHandler = (out: string): Promise<string[]> =>
	upToDeltaFormat<CockroachEntity, CockroachDDL, CockroachSnapshot, CockroachSnapshotV1>(out, {
		...cockroachFolder,
		oldVersion: '1',
		readSnapshot: (raw) => {
			if (raw.version !== '1') return raw as CockroachSnapshot;
			return snapshotValidatorV1.parse(raw).data ?? undefined;
		},
		convert: async (files) => (await import('../../dialects/cockroach/versions')).upToV2(files),
	});
