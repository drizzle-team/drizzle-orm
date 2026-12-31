import { readFile } from 'fs/promises';
import { z, type ZodIssue } from 'zod';
import { runWithCliContext } from './context';
import { InvalidHintsCliError, type JsonValue, MissingHintsError } from './errors';

const singleTupleSchema = z.tuple([z.string()]);
const pairTupleSchema = z.tuple([z.string(), z.string()]);
const tripleTupleSchema = z.tuple([z.string(), z.string(), z.string()]);

const renameCreateEntitySchemas = [
	{ kind: 'table', schema: pairTupleSchema },
	{ kind: 'column', schema: tripleTupleSchema },
	{ kind: 'default', schema: tripleTupleSchema },
	{ kind: 'schema', schema: singleTupleSchema },
	{ kind: 'enum', schema: pairTupleSchema },
	{ kind: 'sequence', schema: pairTupleSchema },
	{ kind: 'view', schema: pairTupleSchema },
	{ kind: 'policy', schema: tripleTupleSchema },
	{ kind: 'role', schema: singleTupleSchema },
	{ kind: 'check', schema: tripleTupleSchema },
	{ kind: 'index', schema: tripleTupleSchema },
	{ kind: 'unique', schema: tripleTupleSchema },
	{ kind: 'primary_key', schema: tripleTupleSchema },
	{ kind: 'foreign key', schema: tripleTupleSchema },
] as const satisfies readonly { readonly kind: string; readonly schema: z.ZodTypeAny }[];

export type RenameCreateHintKind = typeof renameCreateEntitySchemas[number]['kind'];

const confirmEntitySchemas = [
	{ kind: 'table', schema: pairTupleSchema },
	{ kind: 'column', schema: tripleTupleSchema },
	{ kind: 'schema', schema: singleTupleSchema },
	{ kind: 'view', schema: pairTupleSchema },
	{ kind: 'primary_key', schema: tripleTupleSchema },
	{ kind: 'add_not_null', schema: tripleTupleSchema },
	{ kind: 'add_unique', schema: tripleTupleSchema },
] as const satisfies readonly { readonly kind: string; readonly schema: z.ZodTypeAny }[];

export type ConfirmEntityKind = typeof confirmEntitySchemas[number]['kind'];

// Postgres index statements that `generate` can run CONCURRENTLY. CONCURRENTLY can't run inside a transaction
// block, so a migration with such a statement starts with `-- drizzle:no-transaction` and runs without one.
const concurrentlyKinds = ['create_index', 'drop_index', 'recreate_index'] as const;

export type ConcurrentlyKind = typeof concurrentlyKinds[number];

/** The verb of each index statement, capitalized and not, as the question about it and the hints report word it */
export const concurrentlyVerbs = {
	create_index: ['Create', 'create'],
	drop_index: ['Drop', 'drop'],
	recreate_index: ['Recreate', 'recreate'],
} as const satisfies Record<ConcurrentlyKind, readonly [string, string]>;

/** `[schema, table, index]` */
export type ConcurrentlyId = Readonly<z.infer<typeof tripleTupleSchema>>;

type RenameCreateSchemaFor<K extends RenameCreateHintKind> = Extract<
	typeof renameCreateEntitySchemas[number],
	{ kind: K }
>['schema'];

type ConfirmSchemaFor<K extends ConfirmEntityKind> = Extract<
	typeof confirmEntitySchemas[number],
	{ kind: K }
>['schema'];

export type IdFor<K extends RenameCreateHintKind> = Readonly<z.infer<RenameCreateSchemaFor<K>>>;

export type ConfirmIdFor<K extends ConfirmEntityKind> = Readonly<z.infer<ConfirmSchemaFor<K>>>;

export type RenameHint = {
	[K in RenameCreateHintKind]: { type: 'rename'; kind: K; from: IdFor<K>; to: IdFor<K> };
}[RenameCreateHintKind];

export type CreateHint = {
	[K in RenameCreateHintKind]: { type: 'create'; kind: K; entity: IdFor<K> };
}[RenameCreateHintKind];

