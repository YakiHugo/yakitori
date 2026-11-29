import { MAX_QUEUED_INPUT_TEXT_CHARS } from "./queued-item-service.ts"

// Input payload allocation boundary for local RPC commands, independent of
// model context capacity. Retains the existing 256 KiB admission bound.
export const DEFAULT_MAX_INPUT_BYTES = 256 * 1024
// Every Unicode scalar occupies at most four UTF-8 bytes. This allocation
// boundary lets the Codex queue character limit be the effective text limit.
export const MAX_QUEUED_INPUT_TEXT_BYTES = MAX_QUEUED_INPUT_TEXT_CHARS * 4
// RPC retention safety boundary while completion owns the persistence barrier.
export const INPUT_HANDOFF_WAIT_MS = 5_000
