import type { SessionEntry, Theme, ThemeBg, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { planImageDetach } from "./detach.ts";
import { messageBreaksGroup, planHistoricalGroups } from "./history.ts";
import { isGroupKind } from "./policy.ts";
import type { ToolRenderContext } from "./render/context.ts";
import { isSettled, type RowState } from "./state.ts";

/**
 * A consecutive run of exploration tools. Only the first member (the head) paints;
 * every other member renders zero rows so Pi's self-shell path returns [] and the
 * whole row, including its fixed spacer, disappears.
 */
export interface ToolGroup {
	id: number;
	members: GroupMember[];
	startedAt: number;
	endedAt?: number;
	closed: boolean;
}

export interface GroupMember {
	id: string;
	toolName: string;
	args: unknown;
	startedAt: number;
	base?: ToolRenderers;
	state: RowState;
	context?: ToolRenderContext;
	invalidate?: () => void;
	group?: ToolGroup;
	detached: boolean;
	hasImage: boolean;
	/** Expanded-group-only: the member's long body is expanded on demand. */
	bodyExpanded?: boolean;
	/** Painted rows for one member, reused while nothing they depend on changed. */
	viewCache?: MemberViewCache;
	/** Derived title label, reused by the collapsed header while args/cwd hold. */
	derived?: MemberDerived;
}

/**
 * One member's painted rows. A group head repaints on every result, so without this
 * every frame re-rendered (and re-trimmed) every member body. The signature holds
 * the exact inputs the rows depend on; all of them are compared by identity or
 * value, so a streaming result (new `content` array per frame) always misses.
 */
export interface MemberViewCache {
	theme: Theme;
	width: number;
	pad: number;
	background: ThemeBg;
	toolName: string;
	args: unknown;
	cwd: string;
	base: ToolRenderers | undefined;
	result: RowState["result"];
	hasResult: boolean;
	isPartial: boolean | undefined;
	isError: boolean;
	bodyExpanded: boolean;
	config: unknown;
	lines: string[];
	/** Row offsets inside `lines` that toggle the body. */
	targets: number[];
}

export interface MemberDerived {
	args: unknown;
	cwd: string;
	toolName: string;
	target: string;
}

export interface GroupingEvent {
	toolCallId?: string;
	toolName?: string;
	args?: unknown;
	message?: unknown;
	/** Set when another tool made this call through `ctx.executeTool()`. */
	parentToolCallId?: string;
}

export interface GroupingHost {
	on(event: string, handler: (event: GroupingEvent) => void): unknown;
}

const members = new Map<string, GroupMember>();
/**
 * Ids that belong to the transcript Pi restored. Rendering one of those rows again
 * (settings toggles repaint every row, `/reload` re-renders the chat) is not a new
 * tool call: it may only reuse its seeded group, never start or join a live run.
 */
const historicalIds = new Set<string>();
const scheduledGroups = new Set<ToolGroup>();
const scheduledMembers = new Set<string>();
const headScheduled = new Set<ToolGroup>();
/**
 * Every row our renderers painted, grouped or standalone. Grouping only needs
 * group members, but a density change must also repaint standalone rows; without
 * this registry those rows keep their old layout until the session is reloaded.
 */
const renderedRows = new Map<string, () => void>();
let currentGroup: ToolGroup | undefined;
let nextGroupId = 1;
/** The message whose text already closed the current run (see message_update). */
let breakingMessage: unknown;

function makeMember(id: string, toolName: string, args: unknown, startedAt = Date.now()): GroupMember {
	return {
		id,
		toolName,
		args,
		startedAt,
		state: { hasResult: false, isError: false },
		detached: false,
		hasImage: false,
	};
}

export interface HistoricalSeedOptions {
	/**
	 * Reuse already-rendered members instead of clearing the registry. Pi rebuilds
	 * the transcript before session_start on /reload, so rebinding those members
	 * is the only way to correct groups without asking Pi to redraw the chat.
	 */
	preserveMembers?: boolean;
}

/**
 * Seed the registry from the compacted history Pi is about to render. Only
 * complete runs are materialized; every other historical call is recorded in
 * `historicalIds`, so beginTool() renders it standalone instead of folding it
 * into a new run.
 */
export function seedHistoricalGroups(entries: readonly SessionEntry[], options: HistoricalSeedOptions = {}): void {
	const plan = planHistoricalGroups(entries);
	let existing: Map<string, GroupMember> | undefined;

	if (options.preserveMembers) {
		existing = new Map(members);
		currentGroup = undefined;
		breakingMessage = undefined;
		for (const member of members.values()) {
			member.group = undefined;
			member.detached = false;
			member.bodyExpanded = false;
		}
	} else {
		resetGrouping();
	}

	for (const seed of plan.groups) {
		const group: ToolGroup = {
			id: nextGroupId++,
			members: [],
			startedAt: seed.startedAt,
			endedAt: seed.endedAt,
			closed: true,
		};

		for (const seedMember of seed.members) {
			const member =
				existing?.get(seedMember.id) ??
				makeMember(seedMember.id, seedMember.toolName, seedMember.args, seedMember.startedAt);
			member.toolName = seedMember.toolName;
			member.group = group;
			member.detached = false;
			member.args = seedMember.args;
			member.startedAt = seedMember.startedAt;
			group.members.push(member);
			members.set(member.id, member);
		}
	}

	historicalIds.clear();
	for (const id of plan.toolCallIds) historicalIds.add(id);
	for (const id of renderedRows.keys()) {
		if (!plan.toolCallIds.has(id)) renderedRows.delete(id);
	}

	if (existing) {
		// A preserved registry can still hold rows from an earlier rebuild whose
		// message was compacted away. Drop them so repeated /reload stays bounded.
		for (const id of existing.keys()) {
			if (!plan.toolCallIds.has(id)) members.delete(id);
		}
		for (const [id, member] of existing) {
			if (members.has(id)) member.invalidate?.();
		}
	}
}

function scheduleInvalidate(member: GroupMember | undefined): void {
	if (!member?.invalidate) return;
	// Dedupe per member, not per group: repainting one member of a group must not
	// swallow the repaint another member (image detach, seed rebind) still needs.
	if (scheduledMembers.has(member.id)) return;
	scheduledMembers.add(member.id);
	queueMicrotask(() => {
		scheduledMembers.delete(member.id);
		member.invalidate?.();
	});
}

/**
 * Repaint every member: needed when membership itself changed (image detach,
 * seed rebind), because a row that just left a group must fall back to a
 * standalone row and a row that just joined must become zero rows.
 */
function requestGroupRender(group: ToolGroup | undefined): void {
	if (!group || group.members.length < 2) return;
	scheduleGroupInvalidate(group);
}

/**
 * Only the head paints the card, so a new result or a new member repaints one row
 * instead of every member. Hidden members read as zero rows either way, which
 * keeps a long run at O(n) repaints instead of O(n²).
 */
function requestHeadRender(group: ToolGroup | undefined): void {
	if (!group || group.members.length < 2) return;
	const head = group.members[0];
	if (!head || scheduledGroups.has(group) || headScheduled.has(group)) return;
	headScheduled.add(group);
	queueMicrotask(() => {
		headScheduled.delete(group);
		if (head.group === group) head.invalidate?.();
	});
}

function scheduleGroupInvalidate(group: ToolGroup): void {
	if (scheduledGroups.has(group)) return;
	scheduledGroups.add(group);
	queueMicrotask(() => {
		scheduledGroups.delete(group);
		for (const member of group.members) {
			if (member.group === group) member.invalidate?.();
		}
	});
}

/**
 * Register a tool call at start or first render. Groupable tools join the current
 * run; any other tool closes it. Idempotent for renderers called more than once.
 */
export function beginTool(toolCallId: string, toolName: string, args: unknown): GroupMember | undefined {
	const existing = members.get(toolCallId);
	if (existing) {
		if (args !== undefined) existing.args = args;
		return existing;
	}

	// A restored row repaints through renderCall again (settings toggles walk every
	// chat child); it must keep rendering standalone or in its seeded group instead of
	// being adopted by whatever live run happens to be open.
	if (historicalIds.has(toolCallId)) return undefined;

	if (!isGroupKind(toolName)) {
		closeGroup();
		return undefined;
	}

	if (!currentGroup || currentGroup.closed) {
		currentGroup = {
			id: nextGroupId++,
			members: [],
			startedAt: Date.now(),
			closed: false,
		};
	}

	const group = currentGroup;
	const member = makeMember(toolCallId, toolName, args);
	member.group = group;
	group.members.push(member);
	group.endedAt = undefined;
	members.set(toolCallId, member);
	requestHeadRender(group);
	return member;
}

export function memberOf(toolCallId: string): GroupMember | undefined {
	return members.get(toolCallId);
}

/**
 * Whether any row has already registered. Pi can render the transcript before
 * session_start (resume/switch/session_tree), so seeding must rebind those live
 * members instead of clearing a registry that is still holding on-screen rows.
 */
export function hasRegisteredMembers(): boolean {
	return members.size > 0;
}

/** Remember the repaint callback of every row our compact renderers paint. */
export function trackRenderedRow(toolCallId: string, invalidate: (() => void) | undefined): void {
	if (!invalidate) return;
	renderedRows.set(toolCallId, invalidate);
}

/**
 * Repaint all rows that still use our renderers. Density changes inside
 * compact/preview/diff are layout-only and safe to apply immediately; a native
 * round-trip is not, because Pi fixed the renderer when it created the row.
 */
export function repaintRenderedRows(): void {
	for (const invalidate of renderedRows.values()) invalidate();
}

/** Shutdown hook: rows are gone, so their closures must not keep the session alive. */
export function clearRenderedRows(): void {
	renderedRows.clear();
}

/**
 * True for a row Pi restored from the transcript rather than a live call. Restored
 * rows never get `setArgsComplete()`, so their `argsComplete` stays false forever
 * and must not be mistaken for "arguments still streaming".
 */
export function isHistoricalCall(toolCallId: string | undefined): boolean {
	return toolCallId !== undefined && historicalIds.has(toolCallId);
}

export function attachMember(
	member: GroupMember | undefined,
	base: ToolRenderers | undefined,
	state: RowState,
	context: ToolRenderContext,
): void {
	if (!member) return;
	member.base = base;
	member.state = state;
	member.context = context;
	member.invalidate = context.invalidate;
}

export function activeGroup(member: GroupMember | undefined): ToolGroup | undefined {
	if (!member || member.detached) return undefined;
	const group = member.group;
	if (!group || group.members.length < 2) return undefined;
	return group;
}

export function isGroupHead(member: GroupMember | undefined): boolean {
	const group = activeGroup(member);
	return Boolean(group && group.members[0] === member);
}

export function isHiddenMember(member: GroupMember | undefined): boolean {
	const group = activeGroup(member);
	return Boolean(group && group.members[0] !== member);
}

export function noteResult(member: GroupMember | undefined, hasImage: boolean): void {
	if (!member) return;
	if (hasImage) {
		member.hasImage = true;
		detachFrom(member);
		return;
	}
	const group = member.group;
	if (!group) return;
	// A streaming result that is not settled yet must not freeze the run's end time.
	if (group.endedAt === undefined && group.members.every((candidate) => isSettled(candidate.state))) {
		group.endedAt = Date.now();
	}
	requestHeadRender(group);
}

export function closeGroup(): void {
	const group = currentGroup;
	if (!group) return;
	group.closed = true;
	currentGroup = undefined;
	// A closed run hides "running" and may now show its final duration, so the
	// header has to repaint even though no new result arrived.
	requestHeadRender(group);
}

/**
 * Images are appended by the host outside renderers, so a zero-row member could
 * still leak an image. Detach the image member itself, keep a valid prefix, and
 * let later members form a fresh group when there are at least two of them.
 */
export function detachFrom(member: GroupMember): void {
	const group = member.group;
	if (!group) return;
	const detach = planImageDetach(group.members, group.members.indexOf(member));
	if (!detach) return;

	const wasCurrent = currentGroup === group;
	removeMember(detach.image);
	group.members = [...detach.prefix];
	if (!detach.keepPrefix) {
		for (const candidate of group.members) removeMember(candidate);
	}
	if (group.endedAt === undefined && group.members.every((candidate) => isSettled(candidate.state))) {
		group.endedAt = Date.now();
	}
	group.closed = true;

	let next: ToolGroup | undefined;
	if (detach.keepRest) {
		const rest = [...detach.rest];
		next = {
			id: nextGroupId++,
			members: rest,
			startedAt: rest.slice(0, 1).reduce((_, candidate) => candidate.startedAt, group.startedAt),
			endedAt: rest.every((candidate) => isSettled(candidate.state)) ? Date.now() : undefined,
			closed: !wasCurrent,
		};
		for (const candidate of rest) {
			candidate.group = next;
			candidate.detached = false;
			scheduleInvalidate(candidate);
		}
	} else {
		for (const candidate of detach.rest) removeMember(candidate);
	}

	requestGroupRender(group);
	requestGroupRender(next);
	if (wasCurrent) currentGroup = next;
}

/** Turn a member back into a standalone row and repaint it on its own. */
function removeMember(member: GroupMember): void {
	member.group = undefined;
	member.detached = true;
	member.viewCache = undefined;
	scheduleInvalidate(member);
}

export interface ResetGroupingOptions {
	/** Repaint the removed rows so they fall back to standalone display. */
	repaint?: boolean;
}

export interface TranscriptSource {
	buildContextEntries(): readonly SessionEntry[];
}

/**
 * Apply a grouping change to rows that are already on screen. Clearing the
 * registry alone would leave restored groups as standalone rows forever (a
 * repaint never re-registers a member), so prefer rebuilding from the transcript.
 */
export function regroupFromTranscript(source?: TranscriptSource): void {
	let entries: readonly SessionEntry[] | undefined;
	try {
		entries = source?.buildContextEntries();
	} catch {
		// A failed transcript read must not leave the rows in their old grouping:
		// fall back to a clean reset, which at least renders standalone rows.
		entries = undefined;
	}
	if (entries) seedHistoricalGroups(entries);
	else resetGrouping();
}

export function resetGrouping(options: ResetGroupingOptions = {}): void {
	const stale = [...members.values()];
	// Clear first: repainting while the map still holds the old members would bind
	// those rows back to detached members and make the reset look like a no-op.
	members.clear();
	historicalIds.clear();
	scheduledGroups.clear();
	scheduledMembers.clear();
	headScheduled.clear();
	currentGroup = undefined;
	nextGroupId = 1;
	breakingMessage = undefined;
	if (stale.length === 0) return;
	// Drop the painted rows before an optional repaint: the members are already
	// unreachable, and a shutdown reset should not keep their strings alive.
	for (const member of stale) member.viewCache = undefined;
	if (options.repaint === false) return;
	queueMicrotask(() => {
		for (const member of stale) member.invalidate?.();
	});
}

/** Public Pi events keep grouping boundaries independent of render order. */
export function registerGroupingEvents(pi: GroupingHost): void {
	pi.on("tool_execution_start", (event) => {
		// Nested calls made through ctx.executeTool() never own a chat row, so they
		// would sit in a group as members that can never report a result.
		if (event.parentToolCallId) return;
		if (event.toolCallId && event.toolName) beginTool(event.toolCallId, event.toolName, event.args);
	});
	pi.on("tool_execution_update", (event) => {
		if (event.parentToolCallId) return;
		if (event.toolCallId) requestHeadRender(memberOf(event.toolCallId)?.group);
	});
	pi.on("tool_execution_end", (event) => {
		if (event.parentToolCallId) return;
		if (event.toolCallId) requestHeadRender(memberOf(event.toolCallId)?.group);
	});
	pi.on("message_start", (event) => {
		breakingMessage = undefined;
		if (messageBreaksGroup(event.message)) closeGroup();
	});
	pi.on("message_update", (event) => {
		// The streaming message object is reused across token updates; scanning its
		// growing content on every token would be quadratic. Closing is idempotent,
		// so remember the message that already broke the run and skip it.
		if (event.message === breakingMessage) return;
		if (messageBreaksGroup(event.message)) {
			breakingMessage = event.message;
			closeGroup();
		}
	});
	// turn_end is deliberately not a boundary. Consecutive exploration calls can
	// span several assistant turns; only visible user/assistant text, custom
	// messages, and non-group tools close the run. Closing here made the first
	// read render alone while the following reads formed a new group.
	pi.on("session_shutdown", () => {
		resetGrouping({ repaint: false });
		clearRenderedRows();
	});
}
