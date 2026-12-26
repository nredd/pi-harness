import type { Theme, ThemeBg, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getConfig } from "../config.ts";
import {
	activeRun,
	type GroupMember,
	isHistoricalCall,
	type MemberViewCache,
	requestMemberHeadRender,
	syncStreamingGroup,
	type ToolGroup,
} from "../grouping.ts";
import { runSpan } from "../history.ts";
import { groupKindOrder, matchKind, resolvePolicy } from "../policy.ts";
import { clipRow, rowBullet, type SnapshotContext } from "../row.ts";
import { type CompactRuntime, currentRuntime, isBlockRowTool, withRuntime } from "../runtime.ts";
import { isSettled } from "../state.ts";
import { formatDuration, recordOf, textOf } from "../util.ts";
import { drawOwn, invalidateOwn, leaveRun, renderOwn } from "./block.ts";
import type { ToolRenderContext } from "./context.ts";
import { activityInk, activityLine } from "./line.ts";
import { diffBodyLines } from "./result-text.ts";
import {
	buildSummary,
	failureStats,
	type MemberStatus,
	renderMemberTitle,
	type Summary,
	targetOf,
} from "./summarize.ts";
import { type ActivityVerb, activityVerb, byWeight, countedPhrase, NEUTRAL_LIVE } from "./verbs.ts";

const MAX_VISIBLE_BODY_LINES = 4;
const TRAILING_COUNT_RE = /^(.+?)\s+\+([1-9]\d*)$/;
/** What separates a `4/6` count from the words around it. */
const COUNT_BREAK_RE = /[^\d/]+/;
const SEPARATOR_WIDTH = 3;
/** The status bullet and the space after it. */
const BULLET_WIDTH = 2;
const TARGET_MAX_WIDTH = 24;
/** A lone command or path is the whole phrase, so it may run longer than a listed name. */
const INLINE_TARGET_MAX_WIDTH = 40;
/** A name clipped below this says too little to earn its cells. */
const TARGET_MIN_WIDTH = 8;

function groupMembers(group: ToolGroup): GroupMember[] {
	return group.members.filter((member) => !member.detached);
}

function memberCwd(member: GroupMember): string {
	return member.context?.cwd ?? process.cwd();
}

function memberContext(member: GroupMember): ToolRenderContext {
	return (
		member.context ?? {
			cwd: memberCwd(member),
			isPartial: false,
			isError: member.state.isError,
			expanded: true,
			outputPad: 0,
			state: member.state,
			args: member.args,
		}
	);
}

function memberSummary(member: GroupMember, width: number): Summary {
	return buildSummary({
		toolName: member.toolName,
		args: member.args,
		state: member.state,
		context: memberContext(member),
		policy: resolvePolicy(member.toolName),
		width,
		historical: isHistoricalCall(member.id),
	});
}

/**
 * The collapsed header only needs each member's target. `targetOf` resolves and
 * relativizes paths, which is the expensive part of a header repaint, so the label
 * is cached on the member and rebuilt only when its args or cwd are replaced.
 */
function memberTarget(member: GroupMember): string {
	const cwd = memberCwd(member);
	const details = member.state.result?.details;
	const cached = member.derived;
	if (
		cached &&
		cached.args === member.args &&
		cached.cwd === cwd &&
		cached.toolName === member.toolName &&
		cached.details === details
	) {
		return cached.target;
	}
	const target = targetOf(member.toolName, member.args, cwd, recordOf(details));
	member.derived = { args: member.args, cwd, toolName: member.toolName, details, target };
	return target;
}

function memberStatus(member: GroupMember): MemberStatus {
	if (member.state.isError) return "error";
	return isSettled(member.state) ? "success" : "pending";
}

function trimBlank(lines: readonly string[]): string[] {
	const start = lines.findIndex((line) => stripTerminalSequences(line).trim().length > 0);
	if (start < 0) return [];
	const tailOffset = lines
		.slice(start)
		.reverse()
		.findIndex((line) => stripTerminalSequences(line).trim().length > 0);
	return lines.slice(start, lines.length - tailOffset);
}

/**
 * A member body is only ever shown as `MAX_VISIBLE_BODY_LINES` plus a `… N more`
 * row unless the user expanded it. Rendering a 2000-line file just to slice four
 * lines repeats on every head repaint, so collapsed bodies clip the result text
 * first and the hint counts the lines of the whole text.
 */
