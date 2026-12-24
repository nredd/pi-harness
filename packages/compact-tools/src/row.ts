/**
 * The look of a quiet transcript row, shared with the packages that draw their own tool rows.
 * Other packages may import it as `@nredd/pi-compact-tools/row`; `./transcript.ts` is the only other such module.
 * It must not import any other module of this package: consumers bundle this file alone.
 * Nothing here reads the escape sequences stock Pi writes: rows are measured and cut through its public width utilities.
 *
 * Quiet-row invariant for tools registered via {@link BLOCK_ROWS_QUERY_EVENT}:
 * - No vertical padding (`paddingY: 0` and no leading or trailing blank lines).
 * - Renders correctly inside another component (`GroupCard` calls the tool's base `renderCall`
 *   and `renderResult` directly and flattens their lines into one painted block).
 * - Repaints only through `context.invalidate` (never by mutating another component or writing
 *   directly to the terminal), so the block head can pick up live updates.
 */
import type { Component } from "@earendil-works/pi-tui";
import { getOsc8LinkAtColumn, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

/** Narrower rows give the indent back to the text. */
const INDENT_MIN_WIDTH = 32;

/** How a row stands: still working, settled, failed, or without an outcome to show. */
export type RowTone = "live" | "done" | "failed" | "idle";

/** The one theme call a bullet needs, so any theme with these colors fits. */
export interface RowInk {
	fg(color: "muted" | "success" | "error" | "dim", text: string): string;
}

/** The mark of a failed row that keeps its own wording, so the failure reads without color. */
export function failureMark(theme: RowInk): string {
	return theme.fg("error", "\u2717");
}

/** The status bullet that leads a quiet row. It is the only colored cell of one. */
export function rowBullet(theme: RowInk, tone: RowTone): string {
	if (tone === "live") return theme.fg("muted", "○");
	return theme.fg(tone === "done" ? "success" : tone === "failed" ? "error" : "dim", "●");
}

/** The indent of a quiet row inside its padding, so every status bullet shares one column. */
export function rowIndent(width: number): string {
	return width >= INDENT_MIN_WIDTH ? "  " : "";
}

/** `child` behind the quiet indent, rendered at the width that is left. */
export function indentedRow(child: Component): Component {
	return {
		render: (width: number) => {
			const indent = rowIndent(width);
			return child.render(width - indent.length).map((line) => indent + line);
		},
		invalidate: () => child.invalidate(),
	};
}

/**
 * Ends every text style a cut can leave open. Unlike the full reset stock truncation writes,
 * it leaves the background alone, so a clipped row keeps its block through the right edge.
 */
const PLAIN_TEXT = "\u001b[22;23;24;25;27;28;29;39m";
/** Ends a hyperlink that a cut left open. */
const LINK_END = "\u001b]8;;\u001b\\";

/**
 * Fit styled `text` into `width` columns, ending in `ellipsis` when it is cut. The ellipsis and
 * anything written after it start in plain text on whatever background the row already has.
 * `pad` fills the row to `width` with spaces.
 */
export function clipRow(text: string, width: number, ellipsis = "…", pad = false): string {
	if (width <= 0) return "";
	const textWidth = visibleWidth(text);
	if (textWidth <= width) return pad ? text + " ".repeat(width - textWidth) : text;
	const room = width - visibleWidth(ellipsis);
	const kept = sliceByColumn(text, 0, room, true);
	const keptWidth = visibleWidth(kept);
	const link = keptWidth > 0 && getOsc8LinkAtColumn(text, keptWidth - 1) ? LINK_END : "";
	const end = room < 0 ? sliceByColumn(ellipsis, 0, width, true) : ellipsis;
	const clipped = `${kept}${PLAIN_TEXT}${link}${end}`;
	return pad ? clipped + " ".repeat(width - keptWidth - visibleWidth(end)) : clipped;
}

/** The part of a `renderCall` context that tells an export snapshot from a live row. */
export interface SnapshotContext {
	/** compact-tools is drawing a block-row tool live, not the stock HTML exporter. */
	blockMember?: true;
	executionStarted?: boolean;
	argsComplete?: boolean;
	isPartial?: boolean;
	lastComponent?: unknown;
}

/**
 * Whether stock Pi is rendering this call for `/export` instead of the live transcript.
 * The exporter renders each saved call once, as started with complete arguments and no result,
 * and passes no earlier component. A live row is first rendered before it starts and keeps its
 * component from then on. A compact block member can also be painted without a previous
 * component, so compact-tools marks every live draw it makes for a block-row tool. Ask only in `renderCall`:
 * the first streamed result of a live row carries the same flags, and the exporter renders
 * results under another context. A caller that needs the answer there records it in the row state.
 */
export function isExportCall(context: SnapshotContext | undefined): boolean {
	return Boolean(
		context?.executionStarted &&
			!context.blockMember &&
			context.argsComplete &&
			context.isPartial &&
			!context.lastComponent,
	);
}

/**
 * Cross-extension event channel (`pi.events`) on which `@nredd/pi-compact-tools` discovers
 * custom-rendered tools whose quiet rows can join a painted activity block.
 *
 * Consumers that do not bundle this file may copy the string literal and structural types.
 */
export const BLOCK_ROWS_QUERY_EVENT = "pi-harness:block-rows:v1:query";

/** Context passed to a block-row tool's `joinable` predicate, live or during history replay. */
export interface BlockRowJoinContext {
	toolName: string;
	toolCallId?: string;
	args?: unknown;
	isError: boolean;
	isPartial?: boolean;
	expanded?: boolean;
	result?: { content?: readonly unknown[]; details?: unknown };
	state?: unknown;
}

/**
 * Predicate returning `true` only while the tool's row is quiet (running or complete without
 * error, images, export-snapshot rendering, or pending approval UI). Failed or image-carrying
 * rows stay detached so errors remain prominent.
 */
export type BlockRowJoinable = (context: BlockRowJoinContext) => boolean;

/** Payload emitted on {@link BLOCK_ROWS_QUERY_EVENT}. */
export interface BlockRowsQuery {
	version: 1;
	register(toolName: string, joinable: BlockRowJoinable): void;
}

/** Narrow an untrusted `pi.events` payload to a v1 {@link BlockRowsQuery}. */
export function isBlockRowsQuery(value: unknown): value is BlockRowsQuery {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<BlockRowsQuery>;
	return candidate.version === 1 && typeof candidate.register === "function";
}
