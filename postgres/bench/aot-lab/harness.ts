// One variant per entry file (v*.ts), so each AOT build is a program of its own: Bun AOT compiles the whole
// program, and a computed-key store or an indirect call in one variant can slow the others down.
// A variant gives a factory per row mode: (cols) => (buf, start) => row. The harness checks every row
// against the reference values from data.ts, then times 1000-row passes and prints one JSON line per case.
import { type Col, makeData } from './data.ts';

export type Mapper = (b: Buffer, start: number) => unknown;
export type Factory = (cols: Col[]) => Mapper;
/** Decodes rows [0, n) whose bodies start at starts[r] into out[r]: the row loop lives inside the mapper. */
export type BatchMapper = (b: Buffer, starts: Int32Array, n: number, out: unknown[]) => void;
export type BatchFactory = (cols: Col[]) => BatchMapper;
export interface Variant {
	name: string;
	object?: Factory;
	array?: Factory;
	objectBatch?: BatchFactory;
	arrayBatch?: BatchFactory;
	/** only these shapes (a hand-written mapper exists for one shape) */
	shapes?: string[];
	/** turns a row into a plain object/array for the correctness check only (e.g. a Map row) */
	normalize?: (row: unknown) => unknown;
	/** 'u8': hand the mapper a plain Uint8Array view of the chunk instead of the Buffer */
	view?: 'buffer' | 'u8';
}

const arg = (k: string, d: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const MS = Number(arg('ms', '1500'));
const LABEL = arg('label', 'jit');

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function run(v: Variant): void {
	let cs = 0;
	for (const shape of v.shapes ?? ['narrow5', 'wide12']) {
		const data = makeData(shape);
		const { starts, rows } = data;
		const chunk = (v.view === 'u8'
			? new Uint8Array(data.chunk.buffer, data.chunk.byteOffset, data.chunk.byteLength)
			: data.chunk) as Buffer;
		for (const mode of ['object', 'array'] as const) {
			const f = v[mode];
			const fb = v[mode === 'object' ? 'objectBatch' : 'arrayBatch'];
			if (!f && !fb) continue;
			const out: unknown[] = new Array(rows);
			let pass: () => number;
			if (fb) {
				const mb = fb(data.cols);
				pass = () => {
					mb(chunk, starts, rows, out);
					return out.length;
				};
			} else {
				const m = f!(data.cols);
				pass = () => {
					for (let r = 0; r < rows; r++) out[r] = m(chunk, starts[r]!);
					return out.length;
				};
			}
			pass();
			for (let r = 0; r < rows; r++) {
				const want = mode === 'object' ? data.expected[r] : data.cols.map((c) => data.expected[r]![c.name]);
				const got = v.normalize ? v.normalize(out[r]) : out[r];
				if (!same(got, want)) {
					throw new Error(
						`${v.name} ${shape}/${mode} row ${r}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`,
					);
				}
			}
			const wEnd = performance.now() + MS / 3;
			while (performance.now() < wEnd) cs += pass();
			const samples: number[] = [];
			const end = performance.now() + MS;
			while (performance.now() < end) {
				const t = Bun.nanoseconds();
				cs += pass();
				samples.push((Bun.nanoseconds() - t) / rows);
			}
			samples.sort((a, b) => a - b);
			console.log(JSON.stringify({
				label: LABEL,
				variant: v.name,
				shape,
				mode,
				ns_per_row: +samples[samples.length >> 1]!.toFixed(1),
				p10: +samples[Math.floor(samples.length * 0.1)]!.toFixed(1),
			}));
		}
	}
	if (cs === -1) console.log(cs);
}