export type ConfirmDataLossHint = {
	[K in ConfirmEntityKind]: { type: 'confirm_data_loss'; kind: K; entity: ConfirmIdFor<K> };
}[ConfirmEntityKind];

/** `value: true` runs the index statement CONCURRENTLY, `false` runs it as usual. */
export type ConcurrentlyHint = { type: 'concurrently'; kind: ConcurrentlyKind; entity: ConcurrentlyId; value: boolean };

export type Hint = RenameHint | CreateHint | ConfirmDataLossHint | ConcurrentlyHint;

type RenameCreateMissingHint<K extends RenameCreateHintKind> = {
	type: 'rename_or_create';
	kind: K;
	entity: IdFor<K>;
};

type ConfirmDataLossReasonDetails =
	| { reason: 'non_empty' }
	| { reason: 'table_recreate' }
	| { reason: 'type_change'; reason_details: { from: string; to: string } };

type ConfirmDataLossMissingHint<K extends ConfirmEntityKind> = {
	type: 'confirm_data_loss';
	kind: K;
	entity: ConfirmIdFor<K>;
} & ConfirmDataLossReasonDetails;

type ConcurrentlyMissingHint = {
	type: 'concurrently';
	kind: ConcurrentlyKind;
	entity: ConcurrentlyId;
};

export type MissingHint =
	| {
		[K in RenameCreateHintKind]: RenameCreateMissingHint<K>;
	}[RenameCreateHintKind]
	| {
		[K in ConfirmEntityKind]: ConfirmDataLossMissingHint<K>;
	}[ConfirmEntityKind]
	| ConcurrentlyMissingHint;

export type MissingHintsResponse = {
	status: 'missing_hints';
	unresolved: readonly MissingHint[];
};

type Hints = {
	renames: RenameHint[];
	creates: CreateHint[];
	confirms: ConfirmDataLossHint[];
	concurrently: ConcurrentlyHint[];
};

type InvalidHintShapeCliErrorMeta = {
	issues: readonly ZodIssue[];
};

type RenameHintMember<E> = E extends { kind: infer K extends string; schema: infer S extends z.ZodTypeAny }
	? z.ZodObject<{
		type: z.ZodLiteral<'rename'>;
		kind: z.ZodLiteral<K>;
		from: S;
		to: S;
	}, z.core.$strict>
	: never;

type CreateHintMember<E> = E extends { kind: infer K extends string; schema: infer S extends z.ZodTypeAny }
	? z.ZodObject<{
		type: z.ZodLiteral<'create'>;
		kind: z.ZodLiteral<K>;
		entity: S;
	}, z.core.$strict>
	: never;

type ConfirmHintMember<E> = E extends { kind: infer K extends string; schema: infer S extends z.ZodTypeAny }
	? z.ZodObject<{
		type: z.ZodLiteral<'confirm_data_loss'>;
		kind: z.ZodLiteral<K>;
		entity: S;
	}, z.core.$strict>
	: never;

type RenameHintMembers = {
	-readonly [I in keyof typeof renameCreateEntitySchemas]: RenameHintMember<typeof renameCreateEntitySchemas[I]>;
};

type CreateHintMembers = {
	-readonly [I in keyof typeof renameCreateEntitySchemas]: CreateHintMember<typeof renameCreateEntitySchemas[I]>;
};

type ConfirmHintMembers = {
	-readonly [I in keyof typeof confirmEntitySchemas]: ConfirmHintMember<typeof confirmEntitySchemas[I]>;
};

type UnionInput<T extends readonly z.ZodTypeAny[]> = T & [T[number], T[number], ...T[number][]];

const renameHintSchema = z.union(
	renameCreateEntitySchemas.map(({ kind, schema }) =>
		z.object({
			type: z.literal('rename'),
			kind: z.literal(kind),
			from: schema,
			to: schema,
		}).strict()
	) as unknown as UnionInput<RenameHintMembers>,
);

