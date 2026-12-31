// The cdc API minus replicate(): each runtime's cdc entry exports its own, which dials with its transport.
export { BackfillTimeoutError, SlotBusyError, SlotInvalidatedError, UnsupportedServerVersionError } from './cdc.ts';
export type { CdcWarning, ReplicateHandle, ReplicateOptions } from './cdc.ts';
