import fs from "node:fs";

/**
 * Flags for opening a file that may be a FIFO: read-only, and non-blocking where the platform has
 * `O_NONBLOCK`, so the caller can inspect the descriptor before reading and a FIFO cannot hang the host.
 */
export function readOnlyFlags(constants: { O_RDONLY: number; O_NONBLOCK?: number } = fs.constants): number {
	return constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
}
