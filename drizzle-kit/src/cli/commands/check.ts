import chalk from 'chalk';
import { readFileSync } from 'fs';
import { getCommutativityDialect } from '../../commutativity';
import { detectBranchConflicts, type ParsedSnapshotInput, type SnapshotHeader } from '../../commutativity/engine';
import type { MigrationNode, NonCommutativityReport, UnifiedBranchConflict } from '../../commutativity/types';
import { readMigrations } from '../../migrations/history';
import { deltaFormats, usesDeltaFormat } from '../../migrations/registry';
import type { Dialect } from '../../utils/schemaValidator';
import { assertSnapshotStatus, prepareOutFolder, validatorForDialect } from '../../utils/utils-node';
import { CheckCliError, UnsupportedCommandCliError } from '../errors';
import { humanLog } from '../views';
import { type ConflictFix, describeConflictFix, type FixableSnapshot, planConflictFix } from './fix-conflicts';

export type CheckHandlerResult = {
	statements: unknown[];
	parentSnapshot: unknown | null;
	parentId?: string;
	leafIds?: string[];
	nonCommutativityMessage?: string;
};

const emptyResult = (nonCommutativityMessage?: string): CheckHandlerResult => ({
	statements: [],
	parentSnapshot: null,
	nonCommutativityMessage,
});

const selectOpenCommutativeBranch = (report: NonCommutativityReport) => {
	const branches = report.commutativeBranches ?? [];
	if (branches.length === 0) return null;

	const leafSet = new Set(report.leafNodes);
	return (
		branches.find(
			(branch) =>
				branch.leafs.length > 1
				&& branch.leafs.length === leafSet.size
				&& branch.leafs.every((leaf) => leafSet.has(leaf.id)),
		) ?? null
	);
};

const countLeafs = (conflicts: UnifiedBranchConflict[]): number => {
	const ids = new Set<string>();
	for (const c of conflicts) {
		const lastA = c.branchA.chain[c.branchA.chain.length - 1];
		const lastB = c.branchB.chain[c.branchB.chain.length - 1];
		if (lastA) ids.add(lastA.id);
		if (lastB) ids.add(lastB.id);
	}
	return ids.size;
};

const headerBadge = (conflicts: UnifiedBranchConflict[]): string => {
	const leafCount = countLeafs(conflicts);
	return (
		`${chalk.white.bgRed(' Conflicting migrations detected ')} `
		+ `Found ${chalk.bold(String(conflicts.length))} conflict${conflicts.length === 1 ? '' : 's'} `
		+ `across ${chalk.bold(String(leafCount))} migration${leafCount === 1 ? '' : 's'}`
	);
};

export const generateReportDirectory = (
	report: NonCommutativityReport,
): string => {
	const { conflicts } = report;
	const lines: string[] = ['', headerBadge(conflicts), ''];

	// Group conflicts by parentId
	const byParent: Record<string, UnifiedBranchConflict[]> = {};
	for (const c of conflicts) {
		(byParent[c.parentId] ??= []).push(c);
	}

	const parentEntries = Object.entries(byParent);

	for (let p = 0; p < parentEntries.length; p++) {
		const [parentId, parentConflicts] = parentEntries[p];
		const parentLabel = parentConflicts[0].parentPath ?? parentId;

		// Collect unique branches, dedupe by leaf id
		const branches: { chain: MigrationNode[]; descriptions: string[] }[] = [];
		const seenLeafs: Record<string, number> = {};

		for (const c of parentConflicts) {
			for (const branch of [c.branchA, c.branchB]) {
				const leafId = branch.chain[branch.chain.length - 1]?.id ?? '';
				if (leafId in seenLeafs) {
					const descs = branches[seenLeafs[leafId]].descriptions;
					if (!descs.includes(branch.statementDescription)) {
						descs.push(branch.statementDescription);
					}
				} else {
					seenLeafs[leafId] = branches.length;
					branches.push({
						chain: branch.chain,
						descriptions: [branch.statementDescription],
					});
				}
			}
		}

		lines.push(`  ${chalk.white(parentLabel)}`);

		for (let b = 0; b < branches.length; b++) {
			const { chain, descriptions } = branches[b];
			const isLast = b === branches.length - 1;
			const prefix = isLast ? '    ' : '│   ';

			for (let m = 0; m < chain.length; m++) {
				const label = m === chain.length - 1
					? chalk.red.bold(chain[m].path)
					: chalk.green(chain[m].path);

				lines.push(
					m === 0
						? `  ${chalk.gray(isLast ? '└──' : '├──')} ${label}`
						: `  ${chalk.gray(prefix)}${label}`,
				);
			}

			for (let d = 0; d < descriptions.length; d++) {
				const connector = d === descriptions.length - 1 ? '└─' : '├─';
				lines.push(
					`  ${chalk.gray(prefix)}${chalk.gray(connector)} ${chalk.yellow('⚠')} ${chalk.yellow(descriptions[d])}`,
				);
			}
		}

		if (p < parentEntries.length - 1) lines.push('');
	}

	// Need to add a proper guide to uncomment
	// lines.push(
	// 	chalk.gray('\nPlease refer to our guide on how to resolve such conflicts:'),
	// 	chalk.bold.underline.blue('https://orm.drizzle.team/docs/migrations'),
	// );
	return lines.join('\n');
};