const createHintSchema = z.union(
	renameCreateEntitySchemas.map(({ kind, schema }) =>
		z.object({
			type: z.literal('create'),
			kind: z.literal(kind),
			entity: schema,
		}).strict()
	) as unknown as UnionInput<CreateHintMembers>,
);

const confirmHintSchema = z.union(
	confirmEntitySchemas.map(({ kind, schema }) =>
		z.object({
			type: z.literal('confirm_data_loss'),
			kind: z.literal(kind),
			entity: schema,
		}).strict()
	) as unknown as UnionInput<ConfirmHintMembers>,
);

const concurrentlyHintSchema = z.object({
	type: z.literal('concurrently'),
	kind: z.enum(concurrentlyKinds),
	entity: tripleTupleSchema,
	value: z.boolean(),
}).strict();

export const hintSchema = z.array(z.union([
	renameHintSchema,
	createHintSchema,
	confirmHintSchema,
	concurrentlyHintSchema,
]));

class InvalidHintShapeCliError extends Error {
	readonly code = 'invalid_hints' as const;
	readonly meta: InvalidHintShapeCliErrorMeta;

	constructor(meta: InvalidHintShapeCliErrorMeta) {
		const [issue] = meta.issues;
		const location = formatIssuePath(issue?.path ?? []);

		super(issue ? `Invalid hint shape at ${location}: ${issue.message}` : 'Invalid hint shape');
		this.name = new.target.name;
		this.meta = meta;
	}
}

export class HintsHandler {
	private readonly userHints: Hints;
	readonly missingHints: MissingHint[] = [];
	// The hints that the run applied: the user hints that matched an entity, and the answers to the prompts.
	readonly resolvedHints: Hint[] = [];

	constructor(hints: readonly Hint[] = []) {
		this.userHints = buildHints(hints);
	}

	static async fromCli(opts: { hints?: string | Hint[]; hintsFile?: string }): Promise<HintsHandler> {
		let source: 'file' | 'inline';
		let parsedJson: unknown;

		if (Array.isArray(opts.hints)) {
			source = 'inline';
			parsedJson = opts.hints;
		} else {
			let rawText: string;
			if (opts.hintsFile) {
				source = 'file';
				try {
					rawText = await readFile(opts.hintsFile, 'utf8');
				} catch (error) {
					throw new InvalidHintsCliError(
						`Failed to read hints file '${opts.hintsFile}': ${(error as Error).message}`,
						{ source, path: opts.hintsFile },
						{ cause: error as Error },
					);
				}
			} else if (opts.hints) {
				source = 'inline';
				rawText = opts.hints;
			} else {
				return new HintsHandler();
			}

			try {
				parsedJson = JSON.parse(rawText);
			} catch (error) {
				throw new InvalidHintsCliError(
					`Failed to parse hints JSON from ${source}: ${(error as Error).message}`,
					{ source },
					{ cause: error as Error },
				);
			}
		}

		try {
			return new HintsHandler(parseHints(parsedJson));
		} catch (error) {
			if (error instanceof InvalidHintShapeCliError) {
				throw new InvalidHintsCliError(
					error.message,
					{ source, issues: error.meta.issues as unknown as JsonValue },
					{ cause: error },
				);
			}

			throw error;
		}
	}

	matchRename<K extends RenameCreateHintKind>(kind: K, toId: IdFor<K>) {
		return this.userHints.renames.find((hint): hint is Extract<RenameHint, { kind: K }> => {
			return hint.kind === kind && tuplesEqual(hint.to, toId);
		});
	}

	matchCreate<K extends RenameCreateHintKind>(kind: K, entityId: IdFor<K>) {
		return this.userHints.creates.find((hint): hint is Extract<CreateHint, { kind: K }> => {
			return hint.kind === kind && tuplesEqual(hint.entity, entityId);
		});
	}

