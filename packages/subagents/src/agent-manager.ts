/**
 * agent-manager.ts — Tracks agents, background execution, resume support.
 *
 * There are two independent concurrency pools, never one:
 *
 * - Background (`maxConcurrent`, default 10) bounds detached agents.
 * - Foreground (`maxConcurrentForeground`, default 0 = unlimited) bounds
 *   agents a caller is blocking on inline — `spawnAndWait`.
 *
 * Independent by design: a foreground agent blocks the parent anyway, so
 * charging it to the background pool would let a saturated pool starve the main
 * session of work it could have done itself. Excess agents in either pool are
 * queued and auto-started as slots free up. Nested children take no slot in
 * either — see `occupiesPoolSlot` / `occupiesForegroundSlot`.
 *
 * Both pools are per manager. Above them sits the process-wide budget
 * (`process-budget.ts`, `maxActiveSubagents`), which EVERY run takes a lease
 * from — nested, scheduled, RPC, and resumes included — across every
 * manager in the process. A start needs room in its pool (if it has one) and a
 * lease; whichever is missing, it waits in `queue`.
 */

import { randomUUID } from "node:crypto";
import { accessSync, constants, opendirSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AgentRoster } from "./agent-roster.ts";
import { type AssistantMessageInfo, resumeAgent, runAgent, type ToolActivity } from "./agent-runner.ts";
import { getAgentConfig } from "./agent-types.ts";
import { type BackgroundWake, createBackgroundWake } from "./background-wake.ts";
import { shutdownChildSession } from "./child-shutdown.ts";
import { type Clock, realClock, type TimerHandle } from "./clock.ts";
import { livePi } from "./detached-results.ts";
import { emitDiagnostic } from "./diagnostics.ts";
import { errorMessage } from "./error-message.ts";
import { assignHandle, handleBase } from "./mention.ts";
import type { ModelCallEvent } from "./model-call.ts";
import {
	describeModel,
	describePhysicalModel,
	describeVirtualModel,
	isVirtualModel,
	type ModelFallback,
} from "./model-resolver.ts";
import { notifyScopeWarning } from "./model-scope.ts";
import {
	admitModelSelection,
	definitionInputs,
	describeSelection,
	type ModelSelection,
	modelSelectionNote,
	needsModelAdmission,
	selectionInputs,
	selectModel,
} from "./model-selection.ts";
import { type TierDisclosure, tierDisclosure } from "./model-tiers.ts";
import { formatRecord } from "./nested-result.ts";
import { appendModelFallbackEntry, appendModelTierEntry } from "./output-file.ts";
import { type OverrideClaim, OverridePolicy } from "./override-policy.ts";
import { type PlanToolPolicy, queryPlanPolicy } from "./plan-mode-children.ts";
import {
	assertWithinBudgetDepth,
	BUDGET_QUEUE_FULL_ERROR,
	type BudgetLease,
	budgetHasPendingRoom,
	enqueueBudget,
	pumpBudget,
	releaseBudget,
	tryAcquireBudget,
} from "./process-budget.ts";
import type { ParentPrompt } from "./prompts.ts";
import { describeBlock } from "./quota-admission.ts";
import { assertValidRequiredTools } from "./required-tools-input.ts";
import { rowlessMarker } from "./saved-agent-record.ts";
import { isStaleCtxError } from "./stale-ctx.ts";
import { readChildDeferredTodos } from "./status-note.ts";
import type {
	AgentInvocation,
	AgentRecord,
	AgentTombstone,
	IsolationMode,
	MentionResolution,
	Pool,
	RowlessMarker,
	SubagentType,
	ThinkingLevel,
} from "./types.ts";
import { addUsage, type LifetimeUsage } from "./usage.ts";
import {
	cleanupWorktree,
	createWorktree,
	isWorktreeIsolationEnabled,
	pruneWorktrees,
	type WorktreeCleanupResult,
	type WorktreeInfo,
} from "./worktree.ts";

/**
 * Relabel a record's model from the response that just finished. A virtual
 * selection (`router/default`) is only a name until a request is routed; the
 * assistant message is the one place that records the physical model, so the
 * label follows it (and follows a router fallback to the next model). The
 * thinking level follows too: the message records the level the request ran at,
 * after core clamped it to what the physical model supports.
 */
function relabelFromResponse(record: AgentRecord, message: AssistantMessageInfo | undefined): void {
	const registry = (record.session as { modelRegistry?: Parameters<typeof describePhysicalModel>[1] } | undefined)
		?.modelRegistry;
	const physical = describePhysicalModel(message, registry);
	if (!physical) return;
	record.invocation ??= {};
	Object.assign(record.invocation, physical);
	// The routed request ran at the level core clamped to the physical model, which
	// can differ from the session level the row showed while routing was pending.
	// Idempotent per response; a message without a level (legacy) leaves the row as is.
	const ran = message?.thinkingLevel;
	if (ran) {
		const requested = record.askedThinking;
		record.invocation.thinking = ran;
		record.invocation.requestedThinking = requested && requested !== ran ? requested : undefined;
	}
	if (
		(record.modelTier?.kind === "routed" || record.modelTier?.kind === "static") &&
		record.modelTier.answered !== physical.modelId
	) {
		record.modelTier = { ...record.modelTier, answered: physical.modelId };
		if (record.outputFile) appendModelTierEntry(record.outputFile, record.id, record.modelTier);
	}
}

