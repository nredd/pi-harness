import type {
	AgentToolResult,
	Theme,
	ThemeBg,
	ToolRendererResolver,
	ToolRenderers,
	ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Text } from "@earendil-works/pi-tui";
import {
	activeGroup,
	attachMember,
	beginTool,
	type GroupMember,
	isGroupHead,
	isHistoricalCall,
	isInterruptedCall,
	memberOf,
	noteResult,
	requestHeadRender,
	requestMemberHeadRender,
	setMemberSuspended,
	syncTranscriptBoundaries,
	trackRenderedRow,
} from "../grouping.ts";
import { resolvePolicy } from "../policy.ts";
import { isExportCall, type RowTone, rowIndent } from "../row.ts";
import { type CompactRuntime, currentRuntime, getBlockRowJoinable, isBlockRowTool, withRuntime } from "../runtime.ts";
import { isSettled, type RowState, rowState } from "../state.ts";
import { lendLast, markCompactRenderers, unwrapCompactRenderers } from "../transcript.ts";
import { recordOf, textOf } from "../util.ts";
import { type BlockPart, drawOwn, invalidateOwn, leaveRun } from "./block.ts";
import type { ToolRenderContext } from "./context.ts";
import { Frame } from "./frame.ts";
import { GroupCard } from "./group.ts";
import { EmptyFallback, Guarded, GuardedInvalidate } from "./guard.ts";
import { activityLine, CompactLines } from "./line.ts";
import { NoInverse } from "./no-inverse.ts";
import { resultTextLines } from "./result-text.ts";
import { buildSummary, renderActivityTitle, renderPreviewLines, renderTitleLine } from "./summarize.ts";
import { Zero } from "./zero.ts";

const ZERO = new Zero();

function isFailed(context: ToolRenderContext, state: RowState): boolean {
	return context.isError || state.isError;
}

/** The tint of an expanded card, an export snapshot and a `preview` or `diff` row that did not fail. */
function backgroundToken(context: ToolRenderContext, state: RowState): ThemeBg {
	// The shared state is authoritative: a paint closure may still hold the context
	// of an earlier frame, and a streaming result must not look finished.
	if (isFailed(context, state)) return "toolErrorBg";
	if (!isSettled(state)) return "toolPendingBg";
	return "toolSuccessBg";
}

/**
 * A collapsed `compact` call is a quiet sentence, and so is a failed one in any density.
 * Its tone says whether it settled, failed, still runs, or was restored without a result.
 * The call of an interrupted turn is none: Pi reports the interruption only on its row.
 */
function quietTone(
	context: ToolRenderContext,
	state: RowState,
	policy: ReturnType<typeof resolvePolicy>,
): RowTone | undefined {
	if (isFailed(context, state)) return isInterruptedCall(context.toolCallId) ? undefined : "failed";
	if (policy.density !== "compact") return undefined;
	if (isSettled(state)) return "done";
	return !state.hasResult && isHistoricalCall(context.toolCallId) ? "idle" : "live";
}

/**
 * The paint of a collapsed transcript row. A failed row and a `compact` one are on the page,
 * so only a `preview` or `diff` row that did not fail has a block.
 */
function collapsedPaint(
	theme: Theme,
	context: ToolRenderContext,
	state: RowState,
	policy: ReturnType<typeof resolvePolicy>,
): (text: string) => string {
	return (text) =>
		isFailed(context, state) || policy.density === "compact" ? text : theme.bg(backgroundToken(context, state), text);
}

function innerContext(
	context: ToolRenderContext,
	expanded: boolean,
	lastComponent: Component | undefined,
	outputPad: number,
): ToolRenderContext {
	return {
		...context,
		expanded,
		outputPad,
		lastComponent,
	};
}

function hasDiffBody(text: string): boolean {
	for (const line of text.split(/\r?\n/)) {
		if (line.startsWith("+") || line.startsWith("-")) return true;
	}
	return false;
}

function editEmphasis(toolName: string, component: Component): Component {
	return toolName === "edit" ? new NoInverse(component) : component;
}