const BODY_CLIP_MARGIN = 8;

type MemberResult = NonNullable<GroupMember["state"]["result"]>;

/** The rows of one member body and what the hidden-line count needs beside them. */
interface BodyLines {
	lines: string[];
	/** Source lines clipped away before rendering: rows the cut body would still have drawn. */
	extra: number;
	/**
	 * Lines of the whole output, when `lines` draws them one by one. Rows say nothing
	 * about lines, since one long line wraps into many at any width. A renderer that
	 * draws something other than the text leaves no count, which reads as zero.
	 */
	source: number;
}

/** The text of a result, one entry per line of output. */
function textLines(result: MemberResult): string[] {
	return trimBlank(result.content.flatMap((part) => (part.type === "text" ? part.text.split(/\r?\n/) : [])));
}

function clippedResult(result: MemberResult, maxLines: number): { result: MemberResult; extra: number } {
	if (!Number.isFinite(maxLines)) return { result, extra: 0 };
	let budget = Math.max(0, maxLines);
	let extra = 0;
	const content: typeof result.content = [];
	// A result may carry several text blocks; clip across all of them so the total
	// body really stops after `maxLines`.
	for (const part of result.content) {
		if (part.type !== "text") {
			content.push(part);
			continue;
		}
		const lines = part.text.split(/\r?\n/);
		if (budget <= 0) {
			extra += lines.length;
			continue;
		}
		if (lines.length <= budget) {
			content.push(part);
			budget -= lines.length;
			continue;
		}
		content.push({ ...part, text: lines.slice(0, budget).join("\n") });
		extra += lines.length - budget;
		budget = 0;
	}
	return extra > 0 ? { result: { ...result, content }, extra } : { result, extra: 0 };
}

function renderBaseLines(member: GroupMember, theme: Theme, width: number, maxLines: number): BodyLines {
	if (!member.state.result) return { lines: [], extra: 0, source: 0 };
	const source = textLines(member.state.result).length;
	const prepared = clippedResult(member.state.result, maxLines + BODY_CLIP_MARGIN);
	// What may be drawn of it in a viewer: a renderer caps what it is handed, text is cut here.
	// The lines cut still count, so a body stays one which can be closed again.
	const cap = currentRuntime().capResult ?? ((result: MemberResult) => result);
	const whole = cap(member.state.result);
	const drawable = clippedResult(whole, maxLines + BODY_CLIP_MARGIN);
	const extra = drawable.extra + Math.max(0, source - textLines(whole).length);
	const base: ToolRenderers | undefined = member.base;
	// Pi's edit renderer draws no diff in a row it once drew alone and one with reverse video
	// otherwise, so a saved diff is drawn here whatever the row showed before.
	const savedDiff =
		member.toolName === "edit" &&
		!member.state.isError &&
		typeof recordOf(member.state.result.details)?.diff === "string";
	if (base?.renderResult && !savedDiff) {
		try {
			const context = {
				...memberContext(member),
				expanded: true,
				outputPad: 0,
				lastComponent: undefined,
			} as never;
			const component = base.renderResult(
				prepared.result as never,
				{ expanded: true, isPartial: false },
				theme,
				context,
			) as Component;
			const lines = trimBlank(component.render(Math.max(1, width)));
			// A host renderer that cannot read this tool's result shape draws an empty
			// block here too; fall through to the text instead of leaving the body blank.
			if (lines.length > 0) {
				// Fewer rows than the lines handed over: the renderer drew something else.
				const drawsText = lines.length >= textLines(cap(prepared.result)).length;
				return { lines, extra, source: drawsText ? source : 0 };
			}
		} catch {
			// Fall through to plain result text.
		}
	}
	// Pi's edit tool keeps the diff in `details` and only returns a summary line as text,
	// so its grouped body is drawn from the diff payload. Clip it like the text path:
	// collapsed bodies only ever show a handful of rows.
	const diffLines = diffBodyLines(prepared.result, theme);
	if (diffLines) {
		const limit = maxLines + BODY_CLIP_MARGIN;
		const kept = Number.isFinite(limit) ? diffLines.slice(0, limit) : diffLines;
		const lines = trimBlank(kept);
		if (lines.length > 0) {
			const hidden = diffLines.length - kept.length;
			return { lines, extra: hidden, source: lines.length + hidden };
		}
	}
	return { lines: trimBlank(textOf(drawable.result).split(/\r?\n/)), extra, source };
}

