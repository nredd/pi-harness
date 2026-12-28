export function toBoolean(value: unknown): boolean {
	return value === true || value === "true" || value === 1;
}

/** Only a JSON boolean is a read state flag; anything else (absent, `null`, `"true"`, `1`) is unknown. */
export function toOptionalBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

export function toFiniteNumber(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return fallback;
}

export function toOptionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * A helper error code as rendered. Helpers are untrusted: anything but a short plain identifier could carry prose
 * or private data into model-facing text.
 * @param code The code as the helper sent it.
 * @returns The code itself, or `unknown`.
 */
export function renderedErrorCode(code: string): string {
	return /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : "unknown";
}

/** Fixed client-side guidance per refusal code of the Windows helper (two match its wording). Host prose is never used. */
const REFUSAL_GUIDANCE = new Map<string | undefined, string>([
	[
		"app_blocked",
		"The target is blocked by pi-computer-use policy, or its identity could not be verified; adjust blocked_apps in ~/.pi/agent/extensions/pi-computer-use.json (system authentication agents are always blocked).",
	],
	["foreground_required", "Explicit focus and fresh observation required."],
	[
		"focus_not_acquired",
		"Keyboard focus is not on the target in the observed window; observe again, then click a control in it or target its ref.",
	],
	["target_not_editable", "That control takes no typed text; target or click an edit field."],
	["root_stale", "Target window is no longer the admitted instance; rediscover it with find_roots."],
]);

/** Codes a capturing `look` can fail with after it raised or restored the window, which the code alone does not tell. */
const LOOK_FAILURE_CODES = new Set<string | undefined>(["capture_failed", "internal_error", "target_not_found"]);

/**
 * What to tell the model about a Windows helper refusal, for both a thrown refusal and a stopped transaction.
 * @param code The refusal code, if the stop has one.
 * @param mayHaveRaised Whether the refused command could have restored or raised the window (a capturing `look`).
 * @returns The fixed guidance, or undefined for a code without any.
 */
export function refusalGuidance(code: string | undefined, mayHaveRaised = false): string | undefined {
	if (mayHaveRaised && LOOK_FAILURE_CODES.has(code))
		return "The window may have been restored or brought to the front; observe again.";
	return REFUSAL_GUIDANCE.get(code);
}
