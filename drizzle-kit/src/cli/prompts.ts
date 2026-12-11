import chalk from 'chalk';
import { render } from 'hanji';
import type { Resolver } from '../dialects/common';
import type { ConcurrentlyResolver } from '../dialects/postgres/diff';
import type { RenamedEntityType, RenameResolverOf } from '../migrations/convert';
import { isInteractive } from './context';
import { InvalidHintsCliError } from './errors';
import { concurrentlyVerbs, tuplesEqual } from './hints';
import type { ConcurrentlyId, Hint, HintsHandler, IdFor, RenameCreateHintKind } from './hints';
import { Select } from './selector-ui';
import type { RenamePromptItem } from './views';
import { humanizeKind, humanLog, isRenamePromptItem, ResolveSelect } from './views';

type PromptEntityBase = { name: string; schema?: string; table?: string };

const entityId = <K extends RenameCreateHintKind>(
	kind: K,
	entity: PromptEntityBase,
	defaultSchema: 'dbo' | 'public',
): IdFor<K> => {
	switch (kind) {
		case 'schema':
			return [entity.name] as unknown as IdFor<K>;
		case 'role':
			return [entity.name] as unknown as IdFor<K>;
		case 'table':
		case 'enum':
		case 'sequence':
		case 'view':
			return [entity.schema ?? defaultSchema, entity.name] as unknown as IdFor<K>;
		case 'column':
		case 'default':
		case 'policy':
		case 'check':
		case 'index':
		case 'unique':
		case 'primary_key':
		case 'foreign key': {
			if (typeof entity.table !== 'string') {
				throw new Error(`Expected ${kind} resolver entity to include a table name`);
			}
			return [entity.schema ?? defaultSchema, entity.table, entity.name] as unknown as IdFor<K>;
		}
	}
};

export const resolver = <T extends PromptEntityBase>(
	entity: RenameCreateHintKind,
	hints?: HintsHandler,
	defaultSchema: 'public' | 'dbo' = 'public',
): Resolver<T> => {
	/**
	 * Resolves rename-or-create ambiguity for one entity kind by comparing the
	 * created and deleted sides of a diff.
	 *
	 * Hint-driven mode and TTY mode follow different control flows: hint-driven
	 * mode consults pre-supplied hints and records any missing hints without
	 * prompting, while TTY mode interactively asks the user to choose the
	 * resolution.
	 */
	return async (it: { created: T[]; deleted: T[] }) => {
		const { created, deleted } = it;

		if (created.length === 0 || deleted.length === 0) {
			return { created, deleted, renamedOrMoved: [] };
		}

		const createResult = () => ({
			created: [] as T[],
			deleted: [] as T[],
			renamedOrMoved: [] as { from: T; to: T }[],
		});

		const resolveFromHints = async () => {
			const kind = entity;

			if (!hints) {
				throw new Error(`Internal error: resolver(${entity}) was called without a HintsHandler`);
			}

			const result = createResult();
			let index = 0;
			let leftMissing = [...deleted];

			do {
				const newItem = created[index]!;
				const newItemId = entityId(kind, newItem, defaultSchema);
				const renameHint = hints.matchRename(kind, newItemId);
				const createHint = hints.matchCreate(kind, newItemId);
				const renameSource = renameHint
					? leftMissing.find((item) => tuplesEqual(entityId(kind, item, defaultSchema), renameHint.from))
					: undefined;

				if (renameSource) {
					hints.pushResolvedHint(renameHint!);
					applySelection({ from: renameSource, to: newItem }, newItem, leftMissing, result, entity, defaultSchema);
					leftMissing = leftMissing.filter(Boolean);
					index += 1;
					continue;
				}

				if (renameHint) {
					throw new InvalidHintsCliError(
						`rename hint's \`from\` ${JSON.stringify(renameHint.from)} doesn't match any deleted ${kind}`,
						{ kind, from: [...renameHint.from] },
					);
				}

				if (createHint) {
					hints.pushResolvedHint(createHint);
				} else if (leftMissing.length > 0) {
					hints.pushMissingHint(kind, newItemId);
				}

				applySelection(newItem, newItem, leftMissing, result, entity, defaultSchema);
				index += 1;
			} while (index < created.length);

			// Any deleted entities left over were not matched during this resolution pass.
			humanLog(chalk.gray(`--- all ${humanizeKind(entity)} conflicts resolved ---\n`));
			result.deleted.push(...leftMissing);

			return result;
		};

		const resolveTtyMode = async () => {
			const kind = entity;
			const result = createResult();
			let index = 0;
			let leftMissing = [...deleted];

			do {
				const newItem = created[index]!;

				if (hints) {
					const newItemId = entityId(kind, newItem, defaultSchema);
					const renameHint = hints.matchRename(kind, newItemId);
					const createHint = hints.matchCreate(kind, newItemId);
					const renameSource = renameHint
						? leftMissing.find((item) => tuplesEqual(entityId(kind, item, defaultSchema), renameHint.from))
						: undefined;

					if (renameSource) {
						hints.pushResolvedHint(renameHint!);
						applySelection({ from: renameSource, to: newItem }, newItem, leftMissing, result, entity, defaultSchema);
						leftMissing = leftMissing.filter(Boolean);
						index += 1;
						continue;
					}

					if (renameHint) {
						throw new InvalidHintsCliError(
							`rename hint's \`from\` ${JSON.stringify(renameHint.from)} doesn't match any deleted ${kind}`,
							{ kind, from: [...renameHint.from] },
						);
					}

					if (createHint) {
						hints.pushResolvedHint(createHint);
						applySelection(newItem, newItem, leftMissing, result, entity, defaultSchema);
						leftMissing = leftMissing.filter(Boolean);
						index += 1;
						continue;
					}
				}

				// Present the new entity plus every possible rename candidate to the user.
				const renames: RenamePromptItem<T>[] = leftMissing.map((item) => ({ from: item, to: newItem }));
				const promptData: (RenamePromptItem<T> | T)[] = [newItem, ...renames];
				const { status, data } = await render(new ResolveSelect(newItem, promptData, entity, defaultSchema));

				// Preserve the existing abort behavior for interactive runs.
				if (status === 'aborted') {
					console.error('ERROR');
					process.exit(1);
				}

				// Apply the selected rename or keep the entity as a create.
				const newItemId = entityId(kind, newItem, defaultSchema);
				hints?.pushResolvedHint(
					isRenamePromptItem(data)
						? { type: 'rename', kind, from: entityId(kind, data.from, defaultSchema), to: newItemId } as Hint
						: { type: 'create', kind, entity: newItemId } as Hint,
				);
				applySelection(data, newItem, leftMissing, result, entity, defaultSchema);
				leftMissing = leftMissing.filter(Boolean);
				index += 1;
			} while (index < created.length);

			// Any deleted entities still present were not chosen during prompting.
			humanLog(chalk.gray(`--- all ${humanizeKind(entity)} conflicts resolved ---\n`));
			result.deleted.push(...leftMissing);

			return result;
		};

		return isInteractive() ? resolveTtyMode() : resolveFromHints();
	};
};

