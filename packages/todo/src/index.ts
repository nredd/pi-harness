/**
 * rpiv-todo — Pi extension. Registers the `todo` tool, `/todos` slash
 * command, and the persistent TodoOverlay widget.
 *
 * TUI chrome strings localize at render time via the i18n bridge. Strings are
 * registered with rpiv-i18n here, once, at module init — but only when the
 * SDK is actually installed. If `@juicesharp/rpiv-i18n` is missing (standalone
 * install of just this package), the dynamic-load shim no-ops and the bridge's
 * `t(key, fallback)` returns the inline English literal at every call site.
 * The extension stays online either way.
 *
 * Adding a locale: drop `locales/<code>.json` next to en.json (mirroring the
 * key set). No edit needed here — `registerLocalesFromDir` iterates
 * `SUPPORTED_LOCALES` from the SDK. See `@juicesharp/rpiv-i18n` README →
 * "Contributing translations" for the full convention.
 *
 * Extracted from rpiv-pi@7525a5d. Tool name "todo" and widget key
 * "rpiv-todos" preserved verbatim so existing session history replays
 * correctly after upgrade.
 */

import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import { applyAgentEvent, applyOtherSessionSurvivor, clearElsewhere, forgetAgents, setForkLineage } from "./agents.ts";
import { COLLAPSE_KEY_OFF, getCollapseOnResume, resolveCollapseKey } from "./config.ts";
import { applyMonitorEvent, forgetMonitors, keepLinks } from "./monitors.ts";
import { type PreviousSession, previousSessionOf, recordOutgoing } from "./plan/carryover.ts";
import type { ToolCompletion } from "./plan/empty-reminder.ts";
import { registerPlanHooks } from "./plan/hooks.ts";
import { I18N_NAMESPACE } from "./state/i18n-bridge.ts";
import { forkAncestry } from "./state/lineage.ts";
import { replayFromBranch } from "./state/replay.ts";
import {
	clearActiveRenderSession,
	evictSession,
	getActiveRenderSession,
	getRenderState,
	getState,
	getTodos,
	replaceState,
	setActiveRenderSession,
	sid,
} from "./state/store.ts";
import { registerTodosCommand, registerTodoTool, TOOL_NAME } from "./todo.ts";
import type { TodoOverlay } from "./todo-overlay.ts";
import {
	MONITOR_LIFECYCLE_EVENTS,
	SUBAGENT_ANNOUNCE_SURVIVORS_EVENT,
	SUBAGENT_LIFECYCLE_EVENTS,
	SUBAGENT_OTHER_SESSION_SURVIVOR_EVENT,
} from "./tool/types.ts";

type I18nLoader = {
	registerLocalesFromDir: (namespace: string, packageUrl: string, options?: { label?: string }) => void;
};

/** Delay the overlay graph pre-warm until Pi's startup work has settled. */
export const PREWARM_DELAY_MS = 2000;

type TodoOverlayModule = typeof import("./todo-overlay.ts");
type TodoOverlayImporter = () => Promise<TodoOverlayModule>;

/**
 * Marker shared by the loader's poisoned-namespace error and the
 * `isStaleOverlayModuleError` predicate that lets handlers re-throw it while
 * swallowing transient load failures.
 */
const STALE_OVERLAY_MESSAGE = "Todo overlay module cache is stale; restart Pi";

/** True for the loader's latched poisoned-namespace error (see below). */
export function isStaleOverlayModuleError(e: unknown): boolean {
	return String(e).includes(STALE_OVERLAY_MESSAGE);
}

/**
 * Memoize the overlay graph after a successful load, but drop a rejected
 * promise so a failed pre-warm does not permanently replay the same rejection.
 * The export guard turns jiti's poisoned-namespace failure into a useful restart
 * error instead of a bare "TodoOverlay is not a constructor" TypeError.
 */