function callBase(
	base: ToolRenderers | undefined,
	args: unknown,
	theme: Theme,
	context: ToolRenderContext,
	state: RowState,
	expanded: boolean,
	outputPad = 0,
): Component | undefined {
	const renderCall = base?.renderCall;
	if (!renderCall) return undefined;
	try {
		return lendLast(innerContext(context, expanded, state.callBase, outputPad), (own) =>
			renderCall(args as never, theme, own as never),
		);
	} catch {
		return undefined;
	}
}

function resultBase(
	base: ToolRenderers | undefined,
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: ToolRenderContext,
	state: RowState,
	outputPad: number,
): Component | undefined {
	const renderResult = base?.renderResult;
	if (!renderResult) return undefined;
	try {
		return lendLast(innerContext(context, true, state.resultBase, outputPad), (own) =>
			renderResult(result as never, { ...options, expanded: true }, theme, own as never),
		);
	} catch {
		return undefined;
	}
}

function fallbackResult(
	result: AgentToolResult<unknown>,
	theme: Theme,
	padX: number,
	runtime: CompactRuntime,
): Component {
	return new Text(resultTextLines(runtime.capResult?.(result) ?? result, theme).join("\n"), padX, 0);
}

function previewRows(
	theme: Theme,
	summary: ReturnType<typeof buildSummary>,
	width: number,
	policy: ReturnType<typeof resolvePolicy>,
	isError: boolean,
	indent: string,
): string[] {
	if (policy.density !== "preview" && policy.density !== "diff" && !isError) return [];
	// Below 50 columns a row must stay a title plus at most one preview
	// line; a two-line edit diff would otherwise eat half a phone-width row.
	const previews = renderPreviewLines(theme, summary, width);
	return (width < 50 ? previews.slice(0, 1) : previews).map((preview) => `${indent}${preview}`);
}

function collapsedRowLines(
	theme: Theme,
	summary: ReturnType<typeof buildSummary>,
	width: number,
	policy: ReturnType<typeof resolvePolicy>,
	isError: boolean,
	quiet: RowTone | undefined,
): string[] {
	if (quiet) return [activityLine(width, (available) => renderActivityTitle(theme, summary, available, quiet))];
	// An interrupted call keeps its own title and preview, at the indent of the quiet rows around it.
	const indent = isError ? rowIndent(width) : "";
	return [
		indent + renderTitleLine(theme, summary, width - indent.length, false, isError, width),
		...previewRows(theme, summary, width, policy, isError, `${indent}  `),
	];
}

function exportCollapsedLines(
	theme: Theme,
	summary: ReturnType<typeof buildSummary>,
	width: number,
	policy: ReturnType<typeof resolvePolicy>,
	isError: boolean,
): string[] {
	const badge = summary.status === "success" ? theme.fg("success", "✓") : "";
	const head = [badge, summary.stats ? theme.fg("muted", summary.stats) : ""].filter(Boolean).join(" ");
	const previews = previewRows(theme, summary, width, policy, isError, "");
	if (head) return [head, ...previews];
	if (previews.length > 0) return previews;
	return [isError ? theme.fg("error", "✗ failed") : theme.fg("success", "✓")];
}

/** Draw one part of a row that Pi asks for. */
function drawRow(runtime: CompactRuntime, context: ToolRenderContext, draw: () => Component): Component {
	return lendLast(context, () => withRuntime(runtime, draw));
}

