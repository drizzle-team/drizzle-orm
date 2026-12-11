import chalk from 'chalk';
import { readFileSync } from 'fs';
import { detectBranchConflicts } from '../../commutativity/engine';
import type { MigrationNode, NonCommutativityReport, UnifiedBranchConflict } from '../../commutativity/types';
import type { DeltaFormat } from '../../migrations/delta-format';
import { readMigrations } from '../../migrations/history';
import type { MigrationSnapshot } from '../../migrations/reconstruct';
import { usesDeltaFormat } from '../../migrations/registry';
import type { Dialect } from '../../utils/schemaValidator';
import {
	assertSnapshotStatus,
	type FullStateDialect,
	prepareOutFolder,
	validatorForDialect,
} from '../../utils/utils-node';
import { CheckCliError, UnsupportedCommandCliError } from '../errors';
import { type ConflictFix, describeConflictFix, type FixableSnapshot, planConflictFix } from './fix-conflicts';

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
			`--fix-conflicts is not supported for ${dialect}, because drizzle-kit does not check ${dialect} migrations for `
				+ 'conflicts. Run generate without --fix-conflicts.',
			{ dialect, option: 'fix-conflicts' },
		);
	}
};

// Checks the snapshots of a dialect that stores the full state in every snapshot. Such a dialect has no
// conflict check, so the handler only validates the files.
export const checkHandler = async (out: string, dialect: FullStateDialect) => {
	const { snapshots } = prepareOutFolder(out);
	const validator = validatorForDialect(dialect);
	for (const path of snapshots) {
		let raw: unknown = null;
		try {
			raw = JSON.parse(readFileSync(path).toString());
		} catch {}
		assertSnapshotStatus(path, typeof raw === 'object' && raw !== null ? validator(raw).status : 'malformed');
	}
};

// Reads a delta-format folder and checks its branches. It throws on a conflict, unless `canFixConflicts` is set.
// Then `fix` lists the migrations that the fix deletes.
export const checkDeltaMigrations = (out: string, format: DeltaFormat, canFixConflicts?: boolean) => {
	const stored = readMigrations<MigrationSnapshot & FixableSnapshot>(out, format);
	const report = detectBranchConflicts(stored.files);
	const fix = report.conflicts.length > 0 ? planConflictFix(stored.files, report) : undefined;
	if (fix && !canFixConflicts) throw conflictError(report, fix);
	return { stored, report, fix };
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
