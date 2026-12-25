// The common suites' harness: the shared tests run under bun:test, vitest inside workerd (test/cf) and Deno (test/deno),
// so they take the runner's functions from the file that runs them instead of importing a runner. This module, and
// every suite module, must stay free of runner and Node-only imports for the same reason.
//
// A driver's file calls a suite's `run…Tests({ runner, driver, skipTests, addTests })`. `skipTests` names the shared
// tests that don't apply to that driver: an entry is a test's or a describe's name, or its full path joined with
// ' > ' when the name alone is ambiguous. Every entry must match exactly one test or describe, so a renamed or
// removed test can't leave a skip behind that silently matches nothing. `addTests` defines the driver's own tests,
// which are never skipped: a shared test redefined for one driver keeps its name in `skipTests` and needs a name of
// its own in `addTests` only for readability.

/** A test body. `timeout` is in milliseconds. */
export type TestFn = () => unknown;

/** What a suite needs from the test runner */
export interface Runner {
	describe(name: string, fn: () => void): void;
	test(name: string, fn: TestFn, timeout?: number): void;
	skip(name: string, fn: TestFn): void;
	todo(name: string): void;
	// deno-lint-ignore no-explicit-any
	expect: any;
	beforeAll(fn: TestFn, timeout?: number): void;
	afterAll(fn: TestFn, timeout?: number): void;
	beforeEach(fn: TestFn, timeout?: number): void;
	afterEach(fn: TestFn, timeout?: number): void;
}

/** A test with fixtures: the names its callback's first parameter destructures are opened for it, and closed when it
 *  ends, pass or fail */
export type FixtureTest<Ctx> = ((name: string, fn: (context: Ctx) => unknown, timeout?: number) => void) & {
	skipIf(condition: unknown): (name: string, fn: (context: Ctx) => unknown, timeout?: number) => void;
	todo(name: string, fn?: (context: Ctx) => unknown): void;
	/** A test per row: `%s`, `%d`, `%i`, `%f`, `%j`, `%o`, `%p` in the name take the row's values in order */
	each<const Row>(
		rows: readonly Row[],
	): (name: string, fn: (...args: Row extends readonly unknown[] ? Row : [Row]) => unknown, timeout?: number) => void;
};

/** `name` with its printf placeholders filled from `args`, as bun:test and vitest name `each` tests */
const format = (name: string, args: readonly unknown[]): string => {
	let i = 0;
	return name.replace(/%[sdifjop%]/g, (p) => {
		if (p === '%%') return '%';
		const v = args[i++];
		if (p === '%s') return typeof v === 'string' ? v : stringify(v);
		if (p === '%d' || p === '%i' || p === '%f') return String(p === '%i' ? Math.trunc(Number(v)) : Number(v));
		return stringify(v);
	});
};
const stringify = (v: unknown): string => {
	if (typeof v === 'string') return JSON.stringify(v);
	if (typeof v === 'bigint') return `${v}n`;
	if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return String(v);
	try {
		return JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `${x}n` : x)) ?? String(v);
	} catch {
		return String(v);
	}
};

export type Describe = ((name: string, fn: () => void) => void) & {
	skipIf(condition: unknown): (name: string, fn: () => void) => void;
};

export interface Hooks {
	beforeAll(fn: TestFn, timeout?: number): void;
	afterAll(fn: TestFn, timeout?: number): void;
	beforeEach(fn: TestFn, timeout?: number): void;
	afterEach(fn: TestFn, timeout?: number): void;
}

/** A fixture: opens a value for a test and closes it after */
export interface Fixture<T> {
	open(): Promise<T> | T;
	close(value: T): Promise<void> | void;
}

