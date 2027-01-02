// The rewrite's source map. The plugin is the first step of the bundler's chain (it reads the module as written), so
// the link from its output back to the module's own text can only come from here: the bundler joins it with the
// maps of the steps after it, and a stack trace through the bundle reads as the app's code.
//
// The output is a list of pieces. A piece copied from the module (a value, a test, the original chain the fallback
// runs) maps token by token to where it was written; a generated piece (the call of the prebuilt query, the specs)
// maps every position in it to the place in the module it stands for: the chain's start.

/** `from`: the text is the module's own, copied from this offset. `at`: generated text standing for the module's
 *  text at this offset */
export type Piece = { text: string; from: number } | { text: string; at: number };

export interface SourceMap {
	version: 3;
	sources: string[];
	sourcesContent: Array<string | null>;
	names: string[];
	mappings: string;
}

const copy = (text: string, from: number): Piece => ({ text, from });
const gen = (text: string, at: number): Piece => ({ text, at });
export const piece = { copy, gen };

/** the pieces' text, and the map from it to `original` (the text the pieces were copied from), named `source` */
export function assemble(pieces: Piece[], original: string, source: string): { code: string; map: SourceMap } {
	const starts = [0];
	for (let i = 0; i < original.length; i++) if (original.charCodeAt(i) === 10) starts.push(i + 1);
	const position = (offset: number): [number, number] => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid]! <= offset) lo = mid;
			else hi = mid - 1;
		}
		return [lo, offset - starts[lo]!];
	};

	const lines: number[][][] = [[]];
	let column = 0;
	const add = (offset: number) => {
		const [line, col] = position(offset);
		const segs = lines[lines.length - 1]!;
		const last = segs[segs.length - 1];
		if (last && last[2] === line && last[3] === col) return; // the same place: nothing new to say
		segs.push([column, 0, line, col]);
	};
	const newline = () => {
		lines.push([]);
		column = 0;
	};

	let code = '';
	for (const p of pieces) {
		code += p.text;
		const t = p.text;
		for (let i = 0; i < t.length; i++) {
			const ch = t.charCodeAt(i);
			if (ch === 10) {
				newline();
				continue;
			}
			if ('from' in p) {
				// a token's first character: a word's, or any other character that isn't a space
				const prev = i === 0 ? 10 : t.charCodeAt(i - 1);
				if (!isSpace(ch) && (!isWord(ch) || !isWord(prev) || i === 0)) add(p.from + i);
			} else if (i === 0 || t.charCodeAt(i - 1) === 10) add(p.at);
			column++;
		}
	}
	return {
		code,
		map: { version: 3, sources: [source], sourcesContent: [original], names: [], mappings: encode(lines) },
	};
}

const isSpace = (c: number) => c === 32 || c === 9 || c === 13;
const isWord = (c: number) =>
	(c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c > 127;

/** the segment of `lines` (decoded) a position falls in: the last one on its line that starts at or before it */
function find(lines: number[][][], line: number, column: number): number[] | undefined {
	const segs = lines[line];
	if (!segs?.length) return undefined;
	let found = segs[0];
	for (const s of segs) {
		if (s[0]! > column) break;
		found = s;
	}
	return found!.length >= 4 ? found : undefined;
}

/** A map in front of this one: `before` maps the text this map's `sources[0]` is to what it was made from (another
 *  loader's output to the file). The result maps this map's output to `before`'s sources. */
export function compose(map: SourceMap, before: SourceMap): SourceMap {
	const prior = decode(before.mappings);
	const lines = decode(map.mappings).map((segs) =>
		segs.flatMap((s) => {
			const found = find(prior, s[2]!, s[3]!);
			return found ? [[s[0]!, found[1]!, found[2]!, found[3]!]] : [];
		})
	);
	return {
		version: 3,
		sources: before.sources,
		sourcesContent: before.sourcesContent ?? before.sources.map(() => null),
		names: [],
		mappings: encode(lines),
	};
}

/** A bundle's map whose sources include rewritten modules as the bundler read them (Bun takes no map from a plugin):
 *  each source `ours` has a map for is taken back through it to the module's own text. */
export function through(map: SourceMap, ours: (source: string) => SourceMap | undefined): SourceMap {
	const maps = map.sources.map((s) => ours(s));
	if (!maps.some(Boolean)) return map;
	const decoded = maps.map((m) => m && decode(m.mappings));
	const lines = decode(map.mappings).map((segs) =>
		segs.map((s) => {
			const d = s.length >= 4 ? decoded[s[1]!] : undefined;
			if (!d) return s;
			const found = find(d, s[2]!, s[3]!);
			return found ? [s[0]!, s[1]!, found[2]!, found[3]!] : [s[0]!];
		})
	);
	return {
		...map,
		sourcesContent: map.sources.map((_, i) => maps[i]?.sourcesContent[0] ?? map.sourcesContent?.[i] ?? null),
		mappings: encode(lines),
	};
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encode(lines: number[][][]): string {
	let out = '';
	const prev = [0, 0, 0, 0];
	for (const [n, segs] of lines.entries()) {
		if (n) out += ';';
		prev[0] = 0;
		for (const [k, s] of segs.entries()) {
			if (k) out += ',';
			for (let f = 0; f < s.length && f < 4; f++) {
				out += vlq(s[f]! - prev[f]!);
				prev[f] = s[f]!;
			}
		}
	}
	return out;
}

function vlq(n: number): string {
	let v = n < 0 ? (-n << 1) | 1 : n << 1;
	let out = '';
	do {
		let digit = v & 31;
		v >>>= 5;
		if (v) digit |= 32;
		out += B64[digit];
	} while (v);
	return out;
}

/** each line's segments, with absolute values: [column, source, line, column] (or [column] alone) */
function decode(mappings: string): number[][][] {
	const lines: number[][][] = [];
	const state = [0, 0, 0, 0];
	for (const text of mappings.split(';')) {
		const segs: number[][] = [];
		state[0] = 0;
		for (const seg of text.split(',')) {
			if (!seg) continue;
			const fields: number[] = [];
			let value = 0;
			let shift = 0;
			for (const ch of seg) {
				const digit = B64.indexOf(ch);
				value += (digit & 31) << shift;
				if (digit & 32) shift += 5;
				else {
					fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
					value = 0;
					shift = 0;
				}
			}
			const abs = fields.slice(0, 4).map((d, f) => (state[f] = state[f]! + d));
			segs.push(abs);
		}
		segs.sort((a, b) => a[0]! - b[0]!);
		lines.push(segs);
	}
	return lines;
}
