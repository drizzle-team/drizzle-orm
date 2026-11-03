import { type Footprint, FootprintCommutativity, type ParsedSnapshotInput } from '../../commutativity/engine';
import {
	describeFootprint,
	type FamilyProfile,
	type FamilyStatement,
	footprintOf,
} from '../postgres-family/commutativity-rules';
import { builtinPolicyRoles, isSerialType } from './grammar';

// The commutativity rules of a postgres-family dialect. `buildFootprint` decides which statements conflict.
export class PostgresCommutativity
	extends FootprintCommutativity<{ id: string; prevIds: string[]; footprints: Footprint[] }>
{
	constructor(private readonly profile: FamilyProfile) {
		super();
	}

	// The description feeds only the report of `check`.
	protected override describe(footprint: Footprint) {
		return describeFootprint(footprint);
	}

	public buildFootprint(statement: FamilyStatement, sql: string[]): Footprint {
		return footprintOf(statement, sql, this.profile);
	}

	// Builds the footprints that a snapshot stores, from each statement of a diff and its SQL.
	public footprintsOf = (grouped: { jsonStatement: FamilyStatement; sqlStatements: string[] }[]) =>
		grouped.map((it) => this.buildFootprint(it.jsonStatement, it.sqlStatements));

	public override async detectNonCommutative(snapshots: string[] | ParsedSnapshotInput[]) {
		const nodes = this.buildSnapshotGraph(snapshots);
		return this.detectBranchConflicts(nodes, (id) => nodes[id].raw.footprints);
	}
}

export const postgresCommutativity = new PostgresCommutativity({
	indexScope: 'schema',
	builtinPolicyRoles,
	serial: { isSerialType },
});

export const footprintsOf = postgresCommutativity.footprintsOf;
