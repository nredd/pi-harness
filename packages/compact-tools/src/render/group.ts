import type { Theme, ThemeBg, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getConfig } from "../config.ts";
import {
	type GroupMember,
	isHistoricalCall,
	type MemberViewCache,
	syncStreamingGroup,
	type ToolGroup,
} from "../grouping.ts";
import { runSpan } from "../history.ts";
import { groupKindOrder, matchKind, resolvePolicy } from "../policy.ts";
import { type CompactRuntime, currentRuntime, withRuntime } from "../runtime.ts";
import { isSettled } from "../state.ts";
import { formatDuration, recordOf, textOf } from "../util.ts";
import type { ToolRenderContext } from "./context.ts";
import { activityBullet, activityInk, activityLine, paintBackground } from "./line.ts";
import { diffBodyLines } from "./result-text.ts";
import { buildSummary, type MemberStatus, renderMemberTitle, type Summary, targetOf } from "./summarize.ts";
import { type ActivityVerb, activityVerb, byWeight, countedPhrase } from "./verbs.ts";

const MAX_VISIBLE_BODY_LINES = 4;
const TRAILING_COUNT_RE = /^(.+?)\s+\+([1-9]\d*)$/;
/** The `4/6 done` count of a checklist title. */
const STEPS_PROGRESS_RE = /· (\d+\/\d+)(?: |$)/;
const SEPARATOR_WIDTH = 3;
/** The status bullet and the space after it. */
const BULLET_WIDTH = 2;
const TARGET_MAX_WIDTH = 24;
/** A lone command or path is the whole phrase, so it may run longer than a listed name. */
const INLINE_TARGET_MAX_WIDTH = 40;
/** A name clipped below this says too little to earn its cells. */
const TARGET_MIN_WIDTH = 8;
/** Room for ` · Running…`, below which a clipped action says nothing. */
const ACTION_MIN_WIDTH = 11;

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
 * first; the clipped line count is added back to keep the overflow number exact.
 */
const BODY_CLIP_MARGIN = 8;
/**
 * Wide enough that a host renderer wraps nothing: its row count at this width is
 * the number of lines it drew, whatever the terminal width.
 */
const UNWRAPPED_WIDTH = 4096;

/** The rows of one member body and what the hidden-line count needs beside them. */
interface BodyLines {
	lines: string[];
	/** Source lines clipped away before rendering. */
	extra: number;
	/** Rows in `lines` that only exist because a longer line wrapped. */
	wrapped: number;
}

function clippedResult(
	result: NonNullable<GroupMember["state"]["result"]>,
	maxLines: number,
): { result: NonNullable<GroupMember["state"]["result"]>; extra: number } {
	if (!Number.isFinite(maxLines)) return { result, extra: 0 };
	let budget = Math.max(0, maxLines);
	let extra = 0;
	const content: typeof result.content = [];
	// A result may carry several text blocks; clip across all of them so the total
	// body really stops after `maxLines` and the overflow count stays exact.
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
	if (!member.state.result) return { lines: [], extra: 0, wrapped: 0 };
	const prepared = clippedResult(member.state.result, maxLines + BODY_CLIP_MARGIN);
	const base: ToolRenderers | undefined = member.base;
	if (base?.renderResult) {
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
				// Wrapping decides whether the body is cut, never how many lines the hint
				// reports hidden: a wrapped row is not a line of the output.
				const drawn = lines.length > maxLines ? trimBlank(component.render(UNWRAPPED_WIDTH)).length : lines.length;
				return { lines, extra: prepared.extra, wrapped: Math.max(0, lines.length - drawn) };
			}
		} catch {
			// Fall through to plain result text.
		}
	}
	// Pi's edit renderer keeps the diff in `details` and only returns a summary line,
	// so a grouped edit has no body unless the diff payload is drawn here. Clip it like
	// the text path: collapsed bodies only ever show a handful of rows.
	const diffLines = diffBodyLines(prepared.result, theme);
	if (diffLines) {
		const limit = maxLines + BODY_CLIP_MARGIN;
		const kept = Number.isFinite(limit) ? diffLines.slice(0, limit) : diffLines;
		const lines = trimBlank(kept);
		if (lines.length > 0) {
			return { lines, extra: diffLines.length - kept.length, wrapped: 0 };
		}
	}
	return { lines: trimBlank(textOf(prepared.result).split(/\r?\n/)), extra: prepared.extra, wrapped: 0 };
}