/** Whether a painted line carries `count` as a whole token, whatever words surround it. */
function showsCount(line: string, count: string): boolean {
	return stripTerminalSequences(line).split(COUNT_BREAK_RE).includes(count);
}

function groupDuration(members: readonly GroupMember[]): string | undefined {
	const elapsed = runSpan(members);
	if (!Number.isFinite(elapsed) || elapsed < 1) return undefined;
	return formatDuration(elapsed);
}

/** The calls of one tool family in a run, and the distinct things they acted on. */
interface Phrase {
	verb: ActivityVerb;
	count: number;
	targets: string[];
	/** `Read 3 files`: what the phrase says when its targets do not fit. */
	text: string;
	shown: boolean;
}

/** The configured kinds that give the tools they cover a label of their own. */
function namedKinds(): string[] {
	return groupKindOrder().filter((kind) => kind !== "*");
}

/**
 * One phrase per tool family: the family with the most calls first, changes ahead
 * on a tie, and bookkeeping such as checklist updates last. A wildcard kind
 * such as `mcp` reads as one label instead of one phrase per `mcp__<server>__<tool>`,
 * which keeps long MCP names from crowding out the rest of the sentence.
 */
function groupPhrases(members: readonly GroupMember[]): Phrase[] {
	const order = namedKinds();
	const phrases = new Map<string, Phrase>();
	for (const member of members) {
		const verb = activityVerb(member.toolName, matchKind(order, member.toolName));
		let phrase = phrases.get(verb.id);
		if (!phrase) {
			phrase = { verb, count: 0, targets: [], text: "", shown: false };
			phrases.set(verb.id, phrase);
		}
		phrase.count++;
		const target = memberTarget(member).trim();
		if (target && !phrase.targets.includes(target)) phrase.targets.push(target);
	}
	const sorted = [...phrases.values()].sort(byWeight);
	for (const phrase of sorted) phrase.text = countedPhrase(phrase.verb, phrase.count);
	return sorted;
}

/**
 * A phrase with what it acted on, when `room` more cells hold its name: whole, or
 * with `clip` down to a readable stub. One call names its target directly, as in
 * `Ran npm test`. Several list the first and count the rest, as in
 * `Read 3 files (notes.md, +2)`. The count stays whole: only the name gives up cells.
 */
function phraseWithTarget(phrase: Phrase, room: number, clip: boolean): string | undefined {
	const [first] = phrase.targets;
	if (first === undefined) return undefined;
	const inline = phrase.count === 1 && !phrase.verb.fixed;
	let base = first;
	let extra = phrase.targets.length - 1;
	const match = TRAILING_COUNT_RE.exec(first);
	const parsed = match ? Number(match[2]) : 0;
	if (!inline && match !== null && Number.isSafeInteger(parsed) && Number.isSafeInteger(parsed + extra)) {
		base = match[1] as string;
		extra += parsed;
	}
	const open = inline ? `${phrase.verb.past} ` : `${phrase.text} (`;
	const close = inline ? "" : `${extra > 0 ? `, +${extra}` : ""})`;
	const nameRoom = room + visibleWidth(phrase.text) - visibleWidth(open) - visibleWidth(close);
	const whole = Math.min(inline ? INLINE_TARGET_MAX_WIDTH : TARGET_MAX_WIDTH, visibleWidth(base));
	if (nameRoom < (clip ? Math.min(TARGET_MIN_WIDTH, whole) : whole)) return undefined;
	// Pi wraps the ellipsis in resets, so the caller styles the phrase after clipping.
	return open + stripTerminalSequences(truncateToWidth(base, Math.min(whole, nameRoom), "…", false)) + close;
}

function pendingMembers(members: readonly GroupMember[]): GroupMember[] {
	return members.filter((member) => !member.restored && !isSettled(member.state));
}

/**
 * What a pending call is doing, with its target once the arguments are complete,
 * when `room` cells hold the verb whole. A narrower row cuts the target, so with
 * no cell to spare for that ellipsis the verb stands alone.
 */
