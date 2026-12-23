/**
 * pi-agents — A pi extension providing Claude Code-style autonomous sub-agents.
 *
 * Tools:
 *   Agent             — LLM-callable: spawn a sub-agent
 *   get_subagent_result  — LLM-callable: check background agent status/result
 *   steer_subagent       — LLM-callable: steer a running agent, or resume a finished one
 *   stop_subagent        — LLM-callable: stop a running or queued agent, or a workflow run
 *
 * Commands:
 *   /agents                 — Interactive agent management menu
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionFactory,
	getSettingsListTheme,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	isKeyRelease,
	Key,
	matchesKey,
	type ScrollViewScrollbar,
	type SettingItem,
	SettingsList,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import { indentedRow, isExportCall } from "@nredd/pi-compact-tools/row";
import { nanoid } from "nanoid";
import { Type } from "typebox";
import { hasAgentBadge, renderAgentName } from "./agent-color.ts";
import {
	buildNewAgentFile,
	disableInContent,
	enableInContent,
	isEmptyStub,
	locateAgentFile as locateAgentFileAtHome,
	personalAgentsDir as personalAgentsDirAtHome,
	projectAgentsDir,
	serializeAgentFile,
} from "./agent-file-toggle.ts";
import {
	AgentManager,
	describeEvicted,
	describeEvictedResult,
	type EvictedNote,
	isTopLevelAgent,
	markConsumed,
	type OwnedPending,
} from "./agent-manager.ts";
import { createAgentLookup } from "./agent-ref.ts";
import { rosterJson } from "./agent-roster.ts";
import {
	type AssistantMessageInfo,
	type AssistantMessageUsage,
	childSessionDir,
	getDefaultMaxTurns,
	getGraceTurns,
	getRememberAgents,
	normalizeMaxTurns,
	parseExtSelectors,
	resolveEffectiveMaxTurns,
	SUBAGENT_TOOL_NAMES,
	setDefaultMaxTurns,
	setGraceTurns,
	setRememberAgents,
} from "./agent-runner.ts";
import { rowDescription, sourceIndicator, sourceLegend } from "./agent-source-badge.ts";
import {
	BUILTIN_TOOL_NAMES,
	getAgentConfig,
	getAllTypes,
	getAvailableTypes,
	getConfig,
	getFallbackSubagent,
	isDefaultsDisabled,
	NO_FALLBACK,
	registerAgents,
	resolveSpawnType,
	resolveType,
	setDefaultsDisabled,
	setFallbackSubagent,
} from "./agent-types.ts";
import { inChildSessionContext } from "./child-context.ts";
import { type Clock, realClock, type TimerHandle } from "./clock.ts";
import {
	COMPLETION_ENTRY_TYPE,
	type CompletionEntryData,
	CompletionPresentationRouter,
	completionEntries,
	deriveStoppedByFromContent,
	isCompletionEntryData,
	missingCompletionEntries,
	unpresentedCompletions,
} from "./completion-entry.ts";
import { CompletionOutbox, tryForwardWakeup } from "./completion-outbox.ts";
import { agentNotFound, createStopActions, isLiveWorkflow, registerControlTools } from "./control-tools.ts";
import { type RpcHandle, registerRpcHandlers } from "./cross-extension-rpc.ts";
import { agentFileWarnings, loadCustomAgents } from "./custom-agents.ts";
import {
	type DetachedResult,
	type DetachedUsage,
	drainDetached,
	listAllRunningDetached,
	listRunningDetached,
	registerRunningDetached,
	spoolDetached,
	unregisterRunningDetached,
	watchDetached,
} from "./detached-results.ts";
import {
	attachDiagnosticContext,
	beginDiagnosticBuffering,
	detachDiagnosticContext,
	emitDiagnostic,
} from "./diagnostics.ts";
import { readEnabledModels, resolveEnabledModels } from "./enabled-models.ts";
import { errorMessage } from "./error-message.ts";
import {
	BLOCK_ROWS_QUERY_EVENT,
	ENTRY_RENDERERS_QUERY_EVENT,
	isBlockRowsQuery,
	isEntryRenderersQuery,
	isStepsSnapshot,
	isTasksChangedPayload,
	isUiOpenPayload,
	STEPS_CHANGED_EVENT,
	STEPS_QUERY_EVENT,
	type StepsSnapshot,
	SUBAGENT_ANNOUNCE_SURVIVORS_EVENT,
	SUBAGENT_COMPLETED_EVENT,
	SUBAGENT_CREATED_EVENT,
	SUBAGENT_FAILED_EVENT,
	SUBAGENT_OTHER_SESSION_SURVIVOR_EVENT,
	SUBAGENT_STARTED_EVENT,
	TASKS_CHANGED_EVENT,
	TASKS_QUERY_EVENT,
	type TasksChangedPayload,
	UI_OPEN_EVENT,
} from "./events.ts";
import { GroupJoinManager } from "./group-join.ts";
import { resolveAgentDir } from "./home-paths.ts";
import { openInspector } from "./inspector-client.ts";
import {
	cwdParam,
	isolationParam,
	requiredToolsParam,
	resolveAgentInvocationConfig,
	resolveCwdParam,
	resolveTurnCap,
} from "./invocation-config.ts";
import { createActivityTracker, createAgentActivityMap } from "./launch/activity.ts";
import { couldNotResume, createTopLevelLaunch, resumeTurnLimit } from "./launch/top-level.ts";
import {
	describeMention,
	handleBase,
	isReservedHandle,
	parseMention,
	resolveHandleToType,
	stripAgentPrefix,
} from "./mention.ts";
import { runMentionClone } from "./mention-clone.ts";
import { explainModel, modelConfigurationWarnings } from "./model-explanation.ts";
import { type ModelFallback, setAgentModels, setModelAliases, setModelScopeProvider } from "./model-resolver.ts";
import { isScopeModelsEnabled, notifyScopeWarning, setScopeModelsEnabled } from "./model-scope.ts";
import {
	admitModelSelection,
	describeSelection,
	modelIdentityNote,
	modelSelectionNote,
	modelShadowNote,
	proposeModelTiers,
	selectModel,
} from "./model-selection.ts";
import {
	configuredTierNames,
	isTierDisclosure,
	setRouterTiers,
	THINKING_LEVELS,
	tierDisclosure,
} from "./model-tiers.ts";
import { getMaxSubagentDepth, setMaxSubagentDepth } from "./nested-tools.ts";
import {
	clipNotice,
	DEFAULT_NOTIFICATION_RESULT_CHARS,
	fairShares,
	GROUP_PREVIEW_RESULT_CHARS,
	NOTIFICATION_RESULT_CHARS_CEILING,
	type NoticeFrame,
	type NoticeParts,
	noticeResultLength,
	PREVIEW_RESULT_CHARS,
	previewResult,
	renderNotice,
} from "./notification-result.ts";
import {
	createOutputFilePath,
	getOutputTranscriptDefault,
	retainReferencedTranscripts,
	schedulePrune,
	sessionTaskDir,
	setOutputTranscriptDefault,
	streamToOutputFile,
	writeInitialEntry,
} from "./output-file.ts";
import {
	getPackageAgentsGate,
	getPackageWorkflowsGate,
	invalidatePackageCache,
	isProjectTrusted,
	packageNameForPath,
	setPackageAgentsGate,
	setPackageWorkflowsGate,
	setProjectTrusted,
} from "./package-resources.ts";
import { answerPlanGateQueries, PLAN_PARK_REFUSAL, PLAN_SCHEDULE_REFUSAL, planningNow } from "./plan-mode-children.ts";
import { getBudgetPolicy, setBudgetPolicy } from "./process-budget.ts";
import { checkAdmission, describeBlock, modelRef, parkPlan } from "./quota-admission.ts";
import { normalizeRequiredTools, validateResumeTools, validateStaticChildTools } from "./required-tools.ts";
import { rowlessMarker, savedAgentNote } from "./saved-agent-record.ts";
import { canonicalChildPath, canonicalPaths, checkSavedChild, sameSavedChild } from "./saved-child-session.ts";
import { SubagentScheduler } from "./schedule.ts";
import { resolveStorePath, ScheduleStore } from "./schedule-store.ts";
import {
	applyAndEmitLoaded,
	loadSettings,
	loadTierProposalSettings,
	type SubagentsSettings,
	saveAndEmitChanged,
	saveProposedModelTiers,
	TierSettingsChangedError,
	TierSettingsTargetError,
	type ToolDescriptionMode,
} from "./settings.ts";
import {
	CHILD_DEFERRED_FLAG,
	formatDeferredTodoLine,
	getForegroundOutcomeNote,
	getStatusNote,
	partialOutputSuffix,
	resumeHint,
	withChildDeferredNote,
} from "./status-note.ts";
import { writerClaimHolder } from "./transcript-claim.ts";
import type {
	AgentConfig,
	AgentInvocation,
	AgentMentionMode,
	AgentRecord,
	JoinMode,
	NotificationDetails,
	NotificationViewDetails,
	SubagentType,
	ViewerMarkdownMode,
	WidgetMode,
} from "./types.ts";
import { createMentionProvider, mentionRoster, type TypeInfo } from "./ui/agent-mention.ts";
import {
	AgentCallView,
	AgentResultView,
	type AgentRowLive,
	AgentRowShell,
	agentRowBgToken,
	agentRowBullet,
	agentRowStateWidth,
	agentRowSummary,
	deferredRow,
	formatInteractionIdentity,
	isFailedAgentStatus,
	isQuietAgentRow,
	isRejectedDispatch,
	keepRowTicking,
	keepTicking,
	REJECTED_DISPATCH,
} from "./ui/agent-row.ts";
import {
	type AgentActivity,
	type AgentDetails,
	AgentWidget,
	buildInvocationTags,
	describeActivity,
	formatCost,
	formatDuration,
	formatMs,
	formatTokens,
	getDisplayName,
	getPromptModeLabel,
	SPINNER,
	type UICtx,
} from "./ui/agent-widget.ts";
import {
	ConversationViewer,
	getConversationOverlayOptions,
	type ViewerBackgroundAction,
} from "./ui/conversation-viewer.ts";
import { FleetList, type FleetScheduledAgent, type FleetUICtx, type FleetWorkflow } from "./ui/fleet-list.ts";
import { FLEET_STATE_ENTRY, FLEET_STATE_VERSION } from "./ui/fleet-state.ts";
import { renderNotification } from "./ui/notification-view.ts";
import { showSchedulesMenu } from "./ui/schedule-menu.ts";
import { selectItem } from "./ui/select-item.ts";
import { hasWorkflowCard, renderWorkflowCard, renderWorkflowEntryCard } from "./ui/workflow-card.ts";
import { openWorkflowFromFleet, showWorkflowsMenu, type WorkflowMenuDeps } from "./ui/workflow-menu.ts";
import {
	addUsage,
	cloneUsage,
	getLifetimeCost,
	getLifetimeTotal,
	getSessionContextPercent,
	type LifetimeUsage,
	PendingUsagePool,
	subtractUsage,
	toReportedUsage,
} from "./usage.ts";
import { decideWorkflowCollision, FOREIGN_WORKFLOW_TOOL_NAMES } from "./workflow/collisions.ts";
import { WORKFLOW_ENTRY_TYPE, type WorkflowEntryData, workflowEntryData } from "./workflow/entry.ts";
import { createWorkflowHost } from "./workflow/host.ts";
import { appendJournal, readJournal, type WorkflowJournalEntry } from "./workflow/journal.ts";
import { extractMeta, type WorkflowMeta, workflowCallName } from "./workflow/meta.ts";
import { elapsedMs } from "./workflow/progress.ts";
import { runWorkflow } from "./workflow/runtime.ts";
import { resolveWorkflowScript } from "./workflow/saved.ts";
import {
	completeWorkflowTask,
	createWorkflowTask,
	failWorkflowTask,
	formatWorkflowNotification,
	resolveResumeTarget,
	updateWorkflowProgressBatch,
	type WorkflowTask,
	workflowHostRun,
	workflowResultText,
	workflowRunId,
} from "./workflow/task.ts";
import { fullWorkflowToolDescription } from "./workflow/tool-description.ts";
import { isWorktreeIsolationEnabled, setWorktreeIsolationEnabled } from "./worktree.ts";
import { escapeXml } from "./xml.ts";

// ---- Shared helpers ----

/** Return `value` when it is a non-negative finite number, else undefined. */
function nonNegativeFinite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Project assistant usage onto non-negative finite numeric totals for `router:outcome` quota accounting. */
function sanitizeOutcomeUsage(raw: AssistantMessageInfo["usage"]): AssistantMessageUsage | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const input = nonNegativeFinite(raw.input) ?? 0;
	const output = nonNegativeFinite(raw.output) ?? 0;
	const cacheRead = nonNegativeFinite(raw.cacheRead) ?? 0;
	const cacheWrite = nonNegativeFinite(raw.cacheWrite) ?? 0;
	const totalTokens = nonNegativeFinite(raw.totalTokens) ?? input + output + cacheRead + cacheWrite;
	const costTotal = raw.cost && typeof raw.cost === "object" ? nonNegativeFinite(raw.cost.total) : undefined;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		...(costTotal !== undefined ? { cost: { total: costTotal } } : {}),
	};
}

/** Tool execute return value for a text response. */
function textResult(msg: string, details?: AgentDetails) {
	return { content: [{ type: "text" as const, text: msg }], details: details as any };
}

/** A dispatch refused before anything spawned or was scheduled; its row draws the failure bullet. */
function rejectedResult(msg: string) {
	return { content: [{ type: "text" as const, text: msg }], details: REJECTED_DISPATCH };
}

function errorResult(msg: string) {
	return { ...textResult(msg), isError: true };
}

/** The agent's `@alias` when the alias is a valid handle shorter than `description`, else undefined. */
function shorterHandle(alias: string, description: string): string | undefined {
	const name = formatInteractionIdentity(alias, undefined).trim();
	return name.startsWith("@") && name.length < description.length ? name : undefined;
}

/** Format an agent's lifetime token total, or "" when zero. */
function formatLifetimeTokens(o: { lifetimeUsage: LifetimeUsage }): string {
	const t = getLifetimeTotal(o.lifetimeUsage);
	return t > 0 ? formatTokens(t) : "";
}

/** Run time of an agent: frozen at `completedAt` once settled, else measured to `now`. */
function recordElapsedMs(record: { startedAt: number; completedAt?: number }, now: number): number {
	return (record.completedAt ?? now) - record.startedAt;
}

/** Human-readable status label for agent completion. */
function getStatusLabel(status: string, error?: string): string {
	switch (status) {
		case "error":
			return `Error: ${error ?? "unknown"}`;
		case "aborted":
			return "Aborted (max turns exceeded)";
		case "steered":
			return "Wrapped up (turn limit)";
		case "stopped":
			return "Stopped";
		default:
			return "Done";
	}
}

/**
 * Format a structured task notification matching Claude Code's <task-notification> XML.
 * Everything but the `<result>` is read now; `renderNotice` fills that in.
 */
function formatTaskNotification(record: AgentRecord, showCost: boolean): NoticeFrame {
	const status = getStatusLabel(record.status, record.error);
	const durationMs = recordElapsedMs(record, Date.now());
	const totalTokens = getLifetimeTotal(record.lifetimeUsage);
	const contextPercent = getSessionContextPercent(record.session);
	const ctxXml = contextPercent !== null ? `<context_percent>${Math.round(contextPercent)}</context_percent>` : "";
	const compactXml = record.compactionCount ? `<compactions>${record.compactionCount}</compactions>` : "";
	// Only under `showCost`: this is LLM context, and a figure the orchestrator
	// did not ask for is a figure it may start reporting unprompted.
	const cost = showCost ? getLifetimeCost(record.lifetimeUsage) : 0;
	const costXml = cost > 0 ? `<estimated_cost_usd>${cost.toFixed(4)}</estimated_cost_usd>` : "";

	const modelNote = [modelSelectionNote(record), modelIdentityNote(record)].filter(Boolean).join("\n");
	const hint = resumeHint(record);
	const deferred = record.deferredTodos?.length ? record.deferredTodos : undefined;
	const deferredSummary = deferred ? ` [${CHILD_DEFERRED_FLAG}]` : "";
	const deferredXml = deferred
		? `<deferred-by-child>\n${escapeXml(deferred.map(formatDeferredTodoLine).join("\n"))}\n</deferred-by-child>`
		: null;

	const head = [
		`<task-notification>`,
		`<task-id>${record.id}</task-id>`,
		record.toolCallId ? `<tool-use-id>${escapeXml(record.toolCallId)}</tool-use-id>` : null,
		record.outputFile ? `<output-file>${escapeXml(record.outputFile)}</output-file>` : null,
		`<status>${escapeXml(status)}</status>`,
		`<summary>Agent "${escapeXml(record.description)}" ${record.status}${getStatusNote(record.status, record.stoppedBy)}${hint ? ` (${hint})` : ""}${deferredSummary}</summary>`,
		modelNote ? `<model-note>${escapeXml(modelNote)}</model-note>` : null,
		deferredXml,
	]
		.filter(Boolean)
		.join("\n");
	const tail = [
		`<usage><total_tokens>${totalTokens}</total_tokens><tool_uses>${record.toolUses}</tool_uses>${ctxXml}${compactXml}${costXml}<duration_ms>${durationMs}</duration_ms></usage>`,
		`</task-notification>`,
	].join("\n");
	return { head, tail };
}

/** What a full-result notice carries: the same text `get_subagent_result` returns for a finished agent. */
function noticeBody(record: AgentRecord): string {
	if (record.status === "error") return `Error: ${record.error ?? "unknown"}${partialOutputSuffix(record)}`;
	return record.result?.trim() || "No output.";
}

/** Build AgentDetails from a base + record-specific fields. */
function buildDetails(
	base: Pick<
		AgentDetails,
		"displayName" | "description" | "subagentType" | "modelName" | "modelNote" | "modelFallback" | "modelTier" | "tags"
	>,
	record: {
		toolUses: number;
		startedAt: number;
		completedAt?: number;
		status: string;
		error?: string;
		id?: string;
		alias?: string;
		handle?: string;
		session?: any;
		outputFile?: string;
		lifetimeUsage: LifetimeUsage;
	},
	activity?: AgentActivity,
	overrides?: Partial<AgentDetails>,
): AgentDetails {
	return {
		...base,
		toolUses: record.toolUses,
		tokens: formatLifetimeTokens(record),
		// Raw, and unconditional: `tokens` is preformatted because it is one stat,
		// but a cost is joined by "·" in one surface, "," in another and "|" in a
		// third — so it travels as a number and each renderer punctuates its own.
		cost: getLifetimeCost(record.lifetimeUsage),
		turnCount: activity?.turnCount,
		maxTurns: activity?.maxTurns,
		durationMs: recordElapsedMs(record, Date.now()),
		status: record.status as AgentDetails["status"],
		agentId: record.id,
		agentHandle: record.alias ?? record.handle,
		error: record.error,
		outputFile: record.outputFile,
		...overrides,
	};
}

/** Build notification details for the custom message renderer. */

/**
 * The settle report for owned agents still pending; the caller has at least
 * one. Every package's settle notice shares one shape,
 * `Run ended with N <work>, armed: <what wakes the parent>`, and names only
 * its own work, so one package saying nothing of its own is armed cannot read
 * as "nothing at all is armed" beside another's armed monitor.
 *
 * A background agent's completion notice starts a parent turn in every join
 * mode. Two edges qualify that: after a session switch the notice is spooled
 * for the session it belongs to and lands when that session is live again, and
 * a held send that outlives a tearing-down `pi -p` is dropped. Foreground
 * agents and RPC spawns without `isBackground` are marked consumed at settle
 * and notify nobody, so they are named as not armed.
 */
function formatOwnedPendingNotice({ notifying, silent }: Pick<OwnedPending, "notifying" | "silent">): string {
	const total = notifying + silent;
	const plural = (n: number) => (n === 1 ? "" : "s");
	const armed =
		notifying > 0
			? `${notifying} agent completion notice${plural(notifying)} ${notifying === 1 ? "wakes" : "wake"} the parent`
			: "no agent completion notice wakes the parent";
	const unarmed = silent > 0 ? `; ${silent} foreground or RPC-spawned agent${plural(silent)} will not` : "";
	return `Run ended with ${total} agent${plural(total)} running or queued, armed: ${armed}${unarmed}`;
}
function buildNotificationDetails(
	record: AgentRecord,
	resultMaxLen: number,
	activity?: AgentActivity,
): NotificationDetails {
	const totalTokens = getLifetimeTotal(record.lifetimeUsage);

	return {
		id: record.id,
		description: record.description,
		status: record.status,
		toolUses: record.toolUses,
		turnCount: activity?.turnCount ?? 0,
		maxTurns: activity?.maxTurns,
		totalTokens,
		// Carried unconditionally; the renderer gates on the setting. Details are
		// data, and a notification rendered before a mid-session toggle should not
		// be stuck with the old answer.
		totalCost: getLifetimeCost(record.lifetimeUsage),
		durationMs: recordElapsedMs(record, Date.now()),
		outputFile: record.outputFile,
		error: record.error,
		resumeHint: resumeHint(record) || undefined,
		...(record.deferredTodos?.length ? { deferredTodos: record.deferredTodos } : {}),
		modelNote: modelSelectionNote(record) || undefined,
		modelTier: record.modelTier,
		resultPreview: record.result
			? record.result.length > resultMaxLen
				? `${record.result.slice(0, resultMaxLen)}…`
				: record.result
			: "No output.",
	};
}

/**
 * Render the declared `ext:` selectors of an agent, one entry per extension in
 * declaration order: `name(tool, ...)` for a narrowed extension, `name tools`
 * for a bare one. Narrowing wins over a bare selector for the same extension,
 * as at run time (see `parseExtSelectors`). `disallowed_tools` names are removed
 * from the lists, and an extension that ends up with nothing listed, or that is
 * in `exclude_extensions`, contributes nothing, as it does at run time.
 */
function formatExtSelectors(selectors: string[], excludeExtensions: string[], disallowedTools: string[]): string[] {
	const { extNames, narrowing } = parseExtSelectors(selectors);
	const excluded = new Set(excludeExtensions.map((name) => name.toLowerCase()));
	const denied = new Set(disallowedTools);
	const parts: string[] = [];
	for (const name of extNames) {
		if (excluded.has(name)) continue;
		const narrowed = narrowing.get(name);
		if (!narrowed) {
			parts.push(`${name} tools`);
			continue;
		}
		const listed = [...narrowed].filter((tool) => !denied.has(tool));
		if (listed.length > 0) parts.push(`${name}(${listed.join(", ")})`);
	}
	return parts;
}

/**
 * Format an agent's tool scope for the Agent tool description.
 *
 * This suffix names the BUILT-IN scope and the extension tools the agent
 * declares through `ext:` selectors, and flags that extension tools load too
 * when it declares none: extensions may register asynchronously, so an
 * undeclared set cannot be enumerated while the description is being built.
 * An agent with `tools: "*, ext:mcp/search"` therefore renders "* + mcp(search)",
 * a bare `ext:mcp` renders "* + mcp tools", and no selector renders
 * "* + extension tools".
 *
 * Two distinctions matter, both of them capability claims the orchestrator acts on:
 *
 * - absent vs empty. `builtinToolNames: undefined` means the agent never narrowed
 *   its tools (the shipped defaults); `[]` is what `tools: none` and an `ext:`-only
 *   `tools:` parse to, and the runtime really does hand those agents no built-ins.
 *   Rendering both "*" tells the orchestrator a tool-less agent can run `bash`.
 * - empty-with-extensions vs empty-without. Zero built-ins does NOT imply zero
 *   tools: `tools: none` alongside `extensions:` still surfaces every extension
 *   tool (see test/fixtures/.pi/agents/tools-none.md, which expects three). Calling
 *   that "none" understates the agent instead of overstating it — better, but still
 *   wrong, and it would route work away from the only agent able to do it. "none"
 *   is therefore reserved for agents that genuinely can call nothing: `isolated`
 *   agents and those with `extensions: false`, and `ext:`-only agents whose every
 *   declared tool is removed by `disallowed_tools` or `exclude_extensions`.
 */
export function formatToolsSuffix(cfg: AgentConfig | undefined): string {
	const denied = cfg?.disallowedTools ?? [];
	const tools =
		denied.length > 0
			? (cfg?.builtinToolNames ?? BUILTIN_TOOL_NAMES).filter((tool) => !denied.includes(tool))
			: cfg?.builtinToolNames;
	// Only claim what is known at registration: extensions may supply command
	// tools (including ssh_exec), so missing bash is not proof of no remote access.
	const shellNote = tools && !tools.includes("bash") ? "; no built-in shell: cannot run bash commands" : "";
	// `isolated` overrides extensions to false in the runner, so both mean the
	// agent has no extension tools.
	const noExtensionTools = cfg?.isolated === true || cfg?.extensions === false;
	const selectors = noExtensionTools ? [] : (cfg?.extSelectors ?? []);
	const declared = formatExtSelectors(selectors, cfg?.excludeExtensions ?? [], denied);
	// Selectors make extension tools an explicit allowlist at run time, so a
	// declaration that resolves to nothing really leaves the agent without any.
	const noExtensionPart = noExtensionTools || (selectors.length > 0 && declared.length === 0);
	const extensionPart = noExtensionPart ? "" : declared.length > 0 ? declared.join(" + ") : "extension tools";
	if (tools && tools.length === 0) {
		if (extensionPart === "") return `none${shellNote}`;
		return (declared.length > 0 ? `no built-ins + ${extensionPart}` : "no built-ins, extension tools only") + shellNote;
	}
	const isFullSet =
		!tools || (tools.length === BUILTIN_TOOL_NAMES.length && BUILTIN_TOOL_NAMES.every((t) => tools.includes(t)));
	const builtins = isFullSet ? "*" : tools.join(", ");
	// Omitting the extension part reads as "built-ins only": an agent that can
	// search the web through an extension then looks web-less, and the work gets
	// routed away.
	return (extensionPart === "" ? builtins : `${builtins} + ${extensionPart}`) + shellNote;
}

/** CLI flag that runs a workflow script at session start. */
export const WORKFLOW_FILE_FLAG = "subagents-workflow-file";

/** What a workflow launch gets once `session_shutdown` has begun: shutdown would neither stop nor join it. */
export const WORKFLOW_SHUTDOWN_REFUSAL = "The session is shutting down: no new workflow can start.";

/**
 * How long `session_shutdown` waits for aborted workflows to settle. An abort
 * settles once `worker.terminate()` resolves, normally within milliseconds; a
 * stalled one must not hold quit or session replacement, which the host awaits
 * with no timeout of its own. Same ceiling as a child session's shutdown handlers.
 */
export const WORKFLOW_SHUTDOWN_DEADLINE_MS = 3_000;

/**
 * Re-exported from where they now live, because this is where they were
 * defined and a consumer (or a test) that matched a session entry on
 * {@link WORKFLOW_ENTRY_TYPE} imports it from here.
 */
export { FOREIGN_WORKFLOW_TOOL_NAMES, WORKFLOW_ENTRY_TYPE, type WorkflowEntryData, workflowEntryData };

/** Statuses the Agent row has a rendering for. */
const AGENT_ROW_STATUSES = new Set(["running", "background", "completed", "steered", "aborted", "stopped", "error"]);

const AGENT_DETAIL_STRING_FIELDS = [
	"displayName",
	"description",
	"subagentType",
	"tokens",
	"activity",
	"modelName",
	"modelNote",
	"agentId",
	"agentHandle",
	"error",
	"outputFile",
] as const;

const AGENT_DETAIL_NUMBER_FIELDS = ["toolUses", "durationMs", "turnCount", "maxTurns", "cost", "spinnerFrame"] as const;

/** Validate untrusted persisted/replay tool details before handing them to Agent row renderers. */
function narrowAgentDetails(given: unknown): AgentDetails | undefined {
	if (typeof given !== "object" || given === null || Array.isArray(given)) return undefined;
	const raw = given as Record<string, unknown>;
	if (typeof raw.status !== "string" || !AGENT_ROW_STATUSES.has(raw.status)) return undefined;
	if (typeof raw.displayName !== "string") return undefined;
	if (raw.modelTier !== undefined && !isTierDisclosure(raw.modelTier)) return undefined;
	if (raw.tags !== undefined && (!Array.isArray(raw.tags) || !raw.tags.every((tag) => typeof tag === "string"))) {
		return undefined;
	}
	if (raw.backgroundHint !== undefined && typeof raw.backgroundHint !== "boolean") return undefined;
	for (const key of AGENT_DETAIL_STRING_FIELDS) {
		if (raw[key] !== undefined && typeof raw[key] !== "string") return undefined;
	}
	for (const key of AGENT_DETAIL_NUMBER_FIELDS) {
		const value = raw[key];
		if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) return undefined;
	}
	return raw as unknown as AgentDetails;
}

/**
 * Verify that an `Agent` launch row registered in `completionRouter` is still present in the
 * retained (post-compaction) session transcript. Boundary compaction can drop an earlier launch
 * row and rebuild chat via `entry_appended` without firing `session_compact`; checking the
 * retained branch ensures stale callbacks cannot swallow the standalone completion fallback.
 */
function isAgentLaunchRetained(ctx: ExtensionContext | undefined, rowKey: string): boolean {
	const branch = ctx?.sessionManager?.getBranch?.();
	if (!Array.isArray(branch) || branch.length === 0) return true;
	let compactIdx = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if ((branch[i] as { type?: unknown })?.type === "compaction") {
			compactIdx = i;
			break;
		}
	}
	if (compactIdx < 0) return true;
	const firstKeptId = (branch[compactIdx] as { firstKeptEntryId?: unknown })?.firstKeptEntryId;
	let startIdx = compactIdx + 1;
	if (typeof firstKeptId === "string") {
		const found = branch.findIndex((entry) => (entry as { id?: unknown })?.id === firstKeptId);
		if (found >= 0) startIdx = found;
	}
	for (let i = startIdx; i < branch.length; i++) {
		const entry = branch[i] as { type?: unknown; message?: unknown };
		if (entry?.type !== "message") continue;
		const msg = entry.message as {
			role?: unknown;
			toolCallId?: unknown;
			content?: unknown;
		};
		if (msg?.role === "toolResult" && msg.toolCallId === rowKey) {
			return true;
		}
		if (msg?.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content as Array<{ type?: unknown; id?: unknown }>) {
				if (block?.type === "toolCall" && block.id === rowKey) return true;
			}
		}
	}
	return false;
}

/** Attach derived TUI stopper metadata to a view copy of `NotificationDetails` without mutating the payload. */
function hydrateNotificationView(details: NotificationDetails, content: unknown): NotificationViewDetails {
	const apply = (item: NotificationDetails): NotificationViewDetails => {
		const stoppedBy = item.status === "stopped" ? deriveStoppedByFromContent(content, item.id) : undefined;
		return stoppedBy ? { ...item, stoppedBy } : item;
	};
	const { others, ...head } = details;
	const view = apply(head);
	return others ? { ...view, others: others.map(apply) } : view;
}

