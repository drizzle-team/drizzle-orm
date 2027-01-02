// `@drizzle-team/postgres/buffer-polyfill`: importing it installs MiniBuffer as `globalThis.Buffer` where Buffer is
// missing or lacks what the driver uses. The http, neon-http and aurora entries need no import: they install it
// when they create a client.
import { installBuffer } from './mini-buffer.ts';

export { installBuffer, isCompatibleBuffer, MiniBuffer } from './mini-buffer.ts';

installBuffer();