function currentAction(member: GroupMember, room: number): string | undefined {
	const { toolName, context, state } = member;
	// The call in flight reads under the same label as its phrase once the run settles.
	const verb = activityVerb(toolName, matchKind(namedKinds(), toolName));
	// A tool outside the table reads `Using <name>`: the name is what that verb acts on.
	const word = verb.name === undefined ? verb.live : NEUTRAL_LIVE;
	const wordWidth = visibleWidth(word);
	if (room < wordWidth) return undefined;
	if (room === wordWidth) return word;
	// Pi draws a row while the arguments still stream. A half-written path would flash a wrong target.
	const drafting = !state.hasResult && context?.argsComplete === false && !context.executionStarted;
	// A fixed phrase is complete, and other tools take arbitrary arguments.
	const target = verb.name ?? (verb.fixed || drafting ? "" : memberTarget(member));
	const text = target ? `${word} ${target}` : verb.fixed ? word : `${word}…`;
	if (visibleWidth(text) <= room) return text;
	// The cut lands in the target. A space is not left hanging before the ellipsis.
	return `${stripTerminalSequences(truncateToWidth(text, room - 1, "")).trimEnd()}…`;
}

/** The call to name in a growing header: the latest one executing, else the latest one queued. */
function activeMember(pending: readonly GroupMember[]): GroupMember | undefined {
	const executing = pending.filter((member) => member.context?.executionStarted || member.state.hasResult);
	return executing.at(-1) ?? pending.at(-1);
}

function groupTitle(
	theme: Theme,
	group: ToolGroup,
	members: readonly GroupMember[],
	width: number,
	expanded: boolean,
): string {
	const count = members.length;
	const unsettled = pendingMembers(members);
	const running = group.closed ? [] : unsettled;
	const pending = running.length;
	const active = activeMember(running);
	// Only a quiet row sits on the transcript background. A card is a tinted block.
	const ink = activityInk(theme, !expanded);
	// While the run grows, the count stays put and the work in progress follows it.
	if (!expanded && active) {
		const label = `${count} calls`;
		const action = currentAction(active, width - BULLET_WIDTH - visibleWidth(label) - SEPARATOR_WIDTH);
		const doing = action === undefined ? "" : ink.detail(` · ${action}`);
		return clipRow(`${rowBullet(theme, "live")} ${ink.verb(label)}${doing}`, width);
	}
	const failures = members.filter((member) => member.state.isError);
	const tone = unsettled.length > 0 ? "live" : failures.length === count ? "failed" : "done";
	const mark = expanded ? theme.fg("accent", "▾") : rowBullet(theme, tone);
	let remaining = width - BULLET_WIDTH;
	// Whole sections claim the row in priority order and paint in reading order.
	const fit = (part: string): string | undefined => {
		const cells = SEPARATOR_WIDTH + visibleWidth(part);
		if (cells > remaining) return undefined;
		remaining -= cells;
		return part;
	};
	const phrases = groupPhrases(members);
	// The leading phrase always shows: a sentence needs its first verb. A run always has
	// one, so an `if` on it would add a branch that no run can take.
	for (const phrase of phrases.slice(0, 1)) {
		remaining -= visibleWidth(phrase.text);
		phrase.shown = true;
	}
	// Failures claim their cells first: without them only the bullet could tell, and it stays green in a mixed run.
	const [failure] = failures;
	const failed =
		failure && fit(ink.detail(count === 1 ? failureStats(memberSummary(failure, width)) : `${failures.length} failed`));
	const live = pending > 0 ? fit(ink.detail(pending === count ? "running…" : `${pending} running`)) : undefined;
	// Only a finished run reports its total; while it is open the header shows
	// running/pending state instead of a number that keeps changing.
	const duration = group.closed && unsettled.length === 0 ? groupDuration(members) : undefined;
	const elapsed = duration ? fit(ink.detail(duration)) : undefined;
	// Every family is named before any of them lists what it acted on. The sentence
	// ends at the first family that does not fit, so it never skips to a lesser one.
	let sentenceOpen = true;
	for (const phrase of phrases.slice(1)) {
		sentenceOpen = sentenceOpen && fit(phrase.text) !== undefined;
		phrase.shown = sentenceOpen;
	}
	const shown = phrases.filter((phrase) => phrase.shown);
	// A name that fits whole comes before a clipped one, so a long path cannot starve a short command.
	const named = new Map<Phrase, string>();
	for (const clip of [false, true]) {
		for (const phrase of shown) {
			const text = named.has(phrase) ? undefined : phraseWithTarget(phrase, remaining, clip);
			if (text === undefined) continue;
			remaining -= visibleWidth(text) - visibleWidth(phrase.text);
			named.set(phrase, text);
		}
	}
	const sentence = shown.map((phrase) => {
		const text = named.get(phrase) ?? phrase.text;
		return ink.verb(phrase.verb.past) + ink.detail(text.slice(phrase.verb.past.length));
	});
	const sections = [...sentence, failed, live, elapsed].filter((section) => section !== undefined);
	return clipRow(`${mark} ${sections.join(ink.detail(" · "))}`, width);
}