// The names in a callback's first parameter when it is a destructuring pattern: `async ({ c, pool }) => …`
const usedNames = (fn: (context: never) => unknown): string[] => {
	const pattern = /^[^(]*\(\s*\{([^}]*)\}/.exec(fn.toString())?.[1];
	return pattern === undefined ? [] : pattern.split(',').map((part) => part.split(':')[0]!.trim()).filter(Boolean);
};

export interface Registrar<Ctx> extends Hooks {
	describe: Describe;
	test: FixtureTest<Ctx>;
	// deno-lint-ignore no-explicit-any
	expect: any;
}

/**
 * Wraps a runner's functions so tests in `skipTests` register as skipped, hooks of a skipped describe don't run, and
 * the fixtures a test names are opened for it. `checkSkips()` adds a test that fails unless every skip entry matched
 * exactly one test or describe.
 */
export function registrar<Ctx extends Record<string, unknown>>(
	runner: Runner,
	fixtures: { [K in keyof Ctx]: Fixture<Ctx[K]> },
	skipTests: readonly string[] = [],
	/** The timeout of a test that names none: the driver's budget, larger against a remote service */
	defaultTimeout?: number,
): Registrar<Ctx> & { checkSkips(): void } {
	const matches = new Map<string, string[]>(skipTests.map((name) => [name, []]));
	const path: string[] = [];
	const skipped: boolean[] = [];

	/** Whether the test or describe `name` under the current path is in the skip list, counting the match */
	const listed = (name: string): boolean => {
		const full = [...path, name].join(' > ');
		let hit = false;
		for (const key of [name, full]) {
			const found = matches.get(key);
			if (found && !found.includes(full)) {
				found.push(full);
				hit = true;
			}
		}
		return hit;
	};
	const inSkipped = () => skipped.length > 0 && skipped[skipped.length - 1]!;

	const withFixtures = (fn: (context: Ctx) => unknown): TestFn => {
		const names = usedNames(fn).filter((n) => n in fixtures) as (keyof Ctx)[];
		return async () => {
			const context: Partial<Ctx> = {};
			try {
				for (const name of names) context[name] = await fixtures[name].open();
				await fn(context as Ctx);
			} finally {
				for (const name of names.toReversed()) {
					if (context[name] !== undefined) await Promise.resolve(fixtures[name].close(context[name]!)).catch(() => {});
				}
			}
		};
	};

	const register = (name: string, fn: (context: Ctx) => unknown, timeout: number | undefined, skip: boolean) => {
		if (listed(name) || inSkipped() || skip) runner.skip(name, withFixtures(fn));
		else runner.test(name, withFixtures(fn), timeout ?? defaultTimeout);
	};
	const test = Object.assign(
		(name: string, fn: (context: Ctx) => unknown, timeout?: number) => register(name, fn, timeout, false),
		{
			skipIf: (condition: unknown) => (name: string, fn: (context: Ctx) => unknown, timeout?: number) =>
				register(name, fn, timeout, !!condition),
			todo: (name: string) => {
				listed(name);
				runner.todo(name);
			},
			each: (rows: readonly unknown[]) => (name: string, fn: (...args: unknown[]) => unknown, timeout?: number) => {
				for (const row of rows) {
					const args = Array.isArray(row) ? row : [row];
					register(format(name, args), () => fn(...args), timeout, false);
				}
			},
		},
	) as FixtureTest<Ctx>;

	// A runner may call a nested describe's callback after its parent's has returned (bun does), so each describe
	// takes its path when declared and puts it back while its callback runs.
	const group = (name: string, fn: () => void, skip: boolean) => {
		const isSkipped = listed(name) || inSkipped() || skip;
		const own = [...path, name];
		runner.describe(name, () => {
			const outer = { path: path.splice(0), skipped: skipped.splice(0) };
			path.push(...own);
			skipped.push(isSkipped);
			try {
				fn();
			} finally {
				path.splice(0, path.length, ...outer.path);
				skipped.splice(0, skipped.length, ...outer.skipped);
			}
		});
	};
	const describe = Object.assign((name: string, fn: () => void) => group(name, fn, false), {
		skipIf: (condition: unknown) => (name: string, fn: () => void) => group(name, fn, !!condition),
	}) as Describe;

	const hook = (register: (fn: TestFn, timeout?: number) => void) => (fn: TestFn, timeout?: number) => {
		if (!inSkipped()) register(fn, timeout);
	};

	return {
		describe,
		test,
		expect: runner.expect,
		beforeAll: hook(runner.beforeAll),
		afterAll: hook(runner.afterAll),
		beforeEach: hook(runner.beforeEach),
		afterEach: hook(runner.afterEach),
		// A test, not a direct call: some runners collect nested describes only after the file has loaded.
		checkSkips() {
			runner.test('every skipTests entry matches one shared test or describe', () => {
				const problems: string[] = [];
				for (const [name, found] of matches) {
					if (found.length === 0) problems.push(`"${name}" matches no test or describe`);
					else if (found.length > 1) {
						problems.push(`"${name}" is ambiguous, use the full path: ${found.map((f) => `"${f}"`).join(', ')}`);
					}
				}
				if (problems.length > 0) throw new Error(`skipTests:\n  ${problems.join('\n  ')}`);
			});
		},
	};
}
