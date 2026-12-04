import { reconstruct as reconstructState, startingState as startingStateOf } from '../../folder/reconstruct';
import { fromEntities } from './ddl';
import type { AnyDeltaPostgresSnapshot } from './snapshot';

// The snapshots can be of any format from 9 on: `upToV9` reconstructs the parents of format 8 snapshots of a
// merged folder, and the current DDL ignores the fields that a newer format dropped.
type Snapshots = ReadonlyMap<string, AnyDeltaPostgresSnapshot>;

export const reconstruct = (snapshots: Snapshots, id: string) => reconstructState(snapshots, id, fromEntities);

export const startingState = (snapshots: Snapshots, prevIds: string[]) =>
	startingStateOf(snapshots, prevIds, fromEntities);