	// A matched confirmation is a resolved hint, because the data loss check lets the statement run.
	matchConfirm<K extends ConfirmEntityKind>(kind: K, entityId: ConfirmIdFor<K>) {
		const match = this.userHints.confirms.find((hint): hint is Extract<ConfirmDataLossHint, { kind: K }> => {
			return hint.kind === kind && tuplesEqual(hint.entity, entityId);
		});
		if (match) this.pushResolvedHint(match);
		return match;
	}

	pushResolvedHint(hint: Hint): void {
		if (!this.resolvedHints.includes(hint)) this.resolvedHints.push(hint);
	}

	matchConcurrently(kind: ConcurrentlyKind, entityId: ConcurrentlyId) {
		return this.userHints.concurrently.find((hint) => hint.kind === kind && tuplesEqual(hint.entity, entityId));
	}

	pushMissingHint<K extends RenameCreateHintKind>(kind: K, entity: IdFor<K>): void;
	pushMissingHint(hint: MissingHint): void;
	pushMissingHint(
		...args: [MissingHint] | [RenameCreateHintKind, IdFor<RenameCreateHintKind>]
	): void {
		if (args.length === 1) {
			this.missingHints.push(args[0]);
			return;
		}
		const [kind, entity] = args;
		this.missingHints.push({ type: 'rename_or_create', kind, entity } as MissingHint);
	}

	hasMissingHints(): boolean {
		return this.missingHints.length > 0;
	}

	toResponse(): MissingHintsResponse {
		return {
			status: 'missing_hints',
			unresolved: this.missingHints,
		};
	}

	throwIfMissingHints(): void {
		if (this.hasMissingHints()) {
			throw new MissingHintsError(this.missingHints);
		}
	}
}

// By default the resolvers of the programmatic API do not prompt and do not print. With `interactive` and a
// terminal on stdin, they prompt and print as the CLI does. Without a terminal, `interactive` has no effect.
export const runWithApiHints = async <T>(
	raw: Hint[],
	callback: (hints: HintsHandler) => Promise<T>,
	interactive = false,
): Promise<T> => {
	const hints = await HintsHandler.fromCli({ hints: raw });
	const prompts = interactive && process.stdin.isTTY === true;
	return runWithCliContext({ output: prompts ? 'text' : 'json', interactive: prompts }, () => callback(hints));
};

function formatIssuePath(path: readonly PropertyKey[]): string {
	if (path.length === 0) {
		return '<root>';
	}

	return path.map((segment) => typeof segment === 'number' ? `[${segment}]` : `.${String(segment)}`).join('');
}

// A hint array from the SDK can hold a value that JSON cannot represent, such as a bigint or a circular object.
function toJsonSafe(value: unknown): unknown {
	if (value === undefined) return undefined;
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return String(value);
	}
}

function withJsonSafeInput(issues: readonly ZodIssue[]): ZodIssue[] {
	return issues.map((issue) => ({
		...issue,
		...('input' in issue ? { input: toJsonSafe(issue.input) } : {}),
		...(issue.code === 'invalid_union' ? { errors: issue.errors.map(withJsonSafeInput) } : {}),
	} as ZodIssue));
}

export function parseHints(raw: unknown): Hint[] {
	// Each issue carries the rejected value as `input`. Hints hold entity names only, so the value is safe to show.
	const result = hintSchema.safeParse(raw, { reportInput: true });
	if (!result.success) {
		throw new InvalidHintShapeCliError({ issues: withJsonSafeInput(result.error.issues) });
	}

	return result.data;
}

function buildHints(hints: readonly Hint[]): Hints {
	const set: Hints = {
		renames: [],
		creates: [],
		confirms: [],
		concurrently: [],
	};

	for (const hint of hints) {
		if (hint.type === 'rename') {
			set.renames.push(hint);
			continue;
		}

		if (hint.type === 'create') {
			set.creates.push(hint);
			continue;
		}

		if (hint.type === 'concurrently') {
			set.concurrently.push(hint);
			continue;
		}

		set.confirms.push(hint);
	}

	return set;
}

export function tuplesEqual(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) {
		return false;
	}

	return left.every((segment, index) => segment === right[index]);
}
