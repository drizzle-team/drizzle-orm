import * as history from '../../folder/history';
import { fromEntities } from './ddl';
import { type CockroachSnapshot, validateSnapshot } from './snapshot';

export const cockroachFolder = {
	dialect: 'cockroach',
	snapshotDialect: 'cockroach',
	version: '2',
	validate: validateSnapshot,
	fromEntities,
} as const satisfies history.FolderDialect<ReturnType<typeof fromEntities>>;

export type CockroachMigrationsFolder = history.MigrationsFolder<CockroachSnapshot>;

export const assertHistory = (entries: history.FolderEntry[]) => history.assertHistory(entries, cockroachFolder);
export const readFolder = (out: string) => history.readFolder<CockroachSnapshot>(out, cockroachFolder);
export const stateOf = (migrations: CockroachMigrationsFolder, id: string) =>
	history.stateOf(migrations, id, cockroachFolder);
export const combinedState = (migrations: CockroachMigrationsFolder) =>
	history.combinedState(migrations, cockroachFolder);