export const concurrentlyResolver = (hints: HintsHandler): ConcurrentlyResolver => async ({ kind, index }) => {
	const entity: ConcurrentlyId = [index.schema, index.table, index.name];
	const hint = hints.matchConcurrently(kind, entity);
	if (hint) return hint.value;

	if (!isInteractive()) {
		hints.pushMissingHint({ type: 'concurrently', kind, entity });
		return false;
	}

	const [Verb, verb] = concurrentlyVerbs[kind];
	humanLog(
		`\n${Verb} index ${chalk.bold(index.name)} on ${chalk.bold(`${index.schema}.${index.table}`)} concurrently?`,
	);
	const { status, data } = await render(
		new Select([`Yes, ${chalk.bold(verb)} concurrently`, `No, ${chalk.bold(verb)} as usual`]),
	);

	// Preserve the existing abort behavior for interactive runs.
	if (status === 'aborted') {
		console.error('ERROR');
		process.exit(1);
	}

	return data?.index === 0;
};

const hintKinds = {
	schemas: 'schema',
	enums: 'enum',
	sequences: 'sequence',
	policies: 'policy',
	roles: 'role',
	tables: 'table',
	columns: 'column',
	views: 'view',
	uniques: 'unique',
	indexes: 'index',
	checks: 'check',
	pks: 'primary_key',
	fks: 'foreign key',
} satisfies Record<RenamedEntityType, RenameCreateHintKind>;

export const resolverOf =
	(hints?: HintsHandler, defaultSchema: 'public' | 'dbo' = 'public'): RenameResolverOf => (entityType) =>
		resolver(hintKinds[entityType], hints, defaultSchema);

const applySelection = <T extends PromptEntityBase>(
	selection: RenamePromptItem<T> | T,
	newItem: T,
	leftMissing: T[],
	result: {
		created: T[];
		deleted: T[];
		renamedOrMoved: { from: T; to: T }[];
	},
	entity: RenameCreateHintKind,
	defaultSchema: 'dbo' | 'public',
): void => {
	if (isRenamePromptItem(selection)) {
		const to = selection.to;

		const schemaFromPrefix = newItem.schema ? newItem.schema !== defaultSchema ? `${newItem.schema}.` : '' : '';
		const tableFromPrefix = newItem.table ? `${newItem.table}.` : '';
		const fromEntity = `${schemaFromPrefix}${tableFromPrefix}${selection.from.name}`;

		const schemaToPrefix = to.schema ? to.schema !== defaultSchema ? `${to.schema}.` : '' : '';
		const tableToPrefix = to.table ? `${to.table}.` : '';
		const toEntity = `${schemaToPrefix}${tableToPrefix}${to.name}`;

		humanLog(
			`${chalk.yellow('~')} ${fromEntity} › ${toEntity} ${chalk.gray(`${humanizeKind(entity)} will be renamed/moved`)}`,
		);

		result.renamedOrMoved.push(selection);
		const idx = leftMissing.indexOf(selection.from);
		if (idx === -1) {
			throw new Error(
				`applySelection: rename source not present in leftMissing for ${entity} ${selection.from.name}`,
			);
		}
		delete leftMissing[idx];
		return;
	}

	humanLog(`${chalk.green('+')} ${newItem.name} ${chalk.gray(`${humanizeKind(entity)} will be created`)}`);
	result.created.push(newItem);
};
