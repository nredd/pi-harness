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
 * A helper number used as a count, index or signed amount.
 * @param value The value as the helper sent it.
 * @param max The largest accepted value.
 * @param min The smallest accepted value.
 * @returns The value if it is an integer from `min` to `max`, else undefined.
 */
export function boundedInteger(value: unknown, max: number, min = 0): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

/**
 * A helper count, index, pixel size or version as rendered: the helper chooses it, so only a number reaches the text.
 * @param value The value as the helper sent it.
 * @returns The value if it is a non-negative safe integer, else `unknown`.
 */
export function renderedCount(value: unknown): number | string {
	return boundedInteger(value, Number.MAX_SAFE_INTEGER) ?? "unknown";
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

/** The default bound on app or window title text. */
const MAX_TITLE_CHARS = 240;
/**
 * The bound on the title of the note header or of a browser result, and on a note region label (a root change's holds
 * its kind and a title within the default bound).
 */
export const MAX_LABEL_CHARS = 512;
/**
 * The bound on one outline element field in result text: role, subrole, action name, identifier, label or value.
 * Far past the model text limit on purpose: the output envelope cuts a result there and keeps the rest under an `@o`
 * ref, so a tighter bound would drop honest page or document text that ref returns.
 */
const MAX_ELEMENT_CHARS = 1024 * 1024;
/**
 * The bound on one browser console entry's text in result text. The 20 buffered entries, levels included, then take
 * about 25 KiB of ASCII, within the model text limit.
 */
export const MAX_CONSOLE_CHARS = 1024;
// Lone surrogates (`Cs`) go too: `JSON.stringify` would widen each to six characters.
const LINE_BREAKING = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+/gu;

/**
 * App, page or helper text as rendered inside a result line. It stays, but bounded and with control and line-break
 * characters collapsed, so it cannot start a line of its own.
 * @param text The text as received.
 * @param max The most characters kept; the default is the title bound.
 * @returns The text, or an empty string for anything but a string.
 */
export function renderedText(text: unknown, max = MAX_TITLE_CHARS): string {
	return typeof text === "string" ? text.slice(0, max).replace(LINE_BREAKING, " ") : "";
}

/**
 * An outline element field, or other text as long as one (app name or id, URL, error message), as rendered.
 * @param text The field as the helper or page sent it.
 * @returns The text as `renderedText` gives it, under the element bound.
 */
export function renderedElementText(text: unknown): string {
	return renderedText(text, MAX_ELEMENT_CHARS);
}

// The line-breaking characters `JSON.stringify` leaves raw: the C1 controls, U+2028 and U+2029.
const RAW_IN_JSON = /[\u0080-\u009f\u2028\u2029]/g;

/**
 * App, page or helper text as a quoted JSON literal on one line. Unlike `renderedText` nothing is lost: a line break
 * or tab stays visible as its escape, so two different texts within the bound never read alike.
 * @param value The value as received; strings inside an array or object are cut and escaped too.
 * @param max The most characters kept of each string; the default is the element bound.
 * @returns The literal, or `undefined` for a value JSON has no form for.
 */
export function quotedText(value: unknown, max = MAX_ELEMENT_CHARS): string {
	const json = JSON.stringify(value, (_key, item: unknown) => (typeof item === "string" ? item.slice(0, max) : item));
	return String(json).replace(RAW_IN_JSON, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * A window, root or page title as a quoted literal on one line.
 * @param title The title as the helper or page sent it.
 * @param max The most characters kept; the default is the title bound.
 * @returns The literal `quotedText` gives, or `""` for anything but a string.
 */
export function quotedTitle(title: unknown, max = MAX_TITLE_CHARS): string {
	return quotedText(typeof title === "string" ? title : "", max);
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
	["occluded_target", "That point is covered or could not be verified against the last look; observe again."],
	[
		"focus_not_acquired",
		"Keyboard focus is not on the target in the observed window; observe again, then click a control in it or target its ref. An open menu or flyout takes keypress without a ref.",
	],
	[
		"coordinate_blocked",
		"That root, point or input lease could not be verified. A popup that cannot be observed as its own root may be shown in the observation of the window that opened it. Keyboard input takes a ref or no target, not a point.",
	],
	["target_not_editable", "That control takes no typed text; target or click an edit field."],
	["root_stale", "Target window is no longer the admitted instance; rediscover it with find_roots."],
]);

/** Codes a capturing `look` can fail with after it raised or restored the window, which the code alone does not tell. */
const LOOK_FAILURE_CODES = new Set<string | undefined>([
	"capture_failed",
	"internal_error",
	"target_not_found",
	"input_deadline_expired",
]);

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

/** The most pixels one action scrolls per axis; it also bounds the steps and unmoved pixels a helper reports. */
export const MAX_SCROLL_PIXELS = 10_000;
/** The `postedWheel` units of one wheel notch (Windows `WHEEL_DELTA`). */
const WHEEL_UNITS_PER_NOTCH = 120;
/**
 * The pixels of one notch, as the Windows and Linux helpers post them. The Windows helper builds its reply fixture;
 * the Linux one is held to the constants in the helper's source.
 */
const PIXELS_PER_NOTCH = 100;
/** The wheel data of `MAX_SCROLL_PIXELS`. */
const MAX_WHEEL_DATA = (MAX_SCROLL_PIXELS * WHEEL_UNITS_PER_NOTCH) / PIXELS_PER_NOTCH;

function fields(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** A scroll position in percent, to one decimal. */
function percent(value: unknown): number | undefined {
	return typeof value === "number" && value >= 0 && value <= 100 ? Math.round(value * 10) / 10 : undefined;
}

function counted(count: number, noun: string, plural = `${noun}s`): string {
	return `${count} ${count === 1 ? noun : plural}`;
}

function direction(axis: "x" | "y", amount: number): string {
	if (axis === "x") return amount > 0 ? "right" : "left";
	return amount > 0 ? "down" : "up";
}

/**
 * What one scroll step's evidence says it did, in fixed wording and bounded numbers only: a value of the wrong
 * type or out of range is treated as absent. The `evidence` fields, their ranges and the sentence each gives are
 * listed under "Scroll deltas" in the package README.
 *
 * @param requested The requested delta in pixels, positive right and down.
 * @param step The step as the helper replied: `outcome`, `evidence` and `error`.
 * @param stopped Whether the transaction stopped at this step.
 * @returns The sentences to show after `Action N: `, or an empty string.
 */
export function scrollReport(
	requested: { x: number; y: number },
	step: { outcome?: unknown; evidence?: unknown; error?: unknown },
	stopped: boolean,
): string {
	const evidence = fields(step.evidence);
	const wheel = fields(evidence.postedWheel);
	const steps = fields(evidence.postedScrollSteps);
	const positions = fields(evidence.scrollPercent);
	const notches: string[] = [];
	const pixels: { amount: number; way: string }[] = [];
	const stepped: string[] = [];
	const moved: string[] = [];
	const still: string[] = [];
	const unmoved: string[] = [];
	// Vertical first: it is the common axis.
	for (const axis of ["y", "x"] as const) {
		const data = boundedInteger(wheel[axis], MAX_WHEEL_DATA, -MAX_WHEEL_DATA);
		if (data) {
			// Wheel data is positive up, unlike the pixel convention.
			const way = direction(axis, axis === "y" ? -data : data);
			const count = Math.round((Math.abs(data) / WHEEL_UNITS_PER_NOTCH) * 100) / 100;
			notches.push(`${counted(count, "wheel notch", "wheel notches")} ${way}`);
			pixels.push({ amount: Math.round((Math.abs(data) * PIXELS_PER_NOTCH) / WHEEL_UNITS_PER_NOTCH), way });
		}
		const count = boundedInteger(steps[axis], MAX_SCROLL_PIXELS, 1);
		if (count && requested[axis]) stepped.push(`${counted(count, "scroll step")} ${direction(axis, requested[axis])}`);
		const position = fields(positions[axis]);
		const before = percent(position.before);
		const after = percent(position.after);
		if (before !== undefined && after !== undefined) {
			const name = `${axis === "x" ? "horizontal" : "vertical"} position`;
			// A provider may queue the write, so a read-back still at the start of an asked move does not show the
			// view stayed. Raw values: the step's `unknown` can come from the other axis.
			const unread = position.written !== position.before && position.after === position.before;
			if (step.outcome === "unknown" && unread) still.push(`${name} ${before}%`);
			else moved.push(`${name} ${before}% to ${after}%`);
		}
		const left = boundedInteger(
			evidence[axis === "x" ? "unmovedScrollX" : "unmovedScrollY"],
			MAX_SCROLL_PIXELS,
			-MAX_SCROLL_PIXELS,
		);
		if (left) unmoved.push(`${Math.abs(left)} px ${direction(axis, left)}`);
	}
	const sentences: string[] = [];
	if (notches.length) {
		const about = pixels.map(({ amount, way }) => (pixels.length > 1 ? `${amount} px ${way}` : `${amount} px`));
		sentences.push(`posted ${notches.join(" and ")} (about ${about.join(" and ")}; the app decides the distance).`);
	}
	if (stepped.length) sentences.push(`posted ${stepped.join(" and ")}; the app decides the distance.`);
	if (moved.length) sentences.push(`${moved.join(", ")}.`);
	if (still.length) sentences.push(`${still.join(", ")}; movement not confirmed.`);
	if (unmoved.length) sentences.push(`${unmoved.join(" and ")} not scrolled.`);
	if (sentences.length)
		return sentences
			.map((sentence, index) => (index ? `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}` : sentence))
			.join(" ");
	// Without any amount, say it was sent only where that is known: a stop or an uncertain delivery says its own.
	const delivered = boundedInteger(evidence.deliveredUnits, 999_999_999);
	// The macOS helper reports the refused half of a two-axis scroll in `evidence.error` alone.
	const uncertain =
		stopped ||
		step.error !== undefined ||
		evidence.error !== undefined ||
		evidence.deliveryUncertain === true ||
		evidence.deliveryUnknown === true;
	// After a stop or a doubt, one unit is the pointer move alone.
	const sent = delivered === undefined ? !uncertain : delivered > (uncertain ? 1 : 0);
	return step.outcome === "unknown" && sent ? "scroll sent; movement not confirmed." : "";
}
