import * as history from '../../migrations/history';
import { fromEntities } from './ddl';
import type { PostgresSnapshot } from './snapshot';

export const postgresMigrationDialect = {
	dialect: 'postgresql',
	snapshotDialect: 'postgres',
	fromEntities,
} as const satisfies history.MigrationDialect<ReturnType<typeof fromEntities>>;

export type MigrationHistory = history.MigrationHistory<PostgresSnapshot>;

export const assertHistory = (entries: history.MigrationEntry[]) =>
	history.assertHistory(entries, postgresMigrationDialect);
export const validFiles = (entries: history.MigrationEntry[]) =>
	history.validFiles<PostgresSnapshot>(entries, postgresMigrationDialect);
export const readMigrations = (out: string) => history.readMigrations<PostgresSnapshot>(out, postgresMigrationDialect);
export const stateOf = (migrations: MigrationHistory, id: string) =>
	history.stateOf(migrations, id, postgresMigrationDialect);
export const combinedState = (migrations: MigrationHistory) =>
	history.combinedState(migrations, postgresMigrationDialect);
