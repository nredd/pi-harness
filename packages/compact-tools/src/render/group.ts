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
import { activityLine, paintBackground } from "./line.ts";
import { diffBodyLines } from "./result-text.ts";
import { buildSummary, type MemberStatus, renderMemberTitle, type Summary, targetOf } from "./summarize.ts";

const MAX_VISIBLE_BODY_LINES = 4;
const TRAILING_COUNT_RE = /^(.+?)\s+\+([1-9]\d*)$/;
/** The `4/6 done` count of a checklist title. */
const STEPS_PROGRESS_RE = /· (\d+\/\d+)(?: |$)/;
const SEPARATOR_WIDTH = 3;
const TARGET_MAX_WIDTH = 24;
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

function renderBaseLines(
	member: GroupMember,
	theme: Theme,
	width: number,
	maxLines: number,
): { lines: string[]; extra: number } {
	if (!member.state.result) return { lines: [], extra: 0 };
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
			if (lines.length > 0) return { lines, extra: prepared.extra };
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
			return { lines, extra: diffLines.length - kept.length };
		}
	}
	return { lines: trimBlank(textOf(prepared.result).split(/\r?\n/)), extra: prepared.extra };
}

function hasText(value: string | undefined): value is string {
	return Boolean(value?.trim());
}

function groupDuration(members: readonly GroupMember[]): string | undefined {
	const elapsed = runSpan(members);
	if (!Number.isFinite(elapsed) || elapsed < 1) return undefined;
	return formatDuration(elapsed);
}

