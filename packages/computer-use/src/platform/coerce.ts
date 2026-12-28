import type { PlatformRootDelta } from "./types.ts";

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

/** A held input as the Linux helper names it: `keycode N` or `button N`, with `N` a nonzero byte. */
const RELEASE_NAME = /^(?:keycode|button) (?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-5])$/;

/**
 * The held inputs of an unconfirmed release as rendered. Repeats are listed once, which bounds the list by the
 * closed set of names.
 * @param entries The entries as the helper sent them.
 * @returns The names, comma-separated, with `unknown` standing for anything else.
 */
export function renderedReleases(entries: readonly unknown[]): string {
	const names = entries.map((entry) => (typeof entry === "string" && RELEASE_NAME.test(entry) ? entry : "unknown"));
	return [...new Set(names)].join(", ");
}

/**
 * A helper number used as a count or index.
 * @param value The value as the helper sent it.
 * @param max The largest accepted value.
 * @returns The value if it is an integer from 0 to `max`, else undefined.
 */
export function boundedInteger(value: unknown, max: number): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
}

/**
 * A posted count and its noun as rendered.
 * @param count The count as the helper sent it.
 * @param noun The singular noun counted.
 * @returns E.g. `2 key pairs`, or `Unknown number of key pairs` for anything but a count of at most nine digits.
 */
export function renderedPosted(count: number, noun: string): string {
	const bounded = boundedInteger(count, 999_999_999);
	return `${bounded ?? "Unknown number of"} ${noun}${bounded === 1 ? "" : "s"}`;
}

/** The default bound on app or window title text; a root change's note label stays within 512 characters. */
const MAX_TITLE_CHARS = 240;
// Lone surrogates (`Cs`) go too: `JSON.stringify` would widen each to six characters.
const LINE_BREAKING = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+/gu;

/**
 * App or helper text, a title or an error message, as rendered inside an act result line. It stays, but bounded and
 * with control and line-break characters collapsed, so it cannot start a line of its own.
 * @param text The text as received.
 * @param max The most characters kept; the default is the title bound.
 * @returns The text, or an empty string for anything but a string.
 */
export function renderedText(text: unknown, max = MAX_TITLE_CHARS): string {
	return typeof text === "string" ? text.slice(0, max).replace(LINE_BREAKING, " ") : "";
}

const ROOT_CHANGES = new Set(["appeared", "closed", "focused"]);
const ROOT_KINDS = new Set(["window", "menu", "sheet", "popover", "dialog", "app"]);

/**
 * A helper root kind as rendered.
 * @param kind The kind as the helper sent it.
 * @returns The kind, or `unknown` for one no helper emits.
 */
export function renderedRootKind(kind: string): string {
	return ROOT_KINDS.has(kind) ? kind : "unknown";
}

/**
 * A helper root delta as rendered: its change and kind are words the model reads.
 * @param delta The delta as the helper sent it.
 * @returns The delta, with `unknown` for a change or kind no helper emits.
 */
export function renderedRootDelta(delta: PlatformRootDelta): Omit<PlatformRootDelta, "change"> & { change: string } {
	return {
		...delta,
		change: ROOT_CHANGES.has(delta.change) ? delta.change : "unknown",
		kind: renderedRootKind(delta.kind),
	};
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