function createCompactRenderers(toolName: string, base: ToolRenderers | undefined): ToolRenderers {
	const runtime = currentRuntime();
	const selfShell = base?.renderShell === "self";
	const policy = () => resolvePolicy(toolName);
	const renderers: ToolRenderers = {
		renderShell: "self",
		renderCall(args, theme, context) {
			return drawRow(runtime, context, () => {
				const state = rowState(context);
				if (isExportCall(context)) state.exportSnapshot = true;
				if (state.exportSnapshot) {
					// /export renders renderCall(..., isPartial=true) into .tool-header before
					// renderResult(). Paint a settled title-only header (no toolPendingBg, no
					// "searching…"/"running…" status) and leave live grouping/callbacks untouched.
					const currentPolicy = policy();
					return new CompactLines(
						(width) =>
							withRuntime(runtime, () => [
								renderTitleLine(
									theme,
									buildSummary({
										toolName,
										args,
										state,
										context,
										policy: currentPolicy,
										width,
										historical: true,
									}),
									width,
									false,
									state.isError,
								),
							]),
						(text) => text,
						context.outputPad,
					);
				}

				const member = bindRowMember(toolName, args, state, context, base);

				const group = activeGroup(member);
				if (group) {
					if (!isGroupHead(member)) return ZERO;
					return new GroupCard(group, theme, context.expanded, context.outputPad, () => context.invalidate(), member);
				}

				const paint = (text: string) => theme.bg(backgroundToken(context, state), text);
				const currentPolicy = policy();
				const summarize = (width: number) =>
					buildSummary({
						toolName,
						args,
						state,
						context,
						policy: currentPolicy,
						width,
						historical: isHistoricalCall(context.toolCallId),
					});
				if (context.expanded) {
					const baseCall = callBase(base, args, theme, context, state, true, selfShell ? context.outputPad : 0);
					state.callBase = baseCall;
					// The built-in edit renderer is self-framed: it already owns padding and background.
					// Reusing it verbatim keeps expanded output pixel-identical to native Pi, except for
					// the diff emphasis: Pi paints changed words with reverse video, which becomes a
					// saturated red/green block in the terminal. NoInverse turns that into bold text.
					if (selfShell && baseCall) {
						return editEmphasis(toolName, new GuardedInvalidate(baseCall, state));
					}
					const inner = baseCall
						? new GuardedInvalidate(baseCall, state)
						: new CompactLines(
								(width) =>
									withRuntime(runtime, () => [renderTitleLine(theme, summarize(width), width, true, state.isError)]),
								(text) => text,
								0,
							);
					return new Frame(editEmphasis(toolName, inner), paint, false, () => false, context.outputPad);
				}

				// The built-in edit renderer computes its diff preview asynchronously. Keep its
				// component alive even while collapsed so that preview can appear without a result.
				if (toolName === "edit" && base?.renderCall) {
					state.callBase = callBase(base, args, theme, context, state, false) ?? state.callBase;
				}

				return new CompactLines(
					(width) =>
						withRuntime(runtime, () => {
							if (state.hasResult) state.renderedWithResult = true;
							const quiet = quietTone(context, state, currentPolicy);
							const failed = isFailed(context, state);
							return collapsedRowLines(theme, summarize(width), width, currentPolicy, failed, quiet);
						}),
					collapsedPaint(theme, context, state, currentPolicy),
					context.outputPad,
				);
			});
		},
		renderResult(result, options, theme, context) {
			return drawRow(runtime, context, () => {
				const state = rowState(context);
				const member = state.exportSnapshot ? undefined : memberOf(context.toolCallId);
				attachMember(member, base, state, context);
				const previous = state.result;
				const partial = context.isPartial === true;
				const changed =
					!state.hasResult ||
					!previous ||
					previous.content !== result.content ||
					previous.details !== result.details ||
					state.isError !== context.isError ||
					state.isPartial !== partial;
				state.hasResult = true;
				state.isError = context.isError;
				state.isPartial = partial;
				state.result = result;
				state.renderedWithResult = false;

				const hasImage = result.content.some((part) => part.type === "image");
				const interrupted = isInterruptedCall(context.toolCallId);
				// A regroup rebinds a row that already shows its image or interruption.
				if (changed || ((hasImage || interrupted) && member?.group)) {
					noteResult(member, hasImage, interrupted);
				}

				const group = activeGroup(member);
				if (group) return ZERO;

				if (context.expanded) {
					const padX = selfShell ? 1 : 0;
					const rendered =
						resultBase(base, result, options, theme, context, state, selfShell ? context.outputPad : 0) ??
						fallbackResult(result, theme, padX, runtime);
					// A host renderer that cannot read the tool's result shape returns an empty
					// component instead of undefined. Keep its tree, but show the text.
					// `state.resultBase` must stay the host's own component: Pi's renderers reuse
					// `lastComponent` and call setters on it, so handing them the wrapper on the
					// next repaint would break their update path.
					const text = textOf(result);
					const previewOwnsBody = typeof recordOf(result.details)?.diff === "string" && !hasDiffBody(text);
					state.resultBase = rendered;
					const held = new GuardedInvalidate(rendered, state);
					const inner =
						!selfShell && base?.renderResult && text.trim() && !previewOwnsBody
							? new EmptyFallback(held, () => fallbackResult(result, theme, padX, runtime))
							: held;
					if (selfShell && base?.renderResult) {
						return editEmphasis(toolName, inner);
					}
					return new Frame(
						editEmphasis(toolName, inner),
						(text) => theme.bg(backgroundToken(context, state), text),
						false,
						() => false,
						context.outputPad,
					);
				}

				const currentPolicy = policy();
				const collapsed = collapsedPaint(theme, context, state, currentPolicy);
				// Interactive TUI repaints renderCall with the result and returns [] here;
				// non-repainting snapshots like /export render the compact collapsed row once.
				return new CompactLines(
					(width) =>
						withRuntime(runtime, () => {
							if (state.renderedWithResult) return [];
							const summary = buildSummary({
								toolName,
								args: context.args,
								state,
								context,
								policy: currentPolicy,
								width,
								historical: isHistoricalCall(context.toolCallId) || state.exportSnapshot === true,
							});
							return state.exportSnapshot
								? exportCollapsedLines(theme, summary, width, currentPolicy, state.isError)
								: collapsedRowLines(
										theme,
										summary,
										width,
										currentPolicy,
										isFailed(context, state),
										quietTone(context, state, currentPolicy),
									);
						}),
					// An export snapshot keeps its block: the page has no transcript rhythm to match.
					(text) => (state.exportSnapshot ? theme.bg(backgroundToken(context, state), text) : collapsed(text)),
					context.outputPad,
				);
			});
		},
	};
	markCompactRenderers(renderers, base);
	return renderers;
}

