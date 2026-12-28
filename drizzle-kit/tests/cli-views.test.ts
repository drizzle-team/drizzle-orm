import { TaskTerminal } from 'hanji';
import type { WriteStream } from 'node:tty';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../src/utils', () => ({
	objectValues: (obj: object) => Object.values(obj),
}));

import { IntrospectProgress, MigrateProgress, ProgressView } from '../src/cli/views';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.clearAllTimers();
	vi.useRealTimers();
});

test('IntrospectProgress prints the underlying error when the task is rejected', () => {
	const view = new IntrospectProgress();
	// hanji's TaskTerminal.reject calls view.render('rejected', err)
	const out = view.render('rejected', new Error('connect ECONNREFUSED 127.0.0.1:5432'));
	expect(out).toContain('connect ECONNREFUSED 127.0.0.1:5432');
});

test('IntrospectProgress does not print an error on pending/done', () => {
	const view = new IntrospectProgress();
	expect(view.render('pending')).not.toContain('ECONNREFUSED');
	expect(view.render('done')).not.toContain('Error during introspection');
});

test('ProgressView prints the underlying error when the task is rejected', () => {
	const view = new ProgressView('Pulling schema...', 'done');
	const out = view.render('rejected', new Error('connect ECONNREFUSED 127.0.0.1:5432'));
	expect(out).toContain('connect ECONNREFUSED 127.0.0.1:5432');
	expect(view.render('done')).not.toContain('ECONNREFUSED');
});

test('MigrateProgress prints the underlying error when the task is rejected', () => {
	const view = new MigrateProgress();
	const out = view.render('rejected', new Error('relation "users" already exists'));
	expect(out).toContain('relation "users" already exists');
	expect(view.render('pending')).not.toContain('already exists');
	expect(view.render('done')).not.toContain('already exists');
});

test('rejected views include the error cause when one is present', () => {
	const err = new Error('could not connect', {
		cause: new Error('connect ECONNREFUSED 127.0.0.1:5432'),
	});
	expect(new ProgressView('Pulling schema...', 'done').render('rejected', err)).toContain(
		'connect ECONNREFUSED 127.0.0.1:5432',
	);
	expect(new MigrateProgress().render('rejected', err)).toContain(
		'connect ECONNREFUSED 127.0.0.1:5432',
	);
	expect(new IntrospectProgress().render('rejected', err)).toContain(
		'connect ECONNREFUSED 127.0.0.1:5432',
	);
});

test('rejected views report string rejections and a missing error without a stale spinner', () => {
	const views = [new IntrospectProgress(), new MigrateProgress(), new ProgressView('Pulling schema...', 'done')];
	for (const view of views) {
		expect(view.render('rejected', 'driver failed')).toContain('driver failed');
		expect(view.render('rejected')).toContain('Unknown error');
	}
});

test('rejected views terminate circular cause chains and retain the original messages', () => {
	const outer = new Error('outer');
	const inner = new Error('inner', { cause: outer });
	outer.cause = inner;
	const out = new IntrospectProgress().render('rejected', outer);
	expect(out).toContain('outer: inner');
	expect(out).not.toContain('outer: inner: outer');
});

test('Hanji writes the rejection and detaches the progress view', () => {
	const write = vi.fn();
	const view = new IntrospectProgress();
	const terminal = new TaskTerminal(view, { write, columns: 80 } as unknown as WriteStream);
	terminal.requestLayout();
	terminal.reject(new Error('could not pull', { cause: new Error('connection refused') }));
	expect(write).toHaveBeenLastCalledWith(expect.stringContaining('could not pull: connection refused'));
	expect(vi.getTimerCount()).toBe(0);
});
