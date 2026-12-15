// otel() and sentry() without a tracer or client load the SDK the app has installed. Neither SDK is a dependency
// here: bun's module mock stands in for an installed one, and without it the plugins say what is missing.
import { describe, expect, mock, test } from 'bun:test';
import { otel, sentry } from '../../src/telemetry.ts';

const info = { sql: 'select 1', database: 'db', host: 'h' } as never;

describe('otel() and sentry() load the installed SDK', () => {
	test('neither installed: each names the package it needs', () => {
		expect(() => otel()).toThrow(/otel\(\) needs @opentelemetry\/api installed \(or pass \{ tracer \}\)/);
		expect(() => sentry()).toThrow(/sentry\(\) needs @sentry\/node installed \(or pass \{ client \}\)/);
	});

	test("installed: otel() takes the global tracer, named after the driver; sentry() the SDK's functions", () => {
		const names: string[] = [];
		const otelSpans: string[] = [];
		const sentrySpans: string[] = [];
		mock.module('@opentelemetry/api', () => ({
			trace: {
				getTracer: (n: string) => (names.push(n), {
					startSpan: (s: string) => (otelSpans.push(s), {}),
				}),
			},
		}));
		mock.module('@sentry/node', () => ({
			startInactiveSpan: (o: { op: string }) => (sentrySpans.push(o.op), {}),
		}));
		otel().onQueryStart!(info);
		sentry().onQueryStart!(info);
		expect(names).toEqual(['@drizzle/postgres']);
		expect(otelSpans).toEqual(['pg.query']);
		expect(sentrySpans).toEqual(['db']);
	});
});