function bindRowMember(
	toolName: string,
	args: unknown,
	state: RowState,
	context: ToolRenderContext,
	base: ToolRenderers | undefined,
) {
	if (!context.lastComponent) {
		syncTranscriptBoundaries();
	}
	const id = context.toolCallId as string;
	trackRenderedRow(id, context.invalidate);
	const member = memberOf(id) ?? (context.lastComponent ? undefined : beginTool(id, toolName, args));
	if (member && args !== undefined && member.args !== args) member.args = args;
	attachMember(member, base, state, context);
	state.startedAt ??= Date.now();
	return member;
}

function checkBlockRowJoinable(toolName: string, args: unknown, state: RowState, context: ToolRenderContext): boolean {
	const joinable = getBlockRowJoinable(toolName);
	// A regroup rebuilds the runs, and a call whose tool threw must not be drawn by one again.
	if (!joinable || state.threw) return false;
	return joinable({
		toolName,
		toolCallId: context.toolCallId,
		args,
		isError: context.isError,
		isPartial: context.isPartial,
		expanded: context.expanded,
		result: state.hasResult ? state.result : undefined,
		state: context.state,
	});
}

/**
 * One part of a block-row tool on the row Pi draws for it. What this throws, Pi catches and draws
 * its own fallback for. A part the tool does not draw stays empty until the other one throws,
 * since Pi's fallback for the row has both.
 */
function ownRowPart(
	runtime: CompactRuntime,
	part: BlockPart,
	member: GroupMember | undefined,
	context: ToolRenderContext,
	render: ((context: ToolRenderContext) => Component) | undefined,
): Component {
	const state = rowState(context);
	// The exporter guards what it draws, and keeps its own components.
	if (state.exportSnapshot) return render ? render(context) : ZERO;
	const broken = state[`${part}Broken`];
	if (broken) throw broken.cause;
	if (!render) {
		if (state.threw) throw state.threw.cause;
		return ZERO;
	}
	// Leaving a run repaints its rows, but not a row in none, and the other part may be drawn already.
	const leave = (error: unknown) => {
		withRuntime(runtime, () => leaveRun(member, state, error));
		queueMicrotask(() => context.invalidate?.());
	};
	try {
		const component = drawOwn(state, part, context, render);
		return new Guarded(component, state, (error) => {
			state[`${part}Broken`] = { cause: error };
			leave(error);
		});
	} catch (error) {
		// Only the first time: repainting a row whose renderer always throws would not end.
		if (!state.threw) leave(error);
		throw error;
	}
}