function memberBackground(member: GroupMember): ThemeBg {
	if (member.state.isError) return "toolErrorBg";
	if (!isSettled(member.state)) return "toolPendingBg";
	return "toolSuccessBg";
}

function groupBackground(members: readonly GroupMember[]): ThemeBg {
	let pending = false;
	for (const member of members) {
		const token = memberBackground(member);
		if (token === "toolErrorBg") return token;
		if (token === "toolPendingBg") pending = true;
	}
	return pending ? "toolPendingBg" : "toolSuccessBg";
}

/**
 * The widest whole hint that fits: the invitation, then the count, then a bare `+N`,
 * then a lone ellipsis. A number is never cut, since `+1…` would name another count.
 * A body cut inside its last wrapped line hides no whole line, so it shows no number.
 */
function overflowHint(hidden: number, width: number): string {
	const counted = hidden > 0;
	const count = counted ? `… ${hidden} more ${hidden === 1 ? "line" : "lines"}` : "… more";
	const hints = [`${count} · click to expand`, count, ...(counted ? [`+${hidden}`] : [])];
	return hints.find((text) => visibleWidth(text) <= width) ?? "…";
}

function paintRow(
	theme: Theme,
	background: ThemeBg,
	line: string,
	prefix: string,
	innerWidth: number,
	width: number,
): string {
	const content = clipRow(line, innerWidth, "…", true);
	return theme.bg(background, clipRow(`${prefix}${content}`, width, "…", true));
}

/**
 * Painted rows for one member, reused across head repaints. Every input the rows
 * read is part of the signature: the result wrapper is rebuilt per frame and a
 * streaming result mutates its content array in place, so comparing the wrapper
 * by identity already invalidates a row midway through a stream.
 */