/** Narrow untrusted tool details and compute whether the Agent row is in a failed state. */
function resolveAgentRowState(
	given: unknown,
	isError: boolean,
	live: AgentRowLive,
): { details: AgentDetails | undefined; failed: boolean } {
	const details = isError ? undefined : narrowAgentDetails(given);
	return { details, failed: isError || isFailedAgentStatus(details, live) };
}

/** Shared render state passed between `Agent.renderCall` and `Agent.renderResult`. */
interface AgentRowState {
	agentRowDetails?: AgentDetails;
	/** The result was a dispatch refused before anything ran. */
	rejected?: boolean;
	summaryPainted?: boolean;
	exportSnapshot?: boolean;
}

export type { Clock, TimerHandle } from "./clock.ts";

/** Optional host dependencies, shared by the scheduler and completion delivery. */
export interface SubagentsExtensionOptions {
	/** Home for every user-scoped read and child run. Omitted uses host defaults at call time. */
	homeDir?: string;
	clock?: Clock;
}

/** Create the extension with an optional host-owned clock; the default export uses native time. */
export function createSubagentsExtension(options: SubagentsExtensionOptions = {}): ExtensionFactory {
	return (pi) => activateSubagents(pi, options);
}

export default createSubagentsExtension();

function activateSubagents(pi: ExtensionAPI, options: SubagentsExtensionOptions) {
	const clock = options.clock ?? realClock;
	const getAgentDir = () => resolveAgentDir(options.homeDir);
	const personalAgentsDir = () => personalAgentsDirAtHome(options.homeDir);
	const locateAgentFile: typeof locateAgentFileAtHome = (name, path, cwd, source) =>
		locateAgentFileAtHome(name, path, cwd, source, options.homeDir);
	// Child AgentSessions load normal extensions. Re-entering this extension there
	// would create another manager and leak handlers. Nested orchestration is
	// injected as scoped custom tools by the existing manager instead.
	if (inChildSessionContext()) return;

	const diagnosticOwner = Symbol("subagents-activation");
	beginDiagnosticBuffering();

	// A factory throw is only a load warning, but it is raised before anything is
	// registered: an incompatible reload must not load half an extension (or continue
	// without the process-wide budget).
	getBudgetPolicy();

	// ---- Register custom notification renderer ----
	// Core collapses a custom message to this renderer's first line and draws the
	// ▸/▾ gutter itself; see ui/notification-view.ts.
	pi.registerMessageRenderer<NotificationDetails>("subagent-notification", (message, { expanded }, theme) => {
		const raw = message.details;
		if (!raw) return undefined;
		const filtered = unpresentedCompletions(raw, () => currentCtx?.sessionManager?.buildContextEntries?.() ?? []);
		if (!filtered) return undefined;
		const d = hydrateNotificationView(filtered, message.content);
		if (!expanded && !d.others?.length) {
			const record = manager.getRecord(d.id) ?? manager.getEvictedNote(d.id);
			if (record?.alias && record.description === d.description) {
				const name = shorterHandle(record.alias, d.description);
				if (name) return renderNotification({ ...d, description: name }, false, theme, showCost);
			}
		}
		return renderNotification(d, expanded, theme, showCost);
	});

	// ---- Workflow run rendered as a session entry ----
	// A workflow launched from the CLI flag has no tool call to hang its result
	// card on, so it renders here instead — through the SAME layout the tool
	// result uses, not a second one. Custom entries with no registered renderer
	// are silently dropped by the host, which is why this is registered at
	// activation rather than lazily.
	/** Set once compact-tools asked which entries draw rows; completions then present through entries. */
	let groupingAvailable = false;
	let isTuiMode = false;
	let checkGroupingEnabled: (() => boolean) | undefined;
	const completionRouter = new CompletionPresentationRouter((rowKey) => isAgentLaunchRetained(currentCtx, rowKey));
	const canUseCompletionPresentation = (): boolean =>
		isTuiMode && groupingAvailable && (checkGroupingEnabled?.() ?? true);
	const recoverCompletionPresentation = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;
		if (typeof ctx.sessionManager.buildContextEntries !== "function") {
			console.error("[subagents] Cannot recover completion presentation: session context entries are unavailable");
			return;
		}
		for (const entry of missingCompletionEntries(ctx.sessionManager.buildContextEntries())) {
			pi.appendEntry(COMPLETION_ENTRY_TYPE, entry);
		}
	};
	pi.registerEntryRenderer<WorkflowEntryData>(WORKFLOW_ENTRY_TYPE, (entry, renderOptions, theme) =>
		renderWorkflowEntryCard(entry.data, theme, renderOptions.expanded),
	);
	pi.registerEntryRenderer<CompletionEntryData>(COMPLETION_ENTRY_TYPE, (entry, renderOptions, theme) => {
		if (!isCompletionEntryData(entry.data)) return undefined;
		if (completionRouter.route(entry.data)) return undefined;
		const view = entry.data.stoppedBy ? { ...entry.data.details, stoppedBy: entry.data.stoppedBy } : entry.data.details;
		return renderNotification(view, renderOptions.expanded, theme, showCost);
	});
	// Asked by compact-tools at session start.
	const unwatchEntryRenderers = pi.events.on(ENTRY_RENDERERS_QUERY_EVENT, (query) => {
		if (!isEntryRenderersQuery(query)) return;
		query.register(WORKFLOW_ENTRY_TYPE, hasWorkflowCard);
		query.register(COMPLETION_ENTRY_TYPE, (data) => completionRouter.isStandaloneEntry(data));
		checkGroupingEnabled = query.isGroupingEnabled;
		groupingAvailable = true;
	});
	const unwatchBlockRows = pi.events.on(BLOCK_ROWS_QUERY_EVENT, (query) => {
		if (!isBlockRowsQuery(query)) return;
		query.register("Agent", (context) => {
			const state = context.state as AgentRowState | undefined;
			if (state?.exportSnapshot) return false;
			const { failed } = resolveAgentRowState(
				context.result?.details ?? state?.agentRowDetails,
				context.isError,
				rowLiveFor(context.toolCallId),
			);
			return isQuietAgentRow({ expanded: context.expanded, isError: failed });
		});
	});

	// Registered at activation; READ from session_start. The host applies CLI
	// values after every extension factory has run, so `getFlag` here would only
	// ever hand back the registered default (see the read site below).
	pi.registerFlag(WORKFLOW_FILE_FLAG, {
		type: "string",
		description:
			`Run a workflow script at startup: --${WORKFLOW_FILE_FLAG}=<path>. ` +
			"Use the `=` form — the space form consumes the next argument, which would swallow a following prompt.",
	});

	// Fuzzy model names ("opus") prefer what the user enabled in pi's settings.
	setModelScopeProvider((registry, context) => {
		const cwd = context?.cwd ?? process.cwd();
		const homeDir = context?.homeDir ?? options.homeDir;
		return resolveEnabledModels(readEnabledModels(cwd, homeDir), registry, cwd, homeDir);
	});

	// Read directly rather than waiting for applyAndEmitLoaded below: these decide
	// the initial load, which happens hundreds of lines before settings are applied.
	const bootSettings = loadSettings(process.cwd(), options.homeDir);

	// Seed the package gates from the same merged settings, before the first load
	// below reads them. `applyAndEmitLoaded` sets them again through the appliers;
	// doing it here as well is what makes the *initial* registry honour them.
	setPackageAgentsGate(bootSettings.packageAgents);
	setPackageWorkflowsGate(bootSettings.packageWorkflows);
	// Project trust is unknown at activation: pi's canonical answer exists only on
	// `ctx` at `session_start`. Start untrusted, so this load reads global and
	// globally configured package agents only; `session_start` reloads the
	// project's and re-registers the `Agent` tool with the result.
	setProjectTrusted(false);

	/** Reload agents from package/global/project agent dirs and merge with defaults (called on init and each Agent invocation). */
	const reloadCustomAgents = () => {
		const userAgents = loadCustomAgents(process.cwd(), { homeDir: options.homeDir });
		registerAgents(userAgents);
	};

	// Activation load: global and package agents only (project trust is not yet
	// known); `session_start` reloads with the canonical trust answer.
	reloadCustomAgents();

	// ---- Agent activity tracking + widget ----
	const agentActivity = createAgentActivityMap();

	// ---- Usage reporting (both off by default; see SubagentsSettings) ----
	/** Attach subagent spend to tool results, so the parent session counts it. */
	let reportUsage = false;
	function isReportUsageEnabled(): boolean {
		return reportUsage;
	}
	function setReportUsage(b: boolean): void {
		reportUsage = b;
		// Whatever accumulated while it was on is stale the moment it goes off:
		// draining it later would bill the parent for a window the user opted out
		// of, in one lump, on some unrelated later tool call.
		if (!b) pendingUsage.drain();
	}
	/** Show `~$X` next to token counts in the subagent surfaces. */
	let showCost = false;
	function isShowCostEnabled(): boolean {
		return showCost;
	}
	function setShowCost(b: boolean): void {
		showCost = b;
		widget.update();
		fleet.update();
	}
	/** Name the model and thinking level on the widget's running rows. */
	let showModel = false;
	function isShowModelEnabled(): boolean {
		return showModel;
	}
	function setShowModel(b: boolean): void {
		showModel = b;
		widget.update();
		fleet.update();
	}
	/**
	 * How much of the conversation viewer renders as Markdown. Read through a
	 * getter by the viewer rather than captured like `showCost`, because the
	 * viewer's `m` key writes back here while the overlay is on screen.
	 */
	let viewerMarkdown: ViewerMarkdownMode = "assistant";
	function getViewerMarkdown(): ViewerMarkdownMode {
		return viewerMarkdown;
	}
	function setViewerMarkdown(mode: ViewerMarkdownMode): void {
		viewerMarkdown = mode;
	}
	/**
	 * The viewer's `m` key, from either entry point: set the mode and persist it,
	 * so the key and `/agents → Settings` stay one setting rather than one per
	 * entry point. `ctx` carries only the warning a failed write notifies with,
	 * and the fleet list may be acting without one.
	 */
	function chooseViewerMarkdown(mode: ViewerMarkdownMode, ctx?: ExtensionCommandContext): void {
		setViewerMarkdown(mode);
		persistSettings(ctx, `Viewer markdown set to ${mode}`);
	}
	const pendingUsage = new PendingUsagePool();
	/** Result characters a completion notice carries per agent; `0` keeps the preview (see notification-result.ts). */
	let notificationResultChars = DEFAULT_NOTIFICATION_RESULT_CHARS;

	// ---- Completion delivery ----
	// Every completion notification goes through the outbox, which sends what is
	// pending as one message at the parent's next boundary (see
	// completion-outbox.ts). Each is built when the agent finishes, and reading
	// the result (get_subagent_result, rpc consume) cancels it before it is sent.
	const outbox = new CompletionOutbox(
		(message) => {
			tryForwardWakeup(
				(channel, payload) => pi.events.emit(channel, payload),
				message,
				currentCtx?.sessionManager?.getSessionId?.() ?? "",
				clock.now(),
			);
			let presentationFailed = false;
			// A completion with no retained launch row of its own is not absorbed anywhere: the model-facing
			// message paints it, so that message must stay visible.
			let unrouted = false;
			const usePresentationEntries = canUseCompletionPresentation();
			const completionId = usePresentationEntries ? nanoid() : undefined;
			if (completionId) {
				for (const data of completionEntries(
					completionId,
					message.details,
					(id) => manager.getRecord(id)?.stoppedBy ?? deriveStoppedByFromContent(message.content, id),
					(id) => message.toolCallIds?.[id],
				)) {
					if (!completionRouter.hasRow(data.toolCallId)) {
						unrouted = true;
						continue;
					}
					try {
						pi.appendEntry<CompletionEntryData>(COMPLETION_ENTRY_TYPE, data);
					} catch (err) {
						presentationFailed = true;
						emitDiagnostic(
							`Failed to persist completion presentation entry for ${data.agentId}: ${errorMessage(err)}`,
							{ level: "warning", ctx: currentCtx, dedupe: false },
						);
					}
				}
			}
			const notificationDetails = completionId ? { ...message.details, presentationId: completionId } : message.details;
			pi.sendMessage<NotificationDetails>(
				{
					customType: "subagent-notification",
					content: message.content,
					display: !usePresentationEntries || presentationFailed || unrouted,
					details: notificationDetails,
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
			for (const id of message.noticed ?? []) {
				const record = manager.getRecord(id);
				// A resume started since: that run's notice says nothing about this one.
				if (record && record.status !== "running" && record.status !== "queued") record.noticeDelivered = true;
			}
			// The whole result reached the parent, as get_subagent_result would hand it over.
			for (const id of message.delivered ?? []) {
				const record = manager.getRecord(id);
				// A resume started since: that run's result is still unread.
				if (!record || record.status === "running" || record.status === "queued") continue;
				markConsumed(record, clock.now());
			}
		},
		() => currentCtx?.signal !== undefined,
		options.clock,
		(chars) => {
			if (notificationResultChars === 0) return {};
			const ids = Object.keys(chars);
			const shares = fairShares(
				ids.map((id) => chars[id]!),
				notificationResultChars,
			);
			return Object.fromEntries(ids.map((id, i) => [id, shares[i]!]));
		},
	);

	/**
	 * `record`'s notice, read now so a resume before the send cannot rewrite it.
	 * `render` fills in the result clipped to the share the batch allots it, or
	 * the `notificationResultChars: 0` preview of `previewChars`.
	 */
	function snapshotNotice(record: AgentRecord, previewChars: number) {
		const frame = formatTaskNotification(record, showCost);
		const details = buildNotificationDetails(record, previewChars, agentActivity.get(record.id));
		if (notificationResultChars === 0) {
			// A preview never counts as the whole result, even a short one: reap notices stay on.
			const text = renderNotice(frame, record.result ? previewResult(record.result, previewChars) : "No output.");
			return {
				id: record.id,
				details,
				chars: undefined,
				parts: undefined,
				render: (_share?: number) => ({ text, delivered: false, complete: false }),
			};
		}
		const parts: NoticeParts = {
			...frame,
			body: noticeBody(record),
			cap: Math.min(
				notificationResultChars,
				getAgentConfig(record.type)?.notificationResultChars ?? notificationResultChars,
			),
			outputFile: record.outputFile,
			// A failure stays unread: delivering its notice must not acknowledge it in FleetView (README, FleetView).
			failed: record.status === "error" || record.status === "aborted",
		};
		return {
			id: record.id,
			details,
			chars: noticeResultLength(parts),
			parts,
			render: (share?: number) => clipNotice(parts, share),
		};
	}

	/** Capped result lengths for the batch budget; legacy previews have no share. */
	function resultCharsOf(notices: readonly ReturnType<typeof snapshotNotice>[]): Record<string, number> | undefined {
		const withChars = notices.filter((n) => n.chars !== undefined);
		return withChars.length > 0 ? Object.fromEntries(withChars.map((n) => [n.id, n.chars])) : undefined;
	}

	function sendIndividualNudge(record: AgentRecord) {
		agentActivity.delete(record.id);
		widget.markFinished(record.id);
		fleet.onAgentFinished(record.id);
		// Built now, so a resume before the send cannot rewrite it. A record that
		// cannot be formatted is skipped, as a failed send always was.
		try {
			const footer = record.outputFile ? `\nFull transcript available at: ${record.outputFile}` : "";
			const notice = snapshotNotice(record, PREVIEW_RESULT_CHARS);
			const toolCallId = record.toolCallId;
			outbox.add({
				ids: [record.id],
				resultChars: resultCharsOf([notice]),
				build: (_ids, caps) => {
					const { text, delivered, complete } = notice.render(caps[notice.id]);
					return {
						content: text + footer,
						details: notice.details,
						...(delivered ? { delivered: [notice.id] } : {}),
						...(complete ? { noticed: [notice.id] } : {}),
						...(toolCallId ? { toolCallIds: { [notice.id]: toolCallId } } : {}),
					};
				},
			});
		} catch {
			/* ignore stale completion side-effect errors */
		}
		widget.update();
	}

	// ---- Group join manager (`group` join mode only) ----
	const groupJoin = new GroupJoinManager(
		(records, partial) => {
			for (const r of records) {
				agentActivity.delete(r.id);
				widget.markFinished(r.id);
				fleet.onAgentFinished(r.id);
			}

			const members = records
				.filter((r) => !r.resultConsumed)
				.flatMap((r) => {
					try {
						return [snapshotNotice(r, GROUP_PREVIEW_RESULT_CHARS)];
					} catch {
						return []; /* as in sendIndividualNudge */
					}
				});
			// Only the preview needs the pointer; a clipped full result carries its own.
			const trailer = notificationResultChars === 0 ? "\n\nUse get_subagent_result for full output." : "";
			if (members.length > 0) {
				const launchCalls = Object.fromEntries(records.map((r) => [r.id, r.toolCallId]));
				outbox.add({
					ids: members.map((m) => m.id),
					resultChars: resultCharsOf(members),
					build: (ids, caps) => {
						const unread = members.filter((m) => ids.includes(m.id));
						const rendered = unread.map((m) => ({ id: m.id, ...m.render(caps[m.id]) }));
						const notifications = rendered.map((m) => m.text).join("\n\n");
						const delivered = rendered.filter((m) => m.delivered).map((m) => m.id);
						const noticed = rendered.filter((m) => m.complete).map((m) => m.id);
						const label = partial
							? `${unread.length} agent(s) finished (partial — others still running)`
							: `${unread.length} agent(s) finished`;

						const [first, ...rest] = unread;
						const details = first!.details;
						if (rest.length > 0) details.others = rest.map((m) => m.details);
						return {
							content: `Background agent group completed: ${label}\n\n${notifications}${trailer}`,
							details,
							...(delivered.length > 0 ? { delivered } : {}),
							...(noticed.length > 0 ? { noticed } : {}),
							toolCallIds: launchCalls,
						};
					},
				});
			}
			widget.update();
		},
		30_000,
		clock,
	);

	/** Helper: build event data for lifecycle events from an AgentRecord. */
	function buildEventData(record: AgentRecord) {
		const durationMs = recordElapsedMs(record, Date.now());
		// All three fields are lifetime-accumulated (Σ over every assistant message_end),
		// so they survive compaction together — input + output ≤ total always.
		// tokens is omitted when nothing was ever produced (e.g. agent errored before
		// any message_end fired), preserving prior payload shape.
		const u = record.lifetimeUsage;
		const total = getLifetimeTotal(u);
		const tokens = total > 0 ? { input: u.input, output: u.output, total } : undefined;
		// The whole run's spend as a pi `Usage` — pi's convention for handing spend
		// to a consumer, so `usage.cost.total` and `usage.cacheRead` are where a
		// listener already expects them and anything pi adds to `Usage` arrives
		// without a change here. Omitted when nothing was spent, so "spent nothing"
		// and "never ran" stay distinguishable. Ungated by `showCost`: that setting
		// governs what a human is shown, not what the event carries.
		//
		// `tokens` above is the other convention, kept as it shipped: a flat view
		// model like pi's own `SessionStats`, carrying the DISPLAY total, which
		// excludes cacheRead (#38). The two answer different questions and neither
		// derives from the other.
		const usage = toReportedUsage(u);
		return {
			id: record.id,
			type: record.type,
			description: record.description,
			...eventFields(record),
			result: record.result,
			error: record.error,
			status: record.status,
			toolUses: record.toolUses,
			durationMs,
			tokens,
			usage,
			// Stamped by the only caller, the settle path, just before this runs.
			settleSeq: record.settleSeq,
		};
	}

	/**
	 * Set when a session switch left background agents running in this (now
	 * orphaned) instance; their results are spooled for that session to pick up.
	 */
	let detachedSessionFile: string | undefined;
	/** Set once this activation's `session_shutdown` finished disposing: late completions must not touch its stale `pi`. */
	let tornDown = false;

	/**
	 * Every lifecycle event's identity fields, then `fallbackFields`. `handle` (`explore-2`)
	 * and `spawnSeq` are always set: every caller announces a top-level agent, which the
	 * manager gives a handle, and the manager stamps `spawnSeq` on every record it creates.
	 * `name` (the handle drawn from the spawner's `name`, `auth-audit-2`), `nameBase` (that
	 * name before collision numbering, `auth-audit`) and `previousId` (the evicted id a
	 * reopen continues) are each omitted when absent, so a listener such as pi-todo can
	 * match an agent by what the parent typed, not only its id. `spawnSeq` orders the spawn
	 * against other spawns and `settleSeq`s, queued time included.
	 */
	const lifecycleRuns = new WeakMap<AgentRecord, number>();
	function eventFields(record: AgentRecord | undefined): Record<string, unknown> {
		return {
			handle: record?.handle,
			...(record?.alias ? { name: record.alias } : {}),
			...(record?.nameBase ? { nameBase: record.nameBase } : {}),
			...(record?.previousId ? { previousId: record.previousId } : {}),
			spawnSeq: record?.spawnSeq,
			...(record && lifecycleRuns.has(record) ? { runSeq: lifecycleRuns.get(record) } : {}),
			wakesParent: record?.isBackground === true,
			...fallbackFields(record),
		};
	}

	/** `modelFallback` + `modelNote` event fields, or nothing. Only what is KNOWN when the event fires. */
	function fallbackFields(record: AgentRecord | undefined): Record<string, unknown> {
		return {
			...(record?.modelTier ? { modelTier: record.modelTier } : {}),
			...(record?.modelFallback ? { modelFallback: record.modelFallback } : {}),
			...(modelSelectionNote(record) ? { modelNote: modelSelectionNote(record) } : {}),
		};
	}

	/**
	 * Each record's transcript resolved once: its spelling never changes, so
	 * neither does its identity. An unresolvable one stays unjournaled, which
	 * only leaves startup to bind the file it validates (and link by resolution).
	 */
	const canonicalSessionFiles = new WeakMap<AgentRecord, { sessionFile: string; canonical?: string }>();
	function canonicalSessionFile(record: AgentRecord, sessionFile: string): string | undefined {
		const known = canonicalSessionFiles.get(record);
		if (known?.sessionFile === sessionFile) return known.canonical;
		const canonical = canonicalChildPath(sessionFile);
		canonicalSessionFiles.set(record, { sessionFile, canonical });
		return canonical;
	}

	/**
	 * Where a child session lives, for restart recovery. The directory is the one
	 * it was created in (a worktree child uses the worktree's settings); a reopened
	 * file outside its manager's directory journals none and inherits its
	 * predecessor's at startup.
	 */
	function savedSessionFields(record: AgentRecord): Record<string, unknown> {
		const sessionFile = record.sessionFile;
		if (!sessionFile) return {};
		// Optional calls: programmatic sessions may carry a partial session manager.
		const sessionManager = record.session?.sessionManager;
		const sessionDir = sessionManager?.getSessionDir?.();
		return {
			sessionFile,
			sessionCwd: sessionManager?.getHeader?.()?.cwd,
			...(sessionDir && dirname(sessionFile) === resolvePath(sessionDir) ? { sessionDir } : {}),
			canonicalSessionFile: canonicalSessionFile(record, sessionFile),
		};
	}

	/** The `subagents:record` history entry, shared by live runs and the detached spool. */
	function historyRecord(record: AgentRecord): Record<string, unknown> {
		return {
			id: record.id,
			type: record.type,
			description: record.description,
			status: record.status,
			toolCallId: record.toolCallId,
			...rowlessMarker(record.toolCallId),
			result: record.result,
			error: record.error,
			startedAt: record.startedAt,
			completedAt: record.completedAt,
			handle: record.handle,
			alias: record.alias,
			previousId: record.previousId,
			...(record.outputFile ? { outputFile: record.outputFile } : {}),
			...savedSessionFields(record),
			...(record.modelFallback ? { modelFallback: record.modelFallback } : {}),
			...(record.modelTier ? { modelTier: record.modelTier } : {}),
		};
	}

	function savePersistedRun(record: AgentRecord) {
		if (!isTopLevelAgent(record) || !record.sessionFile || detachedSessionFile !== undefined) return;
		// One entry commits both the new id and its predecessor, before the next prompt.
		pi.appendEntry("subagents:record", historyRecord(record));
	}

	/**
	 * A survivor's lifecycle payload for a session that never heard its spawn: the
	 * orphaned manager's own `spawnSeq`/`runSeq`/`settleSeq` count a different sequence
	 * than this one, so they are dropped rather than compared. Only background runs
	 * survive a switch (`AgentManager.detach`), so `wakesParent` is already true.
	 */
	function survivorEventData(data: Record<string, unknown>): Record<string, unknown> {
		const { spawnSeq: _spawn, runSeq: _run, settleSeq: _settle, ...rest } = data;
		return rest;
	}

	/** The terminal lifecycle channel for a settled record; shared by the live and the detached path. */
	function lifecycleChannel(record: AgentRecord): typeof SUBAGENT_FAILED_EVENT | typeof SUBAGENT_COMPLETED_EVENT {
		return record.status === "error" || record.status === "stopped" || record.status === "aborted"
			? SUBAGENT_FAILED_EVENT
			: SUBAGENT_COMPLETED_EVENT;
	}

	function usageModelIdentity(record: AgentRecord): { provider: string; model: string } {
		const modelId = record.invocation?.modelId;
		if (!modelId) return { provider: "unknown", model: "unknown" };
		const slash = modelId.indexOf("/");
		return { provider: modelId.slice(0, slash), model: modelId.slice(slash + 1) };
	}

	function takeUnreportedUsage(record: AgentRecord): DetachedUsage | undefined {
		const delta = subtractUsage(record.lifetimeUsage, record.reportedUsage);
		if (!delta || delta.totalTokens <= 0) return undefined;
		record.reportedUsage = cloneUsage(record.lifetimeUsage);
		const { provider, model } = usageModelIdentity(record);
		return {
			provider,
			model,
			usage: delta,
			note: `${record.type} (${record.id})`,
		};
	}

	function appendOutOfBandUsage(entry: DetachedUsage | undefined): void {
		if (!reportUsage || !entry || typeof pi.appendUsage !== "function") return;
		pi.appendUsage({
			kind: "subagent",
			provider: entry.provider,
			model: entry.model,
			usage: entry.usage,
			note: entry.note,
		});
	}

	function spoolDetachedResult(sessionFile: string, record: AgentRecord) {
		if (record.resultConsumed) return;
		const footer = record.outputFile ? `\nFull transcript available at: ${record.outputFile}` : "";
		try {
			const notice = snapshotNotice(record, PREVIEW_RESULT_CHARS);
			const usage = takeUnreportedUsage(record);
			spoolDetached(sessionFile, {
				id: record.id,
				content: notice.render().text + footer,
				details: notice.details,
				record: historyRecord(record),
				evicted: manager.evictionNotes([record.id]),
				tombstones: manager.evictionTombstones([record.id]),
				lifecycle: {
					channel: lifecycleChannel(record),
					data: survivorEventData(buildEventData(record)),
				},
				...(notice.parts ? { notice: { ...notice.parts, footer } } : {}),
				...(usage ? { usage } : {}),
			});
		} catch {
			/* spool unwritable: the transcript file still has the result */
		}
	}

	/** Re-announce agents that finished while this session was switched away. */
	function deliverDetached(sessionFile: string) {
		for (const result of drainDetached(sessionFile)) deliverDetachedResult(result);
	}

	/**
	 * Announce every agent still running in an orphaned manager, which this session never
	 * heard spawn, so lifecycle listeners (e.g. pi-todo) see their owners alive instead of lost.
	 * Runs at every `session_start` and on `subagents:announce_survivors`, for a listener that
	 * bound after it. Survivors registered under the current session file are announced as
	 * `subagents:started` (armed: their results spool here and wake this session). All others,
	 * whatever switch left them (`/fork`, `/resume`, `/new`, `/reload`), are announced as
	 * `subagents:other_session_survivor` with the `sessionFile` they wake instead, and arm nothing here.
	 */
	function announceSurvivors() {
		const current = currentCtx?.sessionManager?.getSessionFile?.();
		for (const { sessionFile, agent } of listAllRunningDetached()) {
			const { record } = agent;
			const own = sessionFile === current;
			const { wakesParent: _wakes, ...fields } = eventFields(record);
			pi.events.emit(
				own ? SUBAGENT_STARTED_EVENT : SUBAGENT_OTHER_SESSION_SURVIVOR_EVENT,
				survivorEventData({
					id: record.id,
					type: record.type,
					description: record.description,
					...fields,
					...(own ? { wakesParent: true } : { sessionFile }),
				}),
			);
		}
	}

	function deliverDetachedResult(result: DetachedResult) {
		try {
			// First: the notice names this id, and a read of it must not say "not found".
			for (const note of result.evicted ?? []) manager.rememberEvicted(note);
			for (const entry of result.tombstones ?? []) manager.rememberTombstone(entry);
			// Before the notice: a listener must see the owner settle, not stay "running".
			if (result.lifecycle) pi.events.emit(result.lifecycle.channel, result.lifecycle.data);
			if (result.record) {
				pi.appendEntry("subagents:record", result.record);
				fleet.ingestFailure(result.record);
				fleet.update();
			}
			appendOutOfBandUsage(result.usage);
			const details = result.details as NotificationDetails;
			// Re-clipped here, so it shares the budget of whatever lands with it. Its
			// record lives in the orphaned manager, so nothing is marked read.
			const notice = typeof result.notice?.body === "string" ? result.notice : undefined;
			outbox.add({
				ids: [details.id, ...(details.others?.map((other) => other.id) ?? [])],
				...(notice ? { resultChars: { [details.id]: noticeResultLength(notice) } } : {}),
				build: (_ids, caps) =>
					notice
						? { content: clipNotice(notice, caps[details.id]).text + notice.footer, details }
						: { content: result.content, details },
			});
		} catch {
			/* session already gone again; the transcript file still has the result */
		}
	}

	let unwatchDetached: (() => void) | undefined;
	let unwatchAnnounce: (() => void) | undefined;

	// At load, before pi-plan-mode's session_start ask: Plan admits `Agent` only with this gate (#437).
	answerPlanGateQueries(pi.events);

	// Background completion: route through group join or send individual nudge
	const manager = new AgentManager(
		(record) => {
			// Owned children — nested, or a workflow's — report only through their
			// owner: the parent's scoped tools, or the workflow's card, notification
			// and dialog. Keep them out of top-level lifecycle, transcript,
			// notification, and UI channels.
			if (!isTopLevelAgent(record)) return;

			// Aborted by this activation's own teardown: its `pi` is stale once the
			// host disposes, and nobody is left to announce to. The child's transcript
			// keeps the result.
			if (tornDown) return;

			// Orphaned by a session switch: this closure's `pi` is stale, so hand the
			// result to the session it belongs to instead of announcing it here.
			if (detachedSessionFile !== undefined) {
				unregisterRunningDetached(detachedSessionFile, record.id);
				spoolDetachedResult(detachedSessionFile, record);
				return;
			}

			if (reportUsage) appendOutOfBandUsage(takeUnreportedUsage(record));

			if (!record.resultConsumed) fleet.ingestFailure(record);
			// Emit lifecycle event based on terminal status
			record.settleSeq = manager.nextSequence();
			pi.events.emit(lifecycleChannel(record), buildEventData(record));

			// Persist final record for cross-extension history reconstruction
			pi.appendEntry("subagents:record", historyRecord(record));

			// Skip notification if result was already consumed via get_subagent_result
			if (record.resultConsumed) {
				groupJoin.removeAgent(record.id);
				agentActivity.delete(record.id);
				widget.markFinished(record.id);
				fleet.onAgentFinished(record.id);
				widget.update();
				return;
			}

			// A `group` or `smart` spawn whose turn has not ended yet: its group is registered at
			// that turn's end, which picks this completion up retroactively.
			if (turnGroupSpawns.includes(record.id)) {
				widget.update();
				return;
			}

			const result = groupJoin.onAgentComplete(record);
			if (result === "pass") {
				sendIndividualNudge(record);
			}
			// 'held' → do nothing, group will fire later
			// 'delivered' → group callback already fired
			widget.update();
		},
		undefined,
		(record) => {
			if (!isTopLevelAgent(record)) return;
			// A live resume already has a session; a fresh spawn journals it on creation.
			savePersistedRun(record);
			// Agent-tool spawns refresh these surfaces in their tool handler, but RPC
			// and scheduler spawns enter through the manager directly.
			if (currentCtx?.hasUI) {
				widget.ensureTimer();
				widget.update();
				fleet.ensureTimer();
				fleet.update();
			}
			// Bind later handoff announcements to this exact run.
			lifecycleRuns.set(record, manager.nextSequence());
			// Emit started event when agent transitions to running (including from queue)
			pi.events.emit(SUBAGENT_STARTED_EVENT, {
				id: record.id,
				type: record.type,
				description: record.description,
				...eventFields(record),
			});
		},
		(record, info) => {
			if (!isTopLevelAgent(record)) return;
			// Emit compacted event when agent's session compacts (preserves count on record).
			pi.events.emit("subagents:compacted", {
				id: record.id,
				type: record.type,
				description: record.description,
				reason: info.reason,
				tokensBefore: info.tokensBefore,
				compactionCount: record.compactionCount,
				...eventFields(record),
			});
		},
		(record, usage) => {
			// Partition strictly by blocking state: synchronous foreground runs
			// (and their nested children) report once via `AgentToolResult.usage`;
			// non-blocking runs (background, scheduled, ctrl+b handoff, detached)
			// report their unreported delta once via `pi.appendUsage()` on settle.
			if (reportUsage) {
				let target = record;
				while (target.parentAgentId) {
					target = manager.getRecord(target.parentAgentId) as AgentRecord;
				}
				if (target.blocking || target.inlineResume) {
					pendingUsage.add(usage);
					if (!target.reportedUsage) target.reportedUsage = { input: 0, output: 0, cacheWrite: 0 };
					addUsage(target.reportedUsage, usage);
				}
			}
			// The same message, live, for anyone keeping their own ledger — a footer
			// that breaks spend down by agent type and thinking level, say. This is the
			// one place every agent's spend passes through, which is why it is emitted
			// here and not from the lifecycle events: those fire for top-level agents
			// only, once, at the end, so a workflow's children and nested agents would
			// never be counted, and a running agent would read as free until it
			// stopped. Deliberately ungated by `reportUsage` — that decides whether the
			// parent session's own totals include this spend, not whether it happened.
			//
			// `model` and `thinking` are read off the record per message, not captured
			// at spawn: the record is authoritative only once the session exists and pi
			// has clamped the level to the model (see `onSessionCreated`).
			const reported = toReportedUsage(usage);
			if (!reported) return;
			// A key whose value is unknown is omitted, never `undefined`: `model` and
			// `thinking` until the session has reported them, `parentAgentId` and
			// `workflowId` on a top-level agent.
			const invocation = record.invocation;
			pi.events.emit("subagents:usage", {
				id: record.id,
				type: record.type,
				description: record.description,
				...(invocation?.modelId !== undefined ? { model: invocation.modelId } : {}),
				...(invocation?.thinking !== undefined ? { thinking: invocation.thinking } : {}),
				// Set only when the caller did not get the level it asked for (pi
				// clamped it to the model, or an agent file outranked it), so a ledger
				// can show `low (asked minimal)` instead of silently relabelling.
				...(invocation?.requestedThinking !== undefined ? { requestedThinking: invocation.requestedThinking } : {}),
				...fallbackFields(record),
				depth: record.depth,
				...(record.parentAgentId !== undefined ? { parentAgentId: record.parentAgentId } : {}),
				...(record.workflowId !== undefined ? { workflowId: record.workflowId } : {}),
				usage: reported,
			});
		},
		(record, message) => {
			if (!isTopLevelAgent(record)) return;
			pi.events.emit("subagents:steered", { id: record.id, message });
		},
		clock,
		options.homeDir,
		(record) => {
			dropFromTurnGroup(record.id);
			groupJoin.removeAgent(record.id);
			// Stopped before it ever started: no result and no notice, but a listener that heard
			// `subagents:created` must still see it end. Same payload as a settled stop.
			if (!isTopLevelAgent(record) || detachedSessionFile !== undefined) return;
			record.settleSeq = manager.nextSequence();
			pi.events.emit(SUBAGENT_FAILED_EVENT, buildEventData(record));
		},
		(note) => {
			// The retention sweep dropped a result nobody read: say so now, where the parent sees it on
			// its next turn, instead of leaving `Agent not found` to be discovered by a later lookup (#330).
			pi.sendMessage(
				{
					customType: "subagent-reaped",
					content:
						describeEvictedResult(note) === undefined
							? `${describeEvicted(note)}. Its result was never read and its record is gone; it left no result text. Reopen it with steer_subagent or Agent resume if its session is still saved.`
							: `${describeEvicted(note)}. Its result was never read and its record is gone, but get_subagent_result still returns its result (capped); reopening it with steer_subagent or Agent resume is optional and needs its session to be saved.`,
					display: true,
				},
				{ deliverAs: "nextTurn" },
			);
		},
		savePersistedRun,
		(_record, message) => {
			const timestamp = nonNegativeFinite(message.timestamp);
			const usage = sanitizeOutcomeUsage(message.usage);
			pi.events.emit("router:outcome", {
				provider: message.provider,
				model: message.model,
				stopReason: message.stopReason,
				errorMessage: message.errorMessage,
				...(timestamp !== undefined ? { timestamp } : {}),
				...(usage !== undefined ? { usage } : {}),
				messageRef: message,
			});
		},
	);

	// Per-session dedup for `scopeWarning` toasts across top-level Agent calls, manager spawns, and scheduled fires.
	const warnedScopeMessages = new Set<string>();
	manager.warnedScopeMessages = warnedScopeMessages;

	// A live survivor of an orphaned manager keeps its handle: reusing it would make a lifecycle listener
	// that keys by handle read this manager's newer agent and the survivor as one.
	manager.reservedHandles = (excludeId) =>
		listAllRunningDetached()
			.filter(({ agent }) => agent.record.id !== excludeId)
			.flatMap(({ agent }) => [agent.record.handle, agent.record.alias].filter((h): h is string => !!h));

	// Expose manager via Symbol.for() global registry for cross-package access.
	// Standard Node.js pattern for cross-package singletons (used by OpenTelemetry, etc.).
	// Documented for callers in README.md ("The manager registry").
	//
	// Claim the slot only if it's free: subagent sessions re-activate this
	// extension in the same process (session.bindExtensions in agent-runner.ts),
	// and unconditionally overwriting would point the registry at a short-lived
	// child manager — and the child's shutdown would then delete the root
	// session's entry. The first activation (the root session) wins; child
	// activations leave it alone.
	const MANAGER_KEY = Symbol.for("pi-subagents:manager");
	const { spawnTopLevel, reopenEvicted, startBackgroundResume } = createTopLevelLaunch({
		pi,
		manager,
		clock,
		agentActivity,
		reloadCustomAgents,
		savedSessionChecker,
		getDefaultJoinMode,
		joinTurnGroup,
		eventFields,
		// Registry wiring precedes UI construction; access the UI only on resume.
		get widget() {
			return widget;
		},
		get fleet() {
			return fleet;
		},
	});
	const { liveAgentById, resolveSessionRef } = createAgentLookup(
		manager,
		() => currentCtx,
		() => workflowTasks,
	);
	/** Mark a settled result read: its completion notice is not sent, and its failure badge clears. */
	function markRead(record: AgentRecord): void {
		dropFromTurnGroup(record.id);
		groupJoin.removeAgent(record.id);
		markConsumed(record, clock.now());
		fleet.acknowledgeFailure(record.id);
		outbox.cancel(record.id);
	}

	const registryEntry = {
		waitForAll: () => manager.waitForAll(),
		hasRunning: () => manager.hasRunning(),
		spawn: spawnTopLevel,
		getRecord: (id: string) => {
			const record = manager.getRecord(id);
			return record !== undefined && isTopLevelAgent(record) ? record : undefined;
		},
	};
	const ownsManagerRegistry = (globalThis as any)[MANAGER_KEY] === undefined;
	if (ownsManagerRegistry) {
		(globalThis as any)[MANAGER_KEY] = registryEntry;
	}

	// --- Cross-extension RPC via pi.events ---
	let currentCtx: ExtensionContext | undefined;
	let unwatchFleetSchedules: (() => void) | undefined;
	let unwatchExternalSteps: (() => void) | undefined;
	let unwatchExternalTasks: (() => void) | undefined;
	let unwatchUiOpen: (() => void) | undefined;

	function syncExternalDeck(ctx: ExtensionContext): void {
		const sessionId = ctx.sessionManager?.getSessionId?.();
		let stepsReply: StepsSnapshot | undefined;
		pi.events.emit(STEPS_QUERY_EVENT, {
			version: 1,
			sessionId,
			reply: (snapshot: StepsSnapshot | undefined) => {
				stepsReply = snapshot;
			},
		});
		fleet.setSteps(isStepsSnapshot(stepsReply) ? stepsReply : undefined);

		let tasksReply: TasksChangedPayload | undefined;
		pi.events.emit(TASKS_QUERY_EVENT, {
			version: 1,
			sessionId,
			reply: (state: TasksChangedPayload | undefined) => {
				tasksReply = state;
			},
		});
		fleet.setExternalTasks(isTasksChangedPayload(tasksReply) ? tasksReply : undefined);
	}
	// RPC handlers + the `subagents:ready` broadcast are wired on `session_start`
	// (a bound lifecycle event), not at factory time. pi runs every extension
	// factory before the `extensions:` filter and only fires lifecycle events for
	// survivors, so a child session that filtered pi-subagents out never reaches
	// session_start — and must not advertise or answer RPC it can't service
	// (currentCtx would stay undefined → spawn always "No active session"). Gating
	// here makes a filtered session behave like an absent one (#142).
	let rpcHandle: RpcHandle | undefined;
	/** Whether the `@handle` autocomplete wrapper has been stacked on pi's provider. */
	let mentionProviderRegistered = false;

	// ---- Subagent scheduler ----
	// Session-scoped: store is constructed inside session_start once sessionId
	// is available. Mirrors pi-chonky-tasks's session-scoped task store —
	// schedules reset on /new, restore on /resume.
	const scheduler = new SubagentScheduler({ clock: options.clock, homeDir: options.homeDir, warnedScopeMessages });

	function startScheduler(ctx: ExtensionContext) {
		try {
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (!sessionId) return; // sessionId not yet available — try again on next event
			const path = resolveStorePath(ctx.cwd, sessionId);
			const store = new ScheduleStore(path);
			scheduler.start(pi, ctx, manager, store);
			pi.events.emit("subagents:scheduler_ready", { sessionId, jobCount: store.list().length });
		} catch (err) {
			// Scheduling is non-essential — report and move on so the rest of the
			// extension keeps working if e.g. .pi/ is unwritable.
			emitDiagnostic(`Failed to start scheduler: ${errorMessage(err)}`, { ctx });
		}
	}

	/** A claim that cannot be read is no proof its writer stopped: refuse, carrying the error as it is. */
	function readWriterClaim(canonicalFile: string): string | undefined {
		try {
			return writerClaimHolder(canonicalFile);
		} catch (err) {
			return `writer claim unreadable: ${errorMessage(err)}`;
		}
	}

	/** `claimed`: the caller already holds the transcript's writer claim, so it is not a sign of another writer. */
	function savedSessionChecker(ctx: ExtensionContext, claimed = false) {
		const home = options.homeDir;
		const agentDir = resolveAgentDir(home);
		const settings = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted: isProjectTrusted() });
		const setting = process.env.PI_CODING_AGENT_SESSION_DIR ?? settings.getSessionDir?.();
		const parentFile = ctx.sessionManager.getSessionFile();
		const directories = new Map<string, string>();
		// Every row shares the parent and a few directories: resolve each once.
		const canonical = canonicalPaths();
		return (note: EvictedNote, file: string) => {
			const cwd = note.sessionCwd ?? ctx.cwd;
			const key = JSON.stringify([note.type, cwd]);
			let directory = directories.get(key);
			if (directory === undefined) {
				directory = childSessionDir(getAgentConfig(note.type)?.sessionDir, setting, cwd, agentDir, home);
				directories.set(key, directory);
			}
			return checkSavedChild({
				file,
				// The journaled creation directory survives settings that changed since
				// (or differ in a worktree) when the row saved a cwd; legacy rows have
				// only the recomputed one.
				journaledDirectory: note.sessionDir,
				directories: [directory],
				parentFile,
				status: note.status,
				now: clock.now(),
				savedCwd: note.sessionCwd,
				boundFile: note.canonicalSessionFile,
				canonical,
				writerClaim: claimed ? undefined : readWriterClaim,
			});
		};
	}

	/** Startup config warnings of a TUI session, shown together in one widget. Empty in every other mode. */
	const configWarnings = new Set<string>();
	const paintConfigWarnings = (ctx: ExtensionContext): void => {
		// One element: stock truncates a widget after ten.
		const lines = configWarnings.size > 0 ? [[...configWarnings].join("\n")] : undefined;
		ctx.ui.setWidget("subagents-config-warnings", lines);
	};
	/** A saved project settings file replaces the one these warnings were about. */
	const dropSavedConfigWarnings = (ctx: ExtensionContext | undefined): void => {
		if (!ctx || configWarnings.size === 0) return;
		const path = join(ctx.cwd, ".pi", "subagents.json");
		for (const warning of configWarnings) {
			if (warning.includes(path) || warning.includes("in project .pi/subagents.json")) configWarnings.delete(warning);
		}
		paintConfigWarnings(ctx);
	};
	// Capture ctx from session_start for RPC spawn handler + start the scheduler.
	// This also wires the RPC handlers and broadcasts readiness — on the first
	// bound session_start, so a filtered-out activation never advertises (#142).
	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		recoverCompletionPresentation(ctx);
		isTuiMode = ctx.mode === "tui";
		configWarnings.clear();
		const warnConfig = (message: string): void => {
			if (!isTuiMode) {
				ctx.ui.notify(message, "warning");
				return;
			}
			configWarnings.add(`pi-subagents: ${message}`);
			paintConfigWarnings(ctx);
		};
		// Until the config checks below finish, a TUI's diagnostics are config warnings; the real context follows them.
		attachDiagnosticContext(diagnosticOwner, isTuiMode ? { hasUI: ctx.hasUI, ui: { notify: warnConfig } } : ctx);
		warnedScopeMessages.clear();
		restoreFleetDisclosure(ctx);
		// Pi resolves project trust before the first session starts, so this is the
		// earliest honest answer. The activation-time load defaulted to untrusted,
		// so a trusted project's `packages[]` only becomes visible now.
		setProjectTrusted(ctx.isProjectTrusted?.() === true);
		// Unconditional, and not folded into the call above: `/reload` and a new or
		// resumed session all land here, and any of them may follow a `pi install`
		// that added a package the cached root list predates.
		invalidatePackageCache();
		reloadCustomAgents();
		// A cached module does not repeat a problem it reported to the previous session, but the new widget must show it.
		if (isTuiMode) for (const warning of agentFileWarnings()) warnConfig(warning);
		// Factories have registered models and canonical discovery has applied trust.
		// Report structural mistakes only; dispatch still owns the configured failure policy.
		for (const warning of modelConfigurationWarnings(
			getAllTypes().flatMap((agentType) => {
				const cfg = getAgentConfig(agentType);
				return cfg?.enabled === false
					? []
					: [
							{
								homeDir: options.homeDir,
								agentType,
								definitionModel: cfg?.model,
								extensionsDisabled: cfg?.isolated || cfg?.extensions === false,
								parentModel: ctx.model,
								registry: ctx.modelRegistry,
								cwd: ctx.cwd,
							},
						];
			}),
		))
			warnConfig(warning);
		// The type list in the `Agent` description and parameters was built from the
		// activation load; rebuild it from the canonical one before any provider turn.
		refreshAgentTool();
		if (isTuiMode) attachDiagnosticContext(diagnosticOwner, ctx);
		if (ctx.hasUI) {
			widget.setUICtx(ctx.ui);
			fleet.setUICtx(ctx.ui as any);
			watchHandoffKey(ctx.ui);
			unwatchFleetSchedules ??= pi.events.on("subagents:scheduled", () => fleet.update());
			unwatchExternalSteps ??= pi.events.on(STEPS_CHANGED_EVENT, (payload) => {
				if (!isStepsSnapshot(payload)) return;
				const activeSessionId = currentCtx?.sessionManager?.getSessionId?.();
				if (activeSessionId && payload.sessionId && payload.sessionId !== activeSessionId) return;
				fleet.setSteps(payload);
				fleet.update();
			});
			unwatchExternalTasks ??= pi.events.on(TASKS_CHANGED_EVENT, (payload) => {
				if (!isTasksChangedPayload(payload)) return;
				const activeSessionId = currentCtx?.sessionManager?.getSessionId?.();
				if (activeSessionId && payload.sessionId && payload.sessionId !== activeSessionId) return;
				fleet.setExternalTasks(payload);
				fleet.update();
			});
			unwatchUiOpen ??= pi.events.on(UI_OPEN_EVENT, (payload) => {
				if (!isUiOpenPayload(payload)) return;
				if (currentCtx?.mode === "rpc") return;
				const activeSessionId = currentCtx?.sessionManager?.getSessionId?.();
				if (activeSessionId && payload.sessionId && payload.sessionId !== activeSessionId) return;
				const opened = payload.target === "steps" ? fleet.openStepsOverlay() : fleet.openTaskOverlay(payload.taskId);
				if (opened) payload.handled?.();
			});
		}
		syncExternalDeck(ctx);
		manager.clearCompleted(true);
		const sessionFile = ctx.sessionManager?.getSessionFile?.();
		if (sessionFile) {
			unwatchDetached?.();
			unwatchDetached = watchDetached(sessionFile, () => deliverDetached(sessionFile));
			deliverDetached(sessionFile);
		}
		// A process restart loses the manager, not the saved parent or its output files.
		// Restore diagnostics and explicit reopen targets only: never re-prompt a child
		// or invent a running record. Live/detached records take priority.
		const saved = new Map<string, NonNullable<ReturnType<typeof savedAgentNote>>>();
		for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
			if (entry.type !== "custom" || entry.customType !== "subagents:record") continue;
			const note = savedAgentNote(entry.data);
			if (note) {
				// A successor first appears after its predecessor, on the same transcript.
				// Never create an edge from an update to an already seen id (or a cycle).
				const previous = saved.get(note.previousId ?? "");
				if (previous && !saved.has(note.id) && sameSavedChild(previous, note)) {
					manager.linkSuccessor(previous.id, note.id);
					// Same transcript, so the same creation directory.
					note.sessionDir ??= previous.sessionDir;
				}
				// An update row of a reopened run journals no directory either. Only one
				// naming the same transcript (`sameSavedChild`) may carry it forward: a
				// directory journaled for one file never vouches for another.
				const earlier = saved.get(note.id);
				if (earlier && sameSavedChild(earlier, note)) note.sessionDir ??= earlier.sessionDir;
				saved.set(note.id, note);
			}
		}
		let checkSaved: ReturnType<typeof savedSessionChecker> | undefined;
		for (const note of saved.values()) {
			if (liveAgentById(note.id) || manager.getEvictedNote(note.id)) continue;
			let checked: ReturnType<typeof checkSavedChild> | undefined;
			if (manager.latestId(note.id) === note.id && note.sessionFile) {
				checkSaved ??= savedSessionChecker(ctx);
				checked = checkSaved(note, note.sessionFile);
			}
			manager.rememberEvicted({
				...note,
				reopenRefusal: checked && "refusal" in checked ? checked.refusal : undefined,
				possiblyRunning: checked?.recent,
			});
			// A recent, owned transcript still holds its names. Recheck the write
			// age at dispatch so the user can retry without restarting the parent.
			if (checked && "file" in checked) manager.rememberTombstone({ ...note, sessionFile: checked.file });
		}
		// Retention (#900), off the startup path: whatever this session's records and
		// eviction notes (or its fork source) still point at is touched and exempted.
		const referenced = [
			...[...saved.values()].map((n) => n.transcript),
			...manager.listAgents().map((r) => r.outputFile),
		].filter((path): path is string => path !== undefined);
		schedulePrune({
			keepSessionIds: [
				ctx.sessionManager.getSessionId(),
				...retainReferencedTranscripts(referenced, ctx.sessionManager?.getHeader?.()?.parentSession),
			],
		});
		announceSurvivors();
		unwatchAnnounce ??= pi.events.on(SUBAGENT_ANNOUNCE_SURVIVORS_EVENT, announceSurvivors);
		// Orphans from the previous instance are already registered; show them now.
		fleet.update();
		// Guard mirrors the `!scheduler.isActive()` pattern below: session_start
		// fires once per activation, but a double-bind must not leak listeners.
		if (!rpcHandle) {
			rpcHandle = registerRpcHandlers({
				homeDir: options.homeDir,
				events: pi.events,
				pi,
				getCtx: () => currentCtx,
				manager: {
					spawn: spawnTopLevel,
					awaitStartup: (id) => manager.awaitStartup(id),
					resolve: (id) => resolveSessionRef(id, "none"),
					hasRecord: (id) => manager.getRecord(id) !== undefined,
					// Unguarded on purpose: the stop handler runs the ownership check itself
					// off `resolve`, and reports the refusal instead of a bare false.
					abort: (id) => manager.abort(id),
					markRead,
					steer: (id, message) => manager.steer(id, message),
				},
			});
			// Broadcast readiness so extensions loaded alongside us can discover us.
			// Emitting after all factories have run (rather than at factory time)
			// also avoids the race where a consumer loaded after us misses the event.
			pi.events.emit("subagents:ready", {});
		}
		if (isSchedulingEnabled() && !scheduler.isActive()) startScheduler(ctx);
		fleet.update(); // restored quota-parked jobs have no agent record
		// Stack `@handle` suggestions on pi's built-in autocomplete. Registered at
		// most once per activation: pi appends wrappers to a list it never prunes,
		// so a second call would layer a duplicate provider on the first. TUI only
		// — print mode has no such method, and RPC mode's is a no-op.
		if (ctx.mode === "tui" && !mentionProviderRegistered) {
			mentionProviderRegistered = true;
			ctx.ui.addAutocompleteProvider((current) =>
				createMentionProvider(
					current,
					// Plain text, not renderAgentName: the same label FleetView and the
					// widget show, but the autocomplete description cannot carry ANSI.
					() => mentionRoster(manager, mentionTypes(), (type) => getConfig(type).displayName),
					isAgentMentionsEnabled,
				),
			);
		}
		// Last, and only here: CLI flag values are applied by the host AFTER every
		// extension factory has run, so this is the earliest point the real value
		// exists. Detached inside — a workflow must not hold up session startup.
		resolveWorkflowCollisions(ctx);
		runWorkflowFlag(ctx);
	});

	/** Agent types `@` can start, in the shape the roster wants. */
	const mentionTypes = (): TypeInfo[] =>
		getAvailableTypes().map((name) => ({ name, description: getAgentConfig(name)!.description }));

	/**
	 * `@handle message` typed at the prompt addresses that agent instead of the
	 * main model — Claude Code's prompt mention, same grammar (see mention.ts).
	 *
	 * The handle names the *agent*, not one process, so one syntax covers its
	 * whole lifecycle: message it while it runs, resume it once it has finished,
	 * start it if it never ran. Everything that isn't an agent mention falls
	 * through untouched, which is what keeps `@src/foo.ts summarize this`, a bare
	 * `@handle`, and ordinary prose working. A delivered mention costs no
	 * main-model turn; the answer arrives through the ordinary completion
	 * notification either way.
	 */
	pi.on("input", async (event, ctx) => {
		// Never hijack text the extension layer itself submitted (pi.sendMessage,
		// scheduled prompts) — only something a person typed can be a mention.
		if (event.source === "extension" || !isAgentMentionsEnabled()) return { action: "continue" };
		// Claiming the turn is TUI only, matching the `@` completion that teaches
		// the syntax. Pi defaults `session.prompt()` to source "interactive", so a
		// headless `pi -p "@explore …"` reaches here too — and claiming it would
		// answer with silence, which the background hold cannot fix: `handled`
		// returns from prompt() before any turn starts, so the loop that patch wraps
		// never runs (it holds subagents spawned by the Agent tool MID-turn, a
		// different path). The agent would detach, `ctx.ui.notify` is a no-op
		// outside the TUI, and print mode would exit having printed nothing.
		//
		// `model` mode has none of that problem: it queues a reminder and lets the
		// turn run, so the answer is the model's own, printed as usual. It is the
		// only branch allowed to act headlessly; everything else falls through to
		// the main model exactly as it did before mentions existed.
		const canDispatchDirectly = ctx.mode === "tui";
		if (!canDispatchDirectly && getAgentMentionMode() !== "model") return { action: "continue" };

		const mention = parseMention(event.text);
		if (!mention) return { action: "continue" };

		// `@main` addresses the main conversation, never a subagent — the one name
		// `assignHandle` refuses to allocate. An explicit escape hatch for text
		// that would otherwise read as a mention, so the prefix is dropped and the
		// rest goes to the model with its attachments intact.
		if (isReservedHandle(mention.handle)) {
			return { action: "transform", text: mention.message, ...(event.images && { images: event.images }) };
		}

		// As typed first, so an agent actually called `agent-foo` wins over Claude
		// Code's `@agent-` + `foo` spelling rather than being shadowed by it.
		const alias = stripAgentPrefix(mention.handle);
		const resolved = manager.resolveMention(mention.handle) ?? (alias ? manager.resolveMention(alias) : undefined);

		// Steering and resuming are direct in every mode, so headless they are not
		// available at all. Falling through here rather than dropping to the start
		// path below matters: the handle names an agent that already exists, and
		// asking the model to start another one is not what was typed.
		if (resolved && !canDispatchDirectly) return { action: "continue" };

		if (resolved?.kind === "live") {
			const record = resolved.record;
			const target = `@${record.alias ?? record.handle ?? mention.handle}`;

			if (record.status === "running" || record.status === "queued") {
				// Steering interrupts after the current tool call, exactly like the
				// steer_subagent tool. Un-consume the result so the agent's reply to
				// this message is still relayed even if the LLM read its last answer.
				record.resultConsumed = false;
				record.consumedAt = undefined;
				manager.steer(record.id, mention.message);
				ctx.ui.notify(`Sent to ${target}`, "info");
				return { action: "handled" };
			}

			if (record.session) {
				// Both derived from the record's OWN type: a mention names an existing
				// agent, so its frontmatter is what governs — `output_transcript: false`
				// must keep holding, since record.outputFile is the sole gate every
				// downstream consumer keys off and a resume must not re-open it.
				let resumedRecord: AgentRecord | undefined;
				try {
					resumedRecord = await startBackgroundResume(ctx, record, mention.message, {
						outputTranscript: getAgentConfig(record.type)?.outputTranscript ?? getOutputTranscriptDefault(),
						maxTurns: resumeTurnLimit(record),
					});
				} catch (err) {
					// A refusal (e.g. a definition naming an unknown built-in) is a notification, like the tombstone branch.
					ctx.ui.notify(couldNotResume(target, { reason: "spawn-failed", message: errorMessage(err) }), "warning");
					return { action: "handled" };
				}
				ctx.ui.notify(
					resumedRecord ? `Resuming ${target}` : `Could not resume ${target} — it is still running.`,
					resumedRecord ? "info" : "warning",
				);
				return { action: "handled" };
			}
			// A live record with no session never got far enough to continue, so it
			// falls through to the start-fresh path below, like Claude's
			// `no_transcript`.
		}

		// Evicted, but its conversation is still on disk: reopen it. This is an
		// ordinary spawn carrying a session file, so the new record picks up the
		// widget, fleet row, transcript and completion notification unchanged —
		// and `reclaim` hands it back the names the tombstone was holding.
		if (resolved?.kind === "tombstone") {
			const entry = resolved.entry;
			const target = `@${entry.alias ?? entry.handle}`;
			const reopened = await reopenEvicted(ctx, entry, mention.message);
			if (reopened.ok) ctx.ui.notify(`Resuming ${target}`, "info");
			else ctx.ui.notify(couldNotResume(target, reopened.failure), "warning");
			return { action: "handled" };
		}

		// No agent under that handle — but the name may still be an agent type, in
		// which case the mention starts one.
		const typeHandle = mention.handle;
		const type =
			resolveHandleToType(typeHandle, getAvailableTypes()) ??
			(alias ? resolveHandleToType(alias, getAvailableTypes()) : undefined);
		if (!type) return { action: "continue" };

		// Claude Code never starts the agent itself: `@agent-<type>` becomes an
		// attachment asking the main model to do it, and the model writes the
		// agent's prompt from the conversation rather than forwarding the typed
		// text. That buys a real `Agent` tool call — transcript, per-tool widget
		// detail, tool-use-id correlation, join grouping — and a prompt with the
		// context a cold spawn lacks.
		//
		// It also costs a visible turn, spent narrating a decision the user already
		// made by typing the handle. So the turn is taken by a clone of this
		// conversation instead (mention-clone.ts): same messages, same system
		// prompt, off-screen, holding only the `Agent` tool. Nothing reaches the
		// chat, and what it starts is an ordinary top-level agent.
		if (getAgentMentionMode() === "model") {
			const label = `@${handleBase(type)}`;
			// "Prompting", not "Starting": in this mode nothing starts until the
			// off-screen clone has taken a whole model turn writing the agent's
			// prompt, and that wait is the one thing the chat cannot show. `direct`
			// says "Started" because by then it has. The distinction tells the user
			// which of the two they are waiting on.
			ctx.ui.notify(`Prompting ${label}…`, "info");
			// Not awaited: the clone runs a full model turn, and prompt() is blocked
			// until this hook returns. The user gets their prompt back immediately
			// and the agent appears in the widget when it starts.
			void runMentionClone({
				ctx,
				type,
				message: mention.message,
				agentTool: registeredAgentTool,
				homeDir: options.homeDir,
			}).then(async (result) => {
				if (result.spawned) return;
				// A clone that could not run must not swallow the mention: start the
				// agent the direct way rather than leaving the user with a toast and
				// nothing running.
				try {
					const id = spawnTopLevel(pi, ctx, type, mention.message, {
						description: describeMention(mention.message),
						isBackground: true,
					});
					// Same reason as the direct path below: the agent may still be
					// starting, and a failure there must reach this catch.
					await manager.awaitStartup(id);
					ctx.ui.notify(`Started ${label} directly — ${result.error}`, "warning");
				} catch (err) {
					ctx.ui.notify(`Could not start ${label}: ${errorMessage(err)}`, "error");
				}
			});
			return { action: "handled" };
		}

		try {
			// Nothing else to pass: the manager resolves model; runAgent resolves thinking, max turns and
			// `isolated` from the agent's own config when the spawn omits them, and the
			// manager's onStart/onComplete callbacks own the widget, the fleet list
			// and the completion notification — the same contract the scheduler and
			// cross-extension RPC spawns run under.
			const id = spawnTopLevel(pi, ctx, type, mention.message, {
				description: describeMention(mention.message),
				isBackground: true,
			});
			// The agent may still be starting (a worktree copy is an awaited git
			// call) — report a failure that lands there as a failed start, not as a
			// "Started" toast for an agent that never ran.
			await manager.awaitStartup(id);
			ctx.ui.notify(`Started @${handleBase(type)}`, "info");
		} catch (err) {
			ctx.ui.notify(`Could not start @${handleBase(type)}: ${errorMessage(err)}`, "error");
		}
		return { action: "handled" };
	});

	pi.on("session_before_switch", () => {
		// Keep unread records until shutdown can transfer their held notices.
		// Do not clear completionRouter here: a vetoed switch keeps the live transcript.
		manager.clearCompleted(true);
		scheduler.stop();
	});

	// On quit, abort all agents immediately and clean up: the process is exiting.
	// On /new, /resume, /fork and /reload the process lives on, so running background
	// agents are detached instead and hand their results back when the user returns
	// to this session (see detached-results.ts). Only agents that cannot outlive the
	// session are aborted.
	//
	// Once per activation: a second event while the first waits (a quit signal during
	// a pending /reload) gets the first one's teardown, reason and session file
	// included, rather than tearing down again.
	let shutdown: Promise<void> | undefined;
	pi.on("session_shutdown", (event: { reason?: string }) => (shutdown ??= shutDown(event)));
	async function shutDown(event: { reason?: string }): Promise<void> {
		fleet.flushState(); // appendEntry must run before this activation loses its context
		const sessionFile = currentCtx?.sessionManager?.getSessionFile?.();
		unwatchDetached?.();
		unwatchDetached = undefined;
		unwatchTiers();
		unwatchEntryRenderers();
		unwatchBlockRows();
		isTuiMode = false;
		groupingAvailable = false;
		checkGroupingEnabled = undefined;
		completionRouter.clear();
		unwatchAnnounce?.();
		unwatchAnnounce = undefined;
		rpcHandle?.unsubSpawn();
		rpcHandle?.unsubStop();
		rpcHandle?.unsubPing();
		rpcHandle?.unsubConsume();
		rpcHandle?.unsubSteer();
		rpcHandle = undefined;
		currentCtx = undefined;
		// Only release the global slot if this activation claimed it — a child
		// session's shutdown must not delete the root session's registry entry.
		if (ownsManagerRegistry && (globalThis as any)[MANAGER_KEY] === registryEntry) {
			delete (globalThis as any)[MANAGER_KEY];
		}
		scheduler.stop();
		// Before the abort pass below: a run launched after it would escape both it
		// and the join, outliving teardown.
		workflowsClosing = true;
		// Before any run is aborted: a run that settles while another is still
		// terminating must not send its notice into the closing session.
		outbox.hold();
		// Before abortAll, and not folded into it: a workflow owns a worker thread
		// as well as its children, and only its own signal terminates that.
		for (const task of workflowTasks.values()) task.abortController.abort();
		workflowTasks.clear();
		// Joined, completion callbacks included, while the outbox is still open: an
		// aborted run settles once its worker is down, and its Stopped notice is then
		// spooled below on a switch or dropped with the outbox on quit (#1257).
		await joinWorkflowRuns();
		const switching = event?.reason !== "quit" && sessionFile !== undefined;
		if (switching) {
			// A group may still be held, or not registered until the parent's turn
			// ends. Release both into the outbox before transferring its snapshot.
			groupJoin.flushPending();
			for (const id of turnGroupSpawns) {
				const record = manager.getRecord(id);
				if (record && !record.resultConsumed && record.status !== "running" && record.status !== "queued") {
					sendIndividualNudge(record);
				}
			}
			const pending = outbox.takePending();
			if (pending) {
				// Not sent here: the session that reads the spool is the one that sees it.
				const { delivered: _unsent, noticed: _unseen, ...spooled } = pending;
				const heldIds = [pending.details.id, ...(pending.details.others?.map((other) => other.id) ?? [])];
				const evicted = manager.evictionNotes(heldIds);
				const tombstones = manager.evictionTombstones(heldIds);
				try {
					spoolDetached(sessionFile, { id: nanoid(8), ...spooled, evicted, tombstones });
				} catch {
					emitDiagnostic("Could not spool held completion notices; results remain in their transcripts.", {
						level: "error",
						dedupe: false,
					});
				}
			}
		}
		const detaching = switching && manager.detach() > 0;
		if (!detaching) manager.abortAll();
		// Activation-owned UI and group state (#256): `session_shutdown` also runs for
		// reload and session replacement, where the Node process survives, so a live
		// widget render interval or a pending group-join timeout from this activation
		// would outlive it and fire into the next session's UI and group state.
		// `session_before_switch` deliberately keeps both: a vetoed switch continues
		// this session, where the live UI and group state must survive.
		groupJoin.dispose();
		widget.dispose();
		outbox.dispose();
		fleet.dispose();
		unwatchFleetSchedules?.();
		unwatchFleetSchedules = undefined;
		unwatchExternalSteps?.();
		unwatchExternalSteps = undefined;
		unwatchExternalTasks?.();
		unwatchExternalTasks = undefined;
		unwatchUiOpen?.();
		unwatchUiOpen = undefined;
		unsubHandoffKey?.();
		unsubHandoffKey = undefined;
		handoffKeyUi = undefined;

		if (detaching) {
			// Disposal waits for the survivors; it also releases their sessions.
			detachedSessionFile = sessionFile;
			// The reloaded instance has an empty manager; publish the survivors so
			// its fleet list shows them while they run.
			for (const record of manager.listAgents()) {
				if (record.status !== "running" || !isTopLevelAgent(record)) continue;
				registerRunningDetached(sessionFile, {
					record,
					activity: agentActivity.get(record.id),
					abort: (by) => manager.abort(record.id, by),
					steer: (message) => manager.steer(record.id, message),
				});
			}
			void manager.waitForAll().then(
				() => manager.dispose(),
				() => {},
			);
			return;
		}
		// Awaited: it emits `session_shutdown` into every retained child session so
		// extensions bound there can release what they armed in `session_start` (#242).
		// pi awaits this handler, and the process exits right after — unawaited, those
		// handlers would never run. Internally bounded, so a hung one can't strand quit.
		await manager.dispose(pi);
		tornDown = true;
		detachDiagnosticContext(diagnosticOwner);
		// This manager's agents and child sessions have shut down. Other detached
		// activations may still emit usage; this is not a process-global barrier.
		// A ledger's `session_shutdown` may have run before this handler aborted the agents
		// (handlers run in load order) and missed their last messages; this is the
		// point after which a synchronous final flush is complete. Synchronous:
		// `emit` does not await listeners, and pi exits once this handler returns.
		pi.events.emit("subagents:disposed", {});
	}

	// Live widget: show running agents above editor.
	// widgetMode (default "background") selects what the widget shows: "all" =
	// every agent; "background" = hide foreground (they already render inline as
	// the Agent tool result, so showing them here too is a duplicate, #118), keep
	// everything else; "off" = hide the widget entirely. Read live at render time.
	let widgetMode: WidgetMode = "background";
	function getWidgetMode(): WidgetMode {
		return widgetMode;
	}
	const widget = new AgentWidget(manager, agentActivity, getWidgetMode, isShowCostEnabled, isShowModelEnabled, clock);
	function setWidgetMode(m: WidgetMode): void {
		widgetMode = m;
		widget.update();
	}

	/**
	 * Foreground `Agent` calls whose run can be handed to the background, by
	 * agent id. Each entry wakes its blocked tool call, which then returns as a
	 * background spawn would. Only the Agent tool registers here, so a spawn with
	 * no tool call to return — the agent generator, a workflow's agents — never
	 * offers the handoff.
	 */
	const foregroundHandoffs = new Map<string, () => void>();

	/** Hand these runs to the background and wake their tool calls; returns how many took. */
	function sendForegroundToBackground(ids: Iterable<string>): number {
		let sent = 0;
		for (const id of [...ids]) {
			const wake = foregroundHandoffs.get(id);
			if (!wake || !manager.sendToBackground(id)) continue;
			foregroundHandoffs.delete(id);
			wake();
			sent++;
			// It is a background agent from here on, so announce it as one — as a
			// detached resume re-announces an existing id. `sendToBackground` only
			// hands off a record it holds.
			const record = manager.getRecord(id)!;
			pi.events.emit(SUBAGENT_CREATED_EVENT, {
				id,
				type: record.type,
				description: record.description,
				isBackground: true,
				backgroundHandoff: true,
				...eventFields(record),
			});
		}
		if (sent > 0) {
			widget.ensureTimer();
			widget.update();
			fleet.ensureTimer();
			fleet.update();
		}
		return sent;
	}

	/** The conversation viewer's `b`: hand just this run to the background. */
	function backgroundActionFor(record: AgentRecord, notify: (message: string) => void): ViewerBackgroundAction {
		return {
			// Registered while the run is live, removed the moment its call returns.
			available: () => foregroundHandoffs.has(record.id),
			send: () => {
				if (sendForegroundToBackground([record.id]) > 0) notify(`Sent "${record.description}" to the background.`);
			},
		};
	}

	// Claude Code's ctrl+b (`task:background`): hand every running foreground
	// `Agent` call to the background. Claimed only while one is pending, so the
	// rest of the time — and whenever the prompt editor is not focused — the key
	// is still pi's cursor-left.
	let handoffKeyUi: ExtensionContext["ui"] | undefined;
	let unsubHandoffKey: (() => void) | undefined;
	function watchHandoffKey(ui: ExtensionContext["ui"]): void {
		if (ui === handoffKeyUi) return;
		unsubHandoffKey?.();
		handoffKeyUi = ui;
		unsubHandoffKey = ui.onTerminalInput((data) => {
			// Kitty reports a release too, and matchesKey matches it — act on the
			// press only, or a refused handoff would be retried by its own release.
			if (isKeyRelease(data) || foregroundHandoffs.size === 0 || !matchesKey(data, "ctrl+b")) return undefined;
			// Listeners run before the focused component, so a dialog or the
			// viewer's composer would lose its ctrl+b (cursor-left). The viewer has
			// its own `b`. With FleetView off no widget is mounted to read the focus
			// from, so the key is claimed whenever a call is running.
			if (isFleetViewEnabled() && !fleet.editorHasFocus()) return undefined;
			const sent = sendForegroundToBackground(foregroundHandoffs.keys());
			if (sent > 0) ui.notify(`Sent ${sent === 1 ? "1 agent" : `${sent} agents`} to the background.`, "info");
			return { consume: true };
		});
	}

	/**
	 * pi's fullscreen scrollbar preference, read from the main session's live,
	 * trust-aware settings and normalized as pi's own `getFullscreenScrollbar()` does.
	 */
	function getFullscreenScrollbar(): ScrollViewScrollbar {
		const mode = pi.getSettings().fullscreenScrollbar;
		return mode === "always" || mode === "hidden" ? mode : "auto";
	}

	/** Agents the previous instance of this session left running (/reload, /new, ...). */
	const runningDetached = () => listRunningDetached(currentCtx?.sessionManager?.getSessionFile?.());
	// Claude Code-style FleetView: navigable list of main + subagents below the editor.
	// The trailing arguments keep a conversation overlay opened here identical to
	// one opened from `/agents`: same settings on the way in, same persist out.
	const fleet = new FleetList(
		manager,
		agentActivity,
		isShowCostEnabled,
		getViewerMarkdown,
		(mode) => chooseViewerMarkdown(mode, currentCtx as unknown as ExtensionCommandContext | undefined),
		getFullscreenScrollbar,
		backgroundActionFor,
		isShowModelEnabled,
		runningDetached,
		clock,
	);
	fleet.setParkedSource(
		() => scheduler.list().filter((job) => job.enabled && job.quotaParked && job.lastStatus !== "running").length,
	);
	fleet.setScheduledSource(
		() =>
			scheduler
				.list()
				.filter((job) => job.enabled && !job.quotaParked)
				.map(
					(job): FleetScheduledAgent => ({
						id: job.id,
						name: job.name,
						schedule: job.schedule,
						subagentType: job.subagent_type,
						nextRun: scheduler.getNextRun(job.id),
						quotaParked: job.quotaParked,
						lastStatus: job.lastStatus,
						runCount: job.runCount,
					}),
				),
		() => showSchedulesMenu(currentCtx as unknown as ExtensionCommandContext, scheduler),
	);
	const stopActions = createStopActions(
		manager,
		() => currentCtx,
		() => workflowTasks,
	);
	const { stoppableAgents, stopAllRunning } = stopActions;
	fleet.setStopAll(stopAllRunning);
	/** Replay UI-only state from the active branch, like workflow/goal custom snapshots. */
	function restoreFleetDisclosure(ctx: ExtensionContext): void {
		fleet.restoreSession(
			() => ctx.sessionManager?.getBranch?.() ?? [],
			(state) => {
				pi.appendEntry(FLEET_STATE_ENTRY, { ...state, version: FLEET_STATE_VERSION });
			},
		);
	}
	pi.on("session_tree", (_event, ctx) => {
		// Committed branch navigation runs before Pi clears and replays the target branch.
		completionRouter.clear();
		recoverCompletionPresentation(ctx);
		restoreFleetDisclosure(ctx);
		syncExternalDeck(ctx);
		fleet.update();
	});
	pi.on("session_compact", (_event, ctx) => {
		completionRouter.clear();
		recoverCompletionPresentation(ctx);
		syncExternalDeck(ctx);
		fleet.update();
	});
	// Boundary drafts can compact without session_compact; these run after commit.
	pi.on("turn_start", (_event, ctx) => recoverCompletionPresentation(ctx));
	pi.on("agent_settled", (_event, ctx) => recoverCompletionPresentation(ctx));
	/**
	 * What the Agent tool row reads at render time, so its summary stays live. A reload leaves
	 * this activation's manager empty while the agents it started keep running in the previous
	 * one, so a row for one of those reads the survivor's record and activity, as FleetView does.
	 */
	const survivor = (id: string) => runningDetached().find((detached) => detached.record.id === id);
	const agentRowLive: AgentRowLive = {
		getRecord: (id) => manager.getRecord(id) ?? survivor(id)?.record,
		getSaved: (id) => manager.getEvictedNote(id),
		getActivity: (id) => agentActivity.get(id) ?? survivor(id)?.activity,
		showCost: isShowCostEnabled,
	};
	/** The row's view of live state: its own completion, found by the tool call that launched it. */
	const rowLiveFor = (toolCallId: string | undefined): AgentRowLive => ({
		...agentRowLive,
		getRecord: (id) => {
			const record = agentRowLive.getRecord(id);
			return toolCallId && record?.toolCallId === toolCallId ? record : undefined;
		},
		getSaved: (id) => {
			const saved = agentRowLive.getSaved?.(id);
			if (!toolCallId || !saved || saved.rowless) return undefined;
			if (saved.toolCallId) return saved.toolCallId === toolCallId ? saved : undefined;
			// Legacy records have no launch id. Use them only when retained tool results
			// prove there is exactly one launch for this agent in the active branch.
			const calls = (currentCtx?.sessionManager?.getBranch?.() ?? []).flatMap((entry) => {
				if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
				const message = entry.message;
				const details = message.details as { agentId?: unknown } | undefined;
				return message.toolName === "Agent" && details?.agentId === id ? [message.toolCallId] : [];
			});
			return calls.length === 1 && calls[0] === toolCallId ? saved : undefined;
		},
		getActivity: (id) => {
			const record = agentRowLive.getRecord(id);
			return toolCallId && record?.toolCallId === toolCallId ? agentRowLive.getActivity(id) : undefined;
		},
		getCompletion: () => completionRouter.getCompletion(toolCallId),
	});
	let fleetViewEnabled = true;
	function isFleetViewEnabled(): boolean {
		return fleetViewEnabled;
	}
	function setFleetViewEnabled(b: boolean): void {
		fleetViewEnabled = b;
		fleet.setEnabled(b);
	}

	// Claude Code-style `@handle message` prompt mentions. Read live by both the
	// `input` hook and the stacked autocomplete provider, so the toggle applies
	// immediately — the provider itself can never be unregistered (pi's wrapper
	// list is append-only), it just delegates everything when this is off.
	let agentMentionMode: AgentMentionMode = "model";
	function getAgentMentionMode(): AgentMentionMode {
		return agentMentionMode;
	}
	function setAgentMentionMode(mode: AgentMentionMode): void {
		agentMentionMode = mode;
	}
	// `model` and `direct` differ only in who starts a not-yet-running agent, so
	// everything that just asks "are mentions live at all" — the suggestion list,
	// the steer and resume branches — reads this instead of the mode.
	function isAgentMentionsEnabled(): boolean {
		return agentMentionMode !== "off";
	}

	// Project/global default for writing the subagent .output transcript lives in
	// output-file.ts (both spawn paths read it). A custom agent's
	// `output_transcript` frontmatter overrides it per spawn; when the frontmatter
	// is silent, this default applies. Read live at spawn time.

	// ---- Join mode configuration ----
	let defaultJoinMode: JoinMode = "smart";
	function getDefaultJoinMode(): JoinMode {
		return defaultJoinMode;
	}
	function setDefaultJoinMode(mode: JoinMode) {
		defaultJoinMode = mode;
	}

	// What an unqualified top-level spawn means. Defaults to background,
	// following Claude Code; `backgroundByDefault: false` restores the previous
	// foreground default. Nested spawns ignore this — see nested-tools.ts.
	let backgroundByDefault = true;
	function getBackgroundByDefault(): boolean {
		return backgroundByDefault;
	}
	function setBackgroundByDefault(b: boolean) {
		backgroundByDefault = b;
	}

	// Master switch for the schedule subagent feature. Defaults to enabled.
	// Read once at extension init (before tool registration) so the Agent tool's
	// param schema reflects the persisted setting. Runtime toggles via /agents
	// → Settings short-circuit the menu entry + the execute-time addJob path
	// immediately, but the schema-level removal only takes effect on next
	// extension load (next pi session). Documented in CHANGELOG/README.
	let schedulingEnabled = true;
	function isSchedulingEnabled(): boolean {
		return schedulingEnabled;
	}
	function setSchedulingEnabled(b: boolean) {
		schedulingEnabled = b;
	}

	// Master switch for scripted workflows. Defaults to ON. Off means the
	// `SubagentWorkflow` tool is never registered: the model is not told the
	// feature exists (zero context cost) and has nothing to call. The
	// `/agents → Workflows` view and `--subagents-workflow-file` are refused too, so
	// there is no second door into the same machinery.
	//
	// `workflowsPinned` records that the answer came from the user — a boolean in
	// subagents.json, or the settings toggle — rather than from this default. It
	// is what `resolveWorkflowCollisions` checks before yielding to another
	// extension's workflow tool: a default may be overridden by what else is
	// loaded, an explicit choice may not.
	let workflowsEnabled = true;
	let workflowsPinned = false;
	function isWorkflowsEnabled(): boolean {
		return workflowsEnabled;
	}
	function isWorkflowsPinned(): boolean {
		return workflowsPinned;
	}
	function setWorkflowsEnabled(b: boolean) {
		workflowsEnabled = b;
		workflowsPinned = true;
	}

	// ---- Disable default agents configuration ----
	// When enabled, the three hardcoded default agents (general-purpose, Explore,
	// Plan) are not registered. User-defined agents from project/global custom
	// agent dirs are completely unaffected — only DEFAULT_AGENTS are suppressed.
	// Defaults to false; opt-in via `/agents → Settings` or subagents.json.
	// State lives in agent-types.ts (isDefaultsDisabled) because registerAgents
	// needs it; this wrapper just re-registers after flipping it.
	function setDisableDefaultAgents(b: boolean): void {
		setDefaultsDisabled(b);
		reloadCustomAgents(); // re-register with new setting
	}

	// ---- Agent tool description mode ----
	// "full" (default) keeps the rich Claude Code-style description; "compact"
	// swaps in a ~75% smaller one for small/local models (#91). Read once at
	// tool registration — flipping it applies on the next pi session.
	let toolDescriptionMode: ToolDescriptionMode = "full";
	function getToolDescriptionMode(): ToolDescriptionMode {
		return toolDescriptionMode;
	}
	function setToolDescriptionMode(mode: ToolDescriptionMode): void {
		toolDescriptionMode = mode;
	}

	// ---- Turn batches for `group` and `smart` join modes ----
	// Background spawns the parent made in its current turn. The turn's end is
	// the batch boundary: every `Agent` call of the batch has returned by then,
	// so a spawn whose startup failed has already thrown and was never recorded,
	// and a slow worktree copy cannot split the batch.
	let turnGroupSpawns: string[] = [];
	let turnGroupCounter = 0;

	/** Record a `group` or `smart` spawn made inside a parent turn. */
	function joinTurnGroup(id: string, joinMode: JoinMode | undefined) {
		// Outside a parent turn (an `@handle` mention) no turn end is coming, and a
		// group of one is delivered exactly like a single completion.
		if (
			(joinMode === "group" || joinMode === "smart") &&
			currentCtx?.signal !== undefined &&
			!turnGroupSpawns.includes(id)
		) {
			turnGroupSpawns.push(id);
		}
	}

	/** Remove `id` from `turnGroupSpawns` when it was consumed or aborted before starting. */
	function dropFromTurnGroup(id: string) {
		const idx = turnGroupSpawns.indexOf(id);
		if (idx !== -1) turnGroupSpawns.splice(idx, 1);
	}

	/**
	 * Release a turn-deferred completion for `record` before a same-turn resume overwrites
	 * its settled result, and drop `record.id` from `turnGroupSpawns` so it is not duplicated.
	 */
	function releaseTurnGroupSpawn(record: AgentRecord) {
		const idx = turnGroupSpawns.indexOf(record.id);
		if (idx === -1) return;
		turnGroupSpawns.splice(idx, 1);
		sendIndividualNudge(record);
	}

	/** Register the ending turn's `group` and `smart` spawns, two or more, as one group. */
	function registerTurnGroup() {
		const records = turnGroupSpawns.flatMap((id) => {
			const record = manager.getRecord(id);
			return record ? [record] : [];
		});
		turnGroupSpawns = [];
		// One spawn is no group: it reports like any single completion.
		if (records.length < 2) {
			const record = records[0];
			if (record?.completedAt != null && !record.resultConsumed) sendIndividualNudge(record);
			return;
		}
		const groupId = `turn-${++turnGroupCounter}`;
		groupJoin.registerGroup(
			groupId,
			records.map((record) => record.id),
		);
		// Members that finished before their turn ended had their completion
		// deferred (see the manager's onComplete); feed them in now.
		for (const record of records) {
			record.groupId = groupId;
			if (record.completedAt != null && !record.resultConsumed) {
				groupJoin.onAgentComplete(record);
			}
		}
	}

	// Grab UI context from first tool execution + clear lingering widget on new turn
	pi.on("tool_execution_start", async (_event, ctx) => {
		widget.setUICtx(ctx.ui as UICtx);
		fleet.setUICtx(ctx.ui as unknown as FleetUICtx);
		watchHandoffKey(ctx.ui);
		widget.onTurnStart();
	});

	// The parent's tool batch is done and its next model call not yet made: the
	// boundary where completions are delivered, as in Claude Code.
	pi.on("turn_end", (event) => {
		registerTurnGroup();
		outbox.onTurnEnd(event.message.role === "assistant" ? event.message.stopReason : undefined);
	});
	pi.on("agent_end", () => outbox.onAgentEnd());
	/** The pending agents the last settle notice reported; empty once none of them is pending. */
	let reportedPending = new Set<string>();
	pi.on("agent_settled", () => {
		outbox.onAgentEnd();
		// The run is over but owned agents are not: say so, and say what will
		// wake the parent, instead of leaving a quiet prompt that looks like
		// finished work. `currentCtx` is set at `session_start` and cleared only at
		// `session_shutdown`, and pi settles a run only inside a live session, so
		// it is defined here.
		const pending = manager.ownedPending();
		// Said once per set of agents: every later run that ends with only agents already
		// reported would repeat it word for word. An agent that was not pending then is news.
		const news = pending.ids.some((id) => !reportedPending.has(id));
		reportedPending = new Set(pending.ids);
		if (news) {
			emitDiagnostic(formatOwnedPendingNotice(pending), {
				level: pending.notifying > 0 ? "info" : "warning",
				ctx: currentCtx,
				dedupe: false,
			});
		}
	});

	/** Build the full type list text dynamically from available agents only. */
	const buildTypeListText = () => {
		const available = getAvailableTypes();

		return available
			.map((name) => {
				// Every available type is registered, so its config exists.
				const cfg = getAgentConfig(name)!;
				const modelSuffix = cfg.model ? ` (${getModelLabelFromConfig(cfg.model)})` : "";
				const toolsSuffix = ` (Tools: ${formatToolsSuffix(cfg)})`;
				return `- ${name}: ${cfg.description}${modelSuffix}${toolsSuffix}`;
			})
			.join("\n");
	};

	/** First sentence of an agent description — for the compact type list. */
	const firstSentence = (text: string): string => {
		const match = text.match(/^.*?[.!?](?=\s|$)/s);
		return (match ? match[0] : text).replace(/\s+/g, " ").trim();
	};

	/** Compact type list: one line per agent, first sentence only. */
	const buildCompactTypeListText = () =>
		getAvailableTypes()
			.map((name) => {
				const cfg = getAgentConfig(name)!;
				return `- ${name}: ${firstSentence(cfg.description)} (Tools: ${formatToolsSuffix(cfg)})`;
			})
			.join("\n");

	/** Derive a short model label from a model string. */
	function getModelLabelFromConfig(model: string): string {
		// Strip provider prefix (e.g. "anthropic/claude-sonnet-4-6" → "claude-sonnet-4-6")
		const name = model.includes("/") ? model.split("/").pop()! : model;
		// Strip trailing date suffix (e.g. "claude-haiku-4-5-20251001" → "claude-haiku-4-5")
		return name.replace(/-\d{8}$/, "");
	}

	/** The "queued" line of a background result; names the process budget only when it is on. */
	const queuedPositionLine = (): string => {
		const { maxActive } = getBudgetPolicy();
		const budget = maxActive > 0 ? `, ${maxActive} process-wide` : "";
		return `Position: queued (max ${manager.getMaxConcurrent()} concurrent${budget})\n`;
	};

	// Apply persisted settings on startup and emit `subagents:settings_loaded`.
	// Global + project merged; missing → defaults; corrupt file emits a warning
	// to stderr and falls back to defaults.
	applyAndEmitLoaded(
		{
			setMaxConcurrent: (n) => manager.setMaxConcurrent(n),
			setMaxConcurrentForeground: (n) => manager.setMaxConcurrentForeground(n),
			setBudgetPolicy,
			setDefaultMaxTurns,
			setGraceTurns,
			setNotificationResultChars: (n) => {
				notificationResultChars = n;
			},
			setDefaultJoinMode,
			setBackgroundByDefault,
			setSchedulingEnabled,
			setScopeModels: setScopeModelsEnabled,
			setDisableDefaultAgents: setDisableDefaultAgents,
			setToolDescriptionMode: setToolDescriptionMode,
			setFleetView: setFleetViewEnabled,
			setAgentMentions: setAgentMentionMode,
			setRememberAgents,
			setWidgetMode: setWidgetMode,
			setOutputTranscript: setOutputTranscriptDefault,
			setWorktreeIsolation: setWorktreeIsolationEnabled,
			setWorkflowsEnabled: setWorkflowsEnabled,
			setMaxSubagentDepth: setMaxSubagentDepth,
			setFallbackSubagent: setFallbackSubagent,
			setModelAliases,
			setAgentModels,
			setReportUsage,
			setShowCost,
			setShowModel,
			setViewerMarkdown,
			setPackageAgents: setPackageAgentsGate,
			setPackageWorkflows: setPackageWorkflowsGate,
		},
		(event, payload) => pi.events.emit(event, payload),
		process.cwd(),
		options.homeDir,
	);

	const unwatchTiers = pi.events.on("router:tiers", setRouterTiers);

	// ---- Agent tool ----

	// Schedule param + its guideline are gated on `schedulingEnabled` (read once
	// at registration; flipping the setting later requires next pi session for
	// the schema to update). Defining the shape once and spreading it via Partial
	// preserves Type.Object's inference when present and produces a
	// `schedule`-free schema when absent — zero LLM-context cost in disabled mode.
	const scheduleParamShape = {
		schedule: Type.Optional(
			Type.String({
				description:
					"Opt-in only — fire later instead of now. Omit to run immediately (the default, almost always correct). " +
					'Formats: 6-field cron ("0 0 9 * * 1" = 9am Mon), interval ("5m"/"1h"), one-shot ("+10m" or ISO). ' +
					'Append " until <ISO or +2h>" to a cron or interval to stop firing at a deadline (e.g. "30m until +6h"), instead of re-arming by hand. ' +
					"Forces run_in_background; incompatible with inherit_context and resume. Returns job ID.",
			}),
		),
	};
	const scheduleParam: Partial<typeof scheduleParamShape> = isSchedulingEnabled() ? scheduleParamShape : {};

	const scheduleGuideline = isSchedulingEnabled()
		? `\n- Use \`schedule\` only when the user explicitly asked for scheduled / recurring / delayed execution (e.g. "every Monday", "in an hour"). Don't auto-schedule from vague intent like "monitor X" — run once now or ask.`
		: "";

	// Same trade as scheduleParam/scheduleGuideline above: `isolationParam` drops
	// the field from the schema when the project set `worktreeIsolation: false`,
	// so the prose has to go with it. Left in, it would teach the model to pass a
	// parameter that isn't declared — accepted (TypeBox sets no
	// `additionalProperties: false`) and then silently dropped by the resolver.
	// With no per-result note by design, the model would have every reason to go
	// on reporting a `pi-agent-*` branch that was never created.
	const isolationGuideline = isWorktreeIsolationEnabled()
		? `\n- Use isolation: "worktree" to give the agent its own git worktree (safe parallel file modifications); leave it unset, or pass "off", for none. The worktree is removed when the agent finishes unless cleanup fails (the result then names the retained path); if it made changes, they are committed to a branch and the branch is named in the result. The worktree is made from the repo containing \`cwd\` (default: the session cwd); when the target repo is not the session cwd, pass its path as \`cwd\`.`
		: "";

	const isolationCompactGuideline = isWorktreeIsolationEnabled()
		? `\n- isolation: "worktree" gives the agent its own git worktree (removed unless cleanup fails); changes land on a branch named in the result. Pass \`cwd\` to isolate a repo other than the session cwd.`
		: "";

	// Tier keys only: members are profile config (router or enterprise manifest),
	// and teaching fuzzy names here is how model ids leak into calls, where an
	// explicit `model` beats `agentModels` and bypasses the router.
	const tierGuidance = (): string | undefined => {
		const tiers = configuredTierNames();
		return tiers.length === 0
			? undefined
			: `Configured tiers: ${tiers.map((tier) => `@${tier}`).join(", ")}. Prefer a tier over a model id.`;
	};
	const modelGuideline = (): string => {
		const tiers = tierGuidance();
		return tiers
			? `Use model to select a tier. ${tiers}`
			: 'Use model to select a configured tier (e.g. "@cheap"), an exact "provider/modelId", or a fuzzy tool-call input (e.g. "haiku").';
	};
	const modelParamDescription = (): string => {
		const tiers = tierGuidance();
		return tiers
			? `Optional model override. ${tiers} "provider/modelId" is also accepted. Explicit values win over agentModels and the agent definition.`
			: 'Optional model override. Accepts a configured tier (e.g. "@cheap"), "provider/modelId", or fuzzy name (e.g. "haiku"). Explicit values win over agentModels and the agent definition.';
	};

	// Compact Agent tool description (#91, `toolDescriptionMode: "compact"`) —
	// the same load-bearing facts as the full version at ~75% fewer tokens, for
	// small/local models. Per-option details live in the param descriptions.
	const compactAgentToolDescription = () => `Launch an autonomous agent for complex, multi-step tasks. Agent types:
${buildCompactTypeListText()}

Custom agents: .pi/agents/<name>.md (project) or ${getAgentDir()}/agents/<name>.md (global).

Notes:
- description: 3-5 words (shown in UI). Prompts must be self-contained — the agent has not seen this conversation.
- Parallel work: one message, multiple Agent calls — they run concurrently.
- Subagents run in the background by default; you'll be notified when one completes. Pass run_in_background: false only when your very next action depends on the result and nothing else could usefully happen while it runs. Never fabricate or predict a pending agent's results — if the user asks before the notification arrives, say it's still running.
- The result is not shown to the user — summarize it for them. Verify an agent's claimed code changes before reporting work done.
- resume continues a previous agent by ID; steer_subagent messages one, steering it mid-run or resuming it once finished.${isolationCompactGuideline}`;

	const fullAgentToolDescription =
		() => `Launch a new agent to handle complex, multi-step tasks autonomously. Each agent type has specific capabilities and tools available to it.

Available agent types and the tools they have access to:
${buildTypeListText()}

Custom agents can be defined in .pi/agents/<name>.md (project) or ${getAgentDir()}/agents/<name>.md (global) — they are picked up automatically. Project-level agents override global ones. Creating a .md file with the same name as a default agent overrides it.

When using the Agent tool, specify a subagent_type parameter to select which agent type to use.

## When not to use

If the target is already known, use a direct tool — \`read\` for a known path, \`grep\`/\`find\` for a specific symbol or string. Reserve this tool for open-ended questions that span the codebase, or tasks that match an available agent type.

## Usage notes

- Always include a short (3-5 word) description summarizing what the agent will do (shown in UI).
- When you launch multiple agents for independent work, send them in a single message with multiple tool uses so they run concurrently. If the user specifies that they want you to run agents "in parallel", you MUST send a single message with multiple Agent tool use content blocks.
- When the agent is done, it returns a single message back to you. The result is not visible to the user — to show the user, send a text message with a concise summary.
- Trust but verify: an agent's summary describes what it intended to do, not necessarily what it did. When an agent writes or edits code, check the actual changes before reporting the work as done.
- Agents run in the background by default. When an agent runs in the background, you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.
- **Foreground vs background**: Pass \`run_in_background: false\` only when your very next action depends on the agent's result and nothing else could usefully happen while it runs — e.g., a research agent whose finding gates the edit you're about to make. Otherwise let it run in the background (the default) — this includes fire-and-forget work, independent investigations, and anything where the user might hand you something else in the meantime. Wanting the result "next" is not enough on its own.
- **Don't race**: after launching a background agent, you know nothing about its results. Never fabricate or predict them in any format — not as prose, summary, or structured output. The completion notification arrives in a later turn; it is never something you write yourself. If the user asks before it lands, say the agent is still running — give status, not a guess.
- Use resume with an agent ID to continue a previous agent's work. A new (non-resume) Agent call starts a fresh agent with no memory of prior runs, so the prompt must be self-contained.
- Use steer_subagent to message an agent: it steers a running agent mid-run and resumes a finished one in the background, like resume.
- Use stop_subagent to end an agent or workflow you no longer need, e.g. once a sibling has answered. A steer asking it to stop is read only after its current tool call and can be ignored.
- Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, etc.), since it is not aware of the user's intent.
- If an agent's description says it should be used proactively, try to use it without the user having to ask for it first.
- ${modelGuideline()}
- Use thinking to control extended thinking level.
- Use inherit_context if the agent needs the parent conversation history.${isolationGuideline}${scheduleGuideline}

## Writing the prompt

Brief the agent like a smart colleague who just walked into the room — it hasn't seen this conversation, doesn't know what you've tried, doesn't understand why this task matters.
- Explain what you're trying to accomplish and why.
- Describe what you've already learned or ruled out.
- Give enough context about the surrounding problem that the agent can make judgment calls rather than just following a narrow instruction.
- If you need a short response, say so ("report in under 200 words").
- Lookups: hand over the exact command. Investigations: hand over the question — prescribed steps become dead weight when the premise is wrong.

Terse command-style prompts produce shallow, generic work.

**Never delegate understanding.** Don't write "based on your findings, fix the bug" or "based on the research, implement it." Those phrases push synthesis onto the agent instead of doing it yourself. Write prompts that prove you understood: include file paths, line numbers, what specifically to change.`;

	// `toolDescriptionMode: "custom"` — user-authored description with live
	// dynamic parts. Project file wins over global; missing/empty falls back to
	// "full" (a stale fallback beats a blank tool description). Only the prose
	// is customizable — the parameter schema stays code-owned.
	const renderToolDescriptionTemplate = (template: string): string => {
		const vars: Record<string, () => string> = {
			typeList: buildTypeListText,
			compactTypeList: buildCompactTypeListText,
			agentDir: getAgentDir,
			isolationGuideline: () => isolationGuideline,
			scheduleGuideline: () => scheduleGuideline,
		};
		// Replacement callback (not a string) — agent descriptions may contain `$&` etc.
		return template.replace(/\{\{(\w+)\}\}/g, (raw, name: string) => {
			if (vars[name]) return vars[name]();
			emitDiagnostic(`agent-tool-description.md: unknown placeholder ${raw} left as-is`);
			return raw;
		});
	};

	const loadCustomToolDescription = (): string | undefined => {
		// The project file is project-supplied text for the model: same canonical
		// trust gate as project agents, or it could carry an untrusted agent list.
		const candidates = [join(getAgentDir(), "agent-tool-description.md")];
		if (isProjectTrusted()) candidates.unshift(join(process.cwd(), ".pi", "agent-tool-description.md"));
		for (const path of candidates) {
			try {
				if (!existsSync(path)) continue;
				const text = readFileSync(path, "utf-8").trim();
				if (text) return renderToolDescriptionTemplate(text);
				emitDiagnostic(`${path} is empty — ignoring`);
			} catch (err) {
				emitDiagnostic(`failed to read ${path}: ${errorMessage(err)}`);
			}
		}
		return undefined;
	};

	// Mode is fixed at activation, as the description always was.
	const descriptionMode = getToolDescriptionMode();
	const buildAgentToolDescription = (): string => {
		if (descriptionMode === "compact") return compactAgentToolDescription();
		if (descriptionMode === "custom") {
			const custom = loadCustomToolDescription();
			if (custom) return custom;
			emitDiagnostic('toolDescriptionMode is "custom" but no agent-tool-description.md found — using "full"');
		}
		return fullAgentToolDescription();
	};
	const buildSubagentTypeDescription = (): string =>
		`The type of specialized agent to use. Available types: ${getAvailableTypes().join(", ")}. Custom agents from .pi/agents/*.md (project) or ${getAgentDir()}/agents/*.md (global) are also available.`;

	// Held rather than registered inline: the mention clone reuses this exact
	// definition, so the agent it starts is an ordinary top-level spawn instead
	// of a second implementation that has to be kept in step with this one.
	const agentTool = defineTool({
		name: SUBAGENT_TOOL_NAMES.AGENT,
		label: "Agent",
		description: buildAgentToolDescription(),
		promptSnippet: "Launch autonomous sub-agents for complex multi-step tasks",
		promptGuidelines: [
			"Use Agent with specialized agents when the task matches an agent type's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing — if you delegate research to a subagent, do not also perform the same searches yourself.",
			"For broad codebase exploration or research, spawn Agent with an appropriate subagent_type (e.g. Explore). Otherwise use direct tools (read, grep, find) when the target is already known.",
			"Reuse an existing agent with steer_subagent or resume when its context fits the follow-up; start a new agent when independent work or review is needed.",
			"When an agent runs in the background, you will be notified on completion — do not poll or sleep waiting for it. Continue with other work instead.",
			"Trust but verify: an agent's summary describes intent, not outcome. When an agent writes or edits code, check the actual changes before reporting work as done.",
		],
		parameters: Type.Object({
			prompt: Type.String({
				description: "The task for the agent to perform.",
			}),
			description: Type.String({
				description: "A short (3-5 word) description of the task (shown in UI).",
			}),
			name: Type.Optional(
				Type.String({
					description:
						'Optional memorable name for this agent, e.g. "auth-audit", so it can be addressed as `@name` at the prompt and by steer_subagent / get_subagent_result. Letters, digits, `_` and `-`. Worth setting when several agents of the same type run at once; omit for one-off work. The agent stays reachable by its type either way.',
				}),
			),
			subagent_type: Type.String({
				description: buildSubagentTypeDescription(),
			}),
			model: Type.Optional(
				Type.String({
					description: modelParamDescription(),
				}),
			),
			thinking: Type.Optional(
				Type.String({
					description: `Thinking level: ${THINKING_LEVELS.join(", ")}. Overrides agent default.`,
				}),
			),
			max_turns: Type.Optional(
				Type.Number({
					description:
						"Soft turn cap before asking the agent to wrap up. The lower of this value and the agent definition's max_turns wins. If neither is set, the project default applies.",
					minimum: 1,
				}),
			),
			run_in_background: Type.Optional(
				Type.Boolean({
					description:
						"Defaults to true — the agent runs detached, returning its ID immediately, and you are notified on completion. Set false only when your very next action depends on the result; the call then blocks and returns the agent's full output inline.",
				}),
			),
			resume: Type.Optional(
				Type.String({
					description:
						"Optional agent ID to resume from. Continues from previous context. Resumes detached like any other spawn; pass run_in_background: false to block and get the result inline. The resumed run gets a fresh max_turns budget. An agent can only be resumed once its current run has finished — use steer_subagent to reach one mid-run. A saved conversation without a live record (after eviction or process restart) is reopened from disk, background only, under a NEW Agent ID: use that id from then on (the old one also resolves to it).",
				}),
			),
			isolated: Type.Optional(
				Type.Boolean({
					description: "If true, agent gets no extension/MCP tools — only built-in tools.",
				}),
			),
			inherit_context: Type.Optional(
				Type.Boolean({
					description: "If true, fork parent conversation into the agent. Default: false (fresh context).",
				}),
			),
			...isolationParam(isWorktreeIsolationEnabled()),
			...cwdParam,
			...requiredToolsParam,
			...scheduleParam,
		}),

		// ---- Custom rendering: Claude Code style ----

		renderShell: "self",

		renderCall(args, theme, context) {
			const rowLive = rowLiveFor(context.toolCallId);
			// Self-shelled with horizontal-only outputPad (paddingY: 0) so collapsed
			// Agent rows stay 1 line tall instead of stock Pi's 3-line Box(1, 1).
			// A collapsed row that did not fail is a quiet line: no tint, the indent and
			// status bullet of collapsed tool activity (so no `Interacted with` and no
			// second status icon), muted words and the agent name as the one accent.
			// A configured agent color is that accent, as text instead of a badge.
			// A failed, blocked or expanded row keeps its tinted block. There a badge
			// closes its own background, which would clear the row tint for the rest
			// of the line, so the badge restores it when painted. During /export
			// HTML snapshots, return the raw call view unwrapped so HTML export CSS owns
			// padding and block background without leading/trailing space padding or
			// toolPendingBg (#1782).
			const state = context.state as AgentRowState | undefined;
			const exportSnapshot = isExportCall(context) || Boolean(state?.exportSnapshot);
			if (state && exportSnapshot) state.exportSnapshot = true;
			const subagentType = typeof args.subagent_type === "string" ? args.subagent_type : undefined;
			const muted = (text: string) => theme.fg("muted", text);
			const desc = typeof args.description === "string" ? args.description : "";
			const requestedName = typeof args.name === "string" ? args.name : undefined;
			const requestedResume = typeof args.resume === "string" ? args.resume : undefined;
			const prompt = context.expanded && typeof args.prompt === "string" ? args.prompt : undefined;
			// Stock Pi renders the call before the result it shares state with, so whether the
			// run failed, and with it the whole look of the row, is read when the row is drawn.
			return deferredRow(() => {
				const details = state?.agentRowDetails;
				const failed = context.isError || isFailedAgentStatus(details, rowLive);
				const bgToken = agentRowBgToken({ isPartial: context.isPartial, isError: failed });
				const quiet = !exportSnapshot && isQuietAgentRow({ expanded: context.expanded, isError: failed });
				const tinted = !exportSnapshot && !quiet;
				const rowTint = hasAgentBadge(subagentType) && tinted ? theme.getBgAnsi(bgToken) : "";
				const name = renderAgentName(subagentType, theme, {
					fallbackColor: quiet ? "accent" : "toolTitle",
					plain: quiet,
					restoreBackground: rowTint || undefined,
					bold: true,
				});
				// Both components share state, so the call can display the live result on the same line.
				const callView = new AgentCallView(
					() => {
						const record = details?.agentId ? rowLive.getRecord(details.agentId) : undefined;
						const handle = record?.alias ?? record?.handle ?? details?.agentHandle ?? requestedName;
						const identity = formatInteractionIdentity(handle, requestedResume);
						return {
							marker: quiet ? agentRowBullet(details, rowLive, theme, state?.rejected) : context.expanded ? "▾" : "▸",
							target: name + (quiet && identity ? muted(identity) : identity),
							description: desc ? muted(desc) : "",
							quiet: quiet ? muted : undefined,
							background: rowTint || undefined,
							stateWidth: details && agentRowStateWidth(details, rowLive, theme, clock.now(), !quiet),
						};
					},
					prompt,
					theme,
					state
						? (width) => (details ? agentRowSummary(details, rowLive, theme, clock.now(), width, !quiet) : "")
						: undefined,
					state
						? () => {
								if (details) state.summaryPainted = true;
							}
						: undefined,
				);
				if (exportSnapshot) return callView;
				if (quiet) return new AgentRowShell(indentedRow(callView), context.outputPad ?? 0);
				return new AgentRowShell(callView, context.outputPad ?? 0, (line) => theme.bg(bgToken, line));
			});
		},

		renderResult(result, { expanded, isPartial }, theme, renderContext) {
			const given = result.details as Partial<AgentDetails> | undefined;
			// Only a run with a status the row can draw is summarized. Pi reports pre-execution
			// failures (extension block, abort, argument validation) as `{ content: [reason],
			// details: {} }` with isError set, and a refused dispatch carries no run at all:
			// those show the reason instead of an invented status (#199). So does anything else
			// ("queued", or a status added later): raw text beats guessing at one.
			const rowLive = rowLiveFor(renderContext.toolCallId);
			const { details, failed } = resolveAgentRowState(given, renderContext.isError, rowLive);
			const state = renderContext.state as AgentRowState | undefined;
			if (state) {
				state.agentRowDetails = details;
				state.rejected = !renderContext.isError && isRejectedDispatch(given);
				state.summaryPainted = false;
			}
			const wrapResult = (inner: Text | AgentResultView) =>
				state?.exportSnapshot
					? inner
					: isQuietAgentRow({ expanded, isError: failed })
						? new AgentRowShell(indentedRow(inner), renderContext.outputPad ?? 0)
						: new AgentRowShell(inner, renderContext.outputPad ?? 0, (line) =>
								theme.bg(agentRowBgToken({ isPartial, isError: failed }), line),
							);
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			if (!details) return wrapResult(new Text(text, 0, 0));

			const isProbe = (renderContext as { probe?: boolean }).probe === true;
			if (!isProbe && !state?.exportSnapshot && renderContext.invalidate && details.agentId) {
				if (renderContext.toolCallId && details.status === "background") {
					completionRouter.registerRow(renderContext.toolCallId, renderContext.invalidate);
				}
			}
			keepRowTicking(renderContext, details, rowLive, clock);
			return wrapResult(
				new AgentResultView(
					details,
					text,
					expanded,
					rowLive,
					theme,
					clock,
					state ? () => state.summaryPainted === true : false,
				),
			);
		},

		// ---- Execute ----

		execute: async (toolCallId, params, signal, onUpdate, ctx) => {
			// Ensure we have UI context for widget rendering
			widget.setUICtx(ctx.ui as UICtx);

			// Reload custom agents so new project/global .md files are picked up without restart
			reloadCustomAgents();

			const rawType = params.subagent_type as SubagentType;
			// Single decision point for dispatch (#183): unknown, disabled and
			// case-ambiguous types are refused here, BEFORE anything spawns, so a
			// background or scheduled call can't start running the wrong agent while
			// the caller is still unaware. `fallbackSubagent` decides whether an
			// unresolvable type falls back or fails closed.
			const dispatch = resolveSpawnType(rawType);
			// `resume` replays a stored session and ignores `subagent_type` entirely,
			// but the parameter is required by the schema — so gating it here would
			// make a live agent unresumable the moment its type is deleted, disabled,
			// or gains a case-clashing sibling. Only a real spawn is gated.
			if (!dispatch.ok && !params.resume) return rejectedResult(dispatch.message);
			const subagentType = dispatch.ok ? dispatch.type : rawType;
			// What the caller actually asked for, named once: `fellBackFrom` is "" for
			// a blank request, so reading it inline invites the `??`-vs-`||` slip that
			// once persisted an empty type into a scheduled job.
			const requestedType = (dispatch.ok && dispatch.fellBackFrom) || subagentType;
			// Computed at resolution rather than after the run, so the background and
			// schedule branches carry it too — previously it existed only on the
			// foreground path. Resume deliberately doesn't: it replays the stored
			// session and ignores `subagent_type` entirely, so a note about type
			// substitution would be describing something that didn't happen.
			const typeNote =
				dispatch.ok && dispatch.fellBackFrom !== undefined
					? `Note: Unknown agent type "${dispatch.fellBackFrom}" — using ${resolveType(subagentType) ? subagentType : "the fallback agent config"}.\n\n`
					: "";

			const displayName = getDisplayName(subagentType);

			// Get agent config (if any)
			const customConfig = getAgentConfig(subagentType);

			const resolvedConfig = resolveAgentInvocationConfig(customConfig, params, {
				worktreeAllowed: isWorktreeIsolationEnabled(),
				defaultRunInBackground: getBackgroundByDefault(),
			});
			const requiredTools = normalizeRequiredTools(params.required_tools);
			if (!params.resume) {
				const staticToolRefusal = validateStaticChildTools({
					type: subagentType,
					agentConfig: customConfig,
					fallbackConfig: getConfig(subagentType),
					isolated: resolvedConfig.isolated,
					requiredTools,
				});
				if (staticToolRefusal !== undefined) return errorResult(staticToolRefusal);
			}

			// A live resume keeps its record's selection, ignoring new model inputs.
			const selection = params.resume
				? undefined
				: selectModel({
						homeDir: options.homeDir,
						agentType: subagentType,
						definitionModel: customConfig?.model,
						paramModel: params.model,
						parentModel: ctx.model,
						registry: ctx.modelRegistry,
						cwd: ctx.cwd,
						agentLabel: customConfig?.displayName,
					});
			if (typeof selection === "string") return { ...textResult(selection), isError: true };
			const tierBlock =
				selection?.tierBinding && !params.schedule
					? await admitModelSelection(selection, ctx.modelRegistry, pi.events)
					: undefined;
			const model = selection?.model;
			const modelFallback = selection?.fallback;

			notifyScopeWarning(ctx, selection?.scopeWarning, warnedScopeMessages);

			const thinking = resolvedConfig.thinking;
			const inheritContext = resolvedConfig.inheritContext;
			const runInBackground = resolvedConfig.runInBackground;
			const isolated = resolvedConfig.isolated;
			const isolation = resolvedConfig.isolation;
			// Undefined = the session cwd. The manager validates it (absolute,
			// existing directory) at spawn and again at start.
			const cwd = resolveCwdParam(params.cwd, ctx.cwd, options.homeDir);
			// Whether this spawn writes its .output transcript. Per-agent
			// frontmatter (`output_transcript`) wins; otherwise the project/global
			// default applies. `attachTranscript` below is the SOLE gate — every
			// downstream consumer keys off record.outputFile being set, so no spawn
			// path can re-enable the transcript by accident.
			const outputTranscript = customConfig?.outputTranscript ?? getOutputTranscriptDefault();
			const attachTranscript = (rec: AgentRecord | undefined, agentId: string): void => {
				if (!rec || !outputTranscript) return;
				rec.outputFile = createOutputFilePath(ctx.cwd, agentId, ctx.sessionManager.getSessionId());
				rec.outputFile = writeInitialEntry(rec.outputFile, agentId, params.prompt, ctx.cwd);
			};

			// Unconditional, not "only when it differs from the parent": a thinking
			// level reads as a property of a model, and an agent that inherited the
			// parent's model used to show the level with nothing to attach it to.
			// This is the pre-session snapshot — agent-manager overwrites it with the
			// effective values the moment a session reports them.
			const { modelName, modelId } = describeSelection(selection, ctx.modelRegistry);
			const effectiveMaxTurns = resolveEffectiveMaxTurns(resolvedConfig.maxTurns);
			const agentInvocation: AgentInvocation = {
				modelName,
				modelId,
				thinking,
				// Explicit value only — the default fallback would just add noise.
				// Normalize so `0` (unlimited) doesn't surface as a misleading "max turns: 0".
				maxTurns: normalizeMaxTurns(resolvedConfig.maxTurns),
				isolated,
				inheritContext,
				runInBackground,
				isolation,
			};
			// Tool-result render shows the mode label too; viewer's header already does.
			const modeLabel = getPromptModeLabel(subagentType);
			const { tags: invocationTags } = buildInvocationTags(agentInvocation);
			const agentTags = modeLabel ? [modeLabel, ...invocationTags] : invocationTags;
			/**
			 * The lead-in for a result: the type note, then the model note. The model
			 * note is read off the record the shared spawn path created. Before a
			 * record exists (scheduling) it is this call's own resolution, the only
			 * one there is. Never recomputed for a resume, which runs on its old session.
			 */
			const modelNoteOf = (rec: AgentRecord | undefined): string | undefined =>
				modelSelectionNote(rec ?? { modelFallback, modelTier: selection?.tier }) || undefined;
			const modelFallbackOf = (rec: AgentRecord | undefined): ModelFallback | undefined =>
				rec ? rec.modelFallback : modelFallback;
			/** A resume's lead-in: the record's note only (the type note describes a spawn, not a resume). */
			const resumeNoteFor = (rec: AgentRecord): string => {
				const note = [modelNoteOf(rec), modelIdentityNote(rec)].filter(Boolean).join("\n");
				return note ? `${note}\n\n` : "";
			};
			const fallbackNoteFor = (rec: AgentRecord | undefined): string => {
				// No record means a schedule or quota park, reselected at fire time: no identity claim.
				const shadowNote = modelShadowNote(customConfig?.model, rec);
				const modelNote = [shadowNote, modelNoteOf(rec), modelIdentityNote(rec)].filter(Boolean).join("\n");
				return typeNote + (modelNote ? `${modelNote}\n\n` : "");
			};
			const detailBase = {
				displayName,
				description: params.description,
				subagentType,
				agentHandle: undefined as string | undefined,
				modelName,
				modelNote: modelNoteOf(undefined),
				modelFallback: modelFallbackOf(undefined),
				modelTier: selection?.tier ? tierDisclosure(selection.tier) : undefined,
				tags: agentTags.length > 0 ? agentTags : undefined,
			};

			/**
			 * `detailBase` for a record that exists, which outranks it: the base is a
			 * snapshot of what this call REQUESTED, and pi may have resolved a
			 * different model or clamped the thinking level (agent-manager writes the
			 * effective values back when the session reports them). Resume goes
			 * further and ignores the model/thinking parameters outright — it runs on
			 * the session it is reopening — so rendering the base there advertises
			 * settings the run never used.
			 *
			 * The mode label is rebuilt rather than carried over: it hangs off the
			 * agent TYPE, not the invocation, so tags taken straight from
			 * buildInvocationTags would silently drop `twin`.
			 */
			const detailBaseFor = (rec: AgentRecord | undefined): typeof detailBase => {
				// A record's disclosure outranks this call's, even before its session
				// reports an invocation: resume reuses the old session, so this call's
				// config says nothing about what ran.
				if (!rec?.invocation)
					return rec
						? {
								...detailBase,
								agentHandle: rec.alias ?? rec.handle,
								modelNote: modelNoteOf(rec),
								modelFallback: modelFallbackOf(rec),
								modelTier: rec.modelTier,
							}
						: detailBase;
				const type = rec.type;
				const { modelName: recModelName, tags } = buildInvocationTags(rec.invocation);
				const recModeLabel = getPromptModeLabel(type);
				const recTags = recModeLabel ? [recModeLabel, ...tags] : tags;
				return {
					displayName: getDisplayName(type),
					description: rec.description,
					subagentType: type,
					agentHandle: rec.alias ?? rec.handle,
					modelName: recModelName,
					modelNote: modelNoteOf(rec),
					modelFallback: modelFallbackOf(rec),
					modelTier: rec.modelTier,
					tags: recTags.length > 0 ? recTags : undefined,
				};
			};

			// ---- Schedule: register a job, don't spawn now ----
			if (params.schedule) {
				if (!isSchedulingEnabled()) {
					return rejectedResult("Scheduling is disabled in this project. Enable via /agents → Settings → Scheduling.");
				}
				if (params.resume) {
					return rejectedResult("Cannot combine `schedule` with `resume` — schedules create fresh agents.");
				}
				if (params.inherit_context) {
					return rejectedResult(
						"Cannot combine `schedule` with `inherit_context` — there is no parent conversation at fire time.",
					);
				}
				if (params.run_in_background === false) {
					return rejectedResult(
						"Cannot combine `schedule` with `run_in_background: false` — scheduled jobs always run in background.",
					);
				}
				if (cwd !== undefined) {
					return rejectedResult("Cannot combine `schedule` with `cwd` — scheduled jobs run in the session cwd.");
				}
				if (requiredTools !== undefined) {
					return rejectedResult("Cannot combine `schedule` with `required_tools`.");
				}
				if (!scheduler.isActive()) {
					return rejectedResult(
						"Scheduler is not active in this session yet. Try again after the session has fully started.",
					);
				}
				if (planningNow(pi.events)) return rejectedResult(PLAN_SCHEDULE_REFUSAL);
				try {
					const job = scheduler.addJob({
						name: params.description as string,
						description: params.description as string,
						schedule: params.schedule as string,
						// The caller's own name, not the substitute — the scheduler re-resolves
						// at fire time, and the original is what a user edits.
						subagent_type: requestedType,
						prompt: params.prompt as string,
						model: selection?.requested?.startsWith("@") ? selection.requested : (params.model as string | undefined),
						thinking: thinking,
						max_turns: params.max_turns,
						isolated: isolated,
						isolation: isolation,
					});
					const next = scheduler.getNextRun(job.id);
					const untilNote = job.until ? `, until: ${job.until}` : "";
					return textResult(
						`${fallbackNoteFor(undefined)}Scheduled "${job.name}" (id: ${job.id}, type: ${job.scheduleType}${untilNote}). ` +
							`Next run: ${next ?? "(unknown)"}. ` +
							`Manage via /agents → Scheduled jobs.`,
					);
				} catch (err) {
					return rejectedResult(errorMessage(err));
				}
			}

			// Resume existing agent
			if (params.resume) {
				// An evicted id that was reopened resolves to the newest record of the
				// same conversation, so it never reopens the session file twice (#330).
				const latest = manager.latestId(params.resume);
				const continued =
					latest === params.resume ? "" : `Agent ${params.resume} continues as ${latest}; use that id from now on.\n`;
				const existing = liveAgentById(latest);
				if (!existing) {
					// Evicted by the retention sweep, but a persisted conversation is
					// still on disk: reopen it, as `@handle` does.
					let entry = manager.tombstoneById(latest);
					if (!entry) {
						const note = manager.getEvictedNote(latest);
						// Retry validation on explicit reopen for a saved transcript that was
						// refused at startup (e.g. a mispointed link since repaired) without
						// requiring a restart (#1424).
						if (
							note?.fromSavedSession &&
							note.sessionFile &&
							note.reopenRefusal &&
							!note.nameTaken &&
							!note.tombstoneBoundSession &&
							note.handle !== undefined &&
							note.completedAt !== undefined
						) {
							const { handle, completedAt } = note;
							const checked = savedSessionChecker(ctx)(note, note.sessionFile);
							if ("refusal" in checked) {
								note.reopenRefusal = checked.refusal;
								note.possiblyRunning = checked.recent;
							} else {
								note.reopenRefusal = undefined;
								note.possiblyRunning = undefined;
								manager.rememberTombstone({
									...note,
									handle,
									completedAt,
									sessionFile: checked.file,
								});
								entry = manager.tombstoneById(latest);
							}
						}
					}
					if (!entry) {
						// Evicted with no session file left to reopen: `rememberAgents` off, or the tombstone was dropped.
						const note = manager.getEvictedNote(latest);
						const gone = note?.tombstoneBoundSession
							? `dropped by the per-session tombstone bound; reopen ${note.tombstoneBoundSession} manually.`
							: note?.nameTaken
								? `its name "${note.nameTaken}" now belongs to another agent, so its saved session was not kept reopenable.`
								: note?.fromSavedSession
									? `only historical metadata is available; ${note.reopenRefusal ?? "reopen the recorded session manually."}`
									: "no saved session is left to reopen.";
						const why = note
							? `Cannot resume agent "${latest}": ${gone}\n${describeEvicted(note)}`
							: agentNotFound(latest);
						return errorResult(`${continued}${why}`);
					}
					// The reopen is a fresh detached spawn: nothing can block on it here.
					if (!runInBackground) {
						return errorResult(
							`${continued}Agent "${latest}" was evicted; its conversation reopens only in the background, under a new Agent ID. ` +
								"Call Agent again with this resume and run_in_background: true.",
						);
					}
					const reopened = await reopenEvicted(ctx, entry, params.prompt, {
						toolCallId,
						maxTurns: resolveTurnCap(params.max_turns, getAgentConfig(entry.type)?.maxTurns),
						requiredTools,
					});
					if (!reopened.ok) return errorResult(`${continued}${couldNotResume(`agent "${latest}"`, reopened.failure)}`);
					// No `.output` line: like every non-tool spawn it writes none, and
					// the session file it reopened is the full transcript.
					const reopenedRecord = manager.getRecord(reopened.id);
					return textResult(
						`${continued}Agent resumed in background, reopening evicted agent ${latest}.\n` +
							`Agent ID: ${reopened.id} (new; ${params.resume} also resolves to it)\n` +
							`Type: ${entry.type}\n` +
							`Session file: ${entry.sessionFile}\n` +
							`\nYou will be notified when this agent completes.\n` +
							`Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.`,
						{
							...detailBaseFor(reopenedRecord),
							displayName: getDisplayName(entry.type),
							description: entry.description,
							subagentType: entry.type,
							toolUses: 0,
							tokens: "",
							durationMs: 0,
							status: "background" as const,
							agentId: reopened.id,
						},
					);
				}
				if (!isTopLevelAgent(existing)) {
					return errorResult(`Agent not found: "${params.resume}". It may have been cleaned up.`);
				}
				if (!existing.session) {
					return errorResult(`${continued}Agent "${existing.id}" has no active session to resume.`);
				}
				// Not `effectiveMaxTurns`: that was resolved for `subagent_type`, which
				// a resume ignores, so it may describe another agent.
				const resumeMaxTurns = resumeTurnLimit(existing, params.max_turns);

				// Background resume: detached run that notifies on completion, mirroring
				// a background spawn. Previously run_in_background was silently ignored
				// on resume (this branch returned before the background branch below),
				// so a resumed agent always blocked the main loop until it finished.
				// A detached resume hands control back while the record stays
				// "running", and parallel tool calls can resume one agent twice in a
				// turn, so nothing stops the model from resuming an agent mid-run.
				// manager.resume() refuses that on both paths (it would orphan the live
				// run's abort controller); say why here, where the model can act on it,
				// instead of letting it read as a generic failure.
				if (existing.status === "running" || existing.status === "queued") {
					return errorResult(
						`${continued}Agent "${existing.id}" is still ${existing.status} — it can only be resumed once its current run finishes.\n` +
							`Use steer_subagent to send it a message mid-run, or get_subagent_result to wait for it.`,
					);
				}
				// First of three resume checks, each answering a different caller before the next layer can
				// act: this one returns the refusal as the tool result with nothing touched, `startBackgroundResume`
				// guards record mutation for the `@handle` and mention callers, and `resumeAgent` is the last-resort
				// check for every other `manager.resume` caller (nested, RPC).
				const resumeToolRefusal = validateResumeTools({
					type: existing.type,
					agentConfig: getAgentConfig(existing.type),
					session: existing.session,
					requiredTools,
					planPolicy: manager.resumePlanPolicy(existing),
				});
				if (resumeToolRefusal !== undefined) return errorResult(`${continued}${resumeToolRefusal}`);
				releaseTurnGroupSpawn(existing);

				if (runInBackground) {
					const id = existing.id;

					const record = await startBackgroundResume(ctx, existing, params.prompt, {
						outputTranscript,
						maxTurns: resumeMaxTurns,
						toolCallId,
						requiredTools,
					});
					if (!record) {
						return errorResult(`Failed to resume agent "${params.resume}".`);
					}

					const isQueued = record.status === "queued";
					return textResult(
						`${continued}${resumeNoteFor(record)}Agent ${isQueued ? "queued" : "resumed"} in background.\n` +
							`Agent ID: ${id}\n` +
							`Type: ${existing.type}\n` +
							(record.outputFile ? `Output file: ${record.outputFile}\n` : "") +
							(isQueued ? queuedPositionLine() : "") +
							`\nYou will be notified when this agent completes.\n` +
							`Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.`,
						{
							...detailBaseFor(record),
							toolUses: record.toolUses,
							tokens: "",
							durationMs: 0,
							status: "background" as const,
							agentId: id,
						},
					);
				}

				// Tracked like a foreground spawn, so the widget row and the result
				// card show THIS run's `↻N≤M` and tool activity rather than the
				// previous run's. The session predates this run, so it is seeded here.
				const { state: resumeState, callbacks: resumeCallbacks } = createActivityTracker(
					normalizeMaxTurns(resumeMaxTurns),
					undefined,
					clock,
				);
				resumeState.session = existing.session;
				agentActivity.set(existing.id, resumeState);
				widget.markRunning(existing.id);
				widget.ensureTimer();
				fleet.ensureTimer();
				fleet.update();
				let record: AgentRecord | undefined;
				try {
					record = await manager.resume(existing.id, params.prompt, signal, {
						toolCallId,
						maxTurns: resumeMaxTurns,
						requiredTools,
						onTurnEnd: resumeCallbacks.onTurnEnd,
						onTextDelta: resumeCallbacks.onTextDelta,
						onModelCall: resumeCallbacks.onModelCall,
						onToolActivity: resumeCallbacks.onToolActivity,
						onAssistantUsage: resumeCallbacks.onAssistantUsage,
					});
				} finally {
					agentActivity.delete(existing.id);
					widget.markFinished(existing.id);
					fleet.onAgentFinished(existing.id);
				}
				if (!record) {
					return errorResult(`Failed to resume agent "${params.resume}".`);
				}
				// A failed resume surfaces the error, plus any partial output THIS
				// resume produced (never the previous turn's answer, #144).
				if (record.status === "error") {
					return textResult(
						withChildDeferredNote(
							`${resumeNoteFor(record)}Agent failed: ${record.error}${partialOutputSuffix(record)}`,
							record.deferredTodos,
						),
						buildDetails(detailBaseFor(record), record, resumeState),
					);
				}
				return textResult(
					`${continued}${resumeNoteFor(record)}${withChildDeferredNote(record.result?.trim() || "No output.", record.deferredTodos)}`,
					buildDetails(detailBaseFor(record), record, resumeState),
				);
			}

			// What the model sees for a run it no longer waits on — spawned in the
			// background, or handed there mid-run (ctrl+b / viewer `b`). One text for
			// both, as in Claude Code: from here on they are the same kind of agent.
			const backgroundResult = (id: string, record: AgentRecord | undefined) => {
				const isQueued = record?.status === "queued";
				return textResult(
					`${fallbackNoteFor(record)}Agent ${isQueued ? "queued" : "started"} in background.\n` +
						`Agent ID: ${id}\n` +
						`Type: ${displayName}\n` +
						`Description: ${params.description}\n` +
						(record?.outputFile ? `Output file: ${record.outputFile}\n` : "") +
						(isQueued ? queuedPositionLine() : "") +
						`\nYou will be notified when this agent completes.\n` +
						`Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.\n` +
						`Do not duplicate this agent's work.`,
					{
						...detailBaseFor(record),
						toolUses: 0,
						tokens: "",
						durationMs: 0,
						status: "background" as const,
						agentId: id,
					},
				);
			};

			// Quota admission for fresh spawns; a resume keeps its session's model.
			// A background dispatch parks as a one-shot scheduled job at the reset,
			// which the schedule store persists across restarts, unless the router's
			// exhaustion policy says fail now (`wait: false`). Anything else fails
			// now, with the reset, rather than starting on an exhausted provider.
			const dispatchModel = model ?? ctx.model;
			const quotaBlock = selection?.tierBinding
				? tierBlock
				: dispatchModel
					? await checkAdmission(pi.events, modelRef(dispatchModel), { clock })
					: undefined;
			if (quotaBlock) {
				// A parked job is a scheduled job, which has no `cwd` to carry.
				const plan = parkPlan(quotaBlock, clock.now());
				const canPark =
					runInBackground &&
					!inheritContext &&
					cwd === undefined &&
					requiredTools === undefined &&
					isSchedulingEnabled() &&
					scheduler.isActive();
				if (!plan || !canPark) {
					throw new Error(
						`${selection?.tier ? `${modelNoteOf(undefined)}\n` : ""}${describeBlock(quotaBlock)} The agent was not started.`,
					);
				}
				if (planningNow(pi.events)) throw new Error(`${describeBlock(quotaBlock)} ${PLAN_PARK_REFUSAL}`);
				const job = scheduler.addJob(
					{
						name: `${params.description} (quota ${nanoid(4)})`,
						description: params.description as string,
						schedule: new Date(plan.startAt).toISOString(),
						subagent_type: requestedType,
						prompt: params.prompt as string,
						// Keep the request, not today's configured/parent pick. Fire-time
						// selection must still apply agentModels and aliases.
						model: selection?.requested?.startsWith("@") ? selection.requested : params.model,
						thinking,
						max_turns: params.max_turns,
						isolated,
						isolation,
						quotaParked: true,
					},
					{ kind: "wait", waitMs: plan.waitMs },
				);
				return textResult(
					`${fallbackNoteFor(undefined)}${describeBlock(quotaBlock)} Queued "${job.name}" (id: ${job.id}) to start at ` +
						`${job.schedule}. Manage via /agents → Scheduled jobs.`,
				);
			}

			// Background execution
			if (runInBackground) {
				const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(effectiveMaxTurns, undefined, clock);

				// Wrap onSessionCreated to wire output file streaming.
				// The callback reads record.outputFile prepared before launch.
				let id: string;
				const origBgOnSession = bgCallbacks.onSessionCreated;
				bgCallbacks.onSessionCreated = (session: any) => {
					origBgOnSession(session);
					const rec = manager.getRecord(id);
					if (rec?.outputFile) {
						rec.outputCleanup = streamToOutputFile(session, rec.outputFile, id, ctx.cwd);
					}
				};

				// A throw here means the agent never started. Let it out: pi marks the
				// tool call failed, whereas a returned message reads to the model as a
				// subagent that ran and reported this (#179).
				id = manager.spawn(pi, ctx, subagentType, params.prompt, {
					modelSelection: selection,
					description: params.description,
					name: params.name as string | undefined,
					model,
					maxTurns: resolvedConfig.maxTurns,
					isolated,
					requiredTools,
					inheritContext,
					thinkingLevel: thinking,
					isBackground: true,
					isolation,
					cwd,
					invocation: agentInvocation,
					toolCallId,
					rootSessionId: ctx.sessionManager.getSessionId(),
					onPrepare: (agentId) => attachTranscript(manager.getRecord(agentId), agentId),
					...bgCallbacks,
				});

				// `spawn` has not yielded yet, so the join mode is set before the
				// record's session starts.
				const joinMode = defaultJoinMode;
				// `spawn` registered the record before returning its id.
				const record = manager.getRecord(id)!;
				record.joinMode = joinMode;

				// Register before awaiting startup so a fast-settling spawn cannot
				// complete and emit an individual nudge before `awaitStartup` resumes.
				joinTurnGroup(id, joinMode);

				// With isolation: "worktree" the agent isn't running yet — the repo
				// copy is an awaited git call. Wait for it here, after the synchronous
				// wiring above, so a strict-isolation failure still fails THIS tool
				// call instead of being reported as a subagent that ran (#179).
				try {
					await manager.awaitStartup(id);
				} catch (err) {
					dropFromTurnGroup(id);
					throw err;
				}

				agentActivity.set(id, bgState);
				widget.ensureTimer();
				widget.update();
				fleet.ensureTimer();
				fleet.update();

				// Emit created event
				pi.events.emit(SUBAGENT_CREATED_EVENT, {
					id,
					type: subagentType,
					description: params.description,
					isBackground: true,
					...eventFields(manager.getRecord(id)),
				});

				return backgroundResult(id, record);
			}

			// Foreground (synchronous) execution — stream progress via onUpdate
			let spinnerFrame = 0;
			const startedAt = Date.now();
			let fgId: string | undefined;
			// Set once the run is live and can be handed to the background — see
			// `foregroundHandoffs`. Unset while queued: there is no run to hand over.
			let handoffId: string | undefined;
			// Set by the handoff. From then on `onUpdate` is a dead handle (pi drops
			// updates once `execute` has returned), so `streamUpdate` stops building
			// them; the tracker keeps `fgState` live for the widget and FleetView.
			let backgrounded = false;
			// Set only while the spawn is parked on a foreground concurrency slot
			// (maxConcurrentForeground); undefined the rest of the time, including
			// always when the limit is unset.
			let queuedAhead: number | undefined;

			const streamUpdate = () => {
				if (backgrounded) return;
				// Spend from the record, everything else from the live tracker. `fgId`
				// is set in onSessionCreated below, which fires before the first
				// assistant message — so nothing is spent while this reads zero.
				const fgRecord = fgId ? manager.getRecord(fgId) : undefined;
				const details: AgentDetails = {
					...detailBaseFor(fgRecord),
					toolUses: fgState.toolUses,
					tokens: fgRecord ? formatLifetimeTokens(fgRecord) : "",
					cost: fgRecord ? getLifetimeCost(fgRecord.lifetimeUsage) : 0,
					turnCount: fgState.turnCount,
					maxTurns: fgState.maxTurns,
					durationMs: Date.now() - startedAt,
					// Deliberately still "running" while queued: the renderer routes any
					// status it doesn't know to raw text (see the catch-all below), which
					// would drop the spinner and read as hung. Only the activity line
					// changes — "thinking…" would be a lie for an agent that has not
					// started and may not for minutes.
					status: "running",
					agentId: fgId,
					activity:
						queuedAhead === undefined
							? describeActivity(fgState.activeTools, fgState.responseText, fgState.modelCall, clock.now(), false)
							: `queued — waiting for a foreground slot${queuedAhead > 0 ? ` (${queuedAhead} ahead)` : ""}`,
					spinnerFrame: spinnerFrame % SPINNER.length,
					// One hint per batch, as in Claude Code: on the earliest call still
					// pending (a Map iterates in insertion order). ctrl+b takes them all.
					backgroundHint: handoffId !== undefined && foregroundHandoffs.keys().next().value === handoffId,
				};
				onUpdate?.({
					content: [{ type: "text", text: `${fgState.toolUses} tool uses...` }],
					details: details as any,
				});
			};

			const { state: fgState, callbacks: fgCallbacks } = createActivityTracker(effectiveMaxTurns, streamUpdate, clock);

			// Wire session creation: register in widget + stream to output file.
			// The output file path is prepared before launch, as for background agents.
			const origOnSession = fgCallbacks.onSessionCreated;
			fgCallbacks.onSessionCreated = (session: any) => {
				origOnSession(session);
				// It really started — stop reporting it as queued, and repaint now
				// rather than leaving the stale line up for the next spinner tick.
				// Guarded, so a spawn that never queued emits no extra update.
				if (queuedAhead !== undefined) {
					queuedAhead = undefined;
					streamUpdate();
				}
				for (const a of manager.listAgents()) {
					if (a.session === session) {
						fgId = a.id;
						agentActivity.set(a.id, fgState);
						widget.ensureTimer();
						fleet.ensureTimer();
						fleet.update();
						// Stream conversation to output file (foreground agent logging)
						if (a.outputFile) a.outputCleanup = streamToOutputFile(session, a.outputFile, a.id, ctx.cwd);
						break;
					}
				}
			};

			// Animate spinner at ~80ms (smooth rotation through 10 braille frames)
			const spinnerInterval = clock.setInterval(() => {
				spinnerFrame++;
				streamUpdate();
			}, 80);

			streamUpdate();

			// ctrl+b or the viewer's `b` wakes this with the run already handed over
			// (`sendForegroundToBackground`), raced against the run below. The
			// manager only accepts a handoff of a run that has not settled, and the
			// wake-up resolves synchronously with it, so whichever promise wins is
			// the truth: the result is never also delivered as a notification.
			let wakeBackgrounded!: () => void;
			const handedOff = new Promise<undefined>((resolve) => {
				wakeBackgrounded = () => resolve(undefined);
			});

			let fgResult: { record: AgentRecord } | undefined;
			try {
				fgResult = await Promise.race([
					manager.spawnAndWait(
						pi,
						ctx,
						subagentType,
						params.prompt,
						{
							modelSelection: selection,
							description: params.description,
							name: params.name as string | undefined,
							model,
							maxTurns: resolvedConfig.maxTurns,
							isolated,
							requiredTools,
							inheritContext,
							thinkingLevel: thinking,
							isolation,
							cwd,
							invocation: agentInvocation,
							toolCallId,
							signal,
							rootSessionId: ctx.sessionManager.getSessionId(),
							// Deliberately does NOT set fgId: that drives agentActivity, the
							// widget and the `finally` cleanup below, none of which should see an
							// agent that has no session and may never get one.
							onQueued: (_id, ahead) => {
								queuedAhead = ahead;
								streamUpdate();
							},
							onPrepare: (agentId) => attachTranscript(manager.getRecord(agentId), agentId),
							...fgCallbacks,
						},
						(fgAgentId) => {
							// Running, so the manager still holds it: only settled records are removed.
							const fgRec = manager.getRecord(fgAgentId)!;
							// onSpawned fires after the run promise exists, before onSessionCreated.
							// Fires once the run promise exists, i.e. the agent is running. From
							// here until this call returns, the run can be handed off.
							handoffId = fgAgentId;
							foregroundHandoffs.set(fgAgentId, () => {
								// What a background spawn sets up front: the notification names
								// this tool call, and it reports alone — its spawn batch is long
								// closed.
								fgRec.joinMode = "async";
								backgrounded = true;
								wakeBackgrounded();
							});
						},
					),
					handedOff,
				]);
			} finally {
				// Runs on both paths, so a startup throw — which now propagates, see
				// the background spawn above (#179) — no longer leaves the spinner
				// ticking or a finished agent on the widget.
				spinnerInterval.cancel();
				if (handoffId !== undefined) foregroundHandoffs.delete(handoffId);
				// A handed-off run is still working: its row stays, and the
				// background settle in `onComplete` tears it down when it really ends.
				if (fgId && !backgrounded) {
					agentActivity.delete(fgId);
					widget.markFinished(fgId);
					fleet.onAgentFinished(fgId);
				}
			}

			if (fgResult === undefined) return backgroundResult(handoffId!, manager.getRecord(handoffId!));
			const record = fgResult.record;

			// Get final token count — from the record, like the cost below it, so the
			// two describe the same work when the agent delegated to nested children.
			const tokenText = formatLifetimeTokens(record);

			const details = buildDetails(detailBaseFor(record), record, fgState, { tokens: tokenText });

			if (record.status === "error") {
				// Error headline + any partial output the run produced before failing.
				return textResult(
					withChildDeferredNote(
						`${fallbackNoteFor(record)}Agent failed: ${record.error}${partialOutputSuffix(record)}`,
						record.deferredTodos,
					),
					details,
				);
			}

			const durationMs = recordElapsedMs(record, Date.now());
			const statsParts = [`${record.toolUses} tool uses`];
			if (tokenText) statsParts.push(tokenText);
			if (showCost) {
				const costText = formatCost(getLifetimeCost(record.lifetimeUsage));
				if (costText) statsParts.push(costText);
			}
			return textResult(
				`${fallbackNoteFor(record)}Agent completed in ${formatMs(durationMs)} (${statsParts.join(", ")})${getForegroundOutcomeNote(record.status, record.stoppedBy)}.\n\n` +
					withChildDeferredNote(record.result?.trim() || "No output.", record.deferredTodos),
				details,
			);
		},
	});
	/**
	 * Wrap a tool so its results carry back whatever subagent spend the parent
	 * session has not been told about yet (see `PendingUsagePool`).
	 *
	 * Pi copies `AgentToolResult.usage` onto the persisted tool-result message and
	 * folds it into `getSessionStats()`, which is what the footer, the statusline
	 * and `/cost` read — so this is the whole of "report usage to the parent".
	 *
	 * Nothing is attached to a call with no tool-call id. That is the `@handle`
	 * mention path (`mention-clone.ts`), which invokes this tool from a fork of the
	 * conversation that is discarded moments later: the result never becomes a
	 * message in the real session, so usage hung on it would be spend the user paid
	 * for and nobody counted. Skipping leaves it pending for the next real result.
	 */
	function withUsageReporting<T extends { execute: (...args: any[]) => any }>(tool: T): T {
		return {
			...tool,
			execute: async (toolCallId: string | undefined, ...rest: any[]) => {
				const result = await tool.execute(toolCallId, ...rest);
				if (!reportUsage || !toolCallId) return result;
				const usage = pendingUsage.drain();
				return usage ? { ...result, usage } : result;
			},
		};
	}
	function registerToolReportingUsage(tool: any): void {
		pi.registerTool(withUsageReporting(tool));
	}

	// The mention path is handed THIS object, not the bare `agentTool` — see the
	// mention-clone header on why the clone must call the registered tool.
	let registeredAgentTool = withUsageReporting(agentTool);
	let shownDescription = agentTool.description;
	let shownTypeDescription = buildSubagentTypeDescription();
	let shownModelDescription = modelParamDescription();
	pi.registerTool(registeredAgentTool);
	/**
	 * Re-register `Agent` with a description, `model` and `subagent_type` text rebuilt from
	 * the current registry. Wraps the unwrapped `agentTool` again, never the
	 * previous wrapper, so usage is reported once. A no-op when nothing the model
	 * sees changed. `registeredAgentTool` is what the mention path reads, so it
	 * always points at the current definition.
	 */
	function refreshAgentTool(): void {
		const description = buildAgentToolDescription();
		const typeDescription = buildSubagentTypeDescription();
		const modelDescription = modelParamDescription();
		if (
			description === shownDescription &&
			typeDescription === shownTypeDescription &&
			modelDescription === shownModelDescription
		)
			return;
		shownModelDescription = modelDescription;
		shownDescription = description;
		shownTypeDescription = typeDescription;
		const properties = {
			...agentTool.parameters.properties,
			subagent_type: Type.String({ description: typeDescription }),
			model: Type.Optional(Type.String({ description: modelDescription })),
		};
		registeredAgentTool = withUsageReporting({
			...agentTool,
			description,
			parameters: { ...agentTool.parameters, properties },
		});
		pi.registerTool(registeredAgentTool);
	}

	// ---- Workflow tool ----

	/**
	 * Live runs, by task id. The tool returns before the run finishes, so its
	 * result card looks the task up here on every render rather than freezing a
	 * snapshot into `details` — that is what makes the inline card follow a
	 * background run.
	 */
	const workflowTasks = new Map<string, WorkflowTask>();

	/**
	 * Detached runs still going, each through its completion callback; a run
	 * leaves once that callback has run. `session_shutdown` aborts the runs and
	 * joins these before disposing the outbox, widget and fleet: a callback that
	 * ran afterwards armed its notice timer on the closed outbox (#1257).
	 */
	const pendingWorkflowRuns = new Map<Promise<void>, { fenced: boolean }>();

	/** Set once `session_shutdown` begins: both launch paths then refuse. */
	let workflowsClosing = false;

	/** Run a task in the background, then `settled`, for `session_shutdown` to join. */
	function detachWorkflowRun(ctx: ExtensionContext, task: WorkflowTask, settled: () => void): void {
		const state = { fenced: false };
		const run = runWorkflowTask(ctx, task)
			.then(() => {
				if (!state.fenced) settled();
			})
			.finally(() => pendingWorkflowRuns.delete(run));
		pendingWorkflowRuns.set(run, state);
	}

	/**
	 * Wait for the pending runs, for at most {@link WORKFLOW_SHUTDOWN_DEADLINE_MS}.
	 * A run still going at the deadline is fenced: its callback, once it settles,
	 * would act on the disposed outbox and a session that has gone, so it is skipped.
	 */
	async function joinWorkflowRuns(): Promise<void> {
		if (pendingWorkflowRuns.size === 0) return;
		let deadline: TimerHandle | undefined;
		await Promise.race([
			Promise.allSettled(pendingWorkflowRuns.keys()),
			new Promise<void>((resolve) => {
				deadline = clock.setTimeout(resolve, WORKFLOW_SHUTDOWN_DEADLINE_MS);
				deadline.unref?.();
			}),
		]);
		deadline!.cancel();
		for (const state of pendingWorkflowRuns.values()) state.fenced = true;
	}

	/**
	 * Workflow runs as the fleet list wants them.
	 *
	 * Mapped here rather than handing `WorkflowTask` over the seam: the list is
	 * deliberately ignorant of the workflow engine, and a run's counters live in
	 * the progress log rather than on the record, so they are derived per call
	 * the same way the card derives them.
	 */
	function fleetWorkflows(): FleetWorkflow[] {
		// Cached counters only, no derivation: the fleet list calls this on a
		// 200ms tick and reads the roster several times per update, so walking a
		// run's progress log here would put O(log) work in the render loop.
		return [...workflowTasks.values()].map((task) => ({
			id: task.id,
			// Every task here is created from a parsed `meta`, which also names the run.
			name: task.meta!.name,
			status: task.status,
			doneCount: task.doneCount,
			totalCount: task.agentCount,
			startedAt: task.startTime,
			...(task.endTime !== undefined ? { completedAt: task.endTime } : {}),
			tokens: task.totalTokens,
			observationKey: task,
		}));
	}

	/**
	 * Run a task to completion against the real manager, settling the record
	 * either way. Never rejects: a run that cannot start (bad `meta`, oversized
	 * source, non-JSON `args`) is a failed workflow, and both callers here are
	 * detached — a rejection would surface as an unhandled one.
	 */
	async function runWorkflowTask(ctx: ExtensionContext, task: WorkflowTask): Promise<void> {
		try {
			const result = await runWorkflow({
				script: task.script,
				args: task.args,
				signal: task.abortController.signal,
				host: createWorkflowHost({
					homeDir: options.homeDir,
					pi,
					ctx,
					manager,
					rootSessionId: ctx.sessionManager.getSessionId(),
					...workflowHostRun(task),
				}),
				onProgress: (entries) => updateWorkflowProgressBatch(task, entries),
				// The dialog's pause / skip / retry keys run through this; it is dropped
				// again when the task settles.
				onControl: (control) => {
					task.control = control;
				},
				journal: {
					...(task.replay !== undefined ? { entries: task.replay } : {}),
					...(task.journalPath !== undefined
						? { append: (entry: WorkflowJournalEntry) => appendJournal(task.journalPath!, entry) }
						: {}),
				},
			});
			completeWorkflowTask(task, result);
		} catch (err) {
			failWorkflowTask(task, errorMessage(err));
		}
	}

	/**
	 * Hand a finished run back to the model through the SAME channel a background
	 * agent uses — the completion outbox, which delivers at the parent's next
	 * boundary — rendered by the existing `subagent-notification` renderer.
	 */
	function notifyWorkflowFinished(task: WorkflowTask) {
		widget.update();
		fleet.update();
		const result = workflowResultText(task);
		const message = {
			content: formatWorkflowNotification(task),
			details: {
				id: task.id,
				description: `Workflow ${task.meta!.name}`,
				status: task.status === "completed" ? "completed" : task.status === "killed" ? "stopped" : "error",
				toolUses: task.totalToolCalls,
				// A workflow has agents, not turns; rendering "↻0" would be noise.
				turnCount: 0,
				totalTokens: task.totalTokens,
				durationMs: elapsedMs(task, Date.now()),
				error: task.error,
				resultPreview: result.length > 500 ? `${result.slice(0, 500)}…` : result,
			},
		};
		outbox.add({ ids: [task.id], build: () => message });
	}

	// Defined unconditionally, registered only when the feature is on — the same
	// shape the Agent tool uses. Keeping the definition out of the `if` means the
	// switch changes exactly one thing: whether pi is ever told about the tool.
	const workflowTool = defineTool({
		name: SUBAGENT_TOOL_NAMES.WORKFLOW,
		label: "SubagentWorkflow",
		description: renderToolDescriptionTemplate(fullWorkflowToolDescription),
		promptSnippet: "Run a deterministic script that orchestrates many subagents",
		promptGuidelines: [
			"Use SubagentWorkflow when the number of agents depends on something discovered at runtime, when work flows through stages, or when findings should be independently verified. Use Agent for one delegated task or a handful you can name up front.",
			"Prefer `pipeline` over `parallel` — a barrier costs wall-clock whenever the stages are unevenly sized.",
			"A workflow runs in the background and notifies you when it finishes — do not poll or sleep waiting for it.",
		],
		parameters: Type.Object({
			script: Type.Optional(
				Type.String({
					maxLength: 524288,
					description: "Inline workflow source. Must begin with `export const meta = { name, description }`.",
				}),
			),
			scriptPath: Type.Optional(
				Type.String({
					description:
						"Path to a workflow script file, absolute or relative to the project. Takes precedence over `script` — this is how you re-run an edited workflow.",
				}),
			),
			name: Type.Optional(
				Type.String({
					description:
						"Name of a saved workflow — `<name>.js` in .pi/workflows/, .agents/workflows/ or the user's agent dir. Lowest precedence: `scriptPath` and `script` both win over it.",
				}),
			),
			args: Type.Optional(
				Type.Any({
					description: "Exposed to the script as the global `args`, verbatim. Must be JSON-shaped.",
				}),
			),
			resumeFromRunId: Type.Optional(
				Type.String({
					pattern: "^wf_[a-z0-9-]{6,}$",
					description:
						"Run id of an earlier workflow in this session. Its unchanged leading agent() calls return their recorded results instantly; the first changed or failed call, and everything after it, runs live. Same script and args means nothing re-runs.",
				}),
			),
			// Accepted and ignored, as in Claude Code. Models reach for them because
			// every other tool has them, and a hard schema rejection would cost a
			// whole turn to re-emit a script that was already correct. The `meta`
			// block is the one place a workflow is named.
			title: Type.Optional(
				Type.String({ description: "Ignored — set the workflow title in the script's `meta` block." }),
			),
			description: Type.Optional(
				Type.String({ description: "Ignored — set the workflow description in the script's `meta` block." }),
			),
		}),

		// No ▸: core draws the disclosure marker on a settled tool row.
		renderCall(args, theme) {
			return new Text(
				`${theme.bold(theme.fg("toolTitle", "SubagentWorkflow"))}  ${theme.fg("muted", workflowCallName(args))}`,
				0,
				0,
			);
		},

		renderResult(result, _options, theme, renderContext) {
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const taskId = (result.details as { taskId?: string } | undefined)?.taskId;
			const task = taskId !== undefined ? workflowTasks.get(taskId) : undefined;
			// No task means the run predates this session (a reloaded transcript) or
			// the call never started one — show what `execute` said instead.
			if (renderContext.isError || !task) return new Text(text, 0, 0);
			// The card reads the live task; a background run settles its tool call
			// while still going, so redraw until it stops.
			keepTicking(renderContext, () => task.status === "running" || task.status === "paused", clock);
			return renderWorkflowCard(
				{
					progress: task.workflowProgress,
					task: {
						status: task.status,
						workflowName: task.workflowName,
						startTime: task.startTime,
						endTime: task.endTime,
						totalPausedMs: task.totalPausedMs,
					},
					meta: task.meta,
					agentCount: task.agentCount,
					totalTokens: task.totalTokens,
				},
				theme,
			);
		},

		execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
			if (workflowsClosing) return textResult(WORKFLOW_SHUTDOWN_REFUSAL);
			const resumeFrom = resolveResumeTarget(params.resumeFromRunId, workflowTasks);
			if (resumeFrom !== undefined && !resumeFrom.ok) return textResult(resumeFrom.message);

			// A resume with no source of its own re-runs what that run ran. The
			// common case is an edited script, but "run that again, cheaply" should
			// not require repeating a path the run already knows.
			const resolved = resolveWorkflowScript(
				params.script === undefined &&
					params.scriptPath === undefined &&
					params.name === undefined &&
					resumeFrom !== undefined
					? { scriptPath: resumeFrom.scriptPath }
					: params,
				ctx.cwd,
				options.homeDir,
			);
			if (!resolved.ok) return textResult(resolved.message);

			// Parsed before anything is scheduled: a bad `meta` is an authoring error
			// the model can fix immediately, and reporting it as a background run
			// that failed a second later would just cost a turn.
			let meta: WorkflowMeta;
			try {
				meta = extractMeta(resolved.script).meta;
			} catch (err) {
				return textResult(errorMessage(err));
			}

			const runId = workflowRunId();
			// Every invocation lands on disk next to the agent transcripts, so
			// iterating is edit-the-file-then-rerun-with-scriptPath rather than
			// re-emitting the whole source. The journal sits beside it under the same
			// id, which is what makes a run id enough to resume from.
			let savedPath: string | undefined;
			let journalPath: string | undefined;
			try {
				const dir = sessionTaskDir(ctx.cwd, ctx.sessionManager.getSessionId());
				savedPath = join(dir, `${runId}.workflow.js`);
				writeFileSync(savedPath, resolved.script, "utf-8");
				journalPath = join(dir, `${runId}.workflow.jsonl`);
			} catch (err) {
				savedPath = undefined;
				journalPath = undefined;
				emitDiagnostic(`could not persist workflow script: ${errorMessage(err)}`, { ctx });
			}

			const replay = resumeFrom !== undefined ? readJournal(resumeFrom.journalPath) : undefined;

			const task = createWorkflowTask({
				id: runId,
				script: resolved.script,
				scriptPath: resolved.scriptPath ?? savedPath,
				args: params.args,
				meta,
				toolCallId,
				...(journalPath !== undefined ? { journalPath } : {}),
				...(replay !== undefined && replay.length > 0 ? { replay, resumedFrom: resumeFrom!.runId } : {}),
			});
			workflowTasks.set(runId, task);
			// The run's own row has to appear now, not when it settles. Its agents
			// are owned by it, so their lifecycle callbacks no longer refresh these
			// surfaces — nothing else would register the widget for a run whose
			// first agent has not started yet.
			widget.update();
			fleet.update();

			// Background, like Claude Code: the id comes back now and the run keeps
			// going without the tool call.
			detachWorkflowRun(ctx, task, () => notifyWorkflowFinished(task));

			return {
				content: [
					{
						type: "text" as const,
						text:
							`Workflow "${meta.name}" started in the background.\n` +
							`Task ID: ${runId}\n` +
							(task.scriptPath ? `Script: ${task.scriptPath}\n` : "") +
							(task.resumedFrom !== undefined
								? `Resuming ${task.resumedFrom}: ${task.replay!.length} recorded call(s) available to replay.\n`
								: params.resumeFromRunId !== undefined
									? `Nothing to replay from ${params.resumeFromRunId} — every agent runs live.\n`
									: "") +
							`\nYou will be notified when it finishes — do NOT poll or sleep waiting for it.\n` +
							`To iterate, edit the script file and call SubagentWorkflow again with scriptPath.`,
					},
				],
				details: { taskId: runId },
			};
		},
	});

	if (isWorkflowsEnabled()) pi.registerTool(workflowTool);

	/**
	 * Act on {@link decideWorkflowCollision} — the half that needs the host.
	 *
	 * The policy (what counts as a conflict, what a pin changes, whether there is
	 * anything left to withdraw) lives in `workflow/collisions.ts`; this is the
	 * host-facing shell around it: read the registry, warn, and take our tool out
	 * of the active set.
	 *
	 * ## Why this can only happen at session_start
	 *
	 * `getAllTools` throws during extension loading ("Action methods cannot be
	 * called during extension loading"), and load order means a check at
	 * registration time could not see an extension that has not loaded yet. So
	 * the decision cannot gate `registerTool`; it has to undo it. `setActiveTools`
	 * is what makes that real rather than cosmetic — pi rebuilds the system
	 * prompt from the new set, and `session_start` runs before any turn, so the
	 * model never sees a spec we withdrew. A later `_refreshToolRegistry` keeps
	 * the active set it had and only adds names new to the registry, so ours does
	 * not creep back.
	 *
	 * Best-effort and swallowed. A diagnostic that took the session down would be
	 * worse than the collision it reports.
	 */
	let collisionsChecked = false;
	function resolveWorkflowCollisions(ctx: ExtensionContext): void {
		if (collisionsChecked) return;
		collisionsChecked = true;

		const warn = (message: string) => {
			emitDiagnostic(message, { ctx, dedupe: false });
		};

		try {
			if (!isWorkflowsEnabled()) return;

			const verdict = decideWorkflowCollision({
				tools: pi.getAllTools(),
				// Identifies our own registration: this extension does not know its
				// install path, and the description is the one field certainly ours.
				ownDescription: workflowTool.description,
				pinned: isWorkflowsPinned(),
			});
			if (verdict.kind === "none") return;
			if (verdict.kind === "report") {
				warn(verdict.message);
				return;
			}

			workflowsEnabled = false; // not setWorkflowsEnabled: this is not the user pinning it
			widget.update();
			fleet.update();
			warn(verdict.message);

			if (!verdict.withdraw) return;
			const active = pi.getActiveTools();
			if (active.includes(SUBAGENT_TOOL_NAMES.WORKFLOW)) {
				pi.setActiveTools(active.filter((name) => name !== SUBAGENT_TOOL_NAMES.WORKFLOW));
			}
		} catch {
			// getAllTools/setActiveTools are unavailable in some hosts (print mode,
			// RPC). Not being able to check is not a reason to fail the session.
		}
	}

	/**
	 * `--subagents-workflow-file=<path>` — run a script at startup, with no LLM
	 * round-trip deciding whether to call the tool.
	 *
	 * Read here rather than at activation because that is the only place the real
	 * value exists: the host activates extensions first and applies collected CLI
	 * flags second, so `getFlag` during activation returns the registered default
	 * and nothing else. `examples/extensions/ssh.ts` reads its flag from
	 * session_start for exactly this reason.
	 */
	let workflowFlagHandled = false;
	function runWorkflowFlag(ctx: ExtensionContext): void {
		if (workflowFlagHandled) return;
		const flag = pi.getFlag(WORKFLOW_FILE_FLAG);
		if (flag === undefined || flag === false) return;
		workflowFlagHandled = true;

		const report = (message: string, level: "info" | "warning") => {
			emitDiagnostic(message, { level, ctx, dedupe: false });
		};

		if (workflowsClosing) {
			report(WORKFLOW_SHUTDOWN_REFUSAL, "warning");
			return;
		}

		// The flag is the same machinery by another door, so the master switch has
		// to close it too — silently ignoring a flag the user typed would be worse
		// than saying why nothing ran.
		if (!isWorkflowsEnabled()) {
			report(
				`--${WORKFLOW_FILE_FLAG} ignored: workflows are off. Turn them on in /agents → Settings → Workflows, ` +
					'or set `"workflowsEnabled": true` in .pi/subagents.json.',
				"warning",
			);
			return;
		}

		// A bare `--subagents-workflow-file` parses to boolean `true`. Say what was
		// missing rather than reading a file called "true".
		if (typeof flag !== "string" || flag.trim() === "") {
			report(`--${WORKFLOW_FILE_FLAG} needs a path: --${WORKFLOW_FILE_FLAG}=<path>`, "warning");
			return;
		}

		const path = isAbsolute(flag.trim()) ? flag.trim() : join(ctx.cwd, flag.trim());
		let script: string;
		try {
			script = readFileSync(path, "utf-8");
		} catch (err) {
			report(`Could not read ${path}: ${errorMessage(err)}`, "warning");
			return;
		}

		let meta: WorkflowMeta | undefined;
		try {
			meta = extractMeta(script).meta;
		} catch (err) {
			report(errorMessage(err), "warning");
			return;
		}

		const task = createWorkflowTask({ id: workflowRunId(), script, scriptPath: path, meta });
		workflowTasks.set(task.id, task);
		widget.update();
		fleet.update();
		report(`Running workflow ${meta.name}…`, "info");

		// Detached: session_start is awaited by the host, and a workflow can run for
		// minutes — blocking here would hold the whole session's startup.
		detachWorkflowRun(ctx, task, () => {
			// No tool call to attach a result card to, so the card becomes a session
			// entry (same layout), and the outcome is handed to the model as context
			// for its next turn rather than forcing one.
			pi.appendEntry<WorkflowEntryData>(WORKFLOW_ENTRY_TYPE, workflowEntryData(task));
			pi.sendMessage(
				{
					customType: "workflow-result",
					content: formatWorkflowNotification(task),
					display: false,
				},
				{ deliverAs: "nextTurn" },
			);
			widget.update();
			fleet.update();
		});
	}

	registerControlTools({
		pi,
		clock,
		markRead,
		resolveSessionRef,
		isShowCostEnabled,
		formatLifetimeTokens,
		textResult,
		errorResult,
		stopActions,
		registerToolReportingUsage,
		agentTool,
	});

	// ---- /agents interactive menu ----

	// Directory resolution and the frontmatter edits live in agent-file-toggle.ts
	// so they are reachable from tests — this command handler is only registered
	// through `registerCommand`, which every test mocks.

	async function showAgentsMenu(ctx: ExtensionCommandContext) {
		reloadCustomAgents();
		const allNames = getAllTypes();

		// Build select options
		const options: string[] = [];

		// Running agents entry (only if there are active agents)
		const agents = manager.listAgents().filter(isTopLevelAgent);
		if (agents.length > 0) {
			const running = agents.filter((a) => a.status === "running" || a.status === "queued").length;
			const done = agents.filter((a) => a.status === "completed" || a.status === "steered").length;
			options.push(`Running agents (${agents.length}) — ${running} running, ${done} done`);
		}
		// Survivors and workflow runs count too: they are what the chord stops.
		const stoppable = stoppableAgents().length + [...workflowTasks.values()].filter(isLiveWorkflow).length;
		if (stoppable > 0) options.push(`Stop all running (${stoppable})`);

		// Agent types list
		if (allNames.length > 0) {
			options.push(`Agent types (${allNames.length})`);
		}

		// Scheduled jobs entry (always present when scheduler is active)
		if (scheduler.isActive()) {
			const jobCount = scheduler.list().length;
			options.push(`Scheduled jobs (${jobCount})`);
		}

		// Workflow runs, on the same terms as scheduled jobs: shown only when the
		// feature is on, so the menu never advertises something switched off.
		if (isWorkflowsEnabled()) {
			options.push(`Workflows (${workflowTasks.size})`);
		}

		// Actions
		options.push("Create new agent");
		options.push("Settings");

		const noAgentsMsg =
			allNames.length === 0 && agents.length === 0
				? "No agents found. Create specialized subagents that can be delegated to.\n\n" +
					"Each subagent has its own context window, custom system prompt, and specific tools.\n\n" +
					"Try creating: Code Reviewer, Security Auditor, Test Writer, or Documentation Writer.\n\n"
				: "";

		if (noAgentsMsg) {
			await showMenuReport(ctx, "Agents", noAgentsMsg);
		}

		const choice = await ctx.ui.select("Agents", options);
		if (!choice) return;

		if (choice.startsWith("Running agents (")) {
			await showRunningAgents(ctx);
			await showAgentsMenu(ctx);
		} else if (choice.startsWith("Stop all running (")) {
			if (await ctx.ui.confirm("Stop all running", "Stop every running or queued agent and workflow?")) {
				const { agents: stoppedAgents, workflows } = stopAllRunning();
				await showMenuReport(ctx, "Stopped agents", `Stopped ${stoppedAgents} agent(s) and ${workflows} workflow(s).`);
			}
			await showAgentsMenu(ctx);
		} else if (choice.startsWith("Agent types (")) {
			await showAllAgentsList(ctx);
			await showAgentsMenu(ctx);
		} else if (choice.startsWith("Scheduled jobs (")) {
			await showSchedulesMenu(ctx, scheduler);
			await showAgentsMenu(ctx);
		} else if (choice.startsWith("Workflows (")) {
			await showWorkflowsMenu(ctx, workflowMenuDeps);
			await showAgentsMenu(ctx);
		} else if (choice === "Create new agent") {
			await showCreateWizard(ctx);
		} else if (choice === "Settings") {
			await showSettings(ctx);
			await showAgentsMenu(ctx);
		}
	}

	/**
	 * The package that provided an agent, for display only. Undefined for every
	 * other source, and for a package path no currently-admitted package owns —
	 * which is what a stale `sourcePath` looks like after the gate narrows.
	 */
	function packageNameOf(cfg: AgentConfig | undefined): string | undefined {
		if (cfg?.source !== "package" || !cfg.sourcePath) return undefined;
		return packageNameForPath(cfg.sourcePath, process.cwd(), "agents", { homeDir: options.homeDir });
	}

	async function showAllAgentsList(ctx: ExtensionCommandContext) {
		const allNames = getAllTypes();
		if (allNames.length === 0) {
			await showMenuReport(ctx, "Agents", "No agents.");
			return;
		}

		const configs = allNames.map((name) => getAgentConfig(name));

		// One row per agent (name in the left column, model on the right); the
		// full description renders below the highlighted row via SettingsList,
		// exactly like the Settings menu — so long descriptions never wrap the list.
		// A package agent's description is prefixed with the package that provided
		// it: the `▪` badge says a package won, not which one.
		const items: SettingItem[] = allNames.map((name, i) => {
			const cfg = configs[i];
			const model = explainModel({
				homeDir: options.homeDir,
				agentType: name,
				definitionModel: cfg?.model,
				parentModel: ctx.model,
				registry: ctx.modelRegistry,
				cwd: ctx.cwd,
			}).summary;
			return {
				id: name,
				label: `${sourceIndicator(cfg)}${name}`,
				currentValue: model,
				description: rowDescription(name, cfg, packageNameOf(cfg)),
				// Single-value list so Enter "activates" the row (fires onChange with the
				// agent's id) without offering anything to actually cycle.
				values: [model],
			};
		});

		const legend = sourceLegend(configs);

		const selected = await ctx.ui.custom<string | undefined>((_tui, _theme, _kb, done) => {
			const slTheme = getSettingsListTheme();
			const list = new SettingsList(
				items,
				Math.min(items.length, 12),
				slTheme,
				(id) => done(id), // Enter/Space on a row → return that agent's name
				() => done(undefined), // Esc → cancel
			);
			const container = new Container();
			container.addChild(new Text("Agent types", 0, 0));
			if (legend) container.addChild(new Text(slTheme.hint(legend), 0, 0));
			container.addChild(new Spacer(1));
			container.addChild(list);
			return {
				render: (w: number) => container.render(w),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => list.handleInput?.(data),
			};
		});

		const cfg = selected ? getAgentConfig(selected) : undefined;
		if (selected && cfg) {
			await showAgentDetail(ctx, selected, cfg);
			await showAllAgentsList(ctx);
		}
	}

	async function showRunningAgents(ctx: ExtensionCommandContext) {
		const agents = manager.listAgents().filter(isTopLevelAgent);
		if (agents.length === 0) {
			await showMenuReport(ctx, "Running agents", "No agents.");
			return;
		}

		// Numbered + item-paired. Two same-type agents spawned together with the
		// same description render identically here, and resolving the choice by
		// string match would open whichever came first.
		const record = await selectItem(ctx.ui, "Running agents", agents, (a) => {
			const dn = getDisplayName(a.type);
			const dur = formatDuration(a.startedAt, a.completedAt, clock.now());
			return `${dn} (${a.description}) · ${a.toolUses} tools · ${a.status} · ${dur}`;
		});
		if (!record) return;

		await viewAgentConversation(ctx, record);
		// Back-navigation: re-show the list
		await showRunningAgents(ctx);
	}

	async function viewAgentConversation(ctx: ExtensionCommandContext, record: AgentRecord) {
		if (!record.session) {
			await showMenuReport(
				ctx,
				"Agent session",
				`Agent is ${record.status === "queued" ? "queued" : "expired"} — no session available.`,
			);
			return;
		}

		const session = record.session;
		const activity = agentActivity.get(record.id);
		let overlayOptions = getConversationOverlayOptions({ mode: "regular" });

		await ctx.ui.custom<undefined>(
			(tui, theme, keybindings, done) => {
				overlayOptions = getConversationOverlayOptions(tui);
				return new ConversationViewer(
					tui,
					session,
					record,
					activity,
					theme,
					done,
					() => {
						// The viewer offers stop only while the agent is running or queued, which `abort` always honours.
						manager.abort(record.id);
						ctx.ui.notify(`Stopped "${record.description}".`, "info");
					},
					keybindings,
					(message: string) => manager.steer(record.id, message),
					showCost,
					getViewerMarkdown,
					(mode) => chooseViewerMarkdown(mode, ctx),
					getFullscreenScrollbar(),
					backgroundActionFor(record, (message) => ctx.ui.notify(message, "info")),
					clock,
				);
			},
			{
				overlay: true,
				overlayOptions: () => overlayOptions,
			},
		);
	}

	async function showMenuReport(ctx: ExtensionCommandContext, title: string, body: string): Promise<void> {
		const inspector = openInspector(pi, ctx, { title, body });
		if (inspector) await inspector.closed;
		else ctx.ui.notify(body, "info");
	}

	async function showAgentDetail(ctx: ExtensionCommandContext, name: string, cfg: AgentConfig) {
		const isPackage = cfg.source === "package";
		const file = locateAgentFile(name, cfg.sourcePath, undefined, cfg.source);
		const isDefault = cfg.isDefault === true;
		const disabled = cfg.enabled === false;

		let menuOptions: string[];
		if (isPackage) {
			// Read-only: nothing here may write inside pi's install root. `Disable`
			// still appears because it writes a *local* stub that shadows the package
			// agent, and `Enable` never does — a package agent that reads as disabled
			// was disabled by its own author's `enabled: false`, which only the
			// package can take back. Eject is the way out of that: the copy it writes
			// carries no `enabled:` line, so the ejected agent is on.
			menuOptions = disabled ? ["Eject (export as .md)", "Back"] : ["Eject (export as .md)", "Disable", "Back"];
		} else if (disabled && file) {
			// Disabled agent with a file — offer Enable. Never a built-in: a built-in is only ever
			// disabled by the very file that replaces it, which makes the entry a user definition.
			menuOptions = ["Enable", "Edit", "Delete", "Back"];
		} else if (isDefault && !file) {
			// Default agent with no .md override
			menuOptions = ["Eject (export as .md)", "Disable", "Back"];
		} else if (isDefault && file) {
			// Default agent with .md override (ejected)
			menuOptions = ["Edit", "Disable", "Reset to default", "Delete", "Back"];
		} else {
			// User-defined agent
			menuOptions = ["Edit", "Disable", "Delete", "Back"];
		}

		menuOptions.splice(menuOptions.length - 1, 0, "Explain model");

		// Name the package in the title: this menu's options are the read-only set,
		// and "which package do I have to uninstall or allowlist away" is the
		// question they raise.
		const pkgName = packageNameOf(cfg);
		const choice = await ctx.ui.select(pkgName ? `${name} — ${pkgName}` : name, menuOptions);
		if (!choice || choice === "Back") return;

		if (choice === "Explain model") {
			await showMenuReport(
				ctx,
				"Model explanation",
				explainModel({
					homeDir: options.homeDir,
					agentType: name,
					definitionModel: cfg.model,
					parentModel: ctx.model,
					registry: ctx.modelRegistry,
					cwd: ctx.cwd,
				}).text,
			);
		} else if (choice === "Edit" && file) {
			const content = readFileSync(file.path, "utf-8");
			const edited = await ctx.ui.editor(`Edit ${name}`, content);
			if (edited !== undefined && edited !== content) {
				const { writeFileSync } = await import("node:fs");
				writeFileSync(file.path, edited, "utf-8");
				reloadCustomAgents();
				await showMenuReport(ctx, "Agent updated", `Updated ${file.path}`);
			}
		} else if (choice === "Delete") {
			if (file) {
				const confirmed = await ctx.ui.confirm("Delete agent", `Delete ${name} from ${file.location} (${file.path})?`);
				if (confirmed) {
					unlinkSync(file.path);
					reloadCustomAgents();
					await showMenuReport(ctx, "Agent deleted", `Deleted ${file.path}`);
				}
			}
		} else if (choice === "Reset to default" && file) {
			const confirmed = await ctx.ui.confirm(
				"Reset to default",
				`Delete override ${file.path} and restore embedded default?`,
			);
			if (confirmed) {
				unlinkSync(file.path);
				reloadCustomAgents();
				await showMenuReport(ctx, "Agent restored", `Restored default ${name}`);
			}
		} else if (choice.startsWith("Eject")) {
			await ejectAgent(ctx, name, cfg);
		} else if (choice === "Disable") {
			await disableAgent(ctx, name);
		} else if (choice === "Enable") {
			await enableAgent(ctx, name);
		}
	}

	/** Eject a default agent: write its embedded config as a .md file. */
	async function ejectAgent(ctx: ExtensionCommandContext, name: string, cfg: AgentConfig) {
		const location = await ctx.ui.select("Choose location", [
			"Project (.pi/agents/)",
			`Personal (${personalAgentsDir()})`,
		]);
		if (!location) return;

		const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();
		mkdirSync(targetDir, { recursive: true });

		const targetPath = join(targetDir, `${name}.md`);
		if (existsSync(targetPath)) {
			const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`);
			if (!overwrite) return;
		}

		const content = serializeAgentFile(cfg);

		const { writeFileSync } = await import("node:fs");
		writeFileSync(targetPath, content, "utf-8");
		reloadCustomAgents();
		await showMenuReport(ctx, "Agent ejected", `Ejected ${name} to ${targetPath}`);
	}

	/** Disable an agent: set enabled: false in its .md file, or create a stub for built-in defaults. */
	async function disableAgent(ctx: ExtensionCommandContext, name: string) {
		const cfg = getAgentConfig(name);
		// `locateAgentFile` refuses a package agent's own path, so this is either the
		// local stub already shadowing it or nothing — never a file inside pi's
		// install root. An unshadowed package agent therefore falls to the stub
		// branch below, which writes `enabled: false` at project or personal scope.
		const file = locateAgentFile(name, cfg?.sourcePath, undefined, cfg?.source);
		if (file) {
			// Existing file — set enabled: false in frontmatter (idempotent)
			const content = readFileSync(file.path, "utf-8");
			const { content: updated, outcome } = disableInContent(content);
			if (outcome === "already-disabled") {
				await showMenuReport(ctx, "Agent disabled", `${name} is already disabled.`);
				return;
			}
			if (outcome === "no-frontmatter") {
				// Nothing to edit — say so rather than rewriting the file unchanged and
				// reporting success for a change that never happened.
				ctx.ui.notify(`Cannot disable ${name}: ${file.path} has no frontmatter block.`, "error");
				return;
			}
			const { writeFileSync } = await import("node:fs");
			writeFileSync(file.path, updated, "utf-8");
			reloadCustomAgents();
			await showMenuReport(ctx, "Agent disabled", `Disabled ${name} (${file.path})`);
			return;
		}

		// No editable file (a built-in default, or a package-provided agent) —
		// create a stub that shadows it.
		const location = await ctx.ui.select("Choose location", [
			"Project (.pi/agents/)",
			`Personal (${personalAgentsDir()})`,
		]);
		if (!location) return;

		const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();
		mkdirSync(targetDir, { recursive: true });

		const targetPath = join(targetDir, `${name}.md`);
		const { writeFileSync } = await import("node:fs");
		writeFileSync(targetPath, "---\nenabled: false\n---\n", "utf-8");
		reloadCustomAgents();
		await showMenuReport(ctx, "Agent disabled", `Disabled ${name} (${targetPath})`);
	}

	/** Enable a disabled agent by removing enabled: false from its frontmatter. */
	async function enableAgent(ctx: ExtensionCommandContext, name: string) {
		const cfg = getAgentConfig(name);
		const file = locateAgentFile(name, cfg?.sourcePath, undefined, cfg?.source);
		if (!file) return;

		const content = readFileSync(file.path, "utf-8");
		const { content: updated, changed } = enableInContent(content);
		if (!changed && !isEmptyStub(updated)) {
			// The file carries no `enabled: false` to remove, so it was never disabled
			// by us — reporting success here would hide a no-op.
			await showMenuReport(ctx, "Agent enabled", `${name} is not disabled in ${file.path}.`);
			return;
		}
		const { writeFileSync } = await import("node:fs");

		// If the file was just a stub ("---\n---\n"), delete it to restore the built-in default
		if (isEmptyStub(updated)) {
			unlinkSync(file.path);
			reloadCustomAgents();
			await showMenuReport(ctx, "Agent enabled", `Enabled ${name} (removed ${file.path})`);
		} else {
			writeFileSync(file.path, updated, "utf-8");
			reloadCustomAgents();
			await showMenuReport(ctx, "Agent enabled", `Enabled ${name} (${file.path})`);
		}
	}

	async function showCreateWizard(ctx: ExtensionCommandContext) {
		const location = await ctx.ui.select("Choose location", [
			"Project (.pi/agents/)",
			`Personal (${personalAgentsDir()})`,
		]);
		if (!location) return;

		const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();

		const method = await ctx.ui.select("Creation method", [
			"Generate with Claude (recommended)",
			"Manual configuration",
		]);
		if (!method) return;

		if (method.startsWith("Generate")) {
			await showGenerateWizard(ctx, targetDir);
		} else {
			await showManualWizard(ctx, targetDir);
		}
	}

	async function showGenerateWizard(ctx: ExtensionCommandContext, targetDir: string) {
		const description = await ctx.ui.input("Describe what this agent should do");
		if (!description) return;

		const name = await ctx.ui.input("Agent name (filename, no spaces)");
		if (!name) return;

		mkdirSync(targetDir, { recursive: true });

		const targetPath = join(targetDir, `${name}.md`);
		if (existsSync(targetPath)) {
			const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`);
			if (!overwrite) return;
		}

		ctx.ui.notify("Generating agent definition...", "info");

		const generatePrompt = `Create a custom pi sub-agent definition file based on this description: "${description}"

Write a markdown file to: ${targetPath}

The file format is a markdown file with YAML frontmatter and a system prompt body:

\`\`\`markdown
---
description: <one-line description shown in UI>
color: <optional agent name badge color: red, blue, green, yellow, purple, orange, pink, cyan, an Agency Agents alias, or quoted "#RRGGBB">
tools: <comma-separated built-in tools: read, bash, edit, write, grep, find, ls. Use "none" for no tools. Omit for all tools>
model: <optional model as "provider/modelId", e.g. "anthropic/claude-haiku-4-5". Omit to inherit parent model>
thinking: <optional thinking level: ${THINKING_LEVELS.join(", ")}. Omit to inherit>
max_turns: <optional max agentic turns. 0 or omit for unlimited (default)>
prompt_mode: <"replace" (body IS the full system prompt) or "append" (body is appended to default prompt). Default: replace>
extensions: <true (inherit all MCP/extension tools), false (none), or comma-separated names. Default: true>
skills: <true (inherit all), false (none), or comma-separated skill names to preload into prompt. Default: true>
disallowed_tools: <comma-separated tool names to block, even if otherwise available. Omit for none>
inherit_context: <true to fork parent conversation into agent so it sees chat history. Default: false>
run_in_background: <pin this agent to background (true) or foreground (false). Omit to follow the backgroundByDefault setting, which is background>
output_transcript: <false to write no transcript file or path for this agent. Independent of persist_session. Default: true>
isolated: <true for no extension/MCP tools, only built-in tools. Default: false>
memory: <"user" (global), "project" (per-project), or "local" (gitignored per-project) for persistent memory. Omit for none>${
			// Offering the field on a project that turned worktrees off would bake a
			// request that is refused at spawn time into a file that outlives the
			// session — the #231 pathology (models fill the fields they are shown)
			// one layer up. Built per invocation, so this read is live.
			isWorktreeIsolationEnabled()
				? `\nisolation: <"worktree" to run in isolated git worktree; "off" to refuse one even when the caller asks. Omit for normal>`
				: ""
		}
---

<system prompt body — instructions for the agent>
\`\`\`

Guidelines for choosing settings:
- For read-only tasks (review, analysis): tools: read, bash, grep, find, ls
- For code modification tasks: include edit, write
- Use prompt_mode: append if the agent should keep the default system prompt and add specialization on top
- Use prompt_mode: replace for fully custom agents with their own personality/instructions
- Set inherit_context: true if the agent needs to know what was discussed in the parent conversation
- Set isolated: true if the agent should NOT have access to MCP servers or other extensions
- Set output_transcript: false to skip writing this agent's transcript; this alone doesn't keep the run off disk (persist_session, isolation: worktree commits, and memory still write) — set those too if that's the goal
- Only include frontmatter fields that differ from defaults — omit fields where the default is fine

Write the file using the write tool. Only write the file, nothing else.`;

		const { record } = await manager.spawnAndWait(pi, ctx, "general-purpose", generatePrompt, {
			description: `Generate ${name} agent`,
			maxTurns: 5,
			// Exempt from maxConcurrentForeground. This runs from a modal wizard, not
			// a tool call: it passes no signal, and Esc in `ctx.ui` never reaches the
			// manager — so a user waiting behind a full pool would have no way to
			// cancel at all. It is also one human action that cannot fan out, which
			// is what the limit exists to bound. It still counts once started.
			bypassQueue: true,
		});

		if (record.status === "error") {
			ctx.ui.notify(`Generation failed: ${record.error}`, "warning");
			return;
		}

		reloadCustomAgents();

		if (existsSync(targetPath)) {
			await showMenuReport(ctx, "Agent created", `Created ${targetPath}`);
		} else {
			ctx.ui.notify("Agent generation completed but file was not created. Check the agent output.", "warning");
		}
	}

	async function showManualWizard(ctx: ExtensionCommandContext, targetDir: string) {
		// 1. Name
		const name = await ctx.ui.input("Agent name (filename, no spaces)");
		if (!name) return;

		// 2. Description
		const description = await ctx.ui.input("Description (one line)");
		if (!description) return;

		// 3. Tools
		const toolChoice = await ctx.ui.select("Tools", [
			"all",
			"none",
			"read-only (read, bash, grep, find, ls)",
			"custom...",
		]);
		if (!toolChoice) return;

		let tools: string;
		if (toolChoice === "all") {
			tools = BUILTIN_TOOL_NAMES.join(", ");
		} else if (toolChoice === "none") {
			tools = "none";
		} else if (toolChoice.startsWith("read-only")) {
			tools = "read, bash, grep, find, ls";
		} else {
			const customTools = await ctx.ui.input("Tools (comma-separated)", BUILTIN_TOOL_NAMES.join(", "));
			if (!customTools) return;
			tools = customTools;
		}

		// 4. Model
		const modelChoice = await ctx.ui.select("Model", [
			"inherit (parent model)",
			"haiku",
			"sonnet",
			"opus",
			"custom...",
		]);
		if (!modelChoice) return;

		let model: string | undefined;
		if (modelChoice === "haiku") model = "anthropic/claude-haiku-4-5";
		else if (modelChoice === "sonnet") model = "anthropic/claude-sonnet-4-6";
		else if (modelChoice === "opus") model = "anthropic/claude-opus-4-6";
		else if (modelChoice === "custom...") {
			// A blank answer writes no `model:` line, exactly as no answer does.
			model = await ctx.ui.input("Model (provider/modelId)");
		}

		// 5. Thinking
		// "inherit" is a UI-only pseudo-choice (omit the field); the rest mirror pi.
		const thinkingChoice = await ctx.ui.select("Thinking level", ["inherit", ...THINKING_LEVELS]);
		if (!thinkingChoice) return;

		// 6. System prompt
		const systemPrompt = await ctx.ui.editor("System prompt", "");
		if (systemPrompt === undefined) return;

		const content = buildNewAgentFile({
			description,
			tools,
			model,
			thinking: thinkingChoice === "inherit" ? undefined : thinkingChoice,
			systemPrompt,
		});

		mkdirSync(targetDir, { recursive: true });
		const targetPath = join(targetDir, `${name}.md`);

		if (existsSync(targetPath)) {
			const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`);
			if (!overwrite) return;
		}

		const { writeFileSync } = await import("node:fs");
		writeFileSync(targetPath, content, "utf-8");
		reloadCustomAgents();
		await showMenuReport(ctx, "Agent created", `Created ${targetPath}`);
	}

	/**
	 * Every settings mutation writes this WHOLE object back to disk, so a field
	 * missing here is erased from the user's subagents.json the next time they
	 * toggle something unrelated. `SubagentsSettings` has every field optional,
	 * so a `: SubagentsSettings` return annotation would let a newly-added setting
	 * be forgotten here and still type-check. `satisfies` instead: it still checks
	 * each value's type and rejects a mistyped key, but leaves the return type
	 * inferred so `_NoMissingSettingsKeys` below can check completeness.
	 */
	function snapshotSettings() {
		return {
			maxConcurrent: manager.getMaxConcurrent(),
			// 0 = unlimited, and the default — see SubagentsSettings.
			maxConcurrentForeground: manager.getMaxConcurrentForeground(),
			// 0 = unlimited — per SubagentsSettings.defaultMaxTurns docstring and
			// normalizeMaxTurns() in agent-runner.ts (which maps 0 → undefined).
			defaultMaxTurns: getDefaultMaxTurns() ?? 0,
			graceTurns: getGraceTurns(),
			notificationResultChars,
			defaultJoinMode: getDefaultJoinMode(),
			backgroundByDefault: getBackgroundByDefault(),
			schedulingEnabled: isSchedulingEnabled(),
			scopeModels: isScopeModelsEnabled(),
			disableDefaultAgents: isDefaultsDisabled(),
			toolDescriptionMode: getToolDescriptionMode(),
			fleetView: isFleetViewEnabled(),
			agentMentions: getAgentMentionMode(),
			rememberAgents: getRememberAgents(),
			widgetMode: getWidgetMode(),
			outputTranscript: getOutputTranscriptDefault(),
			worktreeIsolation: isWorktreeIsolationEnabled(),
			// The user's answer, not the effective one. A stand-down for another
			// extension's workflow tool is scoped to the session it was detected in;
			// writing it here would let an unrelated settings change three menus away
			// freeze it into the file as an explicit `false`, which then survives
			// uninstalling the extension it was deferring to. undefined is dropped by
			// JSON.stringify, so unset stays unset — same reasoning as
			// `fallbackSubagent` below.
			workflowsEnabled: isWorkflowsPinned() ? isWorkflowsEnabled() : undefined,
			maxSubagentDepth: getMaxSubagentDepth(),
			// Deliberately NOT `?? "general-purpose"`: every settings change writes the
			// whole snapshot, and materializing the implicit default would turn it into
			// explicit configuration — which then fails loudly if general-purpose later
			// goes away. undefined is dropped by JSON.stringify.
			fallbackSubagent: getFallbackSubagent(),
			// Global-only (see loadSettings): never written into the project file.
			maxActiveSubagents: undefined,
			nestedSubagentReserve: undefined,
			modelAliases: undefined,
			modelTiers: undefined,
			modelResolution: undefined,
			agentModels: undefined,
			reportUsage: isReportUsageEnabled(),
			showCost: isShowCostEnabled(),
			showModel: isShowModelEnabled(),
			viewerMarkdown: getViewerMarkdown(),
			packageAgents: getPackageAgentsGate(),
			packageWorkflows: getPackageWorkflowsGate(),
		} satisfies SubagentsSettings;
	}

	// Compile-time completeness guard for snapshotSettings(). If a field is added
	// to SubagentsSettings and not mirrored above, this Exclude is non-empty and
	// fails to satisfy `never` — turning a silent settings-erasure bug into a
	// typecheck error. `npm run typecheck` runs in CI.
	type _NoMissingSettingsKeys =
		Exclude<keyof SubagentsSettings, keyof ReturnType<typeof snapshotSettings>> extends never
			? true
			: ["snapshotSettings() is missing a SubagentsSettings key"];
	const _settingsSnapshotIsComplete: _NoMissingSettingsKeys = true;
	void _settingsSnapshotIsComplete;

	/**
	 * Whether a package gate lets anything through. `undefined` is the unset
	 * default and reads as `true`; an empty allowlist matches nothing, like
	 * `false`.
	 */
	function gateAdmitsAnything(gate: ReturnType<typeof getPackageAgentsGate>): boolean {
		if (gate === undefined || gate === true) return true;
		if (gate === false) return false;
		return gate.length > 0;
	}

	/**
	 * Settings-row description for a package gate, naming the configured allowlist
	 * when there is one. The row itself is on/off — an allowlist is hand-written in
	 * `subagents.json` — so the description is the only place it is visible, and a
	 * user about to toggle the row can see what they are about to replace.
	 */
	function describeGateSetting(gate: ReturnType<typeof getPackageAgentsGate>, base: string): string {
		if (!Array.isArray(gate)) return base;
		return gate.length > 0
			? `${base} Currently limited to: ${gate.join(", ")}.`
			: `${base} Currently limited to an empty list, so nothing loads.`;
	}

	const NUMERIC_IDS = new Set([
		"maxConcurrent",
		"maxConcurrentForeground",
		"defaultMaxTurns",
		"graceTurns",
		"maxSubagentDepth",
		"notificationResultChars",
	]);

	async function showSettings(ctx: ExtensionCommandContext) {
		function buildItems(): SettingItem[] {
			const mc = manager.getMaxConcurrent();
			const mcf = manager.getMaxConcurrentForeground();
			const dmt = getDefaultMaxTurns() ?? 0;
			const gt = getGraceTurns();
			const msd = getMaxSubagentDepth();
			// Label what unset actually does — it targets general-purpose even when
			// that is unregistered (the permissive hardcoded tier), so showing "none"
			// there would advertise strict dispatch for the most permissive state.
			// `values` still offers only resolvable targets, so the user cannot
			// persist a fallback that would hard-error on every dispatch.
			const fallbackValue = getFallbackSubagent() ?? "general-purpose";
			const fallbackValues = [...new Set([...getAvailableTypes(), NO_FALLBACK])];

			return [
				{
					id: "maxConcurrent",
					label: "Max concurrency",
					description: "Max concurrent background agents (Enter to type)",
					currentValue: String(mc),
					values: [String(mc)],
				},
				{
					id: "maxConcurrentForeground",
					label: "Max foreground concurrency",
					description: "Max concurrent foreground (blocking) agents (0 = unlimited, Enter to type)",
					currentValue: String(mcf),
					values: [String(mcf)],
				},
				{
					id: "defaultMaxTurns",
					label: "Default max turns",
					description: "Default max turns before wrap-up (0 = unlimited, Enter to type)",
					currentValue: String(dmt),
					values: [String(dmt)],
				},
				{
					id: "graceTurns",
					label: "Grace turns",
					description: "Grace turns after wrap-up steer (Enter to type)",
					currentValue: String(gt),
					values: [String(gt)],
				},
				{
					id: "maxSubagentDepth",
					label: "Nested depth",
					description: "Hard cap on nested delegation — main is 0, its subagents 1 (0/1 = nesting off, Enter to type)",
					currentValue: String(msd),
					values: [String(msd)],
				},
				{
					id: "notificationResultChars",
					label: "Notice result chars",
					description: "Result characters a completion notice carries per agent (0 = 500-char preview, Enter to type)",
					currentValue: String(notificationResultChars),
					values: [String(notificationResultChars)],
				},
				{
					id: "joinMode",
					label: "Join mode",
					description:
						"smart = single spawns report immediately, multi-spawn turns batch into one wakeup; group = batch every turn; async = always individual",
					currentValue: getDefaultJoinMode(),
					values: ["smart", "group", "async"],
				},
				{
					id: "backgroundByDefault",
					label: "Background by default",
					description: "An Agent call that doesn't say runs detached (off = blocks the turn and returns inline)",
					currentValue: getBackgroundByDefault() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "schedulingEnabled",
					label: "Scheduling",
					description:
						"Schedule subagent feature (off removes `schedule` param from Agent tool spec on next pi session)",
					currentValue: isSchedulingEnabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "workflowsEnabled",
					label: "Workflows",
					description:
						"Scripted workflows, on unless another extension provides a workflow tool " +
						"(off keeps the SubagentWorkflow tool out of the tool spec; applies on next pi session)",
					currentValue: isWorkflowsEnabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "packageAgents",
					label: "Package agents",
					description: describeGateSetting(
						getPackageAgentsGate(),
						"Load agents declared by installed pi packages (`pi.subagents.agents` in their package.json). " +
							"They rank below your global and project agents, so a same-named local file always wins.",
					),
					currentValue: gateAdmitsAnything(getPackageAgentsGate()) ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "packageWorkflows",
					label: "Package workflows",
					description: describeGateSetting(
						getPackageWorkflowsGate(),
						"Resolve saved workflow names against scripts declared by installed pi packages " +
							"(`pi.subagents.workflows`). Searched last, after your project, workspace and personal directories.",
					),
					currentValue: gateAdmitsAnything(getPackageWorkflowsGate()) ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "scopeModels",
					label: "Scope models",
					description: "Validate subagent models against scoped models (/scoped-models)",
					currentValue: isScopeModelsEnabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "disableDefaultAgents",
					label: "Disable defaults",
					description: "Hide built-in agents (general-purpose, Explore, Plan) — custom agents are unaffected",
					currentValue: isDefaultsDisabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "fallbackSubagent",
					label: "Fallback agent",
					description: `Agent used when subagent_type is unknown, disabled, or ambiguous; "${NO_FALLBACK}" rejects the call instead (strict dispatch)`,
					currentValue: fallbackValue,
					values: fallbackValues,
				},
				{
					id: "outputTranscript",
					label: "Output transcript",
					description:
						"Write each subagent's .output transcript by default. A custom agent's output_transcript frontmatter overrides this.",
					currentValue: getOutputTranscriptDefault() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "worktreeIsolation",
					label: "Worktree isolation",
					description:
						"Allow isolation: worktree to copy the repo. Off refuses worktrees on every path immediately — for repos where a copy costs too much time or disk — and drops the `isolation` param from the Agent tool spec on next pi session.",
					currentValue: isWorktreeIsolationEnabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "reportUsage",
					label: "Report usage to session",
					description:
						"Add subagent tokens and cost to this session's own totals, so pi's footer and /cost stop reading a delegating session as nearly free. Reported on the next tool result (agents that finish in the background are counted on the one after). Context-window % is unaffected.",
					currentValue: isReportUsageEnabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "showCost",
					label: "Show cost",
					description:
						"Show an estimated `~$0.0042` beside subagent token counts in the widget, fleet view, results and notifications. Priced by pi from the model's rates — omitted entirely for a model it has no rates for.",
					currentValue: isShowCostEnabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "showModel",
					label: "Show model",
					description:
						"Name the model driving each agent, and the thinking level it is running at, on the widget's running rows. The Agent tool result and the conversation viewer show the pair either way — this adds it to the widget, where the row is already dense.",
					currentValue: isShowModelEnabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "viewerMarkdown",
					label: "Viewer markdown",
					description:
						"How much of the conversation viewer renders as Markdown. assistant = assistant text only (default); all = tool results too, for tools that emit Markdown — accepting that a Markdown pass over a diff or a log eats `#` comments, swallows a `---` line and re-fences indented output; off = everything verbatim. `m` in the viewer cycles the same setting (footer: raw / md / md+).",
					currentValue: getViewerMarkdown(),
					values: ["off", "assistant", "all"],
				},
				{
					id: "fleetView",
					label: "Fleet view",
					description: "Claude Code-style main+subagents list below the editor (↓/← to navigate, Enter to view)",
					currentValue: isFleetViewEnabled() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "agentMentions",
					label: "Agent mentions",
					description:
						"Route `@handle message` at the prompt to that agent. model = an off-screen clone of this conversation calls the Agent tool, so the agent gets a context-written prompt, a transcript and per-tool detail, and the chat stays clean; direct = started here from your text, no model call. Messaging and resuming are direct either way.",
					currentValue: getAgentMentionMode(),
					values: ["model", "direct", "off"],
				},
				{
					id: "rememberAgents",
					label: "Remember agents",
					description:
						"Persist subagent sessions so `@handle` can resume one long after it finished (they also appear in /resume)",
					currentValue: getRememberAgents() ? "on" : "off",
					values: ["on", "off"],
				},
				{
					id: "widgetMode",
					label: "Widget",
					description:
						"Above-editor agent widget: all = every agent; background = hide foreground (they already render inline); off = hide the widget.",
					currentValue: getWidgetMode(),
					values: ["all", "background", "off"],
				},
				{
					id: "toolDescriptionMode",
					label: "Tool description",
					description:
						"Agent tool description sent to the LLM: full (rich, default), compact (~75% fewer tokens, for small/local models), or custom (.pi/agent-tool-description.md with {{placeholders}})",
					currentValue: getToolDescriptionMode(),
					values: ["full", "compact", "custom"],
				},
			];
		}

		function applyValue(id: string, value: string) {
			if (id === "maxConcurrent") {
				const n = parseInt(value, 10);
				if (n >= 1) {
					manager.setMaxConcurrent(n);
					notifyApplied(ctx, `Max concurrency set to ${n}`);
				}
			} else if (id === "maxConcurrentForeground") {
				// 0 is meaningful here, unlike maxConcurrent above: it means unlimited.
				const n = parseInt(value, 10);
				if (n >= 0) {
					manager.setMaxConcurrentForeground(n);
					notifyApplied(
						ctx,
						n === 0 ? "Max foreground concurrency set to unlimited" : `Max foreground concurrency set to ${n}`,
					);
				}
			} else if (id === "defaultMaxTurns") {
				const n = parseInt(value, 10);
				if (n === 0) {
					setDefaultMaxTurns(undefined);
					notifyApplied(ctx, "Default max turns set to unlimited");
				} else if (n >= 1) {
					setDefaultMaxTurns(n);
					notifyApplied(ctx, `Default max turns set to ${n}`);
				}
			} else if (id === "graceTurns") {
				const n = parseInt(value, 10);
				if (n >= 1) {
					setGraceTurns(n);
					notifyApplied(ctx, `Grace turns set to ${n}`);
				}
			} else if (id === "notificationResultChars") {
				const n = parseInt(value, 10);
				if (n >= 0 && n <= NOTIFICATION_RESULT_CHARS_CEILING) {
					notificationResultChars = n;
					notifyApplied(
						ctx,
						n === 0
							? "Completion notices carry a 500-char preview"
							: `Completion notices carry up to ${n} result chars per agent`,
					);
				}
			} else if (id === "maxSubagentDepth") {
				const n = parseInt(value, 10);
				if (n >= 0) {
					setMaxSubagentDepth(n);
					notifyApplied(
						ctx,
						n <= 1 ? "Nested delegation disabled" : `Nested depth set to ${n}. Applies to agents started from now on.`,
					);
				}
			} else if (id === "joinMode") {
				setDefaultJoinMode(value as JoinMode);
				notifyApplied(ctx, `Default join mode set to ${value}`);
			} else if (id === "backgroundByDefault") {
				const enabled = value === "on";
				setBackgroundByDefault(enabled);
				notifyApplied(
					ctx,
					enabled
						? "Agent calls run in the background unless they pass run_in_background: false"
						: "Agent calls block and return inline unless they pass run_in_background: true",
				);
			} else if (id === "schedulingEnabled") {
				const enabled = value === "on";
				if (enabled === isSchedulingEnabled()) {
					ctx.ui.notify(`Scheduling already ${enabled ? "enabled" : "disabled"}.`, "info");
				} else {
					setSchedulingEnabled(enabled);
					if (!enabled) scheduler.stop(); // immediate kill — outstanding fires stop ticking
					notifyApplied(
						ctx,
						`Scheduling ${enabled ? "enabled" : "disabled"}. Tool spec change takes effect on next pi session.`,
					);
				}
			} else if (id === "workflowsEnabled") {
				const enabled = value === "on";
				if (enabled === isWorkflowsEnabled()) {
					ctx.ui.notify(`Workflows already ${enabled ? "enabled" : "disabled"}.`, "info");
				} else {
					setWorkflowsEnabled(enabled);
					// Runs already in flight keep going: the switch governs whether the
					// tool is offered, and killing live agents on a settings toggle would
					// lose work the user never asked to discard.
					notifyApplied(
						ctx,
						`Workflows ${enabled ? "enabled" : "disabled"}. Tool spec change takes effect on next pi session.`,
					);
				}
			} else if (id === "scopeModels") {
				const enabled = value === "on";
				setScopeModelsEnabled(enabled);
				notifyApplied(ctx, `Scope models ${enabled ? "enabled" : "disabled"}`);
			} else if (id === "disableDefaultAgents") {
				const enabled = value === "on";
				setDisableDefaultAgents(enabled);
				notifyApplied(
					ctx,
					`Default agents ${enabled ? "disabled" : "enabled"}. Tool spec change takes effect on next pi session.`,
				);
			} else if (id === "fallbackSubagent") {
				setFallbackSubagent(value);
				notifyApplied(
					ctx,
					value === NO_FALLBACK
						? "Unknown or disabled agent types will now be rejected"
						: `Unknown agent types will fall back to ${value}`,
				);
			} else if (id === "outputTranscript") {
				const enabled = value === "on";
				setOutputTranscriptDefault(enabled);
				notifyApplied(ctx, `Output transcript ${enabled ? "enabled" : "disabled"} by default`);
			} else if (id === "worktreeIsolation") {
				const enabled = value === "on";
				setWorktreeIsolationEnabled(enabled);
				// The refusal is live, but the tool schema is built at registration, so
				// the isolation parameter only appears/disappears next session.
				notifyApplied(
					ctx,
					`Worktree isolation ${enabled ? "enabled" : "disabled"}. Tool parameter updates on next pi session.`,
				);
			} else if (id === "packageAgents" || id === "packageWorkflows") {
				const enabled = value === "on";
				const isAgents = id === "packageAgents";
				const previous = isAgents ? getPackageAgentsGate() : getPackageWorkflowsGate();
				(isAgents ? setPackageAgentsGate : setPackageWorkflowsGate)(enabled);
				reloadCustomAgents();
				const label = isAgents ? "Package agents" : "Package workflows";
				// An allowlist cannot be expressed by an on/off row, so say plainly that
				// it is gone rather than letting a toggle quietly widen the gate.
				const replaced =
					Array.isArray(previous) && previous.length > 0
						? ` Replaced the allowlist (${previous.join(", ")}) — re-add it in .pi/subagents.json to narrow it again.`
						: "";
				// Same caveat every row that changes the advertised agent set carries:
				// the `Agent` tool's description and schema are built at registration,
				// so until the next session the model is reading a stale type list.
				const specNote = isAgents ? " Tool spec change takes effect on next pi session." : "";
				notifyApplied(ctx, `${label} ${enabled ? "enabled" : "disabled"}.${replaced}${specNote}`);
			} else if (id === "toolDescriptionMode") {
				setToolDescriptionMode(value as ToolDescriptionMode);
				notifyApplied(ctx, `Tool description set to ${value}. Takes effect on next pi session.`);
			} else if (id === "reportUsage") {
				const enabled = value === "on";
				setReportUsage(enabled);
				notifyApplied(
					ctx,
					enabled
						? "Subagent usage now counted in this session's totals"
						: "Subagent usage no longer counted in this session's totals",
				);
			} else if (id === "showCost") {
				const enabled = value === "on";
				setShowCost(enabled);
				notifyApplied(ctx, `Cost display ${enabled ? "enabled" : "disabled"}`);
			} else if (id === "showModel") {
				const enabled = value === "on";
				setShowModel(enabled);
				notifyApplied(ctx, `Model display ${enabled ? "enabled" : "disabled"}`);
			} else if (id === "viewerMarkdown") {
				setViewerMarkdown(value as ViewerMarkdownMode);
				notifyApplied(ctx, `Viewer markdown set to ${value}`);
			} else if (id === "fleetView") {
				const enabled = value === "on";
				setFleetViewEnabled(enabled);
				notifyApplied(ctx, `Fleet view ${enabled ? "enabled" : "disabled"}`);
			} else if (id === "agentMentions") {
				const mode = value as AgentMentionMode;
				setAgentMentionMode(mode);
				notifyApplied(
					ctx,
					mode === "off"
						? "Agent mentions disabled"
						: mode === "model"
							? "Agent mentions on — a conversation clone starts a mentioned agent off-screen"
							: "Agent mentions on — a mentioned agent starts here, with no model call",
				);
			} else if (id === "rememberAgents") {
				const enabled = value === "on";
				setRememberAgents(enabled);
				notifyApplied(ctx, `Remember agents ${enabled ? "enabled" : "disabled"}`);
			} else {
				// widgetMode, the last row: every id `buildItems` offers has an arm.
				setWidgetMode(value as WidgetMode);
				notifyApplied(ctx, `Widget set to ${value}`);
			}
		}

		let list: SettingsList;
		// Track current selection index directly (SettingsList doesn't expose it).
		// Updated on arrow keys so Enter knows which field is selected immediately.
		let currentIndex = 0;

		const result = await ctx.ui.custom<string | undefined>((_tui, _theme, _kb, done) => {
			const items = buildItems();

			list = new SettingsList(
				items,
				items.length + 2,
				getSettingsListTheme(),
				(id, newValue) => {
					applyValue(id, newValue);
				},
				() => done(undefined as undefined),
			);

			const container = new Container();
			container.addChild(new Text("⚙  Subagent Settings", 0, 0));
			container.addChild(new Spacer(1));
			container.addChild(list);

			return {
				render: (w: number) => container.render(w),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => {
					// Track navigation so Enter knows the current field
					if (matchesKey(data, "up")) {
						currentIndex = Math.max(0, currentIndex - 1);
					} else if (matchesKey(data, "down")) {
						currentIndex = Math.min(items.length - 1, currentIndex + 1);
					}

					// Enter on numeric field → close and prompt for typed input
					if (matchesKey(data, Key.enter) && NUMERIC_IDS.has(items[currentIndex]!.id)) {
						done(items[currentIndex]!.id);
						return;
					}
					list.handleInput?.(data);
				},
			};
		});

		// If a numeric field ID was returned, prompt for typed input
		if (result && NUMERIC_IDS.has(result)) {
			const current =
				result === "maxConcurrent"
					? String(manager.getMaxConcurrent())
					: result === "maxConcurrentForeground"
						? String(manager.getMaxConcurrentForeground())
						: result === "defaultMaxTurns"
							? String(getDefaultMaxTurns() ?? 0)
							: result === "maxSubagentDepth"
								? String(getMaxSubagentDepth())
								: result === "notificationResultChars"
									? String(notificationResultChars)
									: String(getGraceTurns());

			const label =
				result === "maxConcurrent"
					? "Max concurrency (1+)"
					: result === "maxConcurrentForeground"
						? "Max foreground concurrency (0 = unlimited)"
						: result === "defaultMaxTurns"
							? "Default max turns (0 = unlimited)"
							: result === "maxSubagentDepth"
								? "Nested depth (0/1 = nesting off)"
								: result === "notificationResultChars"
									? `Notice result chars (0 = preview, max ${NOTIFICATION_RESULT_CHARS_CEILING})`
									: "Grace turns (1+)";

			// Loop until user enters a valid integer or cancels (Esc / null).
			// Silently trims whitespace; rejects non-numeric input by re-prompting.
			let input: string | undefined = await ctx.ui.input(label, current);
			while (input != null) {
				const trimmed = input.trim();
				const n = Number(trimmed);
				if (trimmed !== "" && Number.isInteger(n)) {
					applyValue(result, String(n));
					await showSettings(ctx);
					return;
				}
				// Invalid — re-prompt with the user's last entry so they can edit it
				input = await ctx.ui.input(label, trimmed);
			}
		}
	}

	// Persist the current snapshot, emit `subagents:settings_changed`, and surface
	// the right toast. Successful saves show info; persistence failures downgrade
	// to warning so users aren't silently reverted on restart. Event fires regardless
	// of outcome so listeners see the in-memory change.
	/**
	 * Persist + broadcast the settings, silent on success — for a change whose
	 * feedback is the UI it just changed: the viewer's `m` key, where a
	 * notification per press would talk over the overlay it is describing.
	 *
	 * A *failed* write still speaks. Every other settings path warns when the
	 * value is session-only, and swallowing it here would leave a preference
	 * looking persisted when the next session will not have it.
	 */
	function persistSettings(ctx: ExtensionCommandContext | undefined, changeMsg: string): void {
		const { message, level } = saveAndEmitChanged(
			snapshotSettings(),
			changeMsg,
			(event, payload) => pi.events.emit(event, payload),
			ctx?.cwd,
		);
		// `ctx` is absent only on the fleet path between sessions, where
		// `currentCtx` has been cleared and there is no UI to carry the warning to.
		// The write still happens.
		if (level === "warning") ctx?.ui.notify(message, level);
		else dropSavedConfigWarnings(ctx);
	}

	function notifyApplied(ctx: ExtensionCommandContext, successMsg: string) {
		const { message, level } = saveAndEmitChanged(
			snapshotSettings(),
			successMsg,
			(event, payload) => pi.events.emit(event, payload),
			ctx.cwd,
		);
		ctx.ui.notify(message, level);
		if (level === "info") dropSavedConfigWarnings(ctx);
	}

	/** Explicit inspection output only: headless hosts have no notification UI. */
	function presentRoster(ctx: ExtensionCommandContext, content: string, level: "info" | "error") {
		if (ctx.hasUI) {
			if (!openInspector(pi, ctx, { title: "Agent roster", body: content, copyText: content })) {
				ctx.ui.notify(content, level);
			}
		} else process.stderr.write(`${content}\n`);
	}

	/** Preview or confirm an exact proposal without sending it to the session or model. */
	async function presentTierProposal(ctx: ExtensionCommandContext, apply: boolean): Promise<void> {
		if (!ctx.hasUI) return;
		const load = () => {
			const { settings, snapshot } = loadTierProposalSettings(apply, options.homeDir);
			const proposal = proposeModelTiers(ctx.modelRegistry.getAll(), settings.modelTiers, settings.modelAliases);
			return { proposal, snapshot };
		};
		let initial: ReturnType<typeof load>;
		try {
			initial = load();
		} catch (error) {
			const reason = error instanceof TierSettingsTargetError ? ` ${error.message}.` : "";
			ctx.ui.notify(
				`Could not read trusted settings or registered router profiles for the tier proposal.${reason}`,
				"error",
			);
			return;
		}
		const { proposal, snapshot } = initial;
		if (!apply || !proposal.modelTiers) {
			await showMenuReport(ctx, "Model tier proposal", proposal.preview);
			return;
		}
		const approved = JSON.stringify(proposal.modelTiers);
		try {
			if (!(await ctx.ui.confirm("Save proposed modelTiers?", `Add ${approved} to global subagents.json?`))) return;
			await saveProposedModelTiers(proposal.modelTiers, snapshot, options.homeDir, () => {
				// Check again after confirmation and any wait for the write lock.
				if (JSON.stringify(load().proposal.modelTiers) !== approved) {
					throw new TierSettingsChangedError("The tier proposal changed.");
				}
			});
			await showMenuReport(
				ctx,
				"Model tiers saved",
				"Saved modelTiers to global subagents.json. Restart Pi to use the new bindings.",
			);
		} catch (error) {
			if (error instanceof TierSettingsChangedError) {
				ctx.ui.notify(error.message, "warning");
				return;
			}
			const reason =
				error instanceof TierSettingsTargetError
					? ` ${error.message}.`
					: " Check the trusted configuration and file permissions.";
			ctx.ui.notify(`Could not save modelTiers.${reason} Run /agents apply-tiers again.`, "error");
		}
	}

	pi.registerCommand("agents", {
		description: "Manage agents (propose-tiers to preview or apply-tiers to confirm and save modelTiers)",
		handler: async (args, ctx) => {
			const action = args.trim();
			if (action === "propose-tiers" || action === "apply-tiers") {
				await presentTierProposal(ctx, action === "apply-tiers");
				return;
			}
			if (args.trim() === "roster" || args.trim() === "audit") {
				try {
					const root = ctx.sessionManager?.getSessionId?.() ?? "";
					const data = args.trim() === "roster" ? manager.roster.parent(root) : manager.roster.auditView(root);
					presentRoster(ctx, rosterJson(data), "info");
				} catch (error) {
					presentRoster(ctx, String(error), "error");
				}
				return;
			}
			await showAgentsMenu(ctx);
		},
	});

	/**
	 * What `/agents → Workflows` and the fleet list's `workflow` rows need from
	 * here. One object, built once: both entry points open the same inspector,
	 * and handing them different views of the session would let the two drift.
	 */
	const workflowMenuDeps: WorkflowMenuDeps = {
		tasks: workflowTasks,
		getRecord: (id) => manager.getRecord(id),
		viewAgentConversation,
		// Read lazily: `currentCtx` is rebound on every session_start, and the
		// fleet list may act between sessions, when there is none.
		getCtx: () => currentCtx as unknown as ExtensionCommandContext | undefined,
	};

	fleet.setWorkflowSource(fleetWorkflows, (id) => openWorkflowFromFleet(id, workflowMenuDeps));
}