function hasText(value: string | undefined): value is string {
	return Boolean(value?.trim());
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

/**
 * One phrase per tool family: the family with the most calls first, changes ahead
 * on a tie, and bookkeeping such as checklist updates last. A wildcard kind
 * such as `mcp` reads as one label instead of one phrase per `mcp__<server>__<tool>`,
 * which keeps long MCP names from crowding out the rest of the sentence.
 */
function groupPhrases(members: readonly GroupMember[]): Phrase[] {
	const order = groupKindOrder().filter((kind) => kind !== "*");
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

/** What a pending call is doing, with its target once the arguments are complete. */
function currentAction(member: GroupMember): string {
	const { toolName, context, state } = member;
	const verb = activityVerb(toolName);
	// A fixed phrase is complete, and other tools take arbitrary arguments.
	if (verb.fixed) return verb.live;
	// Pi draws a row while the arguments still stream. A half-written path would flash a wrong target.
	const drafting = !state.hasResult && context?.argsComplete === false && !context.executionStarted;
	const target = drafting ? "" : memberTarget(member);
	return target ? `${verb.live} ${target}` : `${verb.live}…`;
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
	let failures = 0;
	let passed = 0;
	for (const member of members) {
		if (member.state.isError) failures++;
		else if (isSettled(member.state)) passed++;
	}
	const unsettled = pendingMembers(members);
	const running = group.closed ? [] : unsettled;
	const pending = running.length;
	const active = activeMember(running);
	// Only a quiet row sits on the transcript background. A card or a failure is a tinted block.
	const ink = activityInk(theme, !expanded && failures === 0);
	// While the run grows, the count stays put and the work in progress follows it.
	if (!expanded && failures === 0 && active) {
		const label = `${count} calls`;
		const fits = width >= BULLET_WIDTH + visibleWidth(label) + ACTION_MIN_WIDTH;
		const action = fits ? ink.detail(` · ${currentAction(active)}`) : "";
		return truncateToWidth(`${activityBullet(theme, "live")} ${ink.verb(label)}${action}`, width, "…", false);
	}
	const tone = failures > 0 ? "failed" : unsettled.length > 0 ? "live" : "done";
	const mark = expanded ? theme.fg("accent", "▾") : activityBullet(theme, tone);
	let remaining = width - BULLET_WIDTH;
	// Whole sections claim the row in priority order and paint in reading order.
	const fit = (part: string): string | undefined => {
		const cells = SEPARATOR_WIDTH + visibleWidth(part);
		if (cells > remaining) return undefined;
		remaining -= cells;
		return part;
	};
	const phrases = groupPhrases(members);
	const failed = failures > 0 ? theme.fg("error", `${failures} failed`) : undefined;
	for (const phrase of phrases.slice(0, 1)) {
		if (failed) {
			// A failure outranks the sentence: a row too narrow for both shows it alone.
			remaining -= visibleWidth(failed);
			phrase.shown = fit(phrase.text) !== undefined;
		} else {
			// The leading phrase always shows: a sentence needs its first verb.
			remaining -= visibleWidth(phrase.text);
			phrase.shown = true;
		}
	}
	const live = pending > 0 ? fit(ink.detail(pending === count ? "running…" : `${pending} running`)) : undefined;
	// Only a finished run reports its total; while it is open the header shows
	// running/pending state instead of a number that keeps changing.
	const duration = group.closed && unsettled.length === 0 ? groupDuration(members) : undefined;
	const elapsed = duration ? fit(ink.detail(duration)) : undefined;
	const succeeded = failed && passed > 0 ? fit(theme.fg("success", `${passed} passed`)) : undefined;
	// Every family is named before any of them lists what it acted on. The sentence
	// ends at the first family that does not fit, so it never skips to a lesser one.
	let room = true;
	for (const phrase of phrases.slice(1)) {
		room = room && fit(phrase.text) !== undefined;
		phrase.shown = room;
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
	const sections = [...sentence, failed, succeeded, live, elapsed].filter((section) => section !== undefined);
	return truncateToWidth(`${mark} ${sections.join(ink.detail(" · "))}`, width, "…", false);
}

function groupErrorLine(theme: Theme, members: readonly GroupMember[], width: number): string | undefined {
	const failed = members.find((member) => member.state.isError);
	if (!failed) return undefined;
	const summary = memberSummary(failed, width);
	const detail = hasText(summary.preview) ? summary.preview : "failed";
	const target = hasText(summary.target) ? `${failed.toolName} ${summary.target}` : failed.toolName;
	return truncateToWidth(theme.fg("error", `✗ ${target} · ${detail}`), width, "…", false);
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
 * The widest whole hint that fits: the invitation, then the count, then a bare `+N`.
 * A body cut inside its last wrapped line hides no whole line, so it shows no number.
 */
function overflowHint(hidden: number, width: number): string {
	const counted = hidden > 0;
	const count = counted ? `… ${hidden} more ${hidden === 1 ? "line" : "lines"}` : "… more";
	const short = counted ? `+${hidden}` : "…";
	return [`${count} · click to expand`, count].find((text) => visibleWidth(text) <= width) ?? short;
}

function paintRow(
	theme: Theme,
	background: ThemeBg,
	line: string,
	prefix: string,
	innerWidth: number,
	width: number,
): string {
	const content = truncateToWidth(line, innerWidth, "…", true);
	return paintBackground(theme, background, truncateToWidth(`${prefix}${content}`, width, "…", true));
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
	const cache = member.viewCache;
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
	const title = renderMemberTitle(theme, memberSummary(member, titleWidth), titleWidth, memberStatus(member));
	// A checklist result opens with `Steps [4/6]`. When the fitted title already shows
	// that count, the heading only repeats it and costs a step its preview row.
	const [heading] = body.lines;
	if (member.toolName === "update_steps" && heading !== undefined && body.lines.length > 1) {
		const progress = STEPS_PROGRESS_RE.exec(stripTerminalSequences(title));
		if (progress && stripTerminalSequences(heading).trim() === `Steps [${progress[1]}]`) body.lines.shift();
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
		const hidden = totalBodyLines - body.wrapped - MAX_VISIBLE_BODY_LINES;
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
	member.viewCache = view;
	return view;
}

/** Collapsible activity card component rendered by the head member of a {@link ToolGroup}. */
export class GroupCard implements Component {
	private readonly rowTargets = new Map<number, GroupMember>();
	private readonly group: ToolGroup;
	private readonly theme: Theme;
	private readonly expanded: boolean;
	private readonly pad: number;
	private readonly onInvalidate?: () => void;
	private readonly runtime: CompactRuntime;

	constructor(group: ToolGroup, theme: Theme, expanded: boolean, pad = 0, onInvalidate?: () => void) {
		this.group = group;
		this.theme = theme;
		this.expanded = expanded;
		this.pad = pad;
		this.onInvalidate = onInvalidate;
		this.runtime = currentRuntime();
	}

	render(width: number): readonly string[] {
		return withRuntime(this.runtime, () => {
			// Pi can insert an entry above a paused stream with no message event.
			syncStreamingGroup(this.group);
			const members = groupMembers(this.group);
			this.rowTargets.clear();
			if (members.length < 2) return [];
			const innerWidth = Math.max(1, width - this.pad * 2);
			const prefix = " ".repeat(Math.max(0, this.pad));
			const groupBg = groupBackground(members);
			const painted = (line: string, background: ThemeBg) =>
				paintRow(this.theme, background, line, prefix, innerWidth, width);
			const transparent = () => truncateToWidth(`${prefix}${" ".repeat(innerWidth)}`, width, "…", true);

			if (!this.expanded) {
				for (const member of members) member.bodyExpanded = false;
				const error = groupErrorLine(this.theme, members, innerWidth);
				if (error === undefined) {
					const title = activityLine(innerWidth, (available) =>
						groupTitle(this.theme, this.group, members, available, false),
					);
					return [truncateToWidth(`${prefix}${title}`, width, "…", true)];
				}
				return [
					painted(groupTitle(this.theme, this.group, members, innerWidth, false), groupBg),
					painted(`  ${error}`, groupBg),
				];
			}

			const lines: string[] = [painted(groupTitle(this.theme, this.group, members, innerWidth, true), groupBg)];
			for (const member of members) {
				const background = memberBackground(member);
				// One member's rows are cached whole: a repaint caused by another member's
				// result must not re-render, re-clip and re-trim every body in the run.
				const view = memberView(member, this.theme, width, this.pad, background, Boolean(member.bodyExpanded));
				const base = lines.length;
				for (const line of view.lines) lines.push(line);
				for (const offset of view.targets) this.rowTargets.set(base + offset, member);
			}
			// Match the native expanded shell's bottom padding without adding a top blank:
			// Pi already inserts one transparent spacer above every self-rendered row.
			// Keep this spacer transparent; painting it with the group error color reads as an empty failed row.
			lines.push(transparent());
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
	}
}
