// Deno's @std/testing/bdd and @std/expect as the common suites take them (test/common/suite.ts). A test runs without
// Deno's op, resource and exit sanitizers: the suites end what they open, but a driver's timers and sockets settle
// after the test that started them, as under bun and vitest.
import { expect } from 'jsr:@std/expect@1';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it } from 'jsr:@std/testing@1/bdd';
import type { Runner, TestFn } from '../common/suite.ts';

const unsanitized = { sanitizeOps: false, sanitizeResources: false, sanitizeExit: false } as const;
const body = (fn: TestFn) => async () => {
	await fn();
};

export const denoRunner: Runner = {
	describe: (name, fn) => describe({ name, fn, ...unsanitized }),
	// @std/testing has no per-test timeout
	test: (name, fn) => it({ name, fn: body(fn), ...unsanitized }),
	skip: (name, fn) => it({ name, fn: body(fn), ignore: true, ...unsanitized }),
	// no todo either: an ignored test with an empty body
	todo: (name) => it({ name: `todo: ${name}`, fn: () => {}, ignore: true }),
	expect,
	beforeAll: (fn) => beforeAll(body(fn)),
	afterAll: (fn) => afterAll(body(fn)),
	beforeEach: (fn) => beforeEach(body(fn)),
	afterEach: (fn) => afterEach(body(fn)),
};