function createBlockRowRenderers(toolName: string, base: ToolRenderers): ToolRenderers {
	const runtime = currentRuntime();
	const renderers: ToolRenderers = {
		renderShell: base.renderShell ?? "self",
		renderCall(args, theme, context) {
			return drawRow(runtime, context, () => {
				const state = rowState(context);
				// Pi forgets the component of a row whose renderer threw, as the exporter passes none.
				const exportSnapshot = !state.threw && isExportCall(context);
				if (exportSnapshot) state.exportSnapshot = true;
				const member = exportSnapshot ? undefined : bindRowMember(toolName, args, state, context, base);
				if (member) {
					setMemberSuspended(member, !checkBlockRowJoinable(toolName, args, state, context));
				}
				const group = activeGroup(member);
				if (member && group) {
					if (isGroupHead(member)) {
						return new GroupCard(group, theme, context.expanded, context.outputPad, () => context.invalidate(), member);
					}
					requestHeadRender(group);
					return new Zero(() => withRuntime(runtime, () => invalidateOwn(member)));
				}
				const { renderCall } = base;
				return ownRowPart(
					runtime,
					"call",
					member,
					context,
					renderCall && ((own) => renderCall(args, theme, own as never) as Component),
				);
			});
		},
		renderResult(result, options, theme, context) {
			return drawRow(runtime, context, () => {
				const state = rowState(context);
				const member = state.exportSnapshot ? undefined : memberOf(context.toolCallId);
				attachMember(member, base, state, context);
				const previous = state.result;
				const partial = context.isPartial === true;
				const changed =
					!state.hasResult ||
					!previous ||
					previous.content !== result.content ||
					previous.details !== result.details ||
					state.isError !== context.isError ||
					state.isPartial !== partial;
				state.hasResult = true;
				state.isError = context.isError;
				state.isPartial = partial;
				state.result = result;
				state.renderedWithResult = false;

				const hasImage = result.content.some((part) => part.type === "image");
				const joinable = checkBlockRowJoinable(toolName, context.args ?? member?.args, state, context);
				const permanentBlock = hasImage || context.isError || (!joinable && !partial && !context.expanded);
				if (member && !permanentBlock) {
					setMemberSuspended(member, !joinable);
				}
				if (changed || permanentBlock) {
					noteResult(member, hasImage, permanentBlock);
				}

				const group = activeGroup(member);
				if (group) {
					const memberInvalidate = () => {
						withRuntime(runtime, () => {
							requestMemberHeadRender(member);
						});
						context.invalidate();
					};
					// The card draws the result. The tool still sees it on its row, as without a run.
					const { renderResult } = base;
					if (renderResult) {
						try {
							drawOwn(
								state,
								"result",
								{ ...context, invalidate: memberInvalidate },
								(own) => renderResult(result, options, theme, own) as Component,
							);
						} catch (error) {
							leaveRun(member, state, error);
							throw error;
						}
					}
					return ZERO;
				}

				const { renderResult } = base;
				return ownRowPart(
					runtime,
					"result",
					member,
					context,
					renderResult && ((own) => renderResult(result, options, theme, own as never) as Component),
				);
			});
		},
	};
	markCompactRenderers(renderers, base);
	return renderers;
}

/** Tool renderer resolver that wraps non-native tools with compact collapsed rows and grouping. */
export const compactToolsResolver: ToolRendererResolver = (toolName, next) => {
	const base = next();
	if (resolvePolicy(toolName).density === "native") return base;
	// Only a marked renderer unwraps to something else, so this one is compact already.
	if (unwrapCompactRenderers(base, undefined) !== base) return base;
	if (isBlockRowTool(toolName) && base && (base.renderCall || base.renderResult)) {
		return createBlockRowRenderers(toolName, base);
	}
	return createCompactRenderers(toolName, base);
};
