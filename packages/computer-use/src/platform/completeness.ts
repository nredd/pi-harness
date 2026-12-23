import type { PlatformRootList, PlatformWaitForRequest, PlatformWaitForResponse } from "./types.ts";

/**
 * Validate helper-reported `complete` state on a root listing and attach `.complete = false` when partial.
 * Authoritative lookups fail closed with `inventory_incomplete` rather than proving closure from omissions.
 */
export function applyRootsCompleteness(
	roots: PlatformRootList,
	reply: unknown,
	options: {
		pid: number | undefined;
		authoritative: boolean | undefined;
		inventoryLabel: string;
	},
): PlatformRootList {
	const complete = (reply as { complete?: unknown } | undefined)?.complete === true;
	if (options.authoritative && !complete) {
		throw Object.assign(
			new Error(
				`The ${options.inventoryLabel} root inventory${options.pid === undefined ? "" : ` of pid ${options.pid}`} is not known to be complete; its missing roots are unknown, not closed.`,
			),
			{ code: "inventory_incomplete" },
		);
	}
	// A reply without `complete: true`, e.g. from an older external helper, is partial.
	if (!complete) roots.complete = false;
	return roots;
}

/**
 * Fail closed when an absence wait (`gone: true`) reports `found: true` without proving `complete: true`.
 */
export function applyGoneWaitCompleteness(
	args: PlatformWaitForRequest,
	reply: PlatformWaitForResponse & { complete?: unknown },
): PlatformWaitForResponse {
	if (args.gone && reply?.found && reply.complete !== true) {
		const { gone: _gone, ...rest } = reply;
		return { ...rest, found: false, incomplete: true };
	}
	return reply;
}
