// Deno hands Node globals to `npm:` graphs only, and these suites import the SOURCE: install Buffer the way an npm
// consumer already has it. A module of its own, imported first: imports evaluate before the importing module's body.
import { Buffer } from 'node:buffer';
(globalThis as { Buffer?: unknown }).Buffer ??= Buffer;