/** Keep a cleanup failure visible on every result, including errors and stopped runs. */
function recordWorktreeCleanup(record: AgentRecord, result: WorktreeCleanupResult): void {
	record.worktreeResult = result;
	if (!result.error) return;
	const note = `Worktree cleanup failed: ${result.error}. Worktree retained at \`${result.path}\`${result.branch ? `; branch \`${result.branch}\` was created` : ""}. Inspect and recover it before removing it.`;
	record.error = record.error ? `${record.error}\n${note}` : note;
	record.result = record.result ? `${record.result}\n\n${note}` : note;
	if (record.status !== "stopped") record.status = "error";
}

export type OnAgentComplete = (record: AgentRecord) => void;
export type OnAgentStart = (record: AgentRecord) => void;
/**
 * Fired when `abort`, `detach` or `abortAll` stops a record that was still queued. Such a record
 * never reaches `onComplete` (it never ran, so there is no result to announce), but a listener
 * that heard it spawn needs to learn it ended.
 */
export type OnAgentQueuedStop = (record: AgentRecord) => void;
/** Fired when the retention sweep evicts a top-level agent whose result was never read (#330). */
export type OnAgentReaped = (note: EvictedNote) => void;
/**
 * Fired by `steer()` once a message is delivered or queued. Every steer path
 * goes through it except the steer tools (`steer_subagent` in index.ts, and its
 * nested twin in nested-tools.ts), which await the session directly.
 */
export type OnAgentSteered = (record: AgentRecord, message: string) => void;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;
/**
 * Fired once per assistant `message_end`, for EVERY agent this manager owns —
 * top-level and nested alike, spawns and resumes. The one place where each
 * message is seen exactly once: `AgentRecord.lifetimeUsage` is deliberately
 * double-booked into ancestors (see `nested-tools.ts`) so a hidden child's spend
 * shows up on the record a human can see, which makes those records useless as
 * a basis for anything that must not count a message twice — parent-session
 * accounting above all.
 */
export type OnAgentUsage = (record: AgentRecord, usage: LifetimeUsage) => void;
/** Fired once per assistant message_end for every agent this manager owns. */
export type OnAgentMessage = (record: AgentRecord, message: AssistantMessageInfo) => void;
export type CompactionInfo = { reason: "manual" | "threshold" | "overflow"; tokensBefore: number };

/**
 * Default max concurrent background agents.
 *
 * Raised from 4 when top-level spawns started defaulting to background
 * (`backgroundByDefault`): foreground agents bypass this pool entirely, so
 * while foreground was the default a fan-out of six ran six. With background
 * as the default every top-level agent takes a slot, and a limit of 4 would
 * have silently queued the tail of exactly the parallel fan-outs the `Agent`
 * tool description tells the model to send.
 */
const DEFAULT_MAX_CONCURRENT = 10;

/**
 * Default max concurrent foreground (blocking) agents — `0` = unlimited, the
 * extension's existing convention for "no ceiling" (`defaultMaxTurns`).
 *
 * Off by default because nothing here ever bounded foreground work, and pi
 * dispatches a message's tool calls through `Promise.all`, so an unqualified
 * fan-out of blocking `Agent` calls has always run all at once. Users who want
 * it bounded — chiefly local models, where parallel agents thrash the prompt
 * cache (#253) — opt in; everyone else keeps today's behaviour exactly.
 */
const DEFAULT_MAX_CONCURRENT_FOREGROUND = 0;

/**
 * How long a finished record stays in memory once its result was consumed
 * (fetched, or delivered inline to a blocking caller). Nothing is waiting on it
 * any more; the window only covers a follow-up `get_subagent_result` or steer.
 */
const CONSUMED_RECORD_TTL_MS = 10 * 60_000;

/**
 * How long a finished record nobody has read stays in memory, measured from
 * completion. Far longer than the consumed window: an orchestrator that was busy
 * when the notice arrived still gets to fetch the full result an hour later.
 */
const UNCONSUMED_RECORD_TTL_MS = 60 * 60_000;

/**
 * Read a retention override in minutes (fractions and 0 allowed) from `name`,
 * else `fallbackMs`. An env var rather than a setting: the windows are not a
 * user knob, but eviction is otherwise unobservable in an end-to-end test,
 * which cannot wait an hour. Invalid values warn and keep the default.
 */
function retentionMs(name: string, fallbackMs: number): number {
	const raw = process.env[name]?.trim();
	if (!raw) return fallbackMs;
	const minutes = Number(raw);
	if (!Number.isFinite(minutes) || minutes < 0) {
		emitDiagnostic(`ignoring ${name}="${raw}": expected minutes >= 0`);
		return fallbackMs;
	}
	return minutes * 60_000;
}

/** Sweep cadence: every minute, or as often as the shortest window needs, never under a second. */
const MAX_SWEEP_INTERVAL_MS = 60_000;
const MIN_SWEEP_INTERVAL_MS = 1_000;

/** Characters of one agent's result kept past its eviction; the transcript holds the rest. */
const MAX_RETAINED_RESULT_CHARS = 32_000;
/** Per-session safety bound on reopenable tombstones; the lifetime is the session, this only stops a runaway one. */
export const MAX_TOMBSTONES = 5000;

/** Mark a record's result as read, which shortens its retention and suppresses its notice. */
export function markConsumed(record: Pick<AgentRecord, "resultConsumed" | "consumedAt">, now = Date.now()): void {
	record.resultConsumed = true;
	record.consumedAt = now;
}

/**
 * What survives a record's eviction, so a later `get_subagent_result` or steer
 * can say what became of the agent instead of "not found".
 */
export interface EvictedNote extends RowlessMarker {
	id: string;
	/** The Agent tool call that launched this particular run, when available. */
	toolCallId?: string;
	type: SubagentType;
	description: string;
	status: AgentRecord["status"];
	/** Handle, alias and completion time retained from saved history so a repaired transcript can re-register its tombstone. */
	handle?: string;
	alias?: string;
	completedAt?: number;
	/** Whole minutes between completion and eviction; not applicable to saved-session recovery. */
	evictedAfterMin: number;
	/** The diagnostic came from the saved parent, not a retention sweep. */
	fromSavedSession?: true;
	/**
	 * Why startup could not safely reopen a saved child (missing file, foreign
	 * parent, a possibly live writer). Shown by `steer_subagent` and `Agent`
	 * `resume`; a dispatch rechecks the file, so a stale refusal can clear.
	 */
	reopenRefusal?: string;
	/**
	 * The saved child's transcript was written within `RECENT_CHILD_WRITE_SECONDS`
	 * (or is dated in the future) at bind time, so another process may still own
	 * it, whatever its last recorded status. Lookups then report the refusal
	 * instead of "interrupted".
	 */
	possiblyRunning?: true;
	/** The `.output` transcript when one was written, else the session file. */
	transcript?: string;
	/** The child session path from saved history, even when no longer on disk. */
	sessionFile?: string;
	/** The cwd in the child header that determined its session directory. */
	sessionCwd?: string;
	/** The directory the child session was created in, journaled because settings can differ by then. */
	sessionDir?: string;
	/** `sessionFile` resolved when its row was written, so links survive the file's deletion. */
	canonicalSessionFile?: string;
	/** The run's model fallback, so even an evicted agent's id still discloses it. */
	modelFallback?: ModelFallback;
	modelTier?: TierDisclosure;
	/** The result text, capped at `MAX_RETAINED_RESULT_CHARS`, so a read after eviction still returns it (#372). */
	result?: string;
	/** A failed run's error, kept like `result`. */
	error?: string;
	/** The run's one-off override fields, so reopening it asks the owner again. Never a claim. */
	overrideRequest?: AgentRecord["overrideRequest"];
	/** Set when a saved session exists but its name now belongs to another agent, so it was not kept reopenable. */
	nameTaken?: string;
	/** The session file of a reopenable conversation whose tombstone the per-session bound dropped. */
	tombstoneBoundSession?: string;
}

/**
 * A fresh, flat copy of `text`. V8 makes `slice` a view onto its parent and a template literal a
 * rope over its parts, so a clipped string can keep the whole multi-megabyte parent alive. A
 * UTF-16 round trip through a Buffer allocates new storage and, unlike UTF-8, keeps a lone
 * surrogate exactly as it was.
 */
function flatCopy(text: string): string {
	return Buffer.from(text, "utf16le").toString("utf16le");
}

/**
 * `text` clipped to `MAX_RETAINED_RESULT_CHARS`, with a marker naming where the whole of it lives.
 * Never keeps a reference to `text` itself, and never cuts a surrogate pair in half.
 */
export function capRetained(text: string, transcript: string | undefined): string {
	if (text.length <= MAX_RETAINED_RESULT_CHARS) return flatCopy(text);
	const last = text.charCodeAt(MAX_RETAINED_RESULT_CHARS - 1);
	// A high surrogate in the last kept slot means its low half is the first dropped char.
	const cut = last >= 0xd800 && last <= 0xdbff ? MAX_RETAINED_RESULT_CHARS - 1 : MAX_RETAINED_RESULT_CHARS;
	const where = transcript ? `; full text in ${transcript}` : "";
	return flatCopy(`${text.slice(0, cut)}\n[truncated ${text.length - cut} chars${where}]`);
}

/** The result or error an evicted agent left, or undefined when none was kept. */
export function describeEvictedResult(note: EvictedNote): string | undefined {
	const text = note.status === "error" ? undefined : note.result?.trim();
	if (text) return text;
	return note.error?.trim() ? `Error: ${note.error}` : undefined;
}

/** The text a tool returns for an id whose record was evicted. */
export function describeEvicted(note: EvictedNote): string {
	const where = note.transcript ? `; transcript: ${note.transcript}` : "";
	const disclosure = modelSelectionNote(note);
	const fallback = disclosure ? `\n${disclosure}` : "";
	const state = note.fromSavedSession
		? note.status === "running" && !note.possiblyRunning
			? "interrupted by a process restart (no live registry record)"
			: `last recorded status: ${note.status}, recovered from saved parent session (no live registry record)`
		: `${note.status}, evicted after ${note.evictedAfterMin} min`;
	// A snapshot: a resume or steer rechecks the write age, so its countdown is not live.
	const caution = note.possiblyRunning && note.reopenRefusal ? `; as of session start: ${note.reopenRefusal}` : "";
	return `Agent "${note.id}" (${note.description}) ${state}${where}${caution}${fallback}`;
}

/**
 * Validate a caller-supplied SpawnOptions.cwd. `undefined`/`null` mean "unset"
 * (parent cwd). Anything else must be an absolute path to an existing
 * directory — curated errors instead of TypeErrors from path/fs internals
 * (RPC callers send arbitrary JSON: null, numbers, file paths).
 */
function assertValidSpawnCwd(cwd: unknown): asserts cwd is string | undefined | null {
	if (cwd == null) return;
	if (typeof cwd !== "string" || !isAbsolute(cwd)) {
		throw new Error(`SpawnOptions.cwd must be an absolute path: "${String(cwd)}"`);
	}
	let isDirectory = false;
	try {
		isDirectory = statSync(cwd).isDirectory();
	} catch {
		throw new Error(`SpawnOptions.cwd does not exist: "${cwd}"`);
	}
	if (!isDirectory) {
		throw new Error(`SpawnOptions.cwd is not a directory: "${cwd}"`);
	}
}

/**
 * Fail fast when a working directory exists but cannot be opened (#436).
 * `stat` succeeds on such a directory (POSIX `chmod 000`, or a macOS privacy
 * denial of an external volume), so without this the child starts and every
 * read fails with a bare EPERM/EACCES. Only those two codes are rejected: a
 * missing directory stays the caller's concern (`assertValidSpawnCwd`).
 */
function assertReadableCwd(cwd: string, label: string): void {
	try {
		opendirSync(cwd).closeSync();
		// opendir needs only the read bit; children also need search (x) to reach anything inside.
		accessSync(cwd, constants.R_OK | constants.X_OK);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "EACCES" && code !== "EPERM") return;
		throw new Error(
			`${label} is not readable (${code}): "${cwd}". Check its permissions; on macOS also check Privacy & Security -> Files & Folders / Full Disk Access for the terminal app (external volumes need it).`,
		);
	}
}

/** Validate the cwd a child will run in: caller-supplied `SpawnOptions.cwd`, else the session cwd. */
function assertSpawnCwd(cwd: unknown, sessionCwd: string): void {
	assertValidSpawnCwd(cwd);
	if (cwd == null) assertReadableCwd(sessionCwd, "The session cwd");
	else assertReadableCwd(cwd, "SpawnOptions.cwd");
}

/** The session's own pending agents, split by whether their completion wakes the parent. */
export interface OwnedPending {
	/** Background agents (Agent tool, `@handle`, scheduler, background resume) whose completion notice starts a parent turn. */
	notifying: number;
	/** Foreground agents and RPC spawns without `isBackground`, whose settle notifies nobody. */
	silent: number;
	/** The pending agents' ids, so a caller can tell a new agent from one it already reported. */
	ids: string[];
}

/** A record whose run is over. Every settle and stop stamps `completedAt`; only a (re)start clears it. */
type SettledRecord = AgentRecord & { completedAt: number };

/** Whether `record` is past its run (neither running nor queued), and so carries `completedAt`. */
function isSettled(record: AgentRecord): record is SettledRecord {
	return record.status !== "running" && record.status !== "queued";
}

/**
 * Whether a record occupies one of the `maxConcurrent` background slots.
 * Nested children don't: their parent already holds a slot, so counting (and
 * therefore queueing) them would deadlock a parent that waits on its own child.
 *
 * Note this bounds nothing horizontally — the depth cap limits how DEEP nesting
 * goes, not how WIDE. A parent's only limit on concurrent children is that each
 * spawn costs it a turn, which is unbounded when max turns is unlimited.
 */
function occupiesPoolSlot(record: Pick<AgentRecord, "isBackground" | "parentAgentId">): boolean {
	return !!record.isBackground && isTopLevelAgent(record);
}

/**
 * Whether a record is one of the session's own agents, rather than something
 * another agent owns.
 *
 * The single definition behind every user-facing surface — the fleet list, the
 * widget, the `/agents` menus, `@handle` resolution, and the completion events
 * and session entries. An owned child reports through its owner, so surfacing
 * it separately would double-count the same work in the places a person reads.
 */
export function isTopLevelAgent(record: Pick<AgentRecord, "parentAgentId">): boolean {
	return record.parentAgentId === undefined;
}

/**
 * Whether a record occupies one of the `maxConcurrentForeground` slots.
 *
 * Keyed on `blocking` — a caller awaiting this record inline — rather than on
 * `isBackground === false`, because `spawn()` is also the funnel for DETACHED
 * starts (cross-extension RPC, `@handle` mentions, the registry) that may pass
 * `isBackground: false` and are documented to run immediately regardless. Those
 * block nobody, so bounding them buys nothing and would park a record with no
 * one waiting to release it.
 *
 * Nested children are excluded for the same reason as `occupiesPoolSlot`, and
 * more sharply: their parent is blocked *awaiting them*, so queueing a child
 * behind its own parent is a guaranteed deadlock rather than a possible one.
 * Enforced here rather than at the call site so no caller can reintroduce it.
 *
 * Like the background pool this bounds width at the top level only — a parent's
 * own fan-out is limited by nothing but its turn budget.
 */
function occupiesForegroundSlot(record: Pick<AgentRecord, "blocking" | "parentAgentId">): boolean {
	return !!record.blocking && isTopLevelAgent(record);
}

/** A start waiting in `AgentManager.queue`; see there. */
interface QueueEntry {
	id: string;
	/** The queued record; it stays in `agents` while queued, since only settled records are evicted. */
	record: AgentRecord;
	/** The pool it needs room in, or undefined when it waits on the budget alone. */
	pool?: Pool;
	start: () => Promise<void>;
	release: () => void;
	/** Withdraw the budget waiter. A no-op once granted. */
	cancel: () => void;
	/** Resolves once the entry has left the queue, started (and settled its startup) or not. */
	left: Promise<void>;
}

interface SpawnArgs {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	type: SubagentType;
	prompt: string;
	options: SpawnOptions;
}

interface SpawnOptions {
	overrideClaim?: OverrideClaim;
	recheckOverride?: () => void;
	/** The Agent tool call launching this run, set with the record so a refused launch never names it. */
	toolCallId?: string;
	/** Home inherited by nested callers; the manager's home is the default. */
	homeDir?: string;
	description: string;
	/**
	 * Optional memorable name for this instance, becoming a second handle
	 * (`@auth-audit`) alongside the type-derived one. Slugged, not validated —
	 * anything unusable degrades via `handleBase` rather than failing the spawn.
	 */
	name?: string;
	/**
	 * Reopen this pi session file instead of starting a fresh conversation, so a
	 * mention of an evicted agent continues where it left off. The agent's
	 * definition is still resolved from its type, so the continuation runs under
	 * the type's CURRENT config.
	 */
	resumeSessionFile?: string;
	/** Internal, like `resumeSessionFile`: rechecks it under its writer claim before the open. */
	verifyResumeFile?: () => string | undefined;
	/** Internal, like `resumeSessionFile`: see `RunOptions.restoreConfiguredRoute`. */
	restoreConfiguredRoute?: boolean;
	/**
	 * Take an evicted agent's names back verbatim instead of allocating fresh
	 * ones, so a resumed conversation keeps the handle the user just typed —
	 * `handleBase(type)` cannot reproduce a numbered `explore-2`. Safe without an
	 * `assignHandle` pass because tombstoned names are excluded from allocation
	 * (`takenHandles`), so nothing live can be holding them.
	 *
	 * Internal capability, like `resumeSessionFile`: a forged handle would
	 * duplicate a live agent's name and make `resolveMention` ambiguous, so
	 * `spawnTopLevel` strips it from anything a caller sends.
	 */
	reclaim?: { handle: string; alias?: string };
	model?: Model<any> | string;
	/** Internal preflight outcome, stored on the record without resolving again. */
	modelSelection?: ModelSelection;
	/** Historical outcome only, never used to label the continuation. */
	previousModelTier?: TierDisclosure;
	/** Historical fallback only, never used to label the continuation. */
	previousModelFallback?: ModelFallback;
	/** Internal, like `reclaim`: the evicted id a reopen continues. */
	previousId?: string;

	maxTurns?: number;
	isolated?: boolean;
	inheritContext?: boolean;
	thinkingLevel?: ThinkingLevel;
	isBackground?: boolean;
	/**
	 * Skip whichever pool's queue check applies to this spawn — start immediately
	 * even if the configured concurrency limit would otherwise queue it. The slot
	 * is still COUNTED once the run starts, so a bypassing spawn transiently
	 * exceeds the limit rather than being invisible to it.
	 *
	 * Used by the scheduler, so a fired job can't be deferred past its trigger
	 * window, and by the `/agents` agent-file generator, which has no way to
	 * cancel a wait (see its call site).
	 */
	bypassQueue?: boolean;
	/**
	 * A caller is awaiting this record inline (`spawnAndWait`) — what
	 * `maxConcurrentForeground` bounds. Set only by `spawnAndWait`; stripped from
	 * caller-supplied options by `spawnTopLevel`, since a forged `blocking` would
	 * defer a detached start behind a queue its caller cannot see or release.
	 */
	blocking?: boolean;
	/** Isolation mode — "worktree" creates a temp git worktree for the agent. */
	isolation?: IsolationMode;
	/**
	 * Working directory for the agent (absolute path). Default: parent session
	 * cwd. The agent's tools operate here, but .pi config (extensions, skills,
	 * settings, memory) still loads from the parent session's project — the
	 * target directory's `.pi` extensions never execute. With isolation:
	 * "worktree", the worktree is created FROM this directory and the result
	 * branch lands in that repo.
	 */
	cwd?: string;
	/** Resolved invocation snapshot captured for UI display. */
	invocation?: AgentInvocation;
	/** Parent abort signal — when aborted, the subagent is also stopped. */
	signal?: AbortSignal;
	/** Prepare the record before it can be queued or started. A throw rejects the spawn. */
	onPrepare?: (id: string) => void;
	/**
	 * Called synchronously once the record is in the map and its promise is set,
	 * before `onSessionCreated` fires.
	 *
	 * Carried on the options rather than parked on the manager for the duration
	 * of a spawn: with a foreground queue, `startAgent` can run at drain time,
	 * long after any such field would have been restored, and the callback would
	 * silently never fire (or fire into an unrelated caller's closure).
	 */
	onSpawned?: (id: string) => void;
	/**
	 * Called synchronously when the spawn is queued instead of started, with how
	 * many entries in its own pool are ahead of it. The foreground UI uses it to
	 * say so while it waits; nothing else needs it.
	 */
	onQueued?: (id: string, ahead: number) => void;
	/** Called on tool start/end with activity info (for streaming progress to UI). */
	onToolActivity?: (activity: ToolActivity) => void;
	/** Called on streaming text deltas from the assistant response. */
	onTextDelta?: (delta: string, fullText: string) => void;
	/** Called for every streaming event of each model call (for the in-flight activity line). */
	onModelCall?: (event: ModelCallEvent) => void;
	/** Called when the agent session is created (for accessing session stats). */
	onSessionCreated?: (session: AgentSession) => void;
	/** Called at the end of each agentic turn with the cumulative count. */
	onTurnEnd?: (turnCount: number) => void;
	/** Called once per assistant message_end with that message's usage delta. */
	onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
	/** Called when the session successfully compacts. */
	onCompaction?: (info: CompactionInfo) => void;
	/** Nesting depth: top-level subagent = 1. */
	depth?: number;
	/** Parent agent ID for ownership-scoped nested controls. */
	parentAgentId?: string;
	/** Effective inherited nesting cap for this branch. */
	maxSubagentDepth?: number;
	/** Config-discovery root inherited by nested launches when it differs from the working directory. */
	configCwd?: string;
	/** Project-trust decision for `configCwd`; only meaningful paired with it, set by nested launches. */
	configProjectTrusted?: boolean;
	/** Root session id, inherited by nested launches so transcripts stay grouped. */
	rootSessionId?: string;
	/** Internal, set by a nested `Agent` call: the spawning agent's own prompt. */
	parentPrompt?: ParentPrompt;
	/** Tool names the child must have available; refuses before starting work if any is missing. */
	requiredTools?: string[];
}

interface ResumeOptions {
	/**
	 * The Agent tool call launching this run. Assigned only once the resume is
	 * admitted, so a refused one leaves the previous run's id intact. Passing
	 * `null` clears it (a mention-resume has no call); `undefined` or omission
	 * keeps the current id.
	 */
	toolCallId?: string | null;
	/**
	 * Run the resumed turn detached in the background: return immediately with
	 * the record still "running" (or "queued" at the concurrency limit) and
	 * notify on completion via onComplete, exactly like a background spawn.
	 * Default (false/undefined) runs the resume inline and returns the settled
	 * record — the historical behavior.
	 */
	isBackground?: boolean;
	/**
	 * Caller limit for the resumed run, falling back to the original invocation.
	 * The runner also applies the agent definition's ceiling and counts turns
	 * afresh from the resume prompt (#368).
	 */
	maxTurns?: number;
	/** Tool names the resumed child must have available; refuses before prompting if any is missing. */
	requiredTools?: string[];
	/**
	 * Cancels a pending override confirmation without aborting an admitted run;
	 * defaults to `signal`.
	 */
	approvalSignal?: AbortSignal;
	/**
	 * Called synchronously once the resume is allowed to proceed, before it is
	 * admitted. Callers put side effects here, so a refused confirmation leaves none.
	 */
	onAdmitted?: () => void;
	/** Called on streaming text and model-call changes during this resume. */
	onTextDelta?: (delta: string, fullText: string) => void;
	onModelCall?: (event: ModelCallEvent) => void;
	/** Called at the end of each resumed turn with the count since the resume. */
	onTurnEnd?: (turnCount: number) => void;
	/** Called on tool start/end with activity info (for streaming progress to UI). */
	onToolActivity?: (activity: ToolActivity) => void;
	/** Called once per assistant message_end with that message's usage delta. */
	onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
	/** Called when the session successfully compacts. */
	onCompaction?: (info: CompactionInfo) => void;
	/**
	 * Background resume only: called synchronously when the run actually starts —
	 * immediately, or later from drainQueue. Callers wire per-run side effects
	 * (output-file streaming) here rather than at the call site, so a resume that
	 * is stopped while still queued never leaves a subscription behind: `abort()`
	 * drops a queued record without reaching `settle()`, which is what would have
	 * torn that subscription down.
	 */
	onStarted?: () => void;
}

/** Refresh `record.deferredTodos` from the settled child session's own branch. */
function syncDeferredTodos(record: AgentRecord): void {
	const deferred = readChildDeferredTodos(record.session);
	if (deferred) record.deferredTodos = deferred;
	else delete record.deferredTodos;
}

/**
 * Wrap an observer the child's own agent loop calls (usage, compaction) so a
 * throw cannot reach that loop. pi records a throw from a session listener as
 * the turn's failure, so an observer closed over a replaced session's `pi`
 * ("This extension ctx is stale ...") used to end a detached child with an
 * empty error turn and "No output" (#145). That failure is expected after a
 * reload and dropped silently. Any other throw is a real observer defect: it
 * is logged once per observer and also kept from killing the run.
 */
function guardObserver<A extends unknown[]>(
	name: string,
	observer: ((...args: A) => void) | undefined,
): ((...args: A) => void) | undefined {
	if (!observer) return undefined;
	let logged = false;
	return (...args: A) => {
		try {
			observer(...args);
		} catch (error) {
			if (isStaleCtxError(error) || logged) return;
			logged = true;
			emitDiagnostic(`${name} observer failed; further failures are not logged: ${errorMessage(error)}`, {
				level: "error",
				dedupe: false,
			});
		}
	};
}

export class AgentManager {
	private agents = new Map<string, AgentRecord>();
	/** Root-scoped metadata only; independent from result consumption and delivery. */
	readonly roster = new AgentRoster(() => this.listAgents());
	private cleanupInterval: TimerHandle;
	/** `CONSUMED_RECORD_TTL_MS` unless `PI_SUBAGENTS_CONSUMED_TTL_MIN` overrides it. */
	private readonly consumedTtlMs = retentionMs("PI_SUBAGENTS_CONSUMED_TTL_MIN", CONSUMED_RECORD_TTL_MS);
	/** `UNCONSUMED_RECORD_TTL_MS` unless `PI_SUBAGENTS_UNREAD_TTL_MIN` overrides it. */
	private readonly unreadTtlMs = retentionMs("PI_SUBAGENTS_UNREAD_TTL_MIN", UNCONSUMED_RECORD_TTL_MS);
	private onComplete?: OnAgentComplete;
	private onStart?: OnAgentStart;
	/** Journals a top-level run when its session exists and when a foreground resume settles. */
	private readonly onRunJournal?: (record: AgentRecord) => void;
	private onQueuedStop?: OnAgentQueuedStop;
	private onReaped?: OnAgentReaped;
	private onCompact?: OnAgentCompact;
	private onUsage?: OnAgentUsage;
	private onMessage?: OnAgentMessage;
	private onSteered?: OnAgentSteered;
	private maxConcurrent: number;
	private maxConcurrentForeground = DEFAULT_MAX_CONCURRENT_FOREGROUND;
	/** Base repos worktrees were created from — so dispose() can prune them all,
	 *  not just the parent repo (caller-supplied cwd can target other repos). */
	private worktreeRepos = new Set<string>();
	/** Per-session dedup set for `scopeWarning` notifications; shared with the extension when wired. */
	warnedScopeMessages = new Set<string>();

	private messageObserver(record: AgentRecord): ((message: AssistantMessageInfo) => void) | undefined {
		const onMessage = this.onMessage;
		return onMessage ? (message) => onMessage(record, message) : undefined;
	}

	/**
	 * Startup phases, keyed by agent id. `spawn()` still returns synchronously,
	 * but an agent using worktree isolation is not running yet when it does —
	 * copying the repo is an awaited git call. This is what `awaitStartup` hands
	 * callers that must fail their tool call on a startup failure, and what
	 * `waitForAll` waits on while a record is "running" with no `promise` yet.
	 * Entries are dropped once the run is underway, and kept (rejected) after a
	 * startup failure so a late `awaitStartup` still sees it.
	 */
	private startups = new Map<string, Promise<void>>();

	/**
	 * Evicted agents that can still be reached by name, keyed by handle. Outlives
	 * the 10-minute record cleanup — that timer exists to bound memory, not to
	 * expire a conversation the user might still want — and is cleared alongside
	 * completed records on session start/switch.
	 */
	private tombstones = new Map<string, AgentTombstone>();
	/** Lowercase handle or alias -> its tombstone, so name checks are lookups, not scans of `tombstones`. */
	private tombstonesByName = new Map<string, AgentTombstone>();
	/** Id -> tombstone. */
	private tombstonesById = new Map<string, AgentTombstone>();

	/** Evicted records by id, oldest first (insertion order). */
	private evictedNotes = new Map<string, EvictedNote>();
	/** Evicted id -> the id its reopened conversation runs under, so the old id keeps resolving (#330). */
	private successors = new Map<string, string>();
	/** Ids whose resume is waiting for the owner; a second resume or the sweep must leave them alone. */
	private awaitingResumeApproval = new Set<string>();

	/**
	 * Agents waiting to start, tagged with the pool they wait on (none for a
	 * start that only waits on the process budget). Each entry is also a waiter
	 * in the process-wide budget queue, which is what actually starts it: the
	 * budget picks the earliest entry, across every manager, whose depth fits
	 * and whose own pool has room, so neither pool can head-of-line-block the
	 * other, and every removal path (`abort`, `abortAll`, `dispose`) stays a
	 * single filter.
	 *
	 * `release` wakes a caller blocked in `spawnAndWait`, and is fired once the
	 * entry's `start` has SETTLED rather than at drain time: startup is async
	 * now, so releasing earlier would wake the caller before `record.promise`
	 * exists and it would read a still-starting agent as one that never ran.
	 * Removing an entry from this array MUST release it — a queued record has no
	 * promise to await, and pi has no tool-execution timeout to bail the caller
	 * out.
	 */
	private queue: QueueEntry[] = [];
	/** Number of currently running background agents. */
	private runningBackground = 0;
	/** Number of currently running foreground (blocking) agents. */
	private runningForeground = 0;
	/** The root host is single-shot, even though child SDK sessions also call themselves print. */
	inlineOnly = false;

	private readonly clock: Clock;
	private readonly homeDir?: string;
	readonly overrides: OverridePolicy;
	constructor(
		onComplete?: OnAgentComplete,
		maxConcurrent = DEFAULT_MAX_CONCURRENT,
		onStart?: OnAgentStart,
		onCompact?: OnAgentCompact,
		onUsage?: OnAgentUsage,
		onSteered?: OnAgentSteered,
		clock: Clock = realClock,
		homeDir?: string,
		onQueuedStop?: OnAgentQueuedStop,
		onReaped?: OnAgentReaped,
		onRunJournal?: (record: AgentRecord) => void,
		onMessage?: OnAgentMessage,
		overrides = new OverridePolicy(),
	) {
		this.clock = clock;
		this.homeDir = homeDir;
		this.overrides = overrides;

		this.onComplete = onComplete;
		this.onStart = onStart;
		// A throwing journal write must not fail the run it describes.
		this.onRunJournal = guardObserver("run journal", onRunJournal);
		this.onQueuedStop = guardObserver("queued stop", onQueuedStop);
		this.onReaped = guardObserver("reaped", onReaped);
		this.onCompact = guardObserver("compaction", onCompact);
		this.onUsage = guardObserver("usage", onUsage);
		this.onMessage = guardObserver("message", onMessage);
		this.onSteered = onSteered;
		this.maxConcurrent = maxConcurrent;
		// Sweep finished records past their retention window (see cleanup()).
		const sweepMs = Math.min(
			MAX_SWEEP_INTERVAL_MS,
			Math.max(MIN_SWEEP_INTERVAL_MS, Math.min(this.consumedTtlMs, this.unreadTtlMs)),
		);
		this.cleanupInterval = this.clock.setInterval(() => this.cleanup(), sweepMs);
		this.cleanupInterval.unref?.();
	}

	/**
	 * Put a run under Plan mode's policy when its owning agent's run is (a nested
	 * child) or the parent session is planning right now (everything else). The gate object is kept, since the child's hooks
	 * hold it.
	 */
	private decidePlanGate(record: AgentRecord, query: () => PlanToolPolicy | undefined): void {
		const policy = this.planPolicyFor(record, query);
		record.planGate ??= {};
		record.planGate.policy = policy;
		if (policy || record.invocation?.planMode) {
			record.invocation ??= {};
			record.invocation.planMode = policy ? true : undefined;
		}
	}

	private planPolicyFor(record: AgentRecord, query: () => PlanToolPolicy | undefined): PlanToolPolicy | undefined {
		const owner = record.parentAgentId === undefined ? undefined : this.agents.get(record.parentAgentId);
		return owner?.planGate?.policy ?? query();
	}

	/**
	 * The Plan policy a resume of `record` started now would run under, without deciding it: for the
	 * resume pre-checks that refuse before {@link resume} touches the record.
	 */
	resumePlanPolicy(record: AgentRecord): PlanToolPolicy | undefined {
		// `spawn` sets `planQuery` on every record this manager holds, as `resume` relies on.
		return this.planPolicyFor(record, record.planQuery!);
	}

	/** Set by {@link detach}: from then on the `pi` this manager's agents were launched with is stale. */
	private detached = false;

	/**
	 * `pi` for a run that may outlive the activation that launched it (#1943). Its bus and `exec` are looked
	 * up at each use, so once this manager is orphaned they are those of the activation that took over.
	 */
	private survivingPi(pi: ExtensionAPI): ExtensionAPI {
		const current = () => (this.detached && livePi()) || pi;
		return {
			...pi,
			get events() {
				return current().events;
			},
			exec: (...args) => current().exec(...args),
		};
	}

	/** Spawns and settles, in order: `spawnSeq` / `settleSeq` on lifecycle events. */
	private lifecycleSequence = 0;

	/** The next lifecycle sequence number; the host stamps `settleSeq` with it at settle. */
	nextSequence(): number {
		return ++this.lifecycleSequence;
	}

	/** Update the max concurrent background agents limit. */
	setMaxConcurrent(n: number) {
		this.maxConcurrent = Math.max(1, n);
		// Start queued agents if the new limit allows
		this.drainQueue();
	}

	getMaxConcurrent(): number {
		return this.maxConcurrent;
	}

	/** Update the max concurrent foreground (blocking) agents limit. 0 = unlimited. */
	setMaxConcurrentForeground(n: number) {
		// Floor 0, not 1: unlimited is a meaningful value here and the default.
		this.maxConcurrentForeground = Math.max(0, n);
		// Start queued agents if the new limit allows — including everything, when
		// the limit is cleared back to unlimited mid-run.
		this.drainQueue();
	}

	getMaxConcurrentForeground(): number {
		return this.maxConcurrentForeground;
	}

	/**
	 * Which pool a spawn is charged to, or undefined for one that is charged to
	 * neither (nested children, detached non-background spawns).
	 *
	 * Nothing here queues when the limit is unset — `poolHasRoom` reports an
	 * unlimited pool as always having room, so that alone is what keeps the
	 * default path identical. The `> 0` guard is belt and braces on top: it also
	 * keeps the counter from churning and the settle path from calling a drain
	 * that would find nothing to do. Both are unobservable, which is why no test
	 * pins them; the observable half — that the default start stays synchronous —
	 * is pinned in `test/foreground-concurrency.test.ts`.
	 */
	private poolFor(record: AgentRecord): Pool | undefined {
		if (occupiesPoolSlot(record)) return "background";
		if (this.maxConcurrentForeground > 0 && occupiesForegroundSlot(record)) return "foreground";
		return undefined;
	}

	private poolHasRoom(pool: Pool): boolean {
		return pool === "background"
			? this.runningBackground < this.maxConcurrent
			: this.maxConcurrentForeground === 0 || this.runningForeground < this.maxConcurrentForeground;
	}

	/**
	 * Spawn an agent and return its ID immediately (for background use).
	 * If the concurrency limit is reached, the agent is queued.
	 *
	 * The id comes back synchronously, but with `isolation: "worktree"` the agent
	 * is not running yet when it does — the repo copy is an awaited git call.
	 * Callers that must fail a tool call on a startup failure await
	 * `awaitStartup(id)`; everyone else sees it on the record (status "error").
	 */
	spawn(pi: ExtensionAPI, ctx: ExtensionContext, type: SubagentType, prompt: string, options: SpawnOptions): string {
		// Validate before the queue branch — a queued spawn should fail at the
		// call, not minutes later at drain. Throw (not warn): programmatic callers
		// can fix and retry; the RPC layer converts throws into error envelopes.
		assertSpawnCwd(options.cwd, ctx.cwd);
		assertValidRequiredTools(options.requiredTools);
		const selection =
			options.modelSelection ??
			selectModel({
				homeDir: options.homeDir ?? this.homeDir,
				agentType: type,
				...definitionInputs(getAgentConfig(type)),
				paramModel: options.model,
				parentModel: ctx.model,
				registry: ctx.modelRegistry,
				cwd: options.configCwd ?? ctx.cwd,
			});
		if (typeof selection === "string") throw new Error(selection);
		if (!options.modelSelection) notifyScopeWarning(ctx, selection.scopeWarning, this.warnedScopeMessages);
		const claim = options.overrideClaim;
		const inputs = selectionInputs(selection);
		if (this.overrides.enabled) {
			if (!inputs || inputs.agentType !== type || (!claim && selection.source === "param")) {
				throw this.overrides.refuse({ model: selection.requested ?? "unknown" }, "unverified selection", {
					caller: options.parentAgentId ?? "root",
					type,
					selection,
				});
			}
			if (
				claim?.request.thinking === undefined &&
				options.thinkingLevel != null &&
				options.thinkingLevel !== inputs.definitionThinking
			) {
				throw this.overrides.refuse({ thinking: options.thinkingLevel }, "unverified effort", {
					caller: options.parentAgentId ?? "root",
					type,
					selection,
				});
			}
		}
		// A reopen confirms before spawning and passes its own recheck instead of a claim.
		const recheckOverride = claim
			? this.overrides.consume(claim, {
					type,
					prompt,
					selection,
					thinking: options.thinkingLevel,
					parent: options.parentAgentId,
				})
			: options.recheckOverride;
		const baseline = claim?.request.model ? selectModel({ ...inputs!, paramModel: undefined }) : undefined;
		options = { ...options, model: selection.model, modelSelection: selection, recheckOverride };
		pi = this.survivingPi(pi);

		const id = randomUUID().slice(0, 17);
		const rosterParent = options.parentAgentId === undefined ? undefined : this.agents.get(options.parentAgentId);
		const abortController = new AbortController();
		const record: AgentRecord = {
			id,
			type,
			// Owned (nested) children are filtered out of every
			// top-level surface, so no handle: nothing can address them and they must
			// not consume a name a top-level sibling could otherwise take.
			handle: !isTopLevelAgent(options)
				? undefined
				: // A reclaimed handle is used as-is: it belongs to the conversation this
					// spawn is reopening, and re-deriving it would lose the numbering.
					(options.reclaim?.handle ?? assignHandle(handleBase(type), this.takenHandles())),
			description: options.description,
			// Reclaimed here, or filled in below from `name` — in which case it must
			// see the handle this record just took, since both come out of the same
			// namespace.
			alias: isTopLevelAgent(options) ? options.reclaim?.alias : undefined,
			// Overwritten below when the spawn is actually queued; a foreground spawn
			// that queues flips to "queued" there rather than being guessed at here,
			// since the pool decision needs the finished record.
			status: options.isBackground ? "queued" : "running",
			toolUses: 0,
			startedAt: this.clock.now(),
			abortController,
			lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
			spawnSeq: this.nextSequence(),
			compactionCount: 0,
			// Raw tri-state (not coerced to a boolean): true = background, false =
			// foreground (has an inline tool-result surface), undefined = caller never
			// declared it (e.g. a cross-extension RPC spawn). The widget's background-
			// only filter excludes only explicit `false`, so undefined agents — which
			// have no inline surface — stay visible instead of vanishing.
			isBackground: options.isBackground,
			toolCallId: options.toolCallId,
			// Whether anyone is awaiting this agent is a property of the agent, not
			// of the call that made it — and both settle paths need it long after
			// `options` has stopped being the interesting object.
			blocking: options.blocking,
			invocation: options.invocation,
			modelFallback: selection.fallback,
			modelSelection: selection,
			overrideRequest: claim?.request,
			baselineModel:
				baseline === undefined ? undefined : typeof baseline !== "string" && baseline.model ? baseline : null,
			modelTier: selection.tier ? tierDisclosure(selection.tier) : undefined,
			previousModelTier: options.previousModelTier,
			previousModelFallback: options.previousModelFallback,
			previousId: options.previousId,
			depth: options.depth ?? 1,
			parentAgentId: options.parentAgentId,
			maxSubagentDepth: options.maxSubagentDepth,
			rootSessionId: options.rootSessionId,
			// Roster membership only; `rootSessionId` keeps its transcript-directory meaning.
			// A nested child takes its root ONLY from its parent record (fail closed when unknown).
			rosterRootId:
				options.parentAgentId !== undefined ? rosterParent?.rosterRootId : ctx.sessionManager?.getSessionId?.(),
			rosterParentRunId: rosterParent?.runId,
			runId: randomUUID(),
		};
		this.decidePlanGate(record, () => queryPlanPolicy(pi.events));
		record.planQuery = () => queryPlanPolicy(pi.events, "restrict");
		this.agents.set(id, record);
		// After the insert, so `takenHandles()` already counts this record's own
		// handle — a spawn named after its own type gets `explore-2`, not a
		// duplicate `explore` that would make resolution ambiguous.
		if (record.handle !== undefined && record.alias === undefined && options.name !== undefined) {
			record.nameBase = handleBase(options.name);
			record.alias = assignHandle(record.nameBase, this.takenHandles());
		}

		const args: SpawnArgs = { pi, ctx, type, prompt, options };

		const pool = this.poolFor(record);
		// `bypassQueue` skips the pool, never the process budget: that ceiling is
		// the one guarantee every path shares.
		const waitPool = options.bypassQueue ? undefined : pool;
		let lease: BudgetLease | undefined;
		try {
			lease = this.admit(record, waitPool);
		} catch (err) {
			this.agents.delete(id);
			throw err;
		}
		try {
			options.onPrepare?.(id);
		} catch (err) {
			this.agents.delete(id);
			releaseBudget(lease);
			this.drainQueue();
			throw err;
		}
		if (lease === undefined) {
			// Queue it — started once its pool has room and the process budget a
			// lease, whichever was missing.
			// Idempotent for background (already "queued"); the flip that matters is
			// a blocking foreground spawn, optimistically marked "running" above.
			record.status = "queued";
			// A queued record never reaches startAgent's signal wiring, so arm the
			// parent abort here or Esc could not release the position.
			if (!this.armQueuedAbort(record, options.signal)) return id;
			let release!: () => void;
			record.startGate = new Promise<void>((resolve) => {
				release = resolve;
			});
			// Failure bookkeeping keys on whether an inline caller gets the throw,
			// which is `blocking`, not on which pool (if any) it waited for.
			const failAs: Pool = record.blocking ? "foreground" : "background";
			this.enqueueStart(
				id,
				record,
				waitPool,
				() => this.launch(id, record, args, failAs),
				() => release(),
			);
			options.onQueued?.(id, this.queue.filter((e) => e.pool === waitPool).length - 1);
			return id;
		}

		record.budgetLease = lease;
		this.launch(id, record, args, undefined);
		return id;
	}

	/**
	 * Wire a parent abort signal for a record that is about to be QUEUED.
	 * `startAgent` does this for running agents, and a queued record never gets
	 * there, so without this Esc could not release a queue position.
	 *
	 * Returns false when the signal is ALREADY aborted, in which case the record
	 * is stopped here and must not be enqueued: `addEventListener` never fires on
	 * an aborted signal, so a `spawnAndWait` on it would wait forever — pi has no
	 * tool-execution timeout to bail it out.
	 *
	 * The listener is removable (`record.detachParentAbort`): `startAgent`
	 * replaces it with its own, and `sendToBackground` must be able to take it
	 * off, or the caller that armed it could stop a run it no longer owns.
	 */
	private armQueuedAbort(record: AgentRecord, signal?: AbortSignal): boolean {
		if (signal === undefined) return true;
		if (signal.aborted) {
			record.status = "stopped";
			record.completedAt = this.clock.now();
			return false;
		}
		this.armParentAbort(record, signal);
		return true;
	}

	/**
	 * Stop `record` when its caller's `signal` aborts, replacing any listener an
	 * earlier stage armed — at most one is live per record, so one call to
	 * `detachParentAbort` cuts the run loose from its caller.
	 */
	private armParentAbort(record: AgentRecord, signal: AbortSignal | undefined): void {
		this.detachParentAbort(record);
		if (signal === undefined) return;
		const onParentAbort = () => this.abort(record.id);
		signal.addEventListener("abort", onParentAbort, { once: true });
		record.detachParentAbort = () => signal.removeEventListener("abort", onParentAbort);
	}

	private detachParentAbort(record: AgentRecord): void {
		record.detachParentAbort?.();
		record.detachParentAbort = undefined;
	}

	/**
	 * The one admission check every start makes: a lease now when `pool` (if
	 * any) has room and the process budget admits `record`'s depth, else
	 * undefined and the caller queues. Throws, having changed nothing, when the
	 * start could never be admitted (deeper than the budget reserves for) or the
	 * budget's wait queue is full.
	 */
	private admit(record: AgentRecord, pool: Pool | undefined): BudgetLease | undefined {
		assertWithinBudgetDepth(record.depth);
		const lease = pool === undefined || this.poolHasRoom(pool) ? tryAcquireBudget(record.depth) : undefined;
		if (lease === undefined && !budgetHasPendingRoom()) throw new Error(BUDGET_QUEUE_FULL_ERROR);
		return lease;
	}

	/** Give back `record`'s budget lease, if it holds one. Callers drain afterwards. */
	private releaseLease(record: AgentRecord): void {
		releaseBudget(record.budgetLease);
		record.budgetLease = undefined;
	}

	/**
	 * Park a start in `queue` and in the process budget. The budget calls
	 * `grant` once the record's depth fits and `pool` (if any) has room; `start`
	 * then runs and `release` fires when it settles. A record that stopped being
	 * "queued" without being dequeued hands the lease straight back.
	 */
	private enqueueStart(
		id: string,
		record: AgentRecord,
		pool: Pool | undefined,
		start: () => Promise<void>,
		release: () => void,
	): void {
		let markLeft!: () => void;
		const left = new Promise<void>((resolve) => {
			markLeft = resolve;
		});
		const entry: QueueEntry = {
			id,
			record,
			pool,
			start,
			release: () => {
				release();
				markLeft();
			},
			// enqueueBudget only registers; grant cannot run until the next pump,
			// after this entry has been initialized and published in the queue.
			cancel: enqueueBudget({
				depth: record.depth,
				ready: () => pool === undefined || this.poolHasRoom(pool),
				grant: (lease) => {
					this.queue = this.queue.filter((e) => e !== entry);
					if (this.agents.get(id) !== record || record.status !== "queued") {
						releaseBudget(lease);
						entry.release();
						return;
					}
					record.budgetLease = lease;
					// Detached, and never rejects: a late failure (e.g. strict worktree
					// isolation) lands on the record inside `launch`. The release waits
					// for that startup to SETTLE: a release at grant time would wake a
					// blocked `spawnAndWait` while `record.promise` was still undefined,
					// and it would read a healthy agent as one that never ran.
					void entry.start().then(
						() => entry.release(),
						() => entry.release(),
					);
				},
			}),
			left,
		};
		this.queue.push(entry);
	}

	/** Add `delta` to the running count of `pool`; no pool, no count. */
	private chargePool(pool: Pool | undefined, delta: 1 | -1): void {
		if (pool === "background") this.runningBackground += delta;
		else if (pool === "foreground") this.runningForeground += delta;
	}

	/**
	 * Kick off an agent's startup and register it under `startups`. The returned
	 * promise never rejects — the failure is delivered through `awaitStartup`,
	 * and to the record.
	 *
	 * @param failAs - For a start that QUEUED (on a pool or on the budget
	 *   alone), how a startup failure is reported: "foreground" when an inline
	 *   `spawnAndWait` caller gets it as a throw, else "background". Undefined
	 *   for an immediate start. A queued start can begin minutes after `spawn()`
	 *   returned, and nobody is awaiting `awaitStartup` by then, so its failure
	 *   lives on the record as status "error". An immediate start instead drops
	 *   the record, exactly as the throw out of `spawn()` did: no orphan in
	 *   `listAgents()`, and the handle goes back.
	 */
	private launch(id: string, record: AgentRecord, args: SpawnArgs, failAs: Pool | undefined): Promise<void> {
		const startup = this.startAgent(id, record, args).then(
			() => {
				this.startups.delete(id);
			},
			(err) => {
				this.startups.delete(id);
				try {
					if (failAs !== undefined) {
						// Mirrors settleRun: an inline caller gets this failure as a throw
						// out of spawnAndWait, so an unconsumed record would ALSO nudge the
						// session about it — the same failure reported twice.
						if (failAs === "foreground") markConsumed(record, this.clock.now());
						record.status = "error";
						record.error = errorMessage(err);
						record.completedAt = this.clock.now();
						try {
							this.onComplete?.(record);
						} catch {
							/* the startup failure is the error worth reporting */
						}
					} else {
						this.agents.delete(id);
					}
				} finally {
					// The agent never kept its slot (startAgent gives it back on failure)
					// or its lease, so anything queued behind it can go now.
					this.releaseLease(record);
					this.drainQueue();
				}
				throw err;
			},
		);
		this.startups.set(id, startup);
		// Nothing is obliged to await `startups` — swallow the rejection once here
		// so an unawaited startup can't take the process down, and hand callers
		// (drainQueue) that swallowed promise.
		return startup.catch(() => {});
	}

	/**
	 * Resolves once the agent is actually running, and rejects with the startup
	 * failure (strict worktree isolation) that `spawn()` used to throw before the
	 * repo copy became async. Resolves immediately for an agent that is already
	 * running, still queued, or unknown — so callers can await it unconditionally.
	 *
	 * Call it in the same tick as the `spawn()` it belongs to: a failed startup
	 * takes its record (and this entry) with it, exactly as the throw did.
	 */
	awaitStartup(id: string): Promise<void> {
		return this.startups.get(id) ?? Promise.resolve();
	}

	/** Actually start an agent (called immediately or from queue drain). */
	private async startAgent(id: string, record: AgentRecord, { pi, ctx, type, prompt, options }: SpawnArgs) {
		// Re-validate the cwd (caller-supplied, else the session's): queued spawns can start minutes after
		// spawn()'s check, and the directory may be gone by then (TOCTOU). Same
		// curated errors; drainQueue parks a throw on the record as an error.
		assertSpawnCwd(options.cwd, ctx.cwd);
		// Single resolution point for the caller-supplied cwd — the worktree base
		// repo and both cleanup calls below MUST agree on this value forever.
		const customCwd = options.cwd ?? undefined; // null (RPC "unset") → undefined
		const baseCwd = customCwd ?? ctx.cwd;

		// Take the running state — and with it the concurrency slot — BEFORE the
		// first await. Creating a worktree is an awaited git call, and drainQueue
		// reads the pool counters synchronously in a loop: incrementing after the
		// await would let it start every queued agent at once while the first is
		// still copying its repo. Claiming "running" here also keeps abort() and
		// abortAll() able to reach an agent whose worktree is still being created.
		//
		// The pool is resolved ONCE, here, and recorded for `settleRun`:
		// `poolFor` reads `maxConcurrentForeground`, which the user can change from
		// `/agents → Settings` mid-run, so recomputing it at settle time would
		// decrement a pool this run never charged (counter underflow, limit
		// silently lifted) or skip the decrement for one it did (leaked slot —
		// every later blocking spawn queues forever). Only `sendToBackground`
		// changes it afterwards, moving the counters with it. The two startup exits
		// below never reach `settleRun`, so they hand the slot back themselves.
		record.chargedPool = this.poolFor(record);
		record.status = "running";
		record.startedAt = this.clock.now();
		record.startGate = undefined;
		this.chargePool(record.chargedPool, 1);

		// Hold the pool slot BEFORE awaiting admission, just as for worktree creation.
		try {
			options.recheckOverride?.();
			const selected = options.modelSelection;
			if (selected && needsModelAdmission(selected)) {
				const hadTierBinding = Boolean(selected.tierBinding);
				const block = await admitModelSelection(selected, ctx.modelRegistry, pi.events);
				// Admission may drop an approved tier, but an inherited baseline is free to fail over.
				if (hadTierBinding) options.recheckOverride?.();
				// A child that only inherits an admitted parent has no tier of its own to disclose.
				if (selected.tier) record.modelTier = tierDisclosure(selected.tier);
				record.modelFallback = selected.fallback;
				if (block) throw new Error(`${modelSelectionNote(record)} ${describeBlock(block)} The agent was not started.`);
				if (record.abortController?.signal.aborted || options.signal?.aborted)
					throw new Error("Agent aborted during model admission.");
			}
			if (record.modelTier) {
				record.invocation ??= {};
				Object.assign(record.invocation, describeSelection(options.modelSelection, ctx.modelRegistry));
			}
		} catch (error) {
			this.chargePool(record.chargedPool, -1);
			if (record.status === "running") throw error;
			// An explicit stop already settled the record. Keep that outcome even
			// if admission refused the model or threw while unwinding.
			this.detachParentAbort(record);
			this.releaseLease(record);
			this.drainQueue();
			return;
		}

		// Worktree isolation: try to create a temporary git worktree. Strict —
		// fail loud if not possible (no silent fallback to main tree). Done BEFORE
		// the run is kicked off so a failure doesn't leave a half-running agent.
		// The project switch is enforced here as well as at the tool boundary
		// because cross-extension RPC forwards its options unvalidated — a schema
		// that omits the field can't stop a caller that never saw the schema.
		// The agent file's `isolation:` is resolved here too, not by each caller:
		// mentions pass none, and RPC forwards only its caller's value.
		const isolation = getAgentConfig(type)?.isolation ?? options.isolation;
		// A worktree exists to make edits, which a child started while planning may not.
		if (isolation === "worktree" && record.planGate?.policy) {
			this.chargePool(record.chargedPool, -1);
			throw new Error(
				'Cannot run with isolation: "worktree" while Plan mode is active: a worktree exists to make edits. Omit `isolation`, or leave Plan mode first.',
			);
		}
		let worktreeCwd: string | undefined;
		if (isolation === "worktree" && isWorktreeIsolationEnabled()) {
			let wt: WorktreeInfo;
			try {
				wt = await createWorktree(pi, baseCwd, id);
			} catch (err) {
				this.chargePool(record.chargedPool, -1);
				const cause = errorMessage(err);
				// Only a parent-cwd spawn can be fixed by pointing `cwd` elsewhere.
				const hint =
					customCwd === undefined
						? " To isolate another repo, pass its path as the `Agent` tool's `cwd`; or omit `isolation`."
						: " Pass a `cwd` inside a git repo with at least one commit, or omit `isolation`.";
				throw new Error(`Cannot run with isolation: "worktree": ${cause}.${hint}`);
			}
			record.worktree = wt;
			// workPath preserves subdirectory scoping for caller-supplied cwds: a
			// cwd deep in a monorepo maps to the same subdir inside the copy, not
			// the copied repo's root. Plain worktree spawns keep the historical
			// behavior (agent at the copy's root) — moving them to workPath would
			// also move .pi config discovery when the parent session sits in a repo
			// subdirectory, silently dropping extensions/skills.
			worktreeCwd = customCwd !== undefined ? wt.workPath : wt.path;
			this.worktreeRepos.add(baseCwd);
			// The widget's "worktree" tag reads this; only callers that resolve the
			// agent file themselves seed it.
			record.invocation ??= {};
			record.invocation.isolation = "worktree";

			// No longer "running" means a stop landed while the copy was being made
			// (abort(), abortAll()) — a window that did not exist when creation was
			// synchronous. The record is already terminal, so launching the run would
			// burn tokens on work nobody is waiting for: discard the fresh (and by
			// definition unchanged) worktree instead.
			if (record.status !== "running") {
				this.chargePool(record.chargedPool, -1);
				recordWorktreeCleanup(record, await cleanupWorktree(pi, baseCwd, wt, options.description));
				if (record.worktreeResult?.error) {
					if (!record.isBackground) markConsumed(record, this.clock.now());
					try {
						this.onComplete?.(record);
					} catch {
						/* do not strand the lease */
					}
				}
				// After the cleanup, not before: the copy is still being removed until here.
				this.releaseLease(record);
				this.drainQueue();
				return;
			}
		}

		// A throwing `onStart` fails the startup like a worktree failure: hand the
		// slot back and remove the copy, since nothing will ever settle this run.
		// The lease goes back in `launch`, after the cleanup.
		try {
			this.onStart?.(record);
		} catch (err) {
			this.chargePool(record.chargedPool, -1);
			if (record.worktree) {
				try {
					recordWorktreeCleanup(record, await cleanupWorktree(pi, baseCwd, record.worktree, options.description));
				} catch {
					/* ignore unexpected cleanup errors */
				}
			}
			if (record.worktreeResult?.error) {
				const message = err instanceof Error ? err.message : String(err);
				throw new Error(`${message}\n${record.error}`);
			}
			throw err;
		}

		// Wire parent abort signal to stop the subagent when the parent is interrupted.
		// A queued spawn can start minutes after the caller handed us its signal,
		// by which time it may already be aborted — and `addEventListener` would
		// never fire, leaving a child the parent can no longer reach.
		if (options.signal?.aborted) this.abort(id);
		else this.armParentAbort(record, options.signal);
		const detach = () => this.detachParentAbort(record);

		record.ranThisRun = record.status === "running";
		record.resultFinalizing = true;
		const promise = runAgent(ctx, type, prompt, {
			pi,
			homeDir: options.homeDir ?? this.homeDir,
			agentId: id,
			model: options.modelSelection?.model,
			modelSelection: record.modelSelection!,
			maxTurns: options.maxTurns,
			isolated: options.isolated,
			requiredTools: options.requiredTools,
			inheritContext: options.inheritContext,
			thinkingLevel: options.thinkingLevel,
			planGate: record.planGate,
			parentPrompt: options.parentPrompt,
			backgroundWake: this.backgroundWakeFor(id),
			resumeSessionFile: options.resumeSessionFile,
			verifyResumeFile: options.verifyResumeFile,
			restoreConfiguredRoute: options.restoreConfiguredRoute,
			nested: options.parentAgentId !== undefined,
			// Worktree wins for the working dir (the agent must run in the copy —
			// which, with a custom cwd, was created from that target). Config stays
			// with the parent project when a caller-supplied cwd is in play; it must
			// stay undefined otherwise so plain worktree runs keep resolving config
			// (incl. relative extension paths and memory) inside the worktree copy.
			cwd: worktreeCwd ?? customCwd,
			// Set iff a worktree was created (see above) — names the directory the
			// copy came from, so the prompt can tell the agent not to work there.
			worktreeBase: worktreeCwd ? baseCwd : undefined,
			configCwd: options.configCwd ?? (customCwd !== undefined ? ctx.cwd : undefined),
			configProjectTrusted: options.configCwd !== undefined ? options.configProjectTrusted : undefined,
			signal: record.abortController!.signal,
			onToolActivity: (activity) => {
				if (activity.type === "end") record.toolUses++;
				options.onToolActivity?.(activity);
			},
			onTurnEnd: options.onTurnEnd,
			onTextDelta: options.onTextDelta,
			onModelCall: options.onModelCall,
			onAssistantMessage: this.messageObserver(record),
			onAssistantUsage: (usage, message) => {
				relabelFromResponse(record, message);
				addUsage(record.lifetimeUsage, usage);
				this.onUsage?.(record, usage);
				options.onAssistantUsage?.(usage);
			},
			onCompaction: (info) => {
				record.compactionCount++;
				this.onCompact?.(record, info);
				options.onCompaction?.(info);
			},
			nestedRuntime: {
				manager: this,
				parentAgentId: id,
				depth: record.depth,
				maxSubagentDepth: record.maxSubagentDepth,
			},
			onSessionCreated: (session) => {
				record.session = session;
				// Capture now, while the session object exists: after eviction this
				// path is the only thing that can reopen the conversation, and an
				// in-memory session reports undefined, which correctly means
				// "nothing to come back to".
				// Optional chaining, not defensiveness for its own sake: this is the
				// only field read off the session at creation, so an older pi or a
				// stubbed session must degrade to "not resumable" rather than throw
				// and take the whole spawn down with it.
				record.sessionFile = session.sessionManager?.getSessionFile?.();
				// Same reason, different field: the model and thinking level are only
				// knowable once pi has resolved its defaults and clamped the level to
				// what the model supports. Writing them back here makes the record
				// authoritative, so every surface reads one place instead of each
				// re-deriving "session, else the request" for itself.
				if (session.model) {
					record.invocation ??= {};
					// Read the kept request first: a caller's level survives being clamped
					// AND, one line later, being replaced by the effective one.
					const requested = record.invocation.requestedThinking ?? record.invocation.thinking;
					// Snapshot before the writeback below: once the session level lands in
					// `thinking`, "no ask" is indistinguishable from "asked for the default".
					record.askedThinking = requested;
					Object.assign(
						record.invocation,
						record.modelTier?.kind === "routed" && record.modelTier.admitted
							? describeSelection(options.modelSelection, ctx.modelRegistry)
							: isVirtualModel(session.model)
								? describeVirtualModel(session.model)
								: describeModel(session.model),
					);
					// Guarded for the reason above: a session that reports no level keeps
					// the request rather than losing it. Overwriting unconditionally would
					// turn an older or stubbed session into a blank `thinking:` tag, which
					// is worse than the stale-but-true value it replaced.
					if (session.thinkingLevel) {
						record.invocation.thinking = session.thinkingLevel;
						if (requested && requested !== session.thinkingLevel) {
							record.invocation.requestedThinking = requested;
						}
					}
				}
				this.overrides.started(record, session.model, session.thinkingLevel);
				// The transcript says it too: it is what someone opens to find out what ran.
				if (record.modelFallback && record.outputFile)
					appendModelFallbackEntry(record.outputFile, record.id, record.modelFallback);
				if (record.modelTier && record.outputFile) appendModelTierEntry(record.outputFile, record.id, record.modelTier);
				// Flush any steers that arrived before the session was ready
				if (record.pendingSteers?.length) {
					for (const msg of record.pendingSteers) {
						session.steer(msg).catch(() => {});
					}
					record.pendingSteers = undefined;
				}
				this.onRunJournal?.(record);
				options.onSessionCreated?.(session);
			},
		})
			.then(async ({ responseText, session, aborted, steered, failure }) => {
				this.settleOutcome(record, { text: responseText, failure, aborted, steered });
				this.abortOwnedChildren(id);
				record.session = session;

				detach();

				// Final flush of streaming output file
				if (record.outputCleanup) {
					try {
						record.outputCleanup();
					} catch {
						/* ignore */
					}
					record.outputCleanup = undefined;
				}

				// Clean up worktree if used
				if (record.worktree) {
					const wtResult = await cleanupWorktree(pi, baseCwd, record.worktree, options.description);
					recordWorktreeCleanup(record, wtResult);
					if (!wtResult.error && wtResult.hasChanges && wtResult.branch) {
						// With a caller-supplied cwd the branch lives in THAT repo, not the
						// parent session's — say so, or the orchestrator merges in the wrong repo.
						// Named by its toplevel: the cwd may be a subdirectory of it.
						const repo = record.worktree.repoRoot;
						const repoNote = customCwd !== undefined ? ` in \`${repo}\`` : "";
						record.result =
							responseText +
							`\n\n---\nChanges saved to branch \`${wtResult.branch}\`${repoNote}. Merge with: \`git merge ${wtResult.branch}\`${customCwd !== undefined ? ` (run in \`${repo}\`)` : ""}`;
					}
				}

				this.settleRun(record, true);
				return responseText;
			})
			.catch(async (err) => {
				// Don't overwrite status if externally stopped via abort()
				if (record.status !== "stopped") {
					record.status = "error";
				}
				record.error = errorMessage(err);
				record.completedAt ??= this.clock.now();
				this.abortOwnedChildren(id);

				detach();

				// Final flush of streaming output file on error
				if (record.outputCleanup) {
					try {
						record.outputCleanup();
					} catch {
						/* ignore */
					}
					record.outputCleanup = undefined;
				}

				// Best-effort worktree cleanup on error
				if (record.worktree) {
					try {
						const wtResult = await cleanupWorktree(pi, baseCwd, record.worktree, options.description);
						recordWorktreeCleanup(record, wtResult);
					} catch {
						/* ignore cleanup errors */
					}
				}

				this.settleRun(record, false);
				return "";
			});

		record.promise = promise;

		// Notify caller that spawn is complete (record is in the map, promise is set).
		// Called synchronously — onSessionCreated fires asynchronously inside runAgent.
		// Used by spawnAndWait to let the caller set up output files before streaming
		// starts. Read off the options, so a spawn that started from a queue drain
		// still reaches the caller that queued it.
		options.onSpawned?.(id);
	}

	/**
	 * The shared tail of both settle paths: release whatever pool slot the run
	 * held, notify, and let the queue drain into the freed slot.
	 *
	 * The decrement lives HERE and nowhere else. `abort()` on a running record
	 * only fires its controller and leaves the run to settle normally, so
	 * decrementing there too would double-free — permanently lifting the limit.
	 *
	 * Foreground agents fire `onComplete` for lifecycle symmetry, with
	 * `resultConsumed` set so the callback skips notifications the inline result
	 * already delivered.
	 *
	 * @param guardCallback swallow a throwing `onComplete` (the success path does;
	 *   the error path historically did not, and keeps not doing so).
	 *
	 * Releases `record.chargedPool` — the pool the run was charged to at start
	 * (or moved to by `sendToBackground`), never a recomputed one, so a mid-run
	 * change to `maxConcurrentForeground` can't make the release disagree with
	 * the acquire.
	 */
	private settleRun(record: AgentRecord, guardCallback: boolean): void {
		syncDeferredTodos(record);
		record.resultFinalizing = false;
		if (!record.isBackground) markConsumed(record, this.clock.now());
		// Nobody waits on a settled run; a later foreground resume must not look
		// like a spawn `sendToBackground` could hand off.
		record.blocking = false;
		this.chargePool(record.chargedPool, -1);
		// Every run that reaches here holds a budget lease (each start takes one),
		// so every settle frees a slot some queued start, in any manager, may need.
		this.releaseLease(record);

		try {
			if (guardCallback) {
				try {
					this.onComplete?.(record);
				} catch {
					/* ignore completion side-effect errors */
				}
			} else {
				this.onComplete?.(record);
			}
		} finally {
			// Drained even when an unguarded `onComplete` throws: the slot and lease
			// are already free, and a waiter that misses this drain may be the child
			// a running parent is blocked on, with nothing else left to pump.
			this.drainQueue();
		}
	}

	/**
	 * What `id`'s runner drains between prompts: its own background children's
	 * results, worded as `get_subagent_result` would fetch them (#1490).
	 */
	private backgroundWakeFor(id: string): BackgroundWake {
		return createBackgroundWake(this, id, {
			format: (record) => formatRecord(record, "fetched"),
			now: () => this.clock.now(),
		});
	}

	/**
	 * Stop the nested children a settled parent owns. Nested records are hidden
	 * from the UI and only their owner can consume them, so a child outliving its
	 * parent would burn tokens unseen with no way to reach it. Grandchildren are
	 * covered transitively — each abort lands in that child's own settle path.
	 */
	private abortOwnedChildren(parentId: string): void {
		for (const [id, record] of this.agents) {
			if (record.parentAgentId === parentId) this.abort(id);
		}
	}

	/**
	 * Start queued agents up to each pool's concurrency limit and the process
	 * budget. The budget owns the order (`pumpBudget`): the earliest waiter, in
	 * any manager, whose depth fits and whose own pool has room. Eligibility per
	 * entry rather than `shift`: with one queue serving several limits, a
	 * saturated pool at the head would otherwise stall everything behind it.
	 * Taking the earliest eligible entry keeps FIFO within each pool.
	 */
	private drainQueue() {
		pumpBudget();
	}

	/**
	 * Remove queued entries and wake anyone blocked on them. The single point
	 * that enforces "leaving the queue releases the waiter" — a missed release is
	 * an unbounded hang, not a failed call.
	 */
	private dequeue(pred: (entry: QueueEntry) => boolean): void {
		const kept: typeof this.queue = [];
		const removed: QueueEntry[] = [];
		for (const entry of this.queue) (pred(entry) ? removed : kept).push(entry);
		this.queue = kept;
		for (const entry of removed) {
			entry.cancel();
			entry.release();
		}
	}

	/**
	 * Spawn an agent and wait for completion (foreground use).
	 * Charged to the foreground pool (`maxConcurrentForeground`), which is
	 * unlimited by default; never to the background one.
	 * Returns { id, record } so callers can access the agent ID.
	 *
	 * @param onSpawned - Called synchronously once the run is kicked off, before
	 *   onSessionCreated fires.
	 */
	async spawnAndWait(
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		type: SubagentType,
		prompt: string,
		options: Omit<SpawnOptions, "isBackground">,
		onSpawned?: (id: string) => void,
	): Promise<{ id: string; record: AgentRecord }> {
		// `blocking` is what maxConcurrentForeground bounds, and this is its only
		// source. onSpawned rides on the options rather than on a field of this
		// manager: a queued spawn starts at drain time, long after any install/
		// restore pair around this call would have put the field back — and it now
		// fires after an await (worktree creation) even on the immediate path.
		const id = this.spawn(pi, ctx, type, prompt, {
			...options,
			isBackground: false,
			blocking: true,
			onSpawned,
		});
		const record = this.agents.get(id)!;

		// Queued: nothing to await yet — the promise appears when the drain starts
		// it. The gate resolves (never rejects) on every path out of the queue,
		// start and abort alike, so a rejection can never escape into the caller's
		// tool `execute` and take down pi's whole Promise.all tool batch.
		if (record.status === "queued") await record.startGate;

		// The run promise only exists once startup is past its awaited repo copy —
		// without this the call would return before the agent had started at all.
		// A startup failure (strict worktree isolation) rejects here, which is what
		// the immediate path owes its caller: the Agent tool reports failure by
		// letting this throw out of `execute`. A queued spawn's failure landed on
		// the record instead (nobody was awaiting `startups` at drain time) and is
		// rethrown below, so the contract is the same either way.
		await this.awaitStartup(id);

		// Undefined if the agent stopped before the runner, whether queued, in
		// admission or mid-copy. The caller renders the already terminal record.
		if (record.promise) await record.promise;

		// A record that ended "error" without ever getting a promise never ran: the
		// same startup failure spawn() rethrows on the immediate path (#179). Keep
		// one contract rather than letting queue pressure decide whether a strict
		// worktree failure throws or returns as a result.
		if (record.promise === undefined && record.status === "error") {
			throw new Error(record.error);
		}
		return { id, record };
	}

	/**
	 * Hand a live run to the background without restarting it. The session,
	 * promise, in-flight turn, transcript and worktree all continue under the
	 * same id; what changes is who answers for it. The caller's parent-abort
	 * listener comes off (its Esc no longer reaches the run — `abort()` and
	 * `/agents` still do), the slot moves to the background pool, and the run
	 * then settles through the ordinary background path, since `settleRun`
	 * reads the live `isBackground` and `chargedPool`.
	 *
	 * Releasing the caller is the caller's job — the `Agent` tool races its own
	 * wake-up against `spawnAndWait`. This only refuses what it can see: a run
	 * nobody is blocking on (a background or detached spawn, one already handed
	 * off, or a foreground RESUME — `blocking` is cleared when the spawned run
	 * settles, and a resume never charged the slot this would move), and one
	 * that reports through something other than the session (a nested child).
	 *
	 * The background slot is taken even when the pool is full: suspending a
	 * live run is not an option, so it runs over the limit and queued
	 * background work waits for the count to drop, as with `bypassQueue`.
	 */
	sendToBackground(id: string): boolean {
		const record = this.agents.get(id);
		if (!record?.blocking || !isTopLevelAgent(record) || record.status !== "running" || !record.promise) return false;

		this.detachParentAbort(record);
		this.chargePool(record.chargedPool, -1);
		record.chargedPool = "background";
		this.chargePool(record.chargedPool, 1);
		record.blocking = false;
		record.isBackground = true;
		record.resultConsumed = false;
		// A freed foreground slot may have unblocked a queued blocking spawn.
		this.drainQueue();
		return true;
	}

	/**
	 * Resume an existing agent session with a new prompt.
	 */
	async resume(
		id: string,
		prompt: string,
		signal?: AbortSignal,
		options?: ResumeOptions,
	): Promise<AgentRecord | undefined> {
		const record = this.agents.get(id);
		if (!record?.session) return undefined;

		// Never re-enter a run that is still in flight, on either path. Starting a
		// second run would overwrite record.abortController — orphaning the live
		// run beyond the reach of `/agents` stop and abortAll() — take a second
		// pool slot and budget lease, and then reject from session.prompt() with
		// "Agent is already processing", whose settle path would abort the LIVE
		// run's children and report a failure for a run that is still going. A
		// detached resume makes this easy to hit (the caller gets control back
		// while the record stays "running"), and parallel tool calls make it
		// possible inline. Checked before anything below mutates the record, and
		// both paths flip the status synchronously, so a second call made in the
		// same tick is refused too. The caller decides whether to wait or steer.
		if (record.status === "running" || record.status === "queued" || record.resultFinalizing) return undefined;
		// A spent override never carries into another run. Only an overridden record
		// awaits here, so an ordinary resume still flips its status synchronously.
		// A start that then waits rechecks the confirmed session and route, like a queued spawn.
		let recheckOverride: (() => void) | undefined;
		if (record.overrideRequest) {
			if (this.awaitingResumeApproval.has(id)) return undefined;
			this.awaitingResumeApproval.add(id);
			try {
				recheckOverride = await this.overrides.confirmResume(
					record,
					{ prompt, caller: record.parentAgentId ?? "root" },
					options?.approvalSignal ?? signal,
				);
			} finally {
				this.awaitingResumeApproval.delete(id);
			}
			// A session switch may have dropped the record while the owner decided.
			if (this.agents.get(id) !== record) return undefined;
		}
		options?.onAdmitted?.();
		// Decided per run: a resume after the parent left Plan gets its full surface back.
		// `spawn` sets `planQuery` on every record this manager holds.
		this.decidePlanGate(record, record.planQuery!);
		// Background resume: settle asynchronously and notify on completion exactly
		// like a background spawn, returning immediately with the record still
		// "running" — or "queued" when at the concurrency limit. Previously
		// run_in_background was ignored on resume (the Agent tool's resume branch
		// returned before its background branch, and resume() only ever awaited
		// inline), so a resumed agent always blocked the caller until it finished.
		if (options?.isBackground) {
			// The pool it will be charged to once `isBackground` is set below; asked
			// before anything mutates the record, so a refusal leaves it untouched.
			const pool: Pool | undefined = occupiesPoolSlot({ ...record, isBackground: true }) ? "background" : undefined;
			const lease = this.admit(record, pool);
			if (options?.toolCallId !== undefined) record.toolCallId = options.toolCallId ?? undefined;
			record.runId = randomUUID();

			record.isBackground = true;
			record.resultConsumed = false;
			record.noticeDelivered = undefined;
			record.ranThisRun = false;
			record.consumedAt = undefined;
			record.result = undefined;
			record.error = undefined;
			delete record.deferredTodos;
			record.completedAt = undefined;
			record.status = "queued";

			// `startResume` throws only from the `onStart` callback, after it has
			// charged the pool and with the lease held: hand both back and leave the
			// record an error rather than "running" forever.
			const start = () => {
				try {
					this.startResume(id, record, prompt, signal, options);
				} catch (err) {
					if (occupiesPoolSlot(record)) this.runningBackground--;
					this.releaseLease(record);
					record.status = "error";
					record.error = errorMessage(err);
					record.completedAt = this.clock.now();
					this.drainQueue();
					throw err;
				}
			};
			if (lease === undefined) {
				// At a limit — queue it, started when a slot and a lease free up. A
				// detached resume has no inline caller, hence nothing to release. The
				// queue is shared with spawns, whose startup is async, so entries are
				// promise-shaped even though a resume starts synchronously; a failure
				// is reported here, since the budget pump swallows throws.
				this.enqueueStart(
					id,
					record,
					pool,
					async () => {
						try {
							recheckOverride?.();
						} catch (err) {
							// Refused before `startResume` charged the pool: only the lease is held.
							this.failResume(record, err);
							this.releaseLease(record);
							this.onComplete?.(record);
							this.drainQueue();
							return;
						}
						try {
							start();
						} catch {
							this.onComplete?.(record);
						}
					},
					() => {},
				);
			} else {
				record.budgetLease = lease;
				start();
			}
			return record;
		}

		// Foreground resume: run inline and return the settled record. Takes a
		// budget lease like everything else, waiting for one if the process is at
		// its limit; the caller's signal (or `/agents` stop) releases the wait.
		// No pool: the foreground pool does not cover resumes (see the README).
		const lease = this.admit(record, undefined);
		if (options?.toolCallId !== undefined) record.toolCallId = options.toolCallId ?? undefined;
		record.runId = randomUUID();
		record.ranThisRun = false;
		record.noticeDelivered = undefined;
		record.status = lease === undefined ? "queued" : "running";
		record.budgetLease = lease;
		record.startedAt = this.clock.now();
		record.completedAt = undefined;
		record.result = undefined;
		record.error = undefined;
		delete record.deferredTodos;
		// Fresh controller, as on the detached path: `abort()` fires whatever
		// `record.abortController` holds, and the spawn's has long settled — so a
		// stop from `/agents` or the caller's Esc would mark the record stopped
		// while the resumed prompt ran on to completion.
		const abortController = new AbortController();
		record.abortController = abortController;
		this.armParentAbort(record, signal);
		// `addEventListener` never fires on a signal that is already aborted, and
		// the runner skips the prompt only when ITS signal is — stop now, so that
		// holds for a resume issued on a call that was cancelled first. On a
		// record still waiting for a lease this stops it outright.
		if (signal?.aborted) this.abort(id);

		if (lease === undefined) {
			// The queue entry's `start` only marks the record running: the run itself
			// stays inline below, so the caller awaits the same `resumeAgent` call
			// as an unqueued resume, and the lease the grant handed over is released
			// by the same tail. `granted` tells a grant from a removal (abort,
			// dispose), which resolves the same promise.
			let granted = false;
			if (record.status === "queued") {
				await new Promise<void>((resolve) => {
					this.enqueueStart(
						id,
						record,
						undefined,
						async () => {
							granted = true;
							record.status = "running";
							record.startedAt = this.clock.now();
						},
						resolve,
					);
				});
			}
			// Removed while it waited: it never ran, so there is nothing to settle.
			// `abort` already marked it stopped; `dispose` and `detach` did not.
			if (!granted) {
				if (record.status === "queued") {
					record.status = "stopped";
					record.completedAt = this.clock.now();
				}
				markConsumed(record, this.clock.now());
				this.detachParentAbort(record);
				return record;
			}
		}

		record.resultFinalizing = true;
		record.inlineResume = true;
		try {
			// Only a run that waited for its lease; a refusal settles like any failed resume.
			if (lease === undefined) recheckOverride?.();
			// Positive evidence for the reap notice: only a live signal means the prompt runs.
			record.ranThisRun = record.status === "running";
			if (record.ranThisRun) this.onRunJournal?.(record);
			this.settleOutcome(
				record,
				await resumeAgent(record.session, prompt, {
					type: record.type,
					planPolicy: record.planGate?.policy,
					maxTurns: options?.maxTurns ?? record.invocation?.maxTurns,
					requiredTools: options?.requiredTools,
					onTurnEnd: options?.onTurnEnd,
					onTextDelta: options?.onTextDelta,
					onModelCall: options?.onModelCall,
					onAssistantMessage: this.messageObserver(record),
					onToolActivity: (activity) => {
						if (activity.type === "end") record.toolUses++;
						options?.onToolActivity?.(activity);
					},
					onAssistantUsage: (usage, message) => {
						relabelFromResponse(record, message);
						addUsage(record.lifetimeUsage, usage);
						this.onUsage?.(record, usage);
						options?.onAssistantUsage?.(usage);
					},
					onCompaction: (info) => {
						record.compactionCount++;
						this.onCompact?.(record, info);
						options?.onCompaction?.(info);
					},
					signal: abortController.signal,
					backgroundWake: this.backgroundWakeFor(id),
				}),
			);
		} catch (err) {
			this.failResume(record, err);
		}
		record.inlineResume = false;
		syncDeferredTodos(record);
		this.detachParentAbort(record);
		record.resultFinalizing = false;
		// The caller gets the settled record inline, whatever the outcome.
		markConsumed(record, this.clock.now());

		// Same contract as the spawn settle paths: children spawned during the
		// resumed turn must not outlive it — nothing else can see or reach them.
		this.abortOwnedChildren(id);

		this.releaseLease(record);
		this.drainQueue();
		this.onRunJournal?.(record);
		return record;
	}

	/**
	 * Write a run's outcome onto its record — a spawn's or a resume's, with one
	 * precedence: an external stop keeps "stopped"; a hard abort (turn limit +
	 * grace) is "aborted"; a failed final turn (a provider error pi resolved
	 * instead of rejecting, #144) is an "error", not a completion with an empty
	 * or stale result; otherwise "steered" or "completed". The run's text stays
	 * available in every case.
	 */
	private settleOutcome(
		record: AgentRecord,
		{ text, failure, aborted, steered }: Awaited<ReturnType<typeof resumeAgent>>,
	): void {
		if (record.status !== "stopped") {
			if (aborted) {
				record.status = "aborted";
			} else if (failure) {
				record.status = "error";
				record.error = failure;
			} else {
				record.status = steered ? "steered" : "completed";
			}
		}
		record.result = text;
		record.completedAt ??= this.clock.now();
	}

	/** A resume whose runner rejected: an error, unless an external stop got there first. */
	private failResume(record: AgentRecord, err: unknown): void {
		if (record.status !== "stopped") {
			record.status = "error";
			record.error = errorMessage(err);
		}
		record.completedAt ??= this.clock.now();
	}

	/**
	 * Start a background resume run: detached, settling and notifying like
	 * startAgent's background path. Invoked immediately, or from drainQueue when
	 * a concurrency slot frees. The session already exists (resume reuses it), so
	 * there is no onSessionCreated to hang per-run wiring off — callers use
	 * `options.onStarted`, which fires on both the immediate and the drained path.
	 */
	private startResume(
		id: string,
		record: AgentRecord,
		prompt: string,
		parentSignal: AbortSignal | undefined,
		options: ResumeOptions,
	) {
		if (!record.session) {
			this.releaseLease(record);
			this.drainQueue();
			return;
		}

		record.status = "running";
		record.startedAt = this.clock.now();
		if (occupiesPoolSlot(record)) this.runningBackground++;
		this.onStart?.(record);

		// Fresh abort controller so /agents stop and steering target THIS run rather
		// than the previous one's settled controller.
		const abortController = new AbortController();
		record.abortController = abortController;
		// Optional, and NOT what the Agent tool passes for a detached resume: a
		// parent signal aborts on the parent's own interrupt (user Esc), which is
		// right for a foreground run whose result the caller is awaiting, and wrong
		// for a detached one — background spawns omit it for exactly this reason.
		let detachParentSignal: (() => void) | undefined;
		if (parentSignal) {
			const onParentAbort = () => this.abort(id);
			parentSignal.addEventListener("abort", onParentAbort, { once: true });
			detachParentSignal = () => parentSignal.removeEventListener("abort", onParentAbort);
		}

		// Per-run side effects (output streaming) — see ResumeOptions.onStarted.
		// After the record is in its running shape, before the run is kicked off.
		try {
			options.onStarted?.();
		} catch {
			/* ignore caller wiring errors */
		}

		const settle = () => {
			syncDeferredTodos(record);
			record.resultFinalizing = false;
			detachParentSignal?.();
			detachParentSignal = undefined;
			// Final flush of streaming output file
			if (record.outputCleanup) {
				try {
					record.outputCleanup();
				} catch {
					/* ignore */
				}
				record.outputCleanup = undefined;
			}
			// Children spawned during the resumed turn must not outlive it.
			this.abortOwnedChildren(id);
			if (occupiesPoolSlot(record)) this.runningBackground--;
			this.releaseLease(record);
			try {
				this.onComplete?.(record);
			} catch {
				/* ignore completion side-effect errors */
			}
			this.drainQueue();
		};

		record.ranThisRun = true;
		record.resultFinalizing = true;
		const promise = resumeAgent(record.session, prompt, {
			type: record.type,
			planPolicy: record.planGate?.policy,
			maxTurns: options.maxTurns ?? record.invocation?.maxTurns,
			requiredTools: options.requiredTools,
			onTurnEnd: options.onTurnEnd,
			onTextDelta: options.onTextDelta,
			onModelCall: options.onModelCall,
			onAssistantMessage: this.messageObserver(record),
			onToolActivity: (activity) => {
				if (activity.type === "end") record.toolUses++;
				options.onToolActivity?.(activity);
			},
			onAssistantUsage: (usage, message) => {
				relabelFromResponse(record, message);
				addUsage(record.lifetimeUsage, usage);
				this.onUsage?.(record, usage);
				options.onAssistantUsage?.(usage);
			},
			onCompaction: (info) => {
				record.compactionCount++;
				this.onCompact?.(record, info);
				options.onCompaction?.(info);
			},
			signal: abortController.signal,
			backgroundWake: this.backgroundWakeFor(id),
		})
			.then((outcome) => {
				this.settleOutcome(record, outcome);
				settle();
				return outcome.text;
			})
			.catch((err) => {
				this.failResume(record, err);
				settle();
				return "";
			});

		record.promise = promise;
	}

	/**
	 * Send a steering message to an agent from the UI (mirrors the steer_subagent
	 * tool). A live session delivers it now — it interrupts the agent after its
	 * current tool execution and appears as a user message. If the session isn't
	 * ready yet, the message is queued on `pendingSteers` and flushed when the
	 * session is created. Returns false if the agent can't accept steering
	 * (unknown id, or no longer running/queued). Fires `onSteered` on either
	 * accepted path, so the UI viewers, an `@handle` and the RPC all report
	 * the steer the same way without each emitting by hand. The steer tools
	 * bypass this method because they await delivery.
	 */
	steer(id: string, message: string): boolean {
		const record = this.agents.get(id);
		if (!record) return false;
		if (record.status !== "running" && record.status !== "queued") return false;
		if (record.session) {
			record.session.steer(message).catch(() => {});
		} else {
			if (!record.pendingSteers) record.pendingSteers = [];
			record.pendingSteers.push(message);
		}
		this.onSteered?.(record, message);
		return true;
	}

	getRecord(id: string): AgentRecord | undefined {
		return this.agents.get(id);
	}

	/**
	 * Handles held outside this manager, e.g. by live survivors of an orphaned one, which a fresh
	 * spawn must not reuse: a listener keys lifecycle events by handle, so a twin would mix the two up.
	 */
	reservedHandles: (excludeId?: string) => Iterable<string> = () => [];

	/** Handles already in use, so a fresh spawn can pick an unclaimed one. */
	private takenHandles(): Set<string> {
		const taken = new Set<string>(this.reservedHandles());
		for (const record of this.agents.values()) {
			if (record.handle) taken.add(record.handle);
			if (record.alias) taken.add(record.alias);
		}
		// Tombstones hold their names too: an evicted `@explore` is still
		// resurrectable, so a later Explore must become `explore-2` rather than
		// shadowing a conversation the user can still reach.
		for (const name of this.tombstonesByName.keys()) taken.add(name);
		return taken;
	}

	/**
	 * Resolve an `@name` from the prompt. Matches a top-level agent's handle or
	 * alias case-insensitively, then falls back to an exact agent id so
	 * `@<agentId>` works too.
	 */
	resolveMention(name: string): MentionResolution | undefined {
		const wanted = name.toLowerCase();
		for (const record of this.agents.values()) {
			if (record.parentAgentId !== undefined) continue;
			// Handle and alias share one lowercase namespace (`takenHandles`, and a
			// reopen reclaims the evicted record's own names), so at most one agent
			// answers a name and it makes no difference which of the two matched.
			if (record.handle === wanted || record.alias === wanted) return { kind: "live", record };
		}
		const byId = this.agents.get(name);
		if (byId?.parentAgentId === undefined && byId !== undefined) return { kind: "live", record: byId };
		// Only once nothing live answers: a tombstone is a conversation to reopen,
		// and reopening one while its record still exists would fork the session.
		const entry = this.tombstonesByName.get(wanted) ?? this.tombstonesById.get(name);
		return entry ? { kind: "tombstone", entry } : undefined;
	}

	/**
	 * Forget an evicted agent, by handle. For the case where its session file has
	 * gone: the entry can then only ever fail, while still holding the name
	 * against the type that would otherwise start a fresh agent under it.
	 *
	 * A *successful* resume does not drop its tombstone — the live record it
	 * creates already wins in `resolveMention`, and overwrites the entry in place
	 * when it is itself evicted.
	 */
	dropTombstone(handle: string): void {
		const entry = this.tombstones.get(handle);
		if (entry) this.unindexTombstone(entry);
		this.tombstones.delete(handle);
	}

	/** The tombstone of evicted agent `id`, if it can still be reopened. */
	tombstoneById(id: string): AgentTombstone | undefined {
		return this.tombstonesById.get(id);
	}

	/** The tombstone holding handle or alias `name`, matched case-insensitively. */
	tombstoneByName(name: string): AgentTombstone | undefined {
		return this.tombstonesByName.get(name.toLowerCase());
	}

	/** Every record in insertion order, unsorted: a lookup must not pay for `listAgents`' sort. */
	records(): IterableIterator<AgentRecord> {
		return this.agents.values();
	}

	/** Evicted agents whose conversation can still be reopened, newest first. */
	listTombstones(): AgentTombstone[] {
		return [...this.tombstones.values()].sort((a, b) => b.completedAt - a.completedAt);
	}

	listAgents(): AgentRecord[] {
		return [...this.agents.values()].sort((a, b) => b.startedAt - a.startedAt);
	}

	/**
	 * Stop a running or queued agent; false when it was neither.
	 *
	 * @param by `"parent"` when the agent that spawned it asked (`stop_subagent`);
	 *   omitted for a human stop. Written on every stop, so a resumed record never
	 *   carries an earlier run's answer.
	 */
	abort(id: string, by?: AgentRecord["stoppedBy"]): boolean {
		const record = this.agents.get(id);
		if (!record) return false;

		// Remove from queue if queued. No decrement — the slot was never taken —
		// and no onComplete, matching what a queued background abort has always
		// done; a blocking caller learns of the stop from its own tool result.
		if (record.status === "queued") {
			this.dequeue((q) => q.id === id);
			record.stoppedBy = by;
			this.stopQueued(record);
			return true;
		}

		if (record.status !== "running") return false;
		// Before the abort: the run settles asynchronously and its notice reads this.
		record.stoppedBy = by;
		record.abortController?.abort();
		record.status = "stopped";
		record.completedAt = this.clock.now();
		this.abortOwnedChildren(id);
		return true;
	}

	/** Mark a dequeued record stopped and tell `onQueuedStop`; the queue entry is already gone. */
	private stopQueued(record: AgentRecord): void {
		this.detachParentAbort(record);
		record.status = "stopped";
		record.completedAt = this.clock.now();
		this.onQueuedStop?.(record);
	}

	/** Dispose a record's session and remove it from the map. */
	private removeRecord(id: string, record: SettledRecord): void {
		this.tombstone(record);
		this.noteEviction(record);
		const session = record.session;
		// Detached before the shutdown starts, so the record leaves the map at once and
		// nothing can observe a session that is half torn down.
		record.session = undefined;
		this.agents.delete(id);
		// A failed startup keeps its (rejected) entry so a late awaitStartup still
		// sees it; drop it with the record so the map can't grow unbounded.
		this.startups.delete(id);
		// Fire-and-forget is right here and only here: this runs from the 60s cleanup timer
		// and from `clearCompleted()` on session boundaries, with the process staying alive,
		// so handlers get their full window. The quit path awaits instead — see dispose().
		void shutdownChildSession(session);
	}

	/**
	 * Preserve enough of a departing record for `@handle` to reopen its
	 * conversation later. Nothing to keep unless it has both a handle to be
	 * addressed by and a session file to reopen — an in-memory session leaves no
	 * transcript, so the mention would have nothing to continue from.
	 */
	private tombstone(record: SettledRecord): void {
		const entry = this.tombstoneOf(record);
		if (entry) this.storeTombstone(entry);
	}

	/** What `@handle` needs to reopen `record`'s conversation; undefined without a handle and a session file. */
	private tombstoneOf(record: SettledRecord): AgentTombstone | undefined {
		if (!record.handle || !record.sessionFile) return undefined;
		return {
			handle: record.handle,
			alias: record.alias,
			id: record.id,
			type: record.type,
			description: record.description,
			sessionFile: record.sessionFile,
			completedAt: record.completedAt,
			...(record.overrideRequest ? { overrideRequest: record.overrideRequest } : {}),
			...(record.modelTier ? { modelTier: record.modelTier } : {}),
			...(record.modelFallback ? { modelFallback: record.modelFallback } : {}),
		};
	}

	/** Tombstones for whichever of `ids` are settled here and reopenable, to hand to a session that will never see these records. */
	evictionTombstones(ids: readonly string[]): AgentTombstone[] {
		return [...this.agents.values()]
			.filter(isSettled)
			.filter((record) => isTopLevelAgent(record) && ids.includes(record.id))
			.flatMap((record) => this.tombstoneOf(record) ?? []);
	}

	/**
	 * Keep `entry` reopenable by handle, alias and id. Also how an agent that settled in an
	 * orphaned manager (`/new`, `/reload`) stays reopenable here (#330). A name already held
	 * by another live agent, an evicted conversation or a handle reserved for another manager's
	 * survivor stays with its holder (as `takenHandles` has it): two conversations must not
	 * answer to one `@name`. The entry is then not kept and its note says why.
	 */
	rememberTombstone(entry: AgentTombstone): void {
		const names = [entry.handle, ...(entry.alias ? [entry.alias] : [])];
		const reserved = new Set<string>(this.reservedHandles(entry.id));
		const owns = (own: { id: string; handle?: string; alias?: string }, name: string) =>
			own.id !== entry.id && (name === own.handle || name === own.alias);
		const taken = names.find(
			(name) =>
				reserved.has(name) ||
				[...this.agents.values()].some((own) => owns(own, name)) ||
				this.tombstoneHolds(name, entry.id),
		);
		if (taken !== undefined) {
			const note = this.evictedNotes.get(entry.id);
			if (note) note.nameTaken = taken;
			return;
		}
		this.storeTombstone(entry);
	}

	/** Whether a tombstone other than `exceptId`'s holds `name`. */
	private tombstoneHolds(name: string, exceptId: string): boolean {
		const own = this.tombstonesByName.get(name.toLowerCase());
		return own !== undefined && own.id !== exceptId;
	}

	private unindexTombstone(entry: AgentTombstone): void {
		for (const name of [entry.handle, entry.alias]) {
			if (name !== undefined && this.tombstonesByName.get(name.toLowerCase()) === entry)
				this.tombstonesByName.delete(name.toLowerCase());
		}
		if (this.tombstonesById.get(entry.id) === entry) this.tombstonesById.delete(entry.id);
	}

	private storeTombstone(entry: AgentTombstone): void {
		// Per-session lifetime (#372): `clearCompleted` ends it. The bound is a safety net against a runaway
		// session, far above any real fleet; the oldest entry (insertion order) goes first.
		const replaced = this.tombstones.get(entry.handle);
		if (replaced) this.unindexTombstone(replaced);
		this.tombstones.delete(entry.handle);
		this.tombstones.set(entry.handle, entry);
		this.tombstonesByName.set(entry.handle.toLowerCase(), entry);
		if (entry.alias) this.tombstonesByName.set(entry.alias.toLowerCase(), entry);
		this.tombstonesById.set(entry.id, entry);
		while (this.tombstones.size > MAX_TOMBSTONES) {
			for (const [handle, oldest] of this.tombstones) {
				this.unindexTombstone(oldest);
				this.tombstones.delete(handle);
				const note = this.evictedNotes.get(oldest.id);
				if (note) note.tombstoneBoundSession = oldest.sessionFile;
				break;
			}
		}
	}

	/** Remember that `record` existed, so its id still answers with something better than "not found". */
	private noteEviction(record: SettledRecord): void {
		// Only the top-level tools read notes, and an owned (nested)
		// child must stay unreachable from them after eviction as before it.
		if (!isTopLevelAgent(record)) return;
		this.rememberEvicted(this.evictionNote(record));
	}

	/** Notes for whichever of `ids` are settled here, to hand to a session that will never see these records. */
	evictionNotes(ids: readonly string[]): EvictedNote[] {
		return [...this.agents.values()]
			.filter(isSettled)
			.filter((record) => isTopLevelAgent(record) && ids.includes(record.id))
			.map((record) => this.evictionNote(record));
	}

	/** What a settled record leaves behind once it is gone from this manager. */
	private evictionNote(record: SettledRecord): EvictedNote {
		const transcript = record.outputFile ?? record.sessionFile;
		return {
			id: record.id,
			type: record.type,
			description: record.description,
			status: record.status,
			toolCallId: record.toolCallId,
			...rowlessMarker(record.toolCallId),
			evictedAfterMin: Math.max(0, Math.round((this.clock.now() - record.completedAt) / 60_000)),
			transcript,
			...(record.result !== undefined ? { result: capRetained(record.result, transcript) } : {}),
			...(record.error !== undefined ? { error: capRetained(record.error, transcript) } : {}),
			...(record.overrideRequest ? { overrideRequest: record.overrideRequest } : {}),
			...(record.modelTier ? { modelTier: record.modelTier } : {}),
			...(record.modelFallback ? { modelFallback: record.modelFallback } : {}),
		};
	}

	/**
	 * Keep `note` addressable by its id for the session. Also how a result handed
	 * over by an orphaned manager (`/new`, `/reload`) stays answerable here: the
	 * record settled in a manager this one never saw (#330).
	 */
	rememberEvicted(note: EvictedNote): void {
		const existing = this.evictedNotes.get(note.id);
		if (note.fromSavedSession && existing && !existing.fromSavedSession) return;
		// A replacement must not forget that the tombstone bound already dropped this conversation.
		if (existing?.tombstoneBoundSession && !note.tombstoneBoundSession)
			note.tombstoneBoundSession = existing.tombstoneBoundSession;
		this.evictedNotes.delete(note.id);
		this.evictedNotes.set(note.id, note);
	}

	/** Record that evicted `id` was reopened as `next`. */
	linkSuccessor(id: string, next: string): void {
		this.successors.delete(id);
		this.successors.set(id, next);
	}

	/** Forget a reopen that never started, so `id` resolves to its tombstone again. */
	unlinkSuccessor(id: string): void {
		this.successors.delete(id);
	}

	/** The newest id `id` continues under, following every reopen; `id` itself when never reopened. */
	latestId(id: string): string {
		// Acyclic: every successor is a freshly generated id.
		let current = id;
		for (let next = this.successors.get(current); next !== undefined; next = this.successors.get(current))
			current = next;
		return current;
	}

	/** What became of an evicted agent, by id; undefined for an id this session never evicted. */
	getEvictedNote(id: string): EvictedNote | undefined {
		return this.evictedNotes.get(id);
	}

	/**
	 * Evict finished records past their window: 10 minutes from the moment the
	 * result was consumed, 60 from completion while nobody has read it. A consumed
	 * record with no stamp (set directly, not through `markConsumed`) is aged from
	 * completion.
	 */
	private cleanup() {
		const now = this.clock.now();
		for (const [id, record] of this.agents) {
			if (!isSettled(record) || this.awaitingResumeApproval.has(id)) continue;
			const { completedAt } = record;
			const expired = record.resultConsumed
				? now - (record.consumedAt ?? completedAt) >= this.consumedTtlMs
				: now - completedAt >= this.unreadTtlMs;
			if (!expired) continue;
			const ran = record.ranThisRun === true && (record.result !== undefined || record.error !== undefined);
			this.removeRecord(id, record);
			// Evicting a result nobody read is a loss the parent must hear about. Owned
			// children never leave a note, and only their owner could have read them.
			// Nothing was lost when the parent saw the completion notice (a failure's
			// stays unread in FleetView), or when no run produced a result (stopped in
			// the queue, refused, or failed before the runner started).
			const note = record.resultConsumed || record.noticeDelivered || !ran ? undefined : this.evictedNotes.get(id);
			if (note) this.onReaped?.(note);
		}
	}

	/**
	 * Remove all completed/stopped/errored records immediately.
	 * Called on session start/switch so tasks from a prior session don't persist.
	 * Pass skipUnconsumed=true to preserve records the LLM hasn't read yet
	 * (resultConsumed=false) — they will be evicted by the cleanup timer instead (60 minutes).
	 */
	clearCompleted(skipUnconsumed = false): void {
		for (const [id, record] of this.agents) {
			if (!isSettled(record)) continue;
			if (skipUnconsumed && !record.resultConsumed) continue;
			this.removeRecord(id, record);
		}
		// Unconditional: both callers are session boundaries (`session_start` and
		// `session_before_switch`), and `skipUnconsumed` only spares records whose
		// results the LLM has yet to read — it does not make the sweep partial in
		// the sense that matters here. A new session means new handles, or
		// `@explore` would silently reach an agent the user never started. Claude
		// Code resets its registry on `/clear` for the same reason.
		this.tombstones.clear();
		this.tombstonesByName.clear();
		this.tombstonesById.clear();
		// Ids are only meaningful within the session that issued them.
		this.evictedNotes.clear();
		this.successors.clear();
		this.warnedScopeMessages.clear();
	}

	/** Whether any agents are still running or queued. */
	hasRunning(): boolean {
		return [...this.agents.values()].some((r) => r.status === "running" || r.status === "queued");
	}

	/**
	 * The session's own agents (see `isTopLevelAgent`) still running or queued,
	 * split by whether their completion wakes the parent. A background agent's
	 * settle sends a completion notice that starts a turn, in every join mode;
	 * a foreground one, or an RPC spawn that omits `isBackground`, is marked
	 * consumed at settle and notifies nobody. Owned children report through their owner, so counting
	 * them would double-count the same work.
	 */
	ownedPending(): OwnedPending {
		const pending = [...this.agents.values()].filter(
			(r) => isTopLevelAgent(r) && (r.status === "running" || r.status === "queued"),
		);
		const notifying = pending.filter((r) => r.isBackground).length;
		return { notifying, silent: pending.length - notifying, ids: pending.map((r) => r.id) };
	}

	/** Keep only running background roots and descendants of surviving owners. */
	detach(): number {
		this.detached = true;
		const survives = (record: AgentRecord): boolean => {
			if (record.parentAgentId === undefined) return record.status === "running" && record.isBackground === true;
			const owner = this.agents.get(record.parentAgentId);
			return owner?.status === "running" && survives(owner);
		};
		const live = [...this.agents.values()].filter((r) => r.status === "running" || r.status === "queued");
		const survivors = new Set(live.filter(survives));
		for (const record of live) if (!survivors.has(record)) this.abort(record.id);
		return live.filter((r) => survivors.has(r) && r.status === "running").length;
	}

	/** Abort all running and queued agents immediately. */
	abortAll(): number {
		let count = 0;
		// Clear queued agents first
		const dropped = this.queue.map(({ record }) => record);
		this.dequeue(() => true);
		for (const record of dropped) {
			this.stopQueued(record);
			count++;
		}
		// Abort running agents
		for (const record of this.agents.values()) {
			if (record.status === "running") {
				record.abortController?.abort();
				record.status = "stopped";
				record.completedAt = this.clock.now();
				count++;
			}
		}
		return count;
	}

	/** Wait for all running and queued agents to complete (including queued ones). */
	async waitForAll(): Promise<void> {
		// Loop because drainQueue respects the concurrency limit — as running
		// agents finish they start queued ones, which need awaiting too.
		while (true) {
			this.drainQueue();
			const pending: Promise<unknown>[] = [];
			for (const record of this.agents.values()) {
				if (record.status !== "running" && record.status !== "queued") continue;
				// An agent whose worktree is still being created is "running" with no
				// `promise` yet — without its startup the wait would return too early.
				const startup = this.startups.get(record.id);
				if (startup) pending.push(startup);
				if (record.promise) pending.push(record.promise);
			}
			// A queued start may be waiting on another manager's leases, with
			// nothing in this one to wait on: wait for it to leave the queue.
			for (const entry of this.queue) pending.push(entry.left);
			if (pending.length === 0) break;
			await Promise.allSettled(pending);
		}
	}

	/**
	 * @param pi - Needed to run `git worktree prune`, which is async now and so
	 *   cannot be reached through a stored spawn argument at shutdown. Omitting
	 *   it (tests, teardown of a manager that never spawned) skips the prune.
	 */
	async dispose(pi?: ExtensionAPI): Promise<void> {
		this.cleanupInterval.cancel();
		// Clear queue — via dequeue, so anyone blocked in spawnAndWait is woken
		// rather than left awaiting a gate nothing will ever resolve.
		this.dequeue(() => true);
		const sessions = [...this.agents.values()].map((record) => record.session);
		this.agents.clear();
		this.startups.clear();
		if (pi) {
			// Prune any orphaned git worktrees (crash recovery). Detached: dispose runs
			// on the shutdown path, which cannot wait for git. Started before the awaited
			// shutdown below rather than after it, so the git calls have that window to
			// finish in instead of racing the process exit that follows.
			const prune = (repo: string) => {
				pruneWorktrees(pi, repo).catch(() => {});
			};
			prune(process.cwd());
			// Also prune repos that caller-supplied cwds created worktrees in — a clean
			// exit with in-flight agents would otherwise leave stale registrations there.
			for (const repo of this.worktreeRepos) prune(repo);
		}
		// Awaited, unlike the eviction path: pi awaits this extension's `session_shutdown`
		// handler and the process exits right after it returns, so anything left unawaited
		// here never runs at all. Bounded — each call carries its own ceiling, concurrently.
		await Promise.all(sessions.map((session) => shutdownChildSession(session)));
		// Leases are NOT released here. `shutdownChildSession` is bounded and does
		// not wait for a run's promise, a worktree copy or its cleanup, so work can
		// still be going on; each run hands its lease back from its own settle
		// path (`settleRun`, the resume tails, the startup-failure and mid-copy
		// exits), which no longer needs this manager's maps. A run that never
		// settles keeps its slot, which is the honest count.
		this.drainQueue();
	}
}