function memberView(
	member: GroupMember,
	theme: Theme,
	width: number,
	pad: number,
	background: ThemeBg,
	bodyExpanded: boolean,
): MemberViewCache {
	const config = getConfig();
	const cwd = memberCwd(member);
	const live = !isSettled(member.state);
	const cache = live ? undefined : member.viewCache;
	if (
		cache &&
		cache.theme === theme &&
		cache.width === width &&
		cache.pad === pad &&
		cache.background === background &&
		cache.toolName === member.toolName &&
		cache.args === member.args &&
		cache.cwd === cwd &&
		cache.base === member.base &&
		cache.result === member.state.result &&
		cache.hasResult === member.state.hasResult &&
		cache.isPartial === member.state.isPartial &&
		cache.isError === member.state.isError &&
		cache.bodyExpanded === bodyExpanded &&
		cache.config === config
	) {
		return cache;
	}

	const innerWidth = Math.max(1, width - pad * 2);
	const prefix = " ".repeat(Math.max(0, pad));
	const lines: string[] = [];
	const targets: number[] = [];
	const body = renderBaseLines(
		member,
		theme,
		Math.max(1, innerWidth - 4),
		bodyExpanded ? Number.POSITIVE_INFINITY : MAX_VISIBLE_BODY_LINES,
	);
	// Reserve the disclosure cells before fitting the title: dropping a heading below
	// must not widen it and change what it shows.
	const reserve = body.lines.length + body.extra > MAX_VISIBLE_BODY_LINES ? 2 : 0;
	const titleWidth = Math.max(1, innerWidth - 2 - reserve);
	const summary = memberSummary(member, titleWidth);
	const title = renderMemberTitle(theme, summary, titleWidth, memberStatus(member));
	// A checklist result opens with a heading that counts the steps done. When the fitted
	// title already shows that count, the heading only repeats it and costs a step its
	// preview row. The count comes from the call, so the heading's wording is free to change.
	const [heading] = body.lines;
	if (summary.checklist && heading !== undefined && body.lines.length > 1) {
		const count = `${summary.checklist.done}/${summary.checklist.total}`;
		if (showsCount(heading, count)) {
			// The rows under this heading are the steps of the call, one line each. The
			// result text is a sentence for the model and holds none of them.
			body.source = summary.checklist.total + 1;
			if (showsCount(title, count)) {
				body.lines.shift();
				body.source--;
			}
		}
	}
	const totalBodyLines = body.lines.length + body.extra;
	const truncated = totalBodyLines > MAX_VISIBLE_BODY_LINES;
	const marker = truncated ? `${theme.fg(bodyExpanded ? "accent" : "dim", bodyExpanded ? "▾" : "▸")} ` : "";
	lines.push(paintRow(theme, background, `  ${marker}${title}`, prefix, innerWidth, width));
	if (truncated) targets.push(0);

	const visibleBody = truncated && !bodyExpanded ? body.lines.slice(0, MAX_VISIBLE_BODY_LINES) : body.lines;
	for (const line of visibleBody) {
		lines.push(paintRow(theme, background, `    ${line}`, prefix, innerWidth, width));
	}
	if (truncated && !bodyExpanded) {
		// Four rows show at most four lines, so this never exceeds what is really hidden.
		const hidden = body.source - MAX_VISIBLE_BODY_LINES;
		lines.push(
			paintRow(
				theme,
				background,
				`    ${theme.fg("muted", overflowHint(hidden, innerWidth - 4))}`,
				prefix,
				innerWidth,
				width,
			),
		);
		targets.push(lines.length - 1);
	}

	const view: MemberViewCache = {
		theme,
		width,
		pad,
		background,
		toolName: member.toolName,
		args: member.args,
		cwd,
		base: member.base,
		result: member.state.result,
		hasResult: member.state.hasResult,
		isPartial: member.state.isPartial,
		isError: member.state.isError,
		bodyExpanded,
		config,
		lines,
		targets,
	};
	member.viewCache = live ? undefined : view;
	return view;
}

type BlockSegment = { kind: "compact"; members: GroupMember[] } | { kind: "row"; member: GroupMember };

function isBlockRowMember(member: GroupMember): boolean {
	return isBlockRowTool(member.toolName) && Boolean(member.base?.renderCall || member.base?.renderResult);
}

function partitionMembers(members: readonly GroupMember[]): BlockSegment[] {
	const segments: BlockSegment[] = [];
	for (const member of members) {
		if (isBlockRowMember(member)) {
			segments.push({ kind: "row", member });
			continue;
		}
		const previous = segments[segments.length - 1];
		if (previous?.kind === "compact") {
			previous.members.push(member);
		} else {
			segments.push({ kind: "compact", members: [member] });
		}
	}
	return segments;
}

function renderBlockMemberLines(
	member: GroupMember,
	theme: Theme,
	width: number,
	expanded: boolean,
	pad: number,
	runtime: CompactRuntime,
): string[] {
	const base = member.base as ToolRenderers;
	const baseCtx = member.context;
	const memberInvalidate = () => {
		withRuntime(runtime, () => {
			requestMemberHeadRender(member);
		});
		baseCtx?.invalidate?.();
	};
	const callCtx: ToolRenderContext & SnapshotContext = baseCtx
		? { ...baseCtx, blockMember: true, expanded, outputPad: pad, invalidate: memberInvalidate }
		: {
				blockMember: true,
				cwd: process.cwd(),
				isPartial: Boolean(member.state.isPartial),
				isError: member.state.isError,
				expanded,
				outputPad: pad,
				toolCallId: member.id,
				state: {},
				args: member.args,
				invalidate: memberInvalidate,
			};
	const { state } = member;
	const { renderCall, renderResult } = base;
	try {
		const callComp =
			renderCall &&
			drawOwn(state, "call", callCtx, (context) => renderCall(member.args, theme, context as never) as Component);
		const result = state.hasResult ? state.result : undefined;
		const resultComp =
			renderResult && result !== undefined
				? drawOwn(
						state,
						"result",
						callCtx,
						(context) =>
							renderResult(
								result,
								{ expanded, isPartial: Boolean(state.isPartial) },
								theme,
								context as never,
							) as Component,
					)
				: undefined;
		const lines: string[] = [];
		if (callComp) lines.push(...renderOwn(state, "call", callComp, width));
		if (resultComp) lines.push(...renderOwn(state, "result", resultComp, width));
		return lines;
	} catch (error) {
		// The member's own row has no rows until it is repainted, so it shows from the next frame.
		leaveRun(member, state, error);
		return [];
	}
}