export const assertConflictOptions = (
	command: string,
	dialect: Dialect,
	options: { ignoreConflicts?: boolean; fixConflicts?: boolean },
) => {
	if (usesDeltaFormat(dialect) && options.ignoreConflicts) {
		throw new UnsupportedCommandCliError(
			command,
			`--ignore-conflicts is not supported for ${dialect}. `
				+ 'To delete the conflicting migrations and generate one new migration, run:\n'
				+ '  drizzle-kit generate --fix-conflicts',
			{ dialect, option: 'ignore-conflicts' },
		);
	}
	if (!usesDeltaFormat(dialect) && options.fixConflicts) {
		throw new UnsupportedCommandCliError(
			command,
			`--fix-conflicts is not supported for ${dialect}. Resolve the conflicts by hand, `
				+ 'or run generate with --ignore-conflicts to write the merge anyway.',
			{ dialect, option: 'fix-conflicts' },
		);
	}
};

const readSnapshots = (out: string, dialect: Dialect): ParsedSnapshotInput[] => {
	if (usesDeltaFormat(dialect)) return readMigrations(out, deltaFormats[dialect]).files as ParsedSnapshotInput[];

	const { snapshots } = prepareOutFolder(out);
	const validator = validatorForDialect(dialect);
	return snapshots.map((path) => {
		let raw: unknown = null;
		try {
			raw = JSON.parse(readFileSync(path).toString());
		} catch {}
		assertSnapshotStatus(path, typeof raw === 'object' && raw !== null ? validator(raw).status : 'malformed');
		return { path, snapshot: raw as SnapshotHeader };
	});
};

export const checkHandler = async (
	out: string,
	dialect: Dialect,
	ignoreConflicts?: boolean,
	shouldExitOnConflict = true,
): Promise<CheckHandlerResult> => {
	const { report, fix } = await checkSnapshots(readSnapshots(out, dialect), dialect);
	if (report.conflicts.length > 0 && !ignoreConflicts) {
		if (shouldExitOnConflict) throw conflictError(report, fix);
		const nonCommutativityMessage = generateReportDirectory(report);
		humanLog(nonCommutativityMessage);
		return emptyResult(nonCommutativityMessage);
	}

	const selectedBranch = selectOpenCommutativeBranch(report);
	if (selectedBranch) {
		return {
			statements: selectedBranch.statements,
			parentSnapshot: selectedBranch.parentSnapshot,
			parentId: selectedBranch.parentId,
			leafIds: selectedBranch.leafs.map((leaf) => leaf.id),
		};
	}

	if (ignoreConflicts && report.leafNodes.length > 1) {
		return {
			statements: [],
			parentSnapshot: null,
			leafIds: [...report.leafNodes].sort((left, right) => left.localeCompare(right)),
		};
	}

	return emptyResult();
};

// The result of `checkSnapshots`. `fix` is set only for a dialect with the delta format, and only when
// `report` has conflicts.
export type SnapshotCheck = { report: NonCommutativityReport; fix?: ConflictFix };

// Checks the branches of a migrations folder for conflicts, and plans a fix for a dialect with the delta format.
// `inputs` are the valid snapshots of the folder, in folder-name order.
export const checkSnapshots = async (inputs: ParsedSnapshotInput[], dialect: Dialect): Promise<SnapshotCheck> => {
	if (usesDeltaFormat(dialect)) {
		// The cast of `inputs` is safe, because the folder loader accepted each input.
		const snapshots = inputs as ParsedSnapshotInput<FixableSnapshot>[];
		const report = detectBranchConflicts(snapshots);
		return report.conflicts.length === 0 ? { report } : { report, fix: planConflictFix(snapshots, report) };
	}
	const commutativity = getCommutativityDialect(dialect);
	if (!commutativity) return { report: { conflicts: [], leafNodes: [] } };
	return { report: await commutativity.detectNonCommutative(inputs) };
};

export const conflictError = (report: NonCommutativityReport, fix?: ConflictFix) => {
	const leafOf = (chain: MigrationNode[]) => chain[chain.length - 1];
	const details = report.conflicts.map((conflict) => ({
		parentId: conflict.parentId,
		...(conflict.parentPath !== undefined && { parentPath: conflict.parentPath }),
		branches: [conflict.branchA, conflict.branchB].map((branch) => ({
			leafId: leafOf(branch.chain)?.id ?? null,
			leafPath: leafOf(branch.chain)?.path ?? null,
			statementDescription: branch.statementDescription,
			target: branch.target,
			action: branch.action,
		})),
	}));
	const message = generateReportDirectory(report) + (fix ? `\n${describeConflictFix(fix)}` : '');
	return new CheckCliError('conflicts', message, {
		conflicts: report.conflicts.length,
		details,
		...(fix && { fix }),
	});
};