export function makeTodoOverlayLoader(importOverlay: TodoOverlayImporter): TodoOverlayImporter {
	let memo: Promise<TodoOverlayModule> | undefined;

	return async (): Promise<TodoOverlayModule> => {
		memo ??= importOverlay();
		const current = memo;
		let mod: TodoOverlayModule;
		try {
			mod = await current;
		} catch (error) {
			// Clear only OUR rejected promise: a late catch from a concurrent
			// awaiter must never clobber a fresh retry another caller installed.
			if (memo === current) memo = undefined;
			throw error;
		}
		if (typeof mod.TodoOverlay !== "function") {
			// Deliberately latched: the memo keeps this resolved-but-poisoned
			// namespace, so every subsequent load re-throws instead of retrying.
			// Re-importing would hand back the same cached jiti namespace — a
			// retry can never heal this; only the restart the error asks for can.
			const keys = JSON.stringify(Object.keys(mod));
			throw new Error(`${STALE_OVERLAY_MESSAGE} (resolved namespace keys: ${keys})`);
		}
		return mod;
	};
}

// Dynamic import keeps `@juicesharp/rpiv-i18n` a soft optional peer: when the
// SDK is installed alongside this package the strings register and
// `/languages` flips them live; when it isn't, the import rejects here, we
// no-op, and the bridge's English-fallback shim keeps the extension online.
//
// The `/loader` subpath is used instead of the SDK entry so the i18n-ui +
// pi-tui modules are not pulled into our load graph just to register strings.
try {
	const sdk = (await import("@juicesharp/rpiv-i18n/loader")) as I18nLoader;
	sdk.registerLocalesFromDir(I18N_NAMESPACE, import.meta.url, { label: "rpiv-todo" });
} catch {
	// SDK absent — extension still loads with English-only UI.
}

// pi-core's ExtensionRunner throws this exact phrase from an invalidated ctx
// proxy after session replacement/reload. Match the stable substring so genuine
// replay bugs still propagate instead of being silently swallowed.
function isStaleCtxError(e: unknown): boolean {
	return /stale after session replacement/.test(String(e));
}

/**
 * Render a caught `unknown` as a human-readable message — the `instanceof Error`
 * dance collapsed to one place. Local copy of the `formatError` in
 * packages/rpiv-workflow/internal-utils.ts:56-58 (that module disclaims its
 * public surface, so the cross-package import is not available). M2 boundary
 * duplication: tracked as a documented-constant seam.
 */
