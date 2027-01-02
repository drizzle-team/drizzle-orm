// Interpreted row-mapper variants, decode-isolated, for Bun AOT (`bun build --compile --aot`, where code
// from new Function is interpreted) vs bun's JIT. DataRow bodies are captured ONCE from the local cluster
// (`bun run test:setup`), then only buffer -> row mapping is timed. Every variant's output is checked
// against the driver's current interpreted mapper before timing.
//   bun bench/aot-mapper.bench.ts
//   bun build --compile --aot bench/aot-mapper.bench.ts --outfile /tmp/am && /tmp/am
// Hand-rolled timer (mitata codegens its loops with new Function, which AOT would interpret).
import { buildDecoders, type CellDecoder, type CodegenCol, pickDecoder } from '../src/decode.ts';
import { connect } from '../src/index.ts';
import { buildMapperFactory, type RowMapper } from '../src/mapper.ts';

const ONLY = process.argv.find((a) => a.startsWith('--only='))?.slice(7).split(',');
const MS = Number(process.argv.find((a) => a.startsWith('--ms='))?.slice(5) ?? 1500);

const db = await connect({
	path: '/tmp/postgres_sock/.s.PGSQL.54329',
	user: 'postgres',
	database: 'testdb',
	password: '',
});
const NARROW =
	`select g::int4 as id, (g*2)::int4 as a, (g*3)::int4 as b, ('name_'||g) as name, (g%2=0) as ok from generate_series(1, 1000) g`;
const WIDE = `select g::int4 as id, (g::int8 * 1000003) as big, (g::numeric / 7) as amount, (g::float8 / 3) as ratio,
	('name_'||g) as name, (g%2=0) as ok, (timestamptz '2024-01-01' + g * interval '1 minute') as created_at,
	jsonb_build_object('k', g, 's', 'v'||g) as data, md5(g::text)::uuid as uid,
	(g % 3 = 0)::int4 as flag, ('tag'||(g%10)) as tag, (g*7)::int4 as score
	from generate_series(1, 1000) g`;
const raw = async (sql: string) => (await db.query(sql, [], { mode: 'raw' })).rows as unknown as Buffer[];
const narrowBodies = await raw(NARROW);
const wideBodies = await raw(WIDE);
await db.end();

const decoders = buildDecoders();
const narrowCols: CodegenCol[] = [
	{ name: 'id', oid: 23 },
	{ name: 'a', oid: 23 },
	{ name: 'b', oid: 23 },
	{ name: 'name', oid: 25 },
	{ name: 'ok', oid: 16 },
];
const wideCols: CodegenCol[] = [
	{ name: 'id', oid: 23 },
	{ name: 'big', oid: 20 },
	{ name: 'amount', oid: 1700 },
	{ name: 'ratio', oid: 701 },
	{ name: 'name', oid: 25 },
	{ name: 'ok', oid: 16 },
	{ name: 'created_at', oid: 1184 },
	{ name: 'data', oid: 3802 },
	{ name: 'uid', oid: 2950 },
	{ name: 'flag', oid: 23 },
	{ name: 'tag', oid: 25 },
	{ name: 'score', oid: 23 },
];

// kinds for switch dispatch — identity of the driver's own strategy functions
const K_INT = pickDecoder({ name: '', oid: 23 }, decoders);
const K_UTF8 = pickDecoder({ name: '', oid: 25 }, decoders);
const K_LAT1 = pickDecoder({ name: '', oid: 1700 }, decoders);
const K_BOOL = pickDecoder({ name: '', oid: 16 }, decoders);
const K_F64 = pickDecoder({ name: '', oid: 701 }, decoders);
const kindOf = (
	d: CellDecoder,
) => (d === K_INT ? 1 : d === K_UTF8 ? 2 : d === K_LAT1 ? 3 : d === K_BOOL ? 4 : d === K_F64 ? 5 : 0);