/** Collapsible activity card component rendered by the head member of a {@link ToolGroup}. */
export class GroupCard implements Component {
	private readonly rowTargets = new Map<number, GroupMember>();
	private readonly group: ToolGroup;
	private readonly theme: Theme;
	private readonly expanded: boolean;
	private readonly pad: number;
	private readonly onInvalidate?: () => void;
	private readonly head?: GroupMember;
	private readonly runtime: CompactRuntime;

	constructor(
		group: ToolGroup,
		theme: Theme,
		expanded: boolean,
		pad = 0,
		onInvalidate?: () => void,
		head?: GroupMember,
	) {
		this.group = group;
		this.theme = theme;
		this.expanded = expanded;
		this.pad = pad;
		this.onInvalidate = onInvalidate;
		this.head = head;
		this.runtime = currentRuntime();
	}

	render(width: number): readonly string[] {
		return withRuntime(this.runtime, () => {
			// Pi can insert an entry above a paused stream with no message event.
			syncStreamingGroup(this.group);
			const members = this.head ? activeRun(this.head) : groupMembers(this.group);
			this.rowTargets.clear();
			if (members.length < 2) return [];
			const innerWidth = Math.max(1, width - this.pad * 2);
			const prefix = " ".repeat(Math.max(0, this.pad));
			const painted = (line: string, background: ThemeBg) =>
				paintRow(this.theme, background, line, prefix, innerWidth, width);
			const segments = partitionMembers(members);

			if (!this.expanded) {
				for (const member of members) member.bodyExpanded = false;
				const lines: string[] = [];
				for (const segment of segments) {
					if (segment.kind === "row") {
						lines.push(...renderBlockMemberLines(segment.member, this.theme, width, false, this.pad, this.runtime));
						continue;
					}
					const title = activityLine(innerWidth, (available) =>
						groupTitle(this.theme, this.group, segment.members, available, false),
					);
					lines.push(clipRow(`${prefix}${title}`, width, "…", true));
				}
				return lines;
			}

			const lines: string[] = [];
			for (const segment of segments) {
				if (segment.kind === "row") {
					lines.push(...renderBlockMemberLines(segment.member, this.theme, width, true, this.pad, this.runtime));
					continue;
				}
				if (segments.length === 1 || segment.members.length >= 2) {
					lines.push(
						painted(
							groupTitle(this.theme, this.group, segment.members, innerWidth, true),
							groupBackground(segment.members),
						),
					);
				}
				for (const member of segment.members) {
					const background = memberBackground(member);
					// One member's rows are cached whole: a repaint caused by another member's
					// result must not re-render, re-clip and re-trim every body in the run.
					const view = memberView(member, this.theme, width, this.pad, background, Boolean(member.bodyExpanded));
					const base = lines.length;
					for (const line of view.lines) lines.push(line);
					for (const offset of view.targets) this.rowTargets.set(base + offset, member);
				}
			}
			return lines;
		});
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const member = this.rowTargets.get(event.y);
		if (!member) return undefined;
		member.bodyExpanded = !member.bodyExpanded;
		this.onInvalidate?.();
		return { handled: true };
	}

	invalidate(): void {
		this.rowTargets.clear();
		// This is the head's row. The other members' rows do the same for theirs.
		const { head } = this;
		withRuntime(this.runtime, () => {
			if (head && isBlockRowTool(head.toolName)) invalidateOwn(head);
		});
	}
}
