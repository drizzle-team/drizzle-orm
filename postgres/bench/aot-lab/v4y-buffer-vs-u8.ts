// v4y — is it the Buffer? The same straight-line narrow5 mapper (Uint8Array-typed, text via utf8Manual so it
// needs no Buffer method), handed either the Buffer chunk or a plain Uint8Array view of the same bytes.
//   --define V4Y='"buffer"' | '"u8"'
import { bool, i32, utf8Manual } from './cells.ts';
import { run } from './harness.ts';

declare const V4Y: string;

const m = (b: Uint8Array, s: number): unknown => {
	let o = s + 2;
	let l = i32(b, o);
	o += 4;
	const id = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const a = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const bb = l === -1 ? null : i32(b, o);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const name = l === -1 ? null : utf8Manual(b, o, l);
	o += l < 0 ? 0 : l;
	l = i32(b, o);
	o += 4;
	const ok = l === -1 ? null : bool(b, o);
	return { id, a, b: bb, name, ok };
};

const view = typeof V4Y === 'string' && V4Y === 'u8' ? 'u8' : 'buffer';
run({ name: `v4y static, input ${view}`, shapes: ['narrow5'], view, object: () => m });