type Sl = Buffer & { utf8Slice(s: number, e: number): string; latin1Slice(s: number, e: number): string };
const len = (b: Buffer, o: number) => (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;

type Factory = (cols: CodegenCol[], mode: 'array' | 'object') => RowMapper;

// V1: no setKey — plain keyed store (a __proto__ column would take the old path; decided once per mapper)
const plain: Factory = (cols, mode) => {
	const d = cols.map((c) => pickDecoder(c, decoders)), n = d.length, names = cols.map((c) => c.name);
	if (mode === 'array') {
		return (b, s) => {
			let o = (s! | 0) + 2;
			const r = new Array(n);
			for (let i = 0; i < n; i++) {
				const l = len(b, o);
				o += 4;
				if (l === -1) r[i] = null;
				else {
					r[i] = d[i]!(b, o, l);
					o += l;
				}
			}
			return r;
		};
	}
	return (b, s) => {
		let o = (s! | 0) + 2;
		const row: Record<string, unknown> = {};
		for (let i = 0; i < n; i++) {
			const l = len(b, o);
			o += 4;
			let v: unknown = null;
			if (l !== -1) {
				v = d[i]!(b, o, l);
				o += l;
			}
			row[names[i]!] = v;
		}
		return row;
	};
};

// V2: template clone — spread a prebuilt object of the final shape, then overwrite (no structure transitions)
const template: Factory = (cols, mode) => {
	if (mode === 'array') return plain(cols, mode);
	const d = cols.map((c) => pickDecoder(c, decoders)), n = d.length, names = cols.map((c) => c.name);
	const tpl: Record<string, unknown> = {};
	for (const k of names) tpl[k] = null;
	return (b, s) => {
		let o = (s! | 0) + 2;
		const row = { ...tpl };
		for (let i = 0; i < n; i++) {
			const l = len(b, o);
			o += 4;
			if (l !== -1) {
				row[names[i]!] = d[i]!(b, o, l);
				o += l;
			}
		}
		return row;
	};
};

// V3: switch dispatch on a kind code, common strategies inlined; others via the indirect call
const sw: Factory = (cols, mode) => {
	const d = cols.map((c) => pickDecoder(c, decoders)), n = d.length, names = cols.map((c) => c.name);
	const kinds = Int32Array.from(d.map(kindOf));
	const cell = (b: Buffer, o: number, l: number, i: number): unknown => {
		switch (kinds[i]) {
			case 1: {
				if (l > 16) return d[i]!(b, o, l);
				let p = o, x = 0;
				const e = o + l, neg = b[o] === 45;
				if (neg) p++;
				for (; p < e; p++) x = x * 10 + (b[p]! - 48);
				return neg ? -x : x;
			}
			case 2:
				return (b as Sl).utf8Slice(o, o + l);
			case 3:
				return (b as Sl).latin1Slice(o, o + l);
			case 4:
				return b[o] === 116;
			default:
				return d[i]!(b, o, l);
		}
	};
	if (mode === 'array') {
		return (b, s) => {
			let o = (s! | 0) + 2;
			const r = new Array(n);
			for (let i = 0; i < n; i++) {
				const l = len(b, o);
				o += 4;
				if (l === -1) r[i] = null;
				else {
					r[i] = cell(b, o, l, i);
					o += l;
				}
			}
			return r;
		};
	}
	const tpl: Record<string, unknown> = {};
	for (const k of names) tpl[k] = null;
	return (b, s) => {
		let o = (s! | 0) + 2;
		const row = { ...tpl };
		for (let i = 0; i < n; i++) {
			const l = len(b, o);
			o += 4;
			if (l !== -1) {
				row[names[i]!] = cell(b, o, l, i);
				o += l;
			}
		}
		return row;
	};
};

// V4: arity-unrolled (≤8 cols): decoders + keys in fixed closure slots, no per-cell array loads/loop
const unrolled: Factory = (cols, mode) => {
	const n = cols.length;
	if (n > 8) return template(cols, mode);
	const nul: CellDecoder = () => null;
	const ds = cols.map((c) => pickDecoder(c, decoders));
	const ks = cols.map((c) => c.name);
	while (ds.length < 8) {
		ds.push(nul);
		ks.push('');
	}
	const [d0, d1, d2, d3, d4, d5, d6, d7] = ds as [
		CellDecoder,
		CellDecoder,
		CellDecoder,
		CellDecoder,
		CellDecoder,
		CellDecoder,
		CellDecoder,
		CellDecoder,
	];
	const [k0, k1, k2, k3, k4, k5, k6, k7] = ks as [string, string, string, string, string, string, string, string];
	// one cell: read len, decode, advance; `st.o` holds the cursor
	const st = { o: 0 };
	const c = (b: Buffer, dd: CellDecoder): unknown => {
		const o = st.o, l = len(b, o);
		if (l === -1) {
			st.o = o + 4;
			return null;
		}
		st.o = o + 4 + l;
		return dd(b, o + 4, l);
	};
	if (mode === 'array') {
		switch (n) {
			case 5:
				return (b, s) => {
					st.o = (s! | 0) + 2;
					return [c(b, d0), c(b, d1), c(b, d2), c(b, d3), c(b, d4)];
				};
			default:
				return plain(cols, mode);
		}
	}
	const tpl: Record<string, unknown> = {};
	for (const k of cols.map((x) => x.name)) tpl[k] = null;
	switch (n) {
		case 5:
			return (b, s) => {
				st.o = (s! | 0) + 2;
				const r = { ...tpl };
				r[k0] = c(b, d0);
				r[k1] = c(b, d1);
				r[k2] = c(b, d2);
				r[k3] = c(b, d3);
				r[k4] = c(b, d4);
				return r;
			};
		default:
			void [d5, d6, d7, k5, k6, k7];
			return template(cols, mode);
	}
};

// V5: values first into a reused scratch array, then one object built with keys from the template clone
const twoPass: Factory = (cols, mode) => {
	if (mode === 'array') return plain(cols, mode);
	const d = cols.map((c) => pickDecoder(c, decoders)), n = d.length, names = cols.map((c) => c.name);
	const tpl: Record<string, unknown> = {};
	for (const k of names) tpl[k] = null;
	const vals = new Array<unknown>(n).fill(null);
	return (b, s) => {
		let o = (s! | 0) + 2;
		for (let i = 0; i < n; i++) {
			const l = len(b, o);
			o += 4;
			if (l === -1) vals[i] = null;
			else {
				vals[i] = d[i]!(b, o, l);
				o += l;
			}
		}
		const row = { ...tpl };
		for (let i = 0; i < n; i++) row[names[i]!] = vals[i];
		return row;
	};
};

const interpreted = buildMapperFactory('interpreted');
const jit = buildMapperFactory('jit');
const variants: Record<string, Factory> = {
	'current-interp': (c, m) => interpreted(c, m, decoders),
	'jit(new Function)': (c, m) => jit(c, m, decoders),
	'plain-store': plain,
	'template-clone': template,
	'switch+template': sw,
	'unrolled+template': unrolled,
	'two-pass': twoPass,
};

// correctness: every variant == current interpreted, row for row
const norm = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x));
for (const [cols, bodies] of [[narrowCols, narrowBodies], [wideCols, wideBodies]] as const) {
	for (const mode of ['array', 'object'] as const) {
		const ref = norm(bodies.map((b) => variants['current-interp']!(cols, mode)(b, 0)));
		for (const [name, f] of Object.entries(variants)) {
			const got = norm(bodies.map((b) => f(cols, mode)(b, 0)));
			if (got !== ref) {
				throw new Error(`MISMATCH ${name} ${mode} ${cols.length}cols: ${got.slice(0, 200)} vs ${ref.slice(0, 200)}`);
			}
		}
	}
}

