/**
 * required-tools-input.ts — Shape check for a caller-supplied `required_tools` value.
 *
 * Dependency-free on purpose: the manager imports it, and must not pull in the tool-name
 * tables (and the host SDK behind them) that `required-tools.ts` reads.
 */

/**
 * Reject a `requiredTools` value that is not an array of strings. RPC and registry callers send
 * arbitrary JSON: a bare string would split into characters, a non-string entry would throw a raw
 * `trim` error, and an object would be dropped as "no required tools" (an unchecked launch).
 */
export function assertValidRequiredTools(tools: unknown): asserts tools is readonly string[] | undefined | null {
	if (tools == null) return;
	if (!Array.isArray(tools) || tools.some((name) => typeof name !== "string")) {
		throw new Error("required_tools must be an array of tool name strings.");
	}
}
