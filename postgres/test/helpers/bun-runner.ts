import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Runner } from '../common/suite.ts';

export const bunRunner: Runner = {
	describe: (name, fn) => describe(name, fn),
	test: (name, fn, timeout) => test(name, fn as () => Promise<void>, timeout),
	skip: (name, fn) => test.skip(name, fn as () => Promise<void>),
	todo: (name) => test.todo(name),
	expect,
	beforeAll: (fn, timeout) => beforeAll(fn as () => Promise<void>, timeout),
	afterAll: (fn, timeout) => afterAll(fn as () => Promise<void>, timeout),
	beforeEach: (fn, timeout) => beforeEach(fn as () => Promise<void>, timeout),
	afterEach: (fn, timeout) => afterEach(fn as () => Promise<void>, timeout),
};