function groupCounts(members: readonly GroupMember[]): string {
	const order = groupKindOrder().filter((kind) => kind !== "*");
	// Count by the configured kind that covers the call, not by the raw tool name:
	// a wildcard kind such as `mcp` then reads as one label instead of one part per
	// `mcp__<server>__<tool>`, which keeps long MCP names from crowding out the
	// target and duration. Wildcard `*` is excluded so heterogeneous activity cards
	// still list each tool family (e.g. `read 2 · bash 1`).
	const counts = new Map<string, number>();
	for (const member of members) {
		const label = matchKind(order, member.toolName) ?? member.toolName;
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	// The header already counts the whole run. Only a mixed run needs a breakdown.
	const part = (label: string, count: number) => (count === members.length ? label : `${label} ${count}`);
	const parts: string[] = [];
	for (const kind of order) {
		const count = counts.get(kind);
		if (count === undefined) continue;
		parts.push(part(kind, count));
		counts.delete(kind);
	}
	// Kinds that left `grouping.kinds` while the run was open keep their own name
	// at the end, so the parts still add up to the total.
	for (const [label, count] of counts) parts.push(part(label, count));
	return parts.join(" · ");
}

function pendingMembers(members: readonly GroupMember[]): GroupMember[] {
	return members.filter((member) => !member.restored && !isSettled(member.state));
}

const ACTION_VERBS = new Map([
	["read", "Reading"],
	["write", "Writing"],
	["edit", "Editing"],
	["ls", "Listing"],
	["grep", "Searching"],
	["find", "Finding"],
	["bash", "Running"],
	["powershell", "Running"],
]);
const ACTION_PHRASES = new Map([
	["update_steps", "Updating steps"],
	["memory_write", "Saving memory"],
]);

/** What a pending call is doing, with its target once the arguments are complete. */
function currentAction(member: GroupMember): string {
	const { toolName, context, state } = member;
	const verb = ACTION_VERBS.get(toolName);
	// Other tools take arbitrary arguments, so their name is the concise label.
	if (!verb) return ACTION_PHRASES.get(toolName) ?? `Running ${toolName}`;
	// Pi draws a row while the arguments still stream. A half-written path would flash a wrong target.
	const drafting = !state.hasResult && context?.argsComplete === false && !context.executionStarted;
	const target = drafting ? "" : memberTarget(member);
	return target ? `${verb} ${target}` : `${verb}…`;
}

/** The call to name in a growing header: the latest one executing, else the latest one queued. */
function activeMember(pending: readonly GroupMember[]): GroupMember | undefined {
	const executing = pending.filter((member) => member.context?.executionStarted || member.state.hasResult);
	return executing.at(-1) ?? pending.at(-1);
}

function groupTargets(members: readonly GroupMember[]): string[] {
	const seen = new Set<string>();
	const targets: string[] = [];
	for (const member of members) {
		const target = memberTarget(member).trim();
		if (!target || seen.has(target)) continue;
		seen.add(target);
		targets.push(target);
	}
	return targets;
}

function groupTitle(
	theme: Theme,
	group: ToolGroup,
	members: readonly GroupMember[],
	width: number,
	expanded: boolean,
): string {
	const mark = expanded ? theme.fg("accent", "▾") : theme.fg("dim", "▸");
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
	// While the run grows, the count stays put and the work in progress follows it.
	if (!expanded && failures === 0 && active) {
		const label = `▸ ${count} calls`;
		const action = `${label} · ${currentAction(active)}`;
		const fits = width >= visibleWidth(label) + ACTION_MIN_WIDTH;
		return truncateToWidth(fits ? action : label, width, "…", false);
	}
	const head = `${mark} ${theme.fg("toolTitle", theme.bold(`${count} calls`))}`;
	const dot = theme.fg("muted", " · ");
	let remaining = width - visibleWidth(head);
	// Whole sections claim the row in priority order and paint in reading order.
	const fit = (part: string): string | undefined => {
		const cells = SEPARATOR_WIDTH + visibleWidth(part);
		if (cells > remaining) return undefined;
		remaining -= cells;
		return part;
	};
	const failed = failures > 0 ? fit(theme.fg("error", `${failures} failed`)) : undefined;
	const live = pending > 0 ? fit(theme.fg("muted", pending === count ? "running…" : `${pending} running`)) : undefined;
	// Only a finished run reports its total; while it is open the header shows
	// running/pending state instead of a number that keeps changing.
	const duration = group.closed && unsettled.length === 0 ? groupDuration(members) : undefined;
	const elapsed = duration ? fit(theme.fg("muted", duration)) : undefined;
	const succeeded = failed && passed > 0 ? fit(theme.fg("success", `${passed} passed`)) : undefined;
	const kinds = fit(theme.fg("accent", theme.bold(groupCounts(members))));
	let target: string | undefined;
	const targets = groupTargets(members);
	const firstTarget = targets[0];
	if (firstTarget !== undefined) {
		const rest = targets.length - 1;
		const match = TRAILING_COUNT_RE.exec(firstTarget);
		const parsed = match ? Number(match[2]) : 0;
		let base = firstTarget;
		let extra = rest;
		if (match !== null && Number.isSafeInteger(parsed) && Number.isSafeInteger(parsed + rest)) {
			base = match[1] as string;
			extra = parsed + rest;
		}
		// The `+N` suffix stays whole: only the name gives up cells, down to a readable stub.
		const suffix = extra > 0 ? ` +${extra}` : "";
		const room = remaining - SEPARATOR_WIDTH - visibleWidth(suffix);
		const name = truncateToWidth(base, Math.min(TARGET_MAX_WIDTH, Math.max(TARGET_MIN_WIDTH, room)), "…", false);
		// Pi wraps the ellipsis in resets, so style the label after clipping.
		target = fit(theme.fg("muted", stripTerminalSequences(name) + suffix));
	}
	const sections = [head, kinds, failed, succeeded, live, target, elapsed];
	return sections.filter((section) => section !== undefined).join(dot);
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

/** The widest whole hint that fits: the invitation, then the count, then a bare `+N`. */
function overflowHint(hidden: number, width: number): string {
	const count = `… ${hidden} more ${hidden === 1 ? "line" : "lines"}`;
	const short = `+${hidden}`;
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
		const hidden = totalBodyLines - MAX_VISIBLE_BODY_LINES;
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
					const title = activityLine(this.theme, innerWidth, (available) =>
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