function formatError(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

export default function (
	pi: ExtensionAPI,
	importOverlay: TodoOverlayImporter = () => import("./todo-overlay.ts"),
	options: { homeDir?: string } = {},
) {
	let todoOverlay: TodoOverlay | undefined;
	const loadTodoOverlay = makeTodoOverlayLoader(importOverlay);
	let uiCtx: ExtensionUIContext | undefined;
	let lifecycleGeneration = 0;
	// Capture identity before a host can invalidate its context getters. Unknown
	// stale shutdowns must never guess that they own the foreground.
	const contextSessions = new WeakMap<object, string>();
	const managerSessions = new WeakMap<object, string>();
	// Set by a resumed session_start so the panel first renders collapsed.
	let collapseOnBind = false;

	async function updateTodoOverlay(generation = lifecycleGeneration): Promise<void> {
		const hasVisibleTasks = getRenderState().tasks.some((task) => task.status !== "deleted");
		if (!uiCtx || (!todoOverlay && !hasVisibleTasks)) return;

		const { TodoOverlay } = await loadTodoOverlay();
		if (generation !== lifecycleGeneration || !uiCtx) return;

		todoOverlay ??= new TodoOverlay(options.homeDir);
		if (collapseOnBind) todoOverlay.collapse();
		collapseOnBind = false;
		todoOverlay.setUICtx(uiCtx);
		todoOverlay.update();
	}

	/**
	 * Refresh after a change outside the plan hooks. A transient overlay-load
	 * failure only costs this one refresh, and the loader's cleared memo lets the
	 * next update retry, so it is logged rather than surfaced. The latched
	 * stale-namespace error still propagates: it never self-heals, and the user
	 * needs its restart guidance.
	 */
	async function refreshTodoOverlay(): Promise<void> {
		try {
			await updateTodoOverlay();
		} catch (e) {
			if (isStaleOverlayModuleError(e)) throw e;
			console.warn(`[rpiv-todo] overlay refresh failed (will retry on next update): ${formatError(e)}`);
		}
	}

	registerTodoTool(pi, options);
	registerTodosCommand(pi);
	// pi-subagents lifecycle -> live owner state on the rows, recorded under the
	// session this activation is bound to so `/new` or `/resume` never shows
	// another session's agent. Display only: no todo list is read or written here.
	// The bus does not await listeners, so a latched stale-overlay error is logged
	// instead of becoming an unhandled rejection.
	let agentSession: string | undefined;
	for (const channel of SUBAGENT_LIFECYCLE_EVENTS) {
		pi.events.on(channel, async (data) => {
			if (agentSession === undefined || !applyAgentEvent(agentSession, channel, data)) return;
			await refreshTodoOverlay().catch((e) => console.warn(`[rpiv-todo] ${formatError(e)}`));
		});
	}
	// Agents running for another session wake that one: shown as such, never armed here.
	pi.events.on(SUBAGENT_OTHER_SESSION_SURVIVOR_EVENT, (data) => {
		if (agentSession !== undefined) applyOtherSessionSurvivor(agentSession, data);
	});
	// What other sessions' survivors are doing is only known by asking: rebuild it from a fresh snapshot.
	// Used at every bind and settle, since a survivor can finish while its session is inactive.
	const requeryOtherSurvivors = (sessionId: string): void => {
		if (sessionId !== agentSession) return;
		clearElsewhere(sessionId);
		pi.events.emit(SUBAGENT_ANNOUNCE_SURVIVORS_EVENT, {});
	};
	const liveSessions = new Set<string>();
	// session-kit monitor lifecycle -> whether a wake is armed at a settle. Carries its own session id.
	for (const channel of MONITOR_LIFECYCLE_EVENTS) {
		pi.events.on(channel, (data) =>
			applyMonitorEvent(channel, data, (sessionId) => {
				if (!liveSessions.has(sessionId)) return undefined;
				return new Set(
					getTodos(sessionId)
						.filter((t) => t.status === "pending" || t.status === "in_progress")
						.map((t) => t.id),
				);
			}),
		);
	}
	const planHooks = registerPlanHooks(
		pi,
		async (sessionId) => {
			if (sessionId === getActiveRenderSession()) await updateTodoOverlay();
		},
		requeryOtherSurvivors,
		{ homeDir: options.homeDir },
	);
	// Model-issued completions by call id, kept for one turn. Core emits a batch's tool_execution_end events before
	// its tool-result message_end events, and no message_end handler can rewrite these fields.
	const completions = new Map<string, ToolCompletion>();
	pi.on("turn_start", () => completions.clear());
	// Reads getTodos() at render time; do NOT call replayFromBranch here
	// (branch is stale -- message_end runs after tool_execution_end).
	pi.on("tool_execution_end", async (event) => {
		if (event.parentToolCallId === undefined) {
			completions.set(event.toolCallId, { toolName: event.toolName, isError: event.isError });
		}
		if (event.toolName !== TOOL_NAME || event.isError) return;
		// The tool itself succeeded, so a transient overlay-load failure is not an extension error.
		await refreshTodoOverlay();
	});
	// Tool results arrive here serially in assistant source order, unlike parallel completions.
	// The order comes from here, the tool name and outcome from the completion when one matches.
	pi.on("message_end", (event, ctx) => {
		const { message } = event;
		if (message.role !== "toolResult") return;
		planHooks.toolFinished(completions.get(message.toolCallId) ?? message, ctx);
	});

	// Collapse/expand hotkey for the todo overlay. The key is resolved once at
	// factory scope from config (register-once contract: a config change needs
	// `/reload` to re-bind, same as lane-switcher's env hotkey) and the binding is
	// skipped entirely when collapseKey is "off". The handler closes over the
	// closure-local `todoOverlay` by reference and re-reads it at fire time, so an
	// overlay loaded after shortcut registration is picked up. No-op in headless
	// mode, before the overlay has loaded, or when the widget isn't currently
	// registered (auto-hidden on an empty list).
	const collapseKey = resolveCollapseKey(options.homeDir);
	if (collapseKey !== COLLAPSE_KEY_OFF) {
		pi.registerShortcut(collapseKey as KeyId, {
			description: "Collapse or expand the todo overlay",
			handler: (ctx) => {
				if (!ctx.hasUI || !todoOverlay?.isRegistered()) return;
				todoOverlay.toggleCollapse();
			},
		});
	}

	// Re-key a session's slot from its branch, then refresh the overlay only when
	// the refreshed session IS the foreground. Shared by session_compact and
	// session_tree (verbatim-identical pre-extraction). A stale ctx (auto-compaction
	// races session disposal: pi-core invalidates the runner while still emitting the
	// event, so `ctx` may be a dead proxy whose getters throw) keeps current state —
	// the replacement session's session_start replays it. Other errors are real replay
	// bugs and must propagate. The render is sid-gated so a child never refreshes the
	// foreground overlay. `onReplayed` runs after a successful replay and BEFORE the
	// overlay await, so a failed refresh or a shutdown during it cannot undo or
	// outlive its effect; a stale ctx never calls it.
	const replayAndRefresh = async (
		ctx: Parameters<typeof sid>[0] & Parameters<typeof replayFromBranch>[0],
		onReplayed?: (sessionId: string) => void,
	): Promise<void> => {
		let isForeground = false;
		let id: string;
		try {
			id = sid(ctx);
			const before = getState(id);
			const after = replayFromBranch(ctx);
			replaceState(id, after);
			// Ids can be reused on another branch and cannot be told apart from the same todo, so any
			// change of state drops every link; a replay that changes nothing (compaction) keeps them.
			const unchanged = JSON.stringify(before.tasks) === JSON.stringify(after.tasks);
			keepLinks(id, () => unchanged);
			isForeground = id === getActiveRenderSession();
		} catch (e) {
			if (!isStaleCtxError(e)) throw e;
			return;
		}
		onReplayed?.(id);
		if (isForeground) await updateTodoOverlay();
	};

	pi.on("session_start", async (event, ctx) => {
		let id: string;
		let previous: PreviousSession | undefined;
		try {
			id = sid(ctx);
			previous = previousSessionOf(event, ctx.sessionManager);
			contextSessions.set(ctx, id);
			managerSessions.set(ctx.sessionManager, id);
			// Every session replays into its OWN data slot (Phase 1 isolation).
			replaceState(id, replayFromBranch(ctx));
			liveSessions.add(id);
			setForkLineage(id, forkAncestry(ctx.sessionManager));
		} catch (e) {
			// Parity with compact/tree/shutdown: session_start is the fresh-ctx event
			// so the stale risk is low, but a stale/throwing ctx has nothing to bind —
			// swallow the known stale error and bail; let real replay bugs propagate.
			if (!isStaleCtxError(e)) throw e;
			return;
		}
		// On top of the replayed state: an approval announced before this
		// session started here lands now.
		// Only a process restart provably kills every child; /new, /resume, /fork and /reload
		// detach live agents that pi-subagents re-announces below.
		await planHooks.sessionStarted(id, event.reason === "startup", ctx.sessionManager.getBranch(), ctx.mode);
		// A fresh session surfaces, never imports, the open todos its predecessor left.
		if (previous) planHooks.sessionFresh(id, previous, ctx.mode);
		// The session this activation's subagents report to: a headless run's
		// only session, or the UI foreground (a child session never rebinds it).
		if (!ctx.hasUI) {
			agentSession ??= id;
			// Not `agentSession`: a child session must not ask on the parent's behalf.
			if (agentSession === id) requeryOtherSurvivors(id);
			return;
		}
		// First UI-bearing session_start claims the foreground (the interactive
		// launcher, by spawn-ordering) without eagerly loading the overlay.
		if (getActiveRenderSession() === "") setActiveRenderSession(id);
		// Only the foreground re-binds/refreshes the shared overlay. A child
		// (distinct sid) is skipped — does not rebind to a relay/stale ui.
		if (id !== getActiveRenderSession()) return;
		agentSession = id;
		requeryOtherSurvivors(id);
		const generation = ++lifecycleGeneration;
		uiCtx = ctx.ui;
		collapseOnBind = event.reason === "resume" && getCollapseOnResume(options.homeDir);
		try {
			await updateTodoOverlay(generation);
		} finally {
			// An empty resumed session must not collapse a panel created later.
			collapseOnBind = false;
		}
	});

	pi.on("session_compact", async (_event, ctx) => {
		// The compacted context no longer carries the list: restore it on the next request.
		await replayAndRefresh(ctx, planHooks.sessionCompacted);
	});

	pi.on("session_tree", async (_event, ctx) => {
		await replayAndRefresh(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		let s = contextSessions.get(ctx);
		let manager: object | undefined;
		try {
			manager = ctx.sessionManager;
			// `/new` hands the live branch's open todos to the session it starts.
			recordOutgoing(event, ctx.sessionManager);
			s ??= managerSessions.get(manager) ?? sid(ctx);
		} catch (e) {
			if (!isStaleCtxError(e)) throw e;
		}
		// Pi may create a fresh context whose getters are already invalidated.
		// With no recoverable identity there is no authority to tear down any UI.
		if (s === undefined) return;
		contextSessions.delete(ctx);
		if (manager) managerSessions.delete(manager);
		// The shutting-down session's own data slot is always evicted.
		liveSessions.delete(s);
		evictSession(s);
		forgetAgents(s);
		forgetMonitors(s);
		if (agentSession === s) agentSession = undefined;
		planHooks.sessionEnded(s);
		// Overlay teardown is sid-gated: a child shutdown (distinct sid) must not
		// dispose the foreground's overlay. Only its owner's shutdown clears it.
		if (s === getActiveRenderSession()) {
			// Invalidate pending imports before clearing the foreground binding so a
			// replaced session cannot inherit the stale overlay or UI context.
			lifecycleGeneration++;
			uiCtx = undefined;
			// `dispose()`'s first act is setWidget(KEY, undefined) on a possibly-stale
			// ui proxy, which can throw. evictSession(s) above already deleted this
			// slot, so leaving `activeRenderSession` pointing at it would resolve
			// getRenderState() to a fresh EMPTY_STATE (overlay silently renders empty).
			// try/finally guarantees the pointer-clear + overlay-drop run regardless.
			try {
				todoOverlay?.dispose();
			} finally {
				todoOverlay = undefined;
				clearActiveRenderSession();
			}
		}
	});

	// Evaluate the lazy graph after startup while Pi's boot-time dependency paths
	// are still stable. This loads no widget and constructs no overlay; those stay
	// deferred until a foreground session has visible tasks. A rejected pre-warm
	// is intentionally swallowed after loadTodoOverlay clears its memo, allowing
	// the first real update to retry. unref avoids holding an embedder open.
	const prewarmTimer = setTimeout(() => void loadTodoOverlay().catch(() => undefined), PREWARM_DELAY_MS);
	prewarmTimer.unref?.();
}
