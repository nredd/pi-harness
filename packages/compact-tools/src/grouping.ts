import type { SessionEntry, Theme, ThemeBg, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
	callsReadyAt,
	entryBreaksGroup,
	isToolCall,
	messageBreaksGroup,
	noticeMayFollow,
	planHistoricalGroups,
	resultAt,
	turnFailed,
} from "./history.ts";
import { isGroupKind } from "./policy.ts";
import type { ToolRenderContext } from "./render/context.ts";
import { type AssistantStream, type CompactRuntime, currentRuntime, withRuntime } from "./runtime.ts";
import { isSettled, type RowState } from "./state.ts";
import { recordOf } from "./util.ts";

/**
 * A consecutive run of exploration tools. Only the first member (the head) paints;
 * every other member renders zero rows so Pi's self-shell path returns [] and the
 * whole row, including its fixed spacer, disappears. A run of one call paints that call.
 */
export interface ToolGroup {
	id: number;
	members: GroupMember[];
	closed: boolean;
}

/** Live state for a single tool call tracked by the grouping registry. */
export interface GroupMember {
	id: string;
	toolName: string;
	args: unknown;
	/** When the call could start. Provisional until its assistant message ends. */
	startedAt: number;
	/** When its result was created. Provisional until the result message arrives. */
	finishedAt?: number;
	base?: ToolRenderers;
	state: RowState;
	context?: ToolRenderContext;
	invalidate?: () => void;
	group?: ToolGroup;
	detached: boolean;
	/** Temporarily excluded from its group (e.g. expanded view or pending interactive prompt). */
	suspended?: boolean;
	hasImage: boolean;
	/** Read from the saved transcript, so it can never be running. */
	restored?: boolean;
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

/** Cached derived target label for a group member's collapsed header. */
export interface MemberDerived {
	args: unknown;
	cwd: string;
	toolName: string;
	details: unknown;
	target: string;
}

/** Pi lifecycle events subscribed to by the grouping state machine. */
export type GroupingEventName =
	| "tool_execution_start"
	| "tool_execution_update"
	| "tool_execution_end"
	| "message_start"
	| "message_update"
	| "message_end"
	| "session_shutdown";

/** Structural subset of Pi event payloads inspected by grouping handlers. */
export interface GroupingEvent {
	toolCallId?: string;
	toolName?: string;
	args?: unknown;
	message?: unknown;
	/** Set when another tool made this call through `ctx.executeTool()`. */
	parentToolCallId?: string;
}

/** Minimal event host interface required to wire grouping lifecycle handlers. */
export interface GroupingHost {
	/** Subscribe to one grouping lifecycle event. */
	on(event: GroupingEventName, handler: (event: GroupingEvent, ctx?: { hasUI?: boolean }) => void): unknown;
}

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

/** Options controlling how {@link seedHistoricalGroups} reconciles existing members. */
export interface HistoricalSeedOptions {
	/**
	 * Reuse already-rendered members instead of clearing the registry. Pi rebuilds
	 * the transcript before session_start on /reload, so rebinding those members
	 * is the only way to correct groups without asking Pi to redraw the chat.
	 */
	preserveMembers?: boolean;
	/** A live settings command must retain the calls that Pi has not saved yet. */
	stream?: AssistantStream;
	/**
	 * The rows stay on screen with the renderer Pi gave them. One drawn natively
	 * cannot paint a group, so it must not head or join a run.
	 */
	inPlace?: boolean;
}

/**
 * Seed the registry from the compacted history Pi is about to render. Every
 * activity row is materialized, a call on its own as a closed run of one, as it is live.
 * The trailing run stays open, so the next call joins it as it would on replay.
 * Every call is recorded in `historicalIds`, so beginTool() keeps it in its
 * seeded run instead of adding it to a new one.
 */
export function seedHistoricalGroups(entries: readonly SessionEntry[], options: HistoricalSeedOptions = {}): void {
	const runtime = currentRuntime();
	const { stream } = options;
	const nativeRow = options.inPlace ? (id: string) => !runtime.renderedRows.has(id) : undefined;
	const plan = planHistoricalGroups(entries, runtime, nativeRow);
	let existing: Map<string, GroupMember> | undefined;

	if (options.preserveMembers) {
		existing = new Map(runtime.members);
		runtime.currentGroup = undefined;
		runtime.stream = undefined;
		for (const member of runtime.members.values()) {
			member.group = undefined;
			member.detached = false;
			member.bodyExpanded = false;
		}
	} else {
		resetGrouping();
	}

	for (const seed of plan.groups) {
		const group: ToolGroup = {
			id: runtime.nextGroupId++,
			members: [],
			closed: !seed.open,
		};
		if (seed.open) runtime.currentGroup = group;

		for (const seedMember of seed.members) {
			const member =
				existing?.get(seedMember.id) ??
				makeMember(seedMember.id, seedMember.toolName, seedMember.args, seedMember.startedAt);
			member.toolName = seedMember.toolName;
			// The active turn's calls are saved before they finish executing.
			member.restored = !stream?.calls.has(seedMember.id);
			member.group = group;
			member.detached = false;
			member.args = seedMember.args;
			member.startedAt = seedMember.startedAt;
			member.finishedAt = seedMember.finishedAt;
			group.members.push(member);
			runtime.members.set(member.id, member);
		}
	}

	runtime.historicalIds.clear();
	for (const id of plan.toolCallIds) runtime.historicalIds.add(id);
	for (const id of plan.interruptedIds) runtime.interruptedIds.add(id);
	for (const id of runtime.renderedRows.keys()) {
		if (!plan.toolCallIds.has(id) && !stream?.calls.has(id)) runtime.renderedRows.delete(id);
	}

	if (existing) {
		// A preserved registry can still hold rows from an earlier rebuild whose
		// message was compacted away. Drop them so repeated /reload stays bounded.
		for (const id of existing.keys()) {
			if (!plan.toolCallIds.has(id)) runtime.members.delete(id);
		}
		for (const [id, member] of existing) {
			if (runtime.members.has(id)) member.invalidate?.();
		}
	}

	// Replay in display order before restoring the execution deduplication map.
	if (stream && stream.phase !== "ended") {
		if (stream.phase === "separated") closeGroup();
		for (const call of stream.calls.values()) {
			// An unsaved native row is absent from the plan. It still cannot paint a group,
			// and the stream keeps later events for it out of the next run.
			if (nativeRow?.(call.id)) closeGroup();
			else beginTool(call.id, call.name, call.arguments);
		}
	}
	runtime.stream = stream;
}

function scheduleInvalidate(member: GroupMember | undefined): void {
	if (!member?.invalidate) return;
	const runtime = currentRuntime();
	// Dedupe per member, not per group: repainting one member of a group must not
	// swallow the repaint another member (image detach, seed rebind) still needs.
	if (runtime.scheduledMembers.has(member.id)) return;
	runtime.scheduledMembers.add(member.id);
	queueMicrotask(() => {
		withRuntime(runtime, () => {
			runtime.scheduledMembers.delete(member.id);
			member.invalidate?.();
		});
	});
}

/**
 * Repaint every member: needed when membership itself changed (image detach,
 * seed rebind), because a row that just left a group must fall back to a
 * standalone row and a row that just joined must become zero rows. A run cut
 * down to one call repaints too: its head stops drawing a card and draws itself.
 */
function requestGroupRender(group: ToolGroup | undefined): void {
	if (!group) return;
	scheduleGroupInvalidate(group);
}

/**
 * Only the head paints the card, so a new result or a new member repaints one row
 * instead of every member. Hidden members read as zero rows either way, which
 * keeps a long run at O(n) repaints instead of O(n²).
 */
/** Schedule a repaint of `group`'s head component so it reflects updated member state. */
export function requestHeadRender(group: ToolGroup | undefined): void {
	if (!group || group.members.length < 2) return;
	const runtime = currentRuntime();
	const head = group.members[0];
	if (!head || runtime.scheduledGroups.has(group) || runtime.headScheduled.has(group)) return;
	runtime.headScheduled.add(group);
	queueMicrotask(() => {
		withRuntime(runtime, () => {
			runtime.headScheduled.delete(group);
			if (head.group === group) head.invalidate?.();
		});
	});
}

function scheduleGroupInvalidate(group: ToolGroup): void {
	const runtime = currentRuntime();
	if (runtime.scheduledGroups.has(group)) return;
	runtime.scheduledGroups.add(group);
	queueMicrotask(() => {
		withRuntime(runtime, () => {
			runtime.scheduledGroups.delete(group);
			for (const member of group.members) {
				if (member.group === group) member.invalidate?.();
			}
		});
	});
}

/**
 * Register a tool call at start or first render. Groupable tools join the current
 * run; any other tool closes it. Idempotent for renderers called more than once.
 */
export function beginTool(toolCallId: string, toolName: string, args: unknown): GroupMember | undefined {
	syncTranscriptBoundaries();
	const runtime = currentRuntime();
	const existing = runtime.members.get(toolCallId);
	if (existing) {
		if (args !== undefined) existing.args = args;
		return existing;
	}

	// A restored row repaints through renderCall again (settings toggles walk every
	// chat child); it must keep rendering standalone or in its seeded group instead of
	// being adopted by whatever live run happens to be open.
	if (runtime.historicalIds.has(toolCallId) || runtime.stream?.calls.has(toolCallId)) return undefined;

	if (!isGroupKind(toolName)) {
		closeGroup();
		return undefined;
	}

	if (!runtime.currentGroup || runtime.currentGroup.closed) {
		runtime.currentGroup = { id: runtime.nextGroupId++, members: [], closed: false };
	}

	const group = runtime.currentGroup;
	const member = makeMember(toolCallId, toolName, args);
	member.group = group;
	const cache = runCaches.get(group);
	const previous = group.members.at(-1);
	group.members.push(member);
	if (cache && cache.members === group.members && cache.length === group.members.length - 1) {
		const bounds = previous && cache.bounds.get(previous);
		const run = bounds ?? { start: cache.length, end: cache.length };
		run.end++;
		cache.bounds.set(member, run);
		cache.length++;
	}
	runtime.members.set(toolCallId, member);
	requestMemberHeadRender(member);
	return member;
}

/** Look up a tracked {@link GroupMember} by tool call id. */
export function memberOf(toolCallId: string): GroupMember | undefined {
	return currentRuntime().members.get(toolCallId);
}

/**
 * Whether any row has already registered. Pi can render the transcript before
 * session_start (resume/switch/session_tree), so seeding must rebind those live
 * members instead of clearing a registry that is still holding on-screen rows.
 */
export function hasRegisteredMembers(): boolean {
	return currentRuntime().members.size > 0;
}

/** Remember the repaint callback of every row our compact renderers paint. */
export function trackRenderedRow(toolCallId: string, invalidate: (() => void) | undefined): void {
	if (!invalidate) return;
	currentRuntime().renderedRows.set(toolCallId, invalidate);
}

/**
 * Repaint all rows that still use our renderers. Density changes inside
 * compact/preview/diff are layout-only and safe to apply immediately; a native
 * round-trip is not, because Pi fixed the renderer when it created the row.
 */
export function repaintRenderedRows(): void {
	for (const invalidate of currentRuntime().renderedRows.values()) invalidate();
}

/** Shutdown hook: rows are gone, so their closures must not keep the session alive. */
export function clearRenderedRows(): void {
	currentRuntime().renderedRows.clear();
}

/**
 * True for a row Pi restored from the transcript rather than a live call. Restored
 * rows never get `setArgsComplete()`, so their `argsComplete` stays false forever
 * and must not be mistaken for "arguments still streaming".
 */
export function isHistoricalCall(toolCallId: string | undefined): boolean {
	return toolCallId !== undefined && currentRuntime().historicalIds.has(toolCallId);
}

/** Whether Pi failed this call because its turn was interrupted or errored. */
export function isInterruptedCall(toolCallId: string | undefined): boolean {
	return toolCallId !== undefined && currentRuntime().interruptedIds.has(toolCallId);
}

/** Bind the latest renderer, row state, and render context to a tracked member. */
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

interface RunBounds {
	start: number;
	end: number;
}

interface RunCache {
	members: GroupMember[];
	length: number;
	bounds: Map<GroupMember, RunBounds>;
}

const runCaches = new WeakMap<ToolGroup, RunCache>();

function memberBounds(member: GroupMember | undefined): RunBounds | undefined {
	if (!member || member.detached || member.suspended || !member.group) return undefined;
	const group = member.group;
	const members = group.members;
	let cache = runCaches.get(group);
	if (!cache || cache.members !== members || cache.length !== members.length) {
		cache = { members, length: members.length, bounds: new Map() };
		let run: RunBounds | undefined;
		for (const [index, candidate] of members.entries()) {
			if (candidate.detached || candidate.suspended) {
				run = undefined;
				continue;
			}
			if (!run) run = { start: index, end: index };
			run.end = index + 1;
			cache.bounds.set(candidate, run);
		}
		runCaches.set(group, cache);
	}
	return cache.bounds.get(member);
}

/** Return the contiguous run of non-detached, non-suspended members containing `member`. */
export function activeRun(member: GroupMember | undefined): GroupMember[] {
	if (!member?.group) return [];
	const bounds = memberBounds(member);
	return bounds ? member.group.members.slice(bounds.start, bounds.end) : [];
}

/** Repaint the active painting head when a hidden member changes. */
export function requestMemberHeadRender(member: GroupMember | undefined): void {
	const bounds = memberBounds(member);
	if (bounds && bounds.end - bounds.start >= 2 && member?.group?.members[bounds.start] !== member) {
		scheduleInvalidate(member?.group?.members[bounds.start]);
	}
}

/** Temporarily suspend or resume a member without permanently splitting its group. */
export function setMemberSuspended(member: GroupMember | undefined, suspended: boolean): void {
	if (!member || member.detached || Boolean(member.suspended) === suspended) return;
	member.suspended = suspended;
	if (member.group) runCaches.delete(member.group);
	requestGroupRender(member.group);
}

/** Return the active multi-member group for `member`, or `undefined` when standalone. */
export function activeGroup(member: GroupMember | undefined): ToolGroup | undefined {
	const bounds = memberBounds(member);
	return bounds && bounds.end - bounds.start >= 2 ? member?.group : undefined;
}

/** Return whether `member` is the painting head of its active group. */
export function isGroupHead(member: GroupMember | undefined): boolean {
	const bounds = memberBounds(member);
	return Boolean(bounds && bounds.end - bounds.start >= 2 && member?.group?.members[bounds.start] === member);
}

/** Return whether `member` is hidden behind another member's active group card. */
export function isHiddenMember(member: GroupMember | undefined): boolean {
	const bounds = memberBounds(member);
	return Boolean(bounds && bounds.end - bounds.start >= 2 && member?.group?.members[bounds.start] !== member);
}

/**
 * Record an incoming tool result and repaint the group head. A failure is a result like any other.
 * A member with an image leaves its run, and so does one whose result only its own row can show (`ownRow`).
 */
export function noteResult(member: GroupMember | undefined, hasImage: boolean, ownRow = false): void {
	if (!member) return;
	if (hasImage || ownRow) {
		if (hasImage) member.hasImage = true;
		detachFrom(member);
		return;
	}
	// A streaming result is not the end of the call, and a restored row is painted long after it.
	// The result message sets the exact time.
	if (!member.restored && isSettled(member.state)) member.finishedAt ??= Date.now();
	const bounds = memberBounds(member);
	if (bounds && bounds.end - bounds.start >= 2 && member.group?.members[bounds.start] !== member) {
		scheduleInvalidate(member.group?.members[bounds.start]);
		return;
	}
	requestHeadRender(member.group);
}

/** Close the currently open live tool group so subsequent calls start a new run. */
export function closeGroup(): void {
	const runtime = currentRuntime();
	const group = runtime.currentGroup;
	if (!group) return;
	group.closed = true;
	runtime.currentGroup = undefined;
	// A closed run hides "running" and may now show its final duration, so the
	// header has to repaint even though no new result arrived.
	requestHeadRender(group);
}

/**
 * Images are appended by the host outside renderers, so a zero-row member could
 * still leak an image. Keep the image visible and let the members
 * after it start a fresh run. A single one paints alone until a call joins it,
 * and a single one left before it keeps its row.
 */
export function detachFrom(member: GroupMember): void {
	const group = member.group;
	if (!group) return;
	const runtime = currentRuntime();
	const index = group.members.indexOf(member);
	if (index < 0) return;

	const wasCurrent = runtime.currentGroup === group;
	const rest = group.members.slice(index + 1);
	removeMember(member);
	group.members = group.members.slice(0, index);
	group.closed = true;

	let next: ToolGroup | undefined;
	if (rest.length > 0) {
		next = { id: runtime.nextGroupId++, members: rest, closed: !wasCurrent };
		for (const candidate of rest) {
			candidate.group = next;
			candidate.detached = false;
			scheduleInvalidate(candidate);
		}
	}

	requestGroupRender(group);
	requestGroupRender(next);
	if (wasCurrent) runtime.currentGroup = next;
}

/** Turn a member back into a standalone row and repaint it on its own. */
function removeMember(member: GroupMember): void {
	member.group = undefined;
	member.detached = true;
	member.viewCache = undefined;
	scheduleInvalidate(member);
}

/** Options controlling whether {@link resetGrouping} repaints cleared rows. */
export interface ResetGroupingOptions {
	/** Repaint the removed rows so they fall back to standalone display. */
	repaint?: boolean;
}

/** Structural subset of Pi's session manager used to read compacted transcript entries. */
export interface TranscriptSource {
	buildContextEntries(): readonly SessionEntry[];
	getLeafId?(): string | null;
	getEntry?(id: string): SessionEntry | undefined;
}

function leadingCompactionId(entries: readonly SessionEntry[]): string | undefined {
	const first = entries[0];
	return first?.type === "compaction" ? first.id : undefined;
}

/** Read only the appended entries, oldest first. Missing links and compaction need a context check. */
function appendedEntries(
	source: TranscriptSource,
	leafId: string | null | undefined,
	previousLeafId: string | null | undefined,
): SessionEntry[] | undefined {
	if (!source.getEntry || leafId === undefined) return undefined;
	const entries: SessionEntry[] = [];
	let cursor: string | null | undefined = leafId;
	while (cursor && cursor !== previousLeafId) {
		const entry = source.getEntry(cursor);
		if (!entry || entry.type === "compaction") return undefined;
		entries.push(entry);
		cursor = entry.parentId;
	}
	return entries.reverse();
}

function applyAppendedEntries(entries: readonly SessionEntry[]): void {
	const runtime = currentRuntime();
	const { stream } = runtime;
	for (const entry of entries) {
		if (entry.type === "message") {
			if (entry.message.role === "assistant") {
				// Later message_end handlers can still insert a card above this turn.
				// Only persistence puts subsequent entries below the assistant.
				if (stream) stream.phase = "ended";
				// Pi saves some rows, such as a user shell run, without a message event.
			} else if (messageBreaksGroup(entry.message)) closeGroup();
		} else if (entryBreaksGroup(entry, runtime)) {
			if (entry.type === "custom" && stream && stream.phase !== "ended") breakBeforeTurn(stream);
			else closeGroup();
		}
	}
}

/** The notice settings that decide where runs end. */
function noticeFlags(runtime: CompactRuntime): string {
	return [runtime.showCacheWarming, runtime.showCacheMisses, runtime.showReasoningDrops]
		.map((shown) => (shown?.() ? "1" : "0"))
		.join("");
}

/** Track the active transcript source and latest compaction boundary for this runtime. */
export function bindTranscriptSource(source: TranscriptSource, entries: readonly SessionEntry[]): void {
	const runtime = currentRuntime();
	runtime.sessionManager = source;
	runtime.compactionId = leadingCompactionId(entries);
	// Callers bind when Pi rebuilds the chat, which draws the summary first.
	runtime.aboveSummary = undefined;
	runtime.noticeFlags = noticeFlags(runtime);
	runtime.thinkingShown = runtime.showThinking?.() === true;
	runtime.leafId = source.getLeafId?.();
}

/**
 * When a compaction arrives while the chat is live, Pi redraws the retained
 * entries saved before it above the summary and the ones saved after it below.
 * Undefined when the branch cannot be walked back to the compaction.
 */
function retainedAboveSummary(
	source: TranscriptSource,
	entries: readonly SessionEntry[],
	leafId: string | null | undefined,
): ReadonlySet<string> | undefined {
	if (!source.getEntry || !leafId) return undefined;
	const below = new Set<string>();
	for (let cursor: string | null = leafId; cursor !== entries[0]?.id; ) {
		const entry = source.getEntry(cursor);
		if (!entry?.parentId) return undefined;
		below.add(cursor);
		cursor = entry.parentId;
	}
	return new Set(
		entries
			.slice(1)
			.filter((entry) => !below.has(entry.id))
			.map((entry) => entry.id),
	);
}

/** Put the context entries in the order their rows are on screen. */
function inDisplayOrder(entries: readonly SessionEntry[]): readonly SessionEntry[] {
	const above = currentRuntime().aboveSummary;
	const [summary, ...retained] = entries;
	if (!above?.size || !summary) return entries;
	return [
		...retained.filter((entry) => above.has(entry.id)),
		summary,
		...retained.filter((entry) => !above.has(entry.id)),
	];
}

/**
 * Seed from entries that someone else put in display order, and keep that order: what stands above
 * the leading compaction summary stays there when a later change regroups.
 */
export function seedDisplayedGroups(
	source: TranscriptSource,
	displayed: readonly SessionEntry[],
	options: HistoricalSeedOptions,
): void {
	const saved = source.buildContextEntries();
	bindTranscriptSource(source, saved);
	const summary = leadingCompactionId(saved);
	const above = displayed.slice(
		0,
		displayed.findIndex((entry) => entry.id === summary),
	);
	currentRuntime().aboveSummary = summary ? new Set(above.map((entry) => entry.id)) : undefined;
	seedHistoricalGroups(displayed, options);
}

/** Reset live grouping and rendered row callbacks after a compaction boundary. */
export function applyCompactionReset(
	source: TranscriptSource,
	entries: readonly SessionEntry[],
	aboveSummary?: ReadonlySet<string>,
): void {
	bindTranscriptSource(source, entries);
	currentRuntime().aboveSummary = aboveSummary;
	resetGrouping({ repaint: false });
	clearRenderedRows();
	seedHistoricalGroups(inDisplayOrder(entries), { preserveMembers: false });
}

/** A call that starts executing is no restored one, even when its message was read from the saved transcript. */
export function noteCallStarted(toolCallId: string): void {
	if (!currentRuntime().historicalIds.delete(toolCallId)) return;
	const member = memberOf(toolCallId);
	if (!member) return;
	member.restored = false;
	requestHeadRender(member.group);
}

/**
 * Bring grouping up to date with the transcript. Appended entries close or split
 * the live run where they draw something. Boundary compaction
 * (`_commitBoundaryDrafts`) rebuilds chat rows via `entry_appended` without firing
 * `session_compact`, so reseed before a recreated or newly started row attaches
 * to stale pre-compaction state.
 */
export function syncTranscriptBoundaries(): void {
	const runtime = currentRuntime();
	const source = runtime.sessionManager;
	if (!source) return;
	// Pi rebuilds the chat when a notice setting changes and sends extensions no event.
	if (noticeFlags(runtime) !== runtime.noticeFlags) {
		applyCompactionReset(source, source.buildContextEntries());
		return;
	}
	// Pi shows or hides thinking in the rows it has, also without an event, so regroup those rows in place.
	const thinkingShown = runtime.showThinking?.() === true;
	if (thinkingShown !== runtime.thinkingShown) {
		runtime.thinkingShown = thinkingShown;
		// The saved turn has to end its stream before the reseed replays that stream's calls.
		regroupFromTranscript(source);
		return;
	}
	const leafId = source.getLeafId?.();
	const appended = appendedEntries(source, leafId, runtime.leafId);
	if (appended) {
		runtime.leafId = leafId;
		applyAppendedEntries(appended);
		return;
	}
	const entries = source.buildContextEntries();
	const compactionId = leadingCompactionId(entries);
	runtime.leafId = leafId;
	if (!compactionId || compactionId === runtime.compactionId) return;
	applyCompactionReset(source, entries, retainedAboveSummary(source, entries, leafId));
}

/**
 * Apply a grouping change to rows that are already on screen. Clearing the
 * registry alone would leave restored groups as standalone rows forever (a
 * repaint never re-registers a member), so prefer rebuilding from the transcript.
 */
export function regroupFromTranscript(source?: TranscriptSource): void {
	let entries: readonly SessionEntry[] | undefined;
	try {
		syncTranscriptBoundaries();
		entries = source?.buildContextEntries();
	} catch {
		// A failed transcript read must not leave the rows in their old grouping:
		// fall back to a clean reset, which at least renders standalone rows.
		entries = undefined;
	}
	if (entries) seedHistoricalGroups(inDisplayOrder(entries), { stream: currentRuntime().stream, inPlace: true });
	else resetGrouping();
}

/** Clear all tracked groups and members for the active runtime. */
export function resetGrouping(options: ResetGroupingOptions = {}): void {
	const runtime = currentRuntime();
	const stale = [...runtime.members.values()];
	// Clear first: repainting while the map still holds the old members would bind
	// those rows back to detached members and make the reset look like a no-op.
	runtime.members.clear();
	runtime.historicalIds.clear();
	runtime.scheduledGroups.clear();
	runtime.scheduledMembers.clear();
	runtime.headScheduled.clear();
	runtime.currentGroup = undefined;
	runtime.nextGroupId = 1;
	runtime.stream = undefined;
	if (stale.length === 0) return;
	// Drop the painted rows before an optional repaint: the members are already
	// unreachable, and a shutdown reset should not keep their strings alive.
	for (const member of stale) member.viewCache = undefined;
	if (options.repaint === false) return;
	queueMicrotask(() => {
		withRuntime(runtime, () => {
			for (const member of stale) member.invalidate?.();
		});
	});
}

/**
 * A rendered entry can land above a paused stream with no further delta. Check
 * the transcript when the head of the group holding the first streamed call paints.
 */
export function syncStreamingGroup(group: ToolGroup): void {
	const stream = currentRuntime().stream;
	if (stream?.phase !== "joining") return;
	const [firstId] = stream.calls.keys();
	if (firstId !== undefined && memberOf(firstId)?.group === group) syncTranscriptBoundaries();
}

/** Late prose and rendered custom entries sit above all the calls of the streaming turn. */
function breakBeforeTurn(stream: AssistantStream): void {
	if (stream.phase === "separated") return;
	stream.phase = "separated";
	const [firstId] = stream.calls.keys();
	if (firstId === undefined) {
		closeGroup();
		return;
	}
	const first = memberOf(firstId);
	const group = first?.group;
	// A native row or a fresh run already separates these calls from the previous turn.
	if (!group || group.members[0] === first) return;
	const runtime = currentRuntime();
	// Keep the original head bound to the prefix, including during a repaint.
	const below: ToolGroup = {
		id: runtime.nextGroupId++,
		members: group.members.splice(group.members.indexOf(first)),
		closed: group.closed,
	};
	for (const member of below.members) member.group = below;
	if (runtime.currentGroup === group) runtime.currentGroup = below;
	group.closed = true;
	scheduleInvalidate(group.members[0]);
	scheduleInvalidate(first);
}

/**
 * Time a run by the saved messages, not by when rows were painted: a call can
 * appear long before its turn ends, and a replay only has the messages.
 */
function noteMessageTimes(message: unknown): void {
	const record = recordOf(message);
	if (record?.role === "assistant" && Array.isArray(record.content)) {
		const startedAt = callsReadyAt(message, Date.now());
		for (const part of record.content) {
			const member = isToolCall(part) ? memberOf(part.id) : undefined;
			if (member) member.startedAt = startedAt;
		}
	} else if (record?.role === "toolResult" && typeof record.toolCallId === "string") {
		const member = memberOf(record.toolCallId);
		if (!member) return;
		member.finishedAt = resultAt(message, Date.now());
		// A run that already closed shows its duration, which this result may extend.
		requestHeadRender(member.group);
	}
}

/**
 * Pi fails every unfinished call right after a turn failed, and their rows then leave the run. A run
 * that broke says so in a message of its own, which names none of the calls before it.
 */
function noteInterruption(stream: AssistantStream): void {
	const { interruptedIds, members } = currentRuntime();
	for (const id of stream.calls.keys()) interruptedIds.add(id);
	for (const member of members.values()) {
		if (!member.restored && !isSettled(member.state)) interruptedIds.add(member.id);
	}
}

/** Public Pi events keep grouping boundaries independent of render order. */
export function registerGroupingEvents(pi: GroupingHost): void {
	pi.on("tool_execution_start", (event, ctx) => {
		if (ctx?.hasUI === false) return;
		// Nested calls made through ctx.executeTool() never own a chat row, so they
		// would sit in a group as members that can never report a result.
		if (event.parentToolCallId) return;
		if (event.toolCallId && event.toolName) beginTool(event.toolCallId, event.toolName, event.args);
	});
	pi.on("tool_execution_update", (event, ctx) => {
		if (ctx?.hasUI === false) return;
		if (event.parentToolCallId) return;
		if (event.toolCallId) requestHeadRender(memberOf(event.toolCallId)?.group);
	});
	pi.on("tool_execution_end", (event, ctx) => {
		if (ctx?.hasUI === false) return;
		if (event.parentToolCallId) return;
		if (event.toolCallId) requestHeadRender(memberOf(event.toolCallId)?.group);
	});
	pi.on("message_start", (event, ctx) => {
		if (ctx?.hasUI === false) return;
		syncTranscriptBoundaries();
		const brokeGroup = messageBreaksGroup(event.message, currentRuntime());
		if (brokeGroup) closeGroup();
		// Serial execution interleaves tool results with starts for the same batch.
		if (recordOf(event.message)?.role === "assistant") {
			const runtime = currentRuntime();
			// The previous turn's calls have finished, so its run can end below them.
			if (runtime.stream?.noticeBelow) closeGroup();
			runtime.stream = {
				phase: brokeGroup ? "separated" : "joining",
				nextBlock: 0,
				calls: new Map(),
			};
		}
	});
	pi.on("message_update", (event, ctx) => {
		if (ctx?.hasUI === false) return;
		const stream = currentRuntime().stream;
		if (!stream) return;
		// Pi clones each update. Once prose has closed the preceding run, later
		// deltas belong to the tools already rendering below that prose.
		if (stream.phase === "joining" && messageBreaksGroup(event.message, currentRuntime())) breakBeforeTurn(stream);
		// InteractiveMode paints every call in order before execution. Include
		// native rows here, since their renderers never invoke beginTool.
		const content = recordOf(event.message)?.content;
		if (!Array.isArray(content)) return;
		while (stream.nextBlock < content.length) {
			const part: unknown = content[stream.nextBlock++];
			if (!isToolCall(part)) continue;
			beginTool(part.id, part.name, part.arguments);
			stream.calls.set(part.id, part);
		}
	});
	pi.on("message_end", (event, ctx) => {
		if (ctx?.hasUI === false) return;
		noteMessageTimes(event.message);
		if (recordOf(event.message)?.role !== "assistant") return;
		const stream = currentRuntime().stream;
		if (!stream) return;
		// An entry can arrive after the last delta but before this turn is saved.
		syncTranscriptBoundaries();
		if (turnFailed(event.message)) noteInterruption(stream);
		// Only the final message carries a stop reason. Pi draws a failure or truncation line for it.
		if (stream.phase === "joining" && messageBreaksGroup(event.message, currentRuntime())) breakBeforeTurn(stream);
		stream.noticeBelow = noticeMayFollow(currentRuntime());
	});
	// turn_end is deliberately not a boundary. Consecutive exploration calls can
	// span several assistant turns; only visible messages, notices and
	// non-group tools close the run. Closing here made the first
	// read render alone while the following reads formed a new group.
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx?.hasUI === false) return;
		const runtime = currentRuntime();
		runtime.sessionManager = undefined;
		runtime.compactionId = undefined;
		runtime.aboveSummary = undefined;
		runtime.leafId = undefined;
		runtime.interruptedIds.clear();
		resetGrouping({ repaint: false });
		clearRenderedRows();
	});
}