const runtime = process.argv.find((a) => a.startsWith('--label='))?.slice(8) ?? 'bun-jit';
let sink = 0;
for (
	const [label, cols, bodies] of [['narrow5', narrowCols, narrowBodies], ['wide12', wideCols, wideBodies]] as const
) {
	for (const mode of ['object', 'array'] as const) {
		for (const [name, f] of Object.entries(variants)) {
			if (ONLY && !ONLY.includes(name)) continue;
			const m = f(cols, mode);
			const once = () => {
				const out = new Array(bodies.length);
				for (let i = 0; i < bodies.length; i++) out[i] = m(bodies[i]!, 0);
				return out.length;
			};
			const wEnd = performance.now() + MS / 3;
			while (performance.now() < wEnd) sink += once();
			const samples: number[] = [];
			const end = performance.now() + MS;
			while (performance.now() < end) {
				const t = Bun.nanoseconds();
				sink += once();
				samples.push((Bun.nanoseconds() - t) / bodies.length);
			}
			samples.sort((a, b) => a - b);
			console.log(
				JSON.stringify({
					runtime,
					set: label,
					mode,
					variant: name,
					ns_per_row: +samples[samples.length >> 1]!.toFixed(1),
					n: samples.length,
				}),
			);
		}
	}
}
if (sink < 0) console.log(sink);
process.exit(0);
