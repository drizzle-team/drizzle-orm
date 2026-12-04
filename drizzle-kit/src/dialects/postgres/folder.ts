import * as history from '../../folder/history';
import { fromEntities } from './ddl';
import { type PostgresSnapshot, validateSnapshot } from './snapshot';
import { latestVersion } from './versions';

export const postgresFolder = {
	dialect: 'postgresql',
	snapshotDialect: 'postgres',
	version: latestVersion,
	validate: validateSnapshot,
	fromEntities,
} as const satisfies history.FolderDialect<ReturnType<typeof fromEntities>>;

export type MigrationsFolder = history.MigrationsFolder<PostgresSnapshot>;

export const assertHistory = (entries: history.FolderEntry[]) => history.assertHistory(entries, postgresFolder);
export const validFiles = (entries: history.FolderEntry[]) =>
	history.validFiles<PostgresSnapshot>(entries, postgresFolder);
export const readFolder = (out: string) => history.readFolder<PostgresSnapshot>(out, postgresFolder);
export const stateOf = (migrations: MigrationsFolder, id: string) => history.stateOf(migrations, id, postgresFolder);
export const combinedState = (migrations: MigrationsFolder) => history.combinedState(migrations, postgresFolder);
