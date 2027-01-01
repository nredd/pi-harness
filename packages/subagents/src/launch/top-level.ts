import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { nanoid } from "nanoid";
import type { AgentManager, EvictedNote } from "../agent-manager.ts";
import { normalizeMaxTurns, resolveEffectiveMaxTurns, resolveRunTurnCap } from "../agent-runner.ts";
import { getAgentConfig, getConfig, resolveSpawnType } from "../agent-types.ts";
import type { Clock } from "../clock.ts";
import { errorMessage } from "../error-message.ts";
import { SUBAGENT_CREATED_EVENT } from "../events.ts";
import { resolveTurnCap } from "../invocation-config.ts";
import { notifyScopeWarning } from "../model-scope.ts";
import { definitionInputs, type ModelSelection, selectModel } from "../model-selection.ts";
import {
	appendModelFallbackEntry,
	appendModelTierEntry,
	createOutputFilePath,
	ensureOutputFile,
	streamToOutputFile,
} from "../output-file.ts";
import { type OverrideRequest, overrideFields } from "../override-policy.ts";
import { normalizeRequiredTools, validateResumeTools, validateStaticChildTools } from "../required-tools.ts";
import { type checkSavedChild, writerClaimMarkerRefusal } from "../saved-child-session.ts";
import { heldClaimRefusal } from "../transcript-claim.ts";
import type { AgentRecord, AgentTombstone, JoinMode } from "../types.ts";
import type { AgentActivity, AgentWidget } from "../ui/agent-widget.ts";
import type { FleetList } from "../ui/fleet-list.ts";
import { createActivityTracker } from "./activity.ts";

/**
 * The turn budget for resuming `record`, from its OWN type — resume ignores
 * `subagent_type`. Use the tighter of its definition and the requested
 * (or original invocation) cap, falling back to the project default (#368).
 */
export function resumeTurnLimit(record: AgentRecord, explicit?: number): number | undefined {
	// Preserve 0 until the runner resolves it: normalizing it here would turn
	// an explicit unlimited budget into "unspecified" and restore the spawn cap.
	return resolveRunTurnCap(explicit ?? record.invocation?.maxTurns, getAgentConfig(record.type)?.maxTurns);
}

/** Why `reopenEvicted` did not reopen; `type-unavailable` keeps the tombstone, `session-gone` drops it. */
type ReopenFailure =
	| { reason: "session-gone" }
	| { reason: "type-unavailable"; type: string }
	| { reason: "spawn-failed"; message: string };

/** The one wording both reopen callers use, `target` being `@handle` or `agent "<id>"`. */
export function couldNotResume(target: string, failure: ReopenFailure): string {
	switch (failure.reason) {
		case "session-gone":
			return `Could not resume ${target} — its session is gone.`;
		case "type-unavailable":
			return `Could not resume ${target} — the ${failure.type} agent is no longer available.`;
		case "spawn-failed":
			return `Could not resume ${target}: ${failure.message}`;
	}
}

type SpawnOptions = Parameters<AgentManager["spawn"]>[4];

interface TopLevelLaunchDeps {
	pi: ExtensionAPI;
	homeDir?: string;
	manager: AgentManager;
	clock: Clock;
	agentActivity: Map<string, AgentActivity>;
	reloadCustomAgents: () => void;
	savedSessionChecker: (
		ctx: ExtensionContext,
		claimed?: boolean,
	) => (note: EvictedNote, file: string) => ReturnType<typeof checkSavedChild>;
	getDefaultJoinMode: () => JoinMode;
	joinTurnGroup: (id: string, joinMode: JoinMode) => void;
	eventFields: (record: AgentRecord) => Record<string, unknown>;
	readonly widget: Pick<AgentWidget, "markRunning" | "ensureTimer" | "update">;
	readonly fleet: Pick<FleetList, "ensureTimer" | "update">;
}

/** Keep the existing top-level launch paths together until their callers migrate. */
export function createTopLevelLaunch(deps: TopLevelLaunchDeps) {
	const {
		pi,
		manager,
		clock,
		agentActivity,
		reloadCustomAgents,
		savedSessionChecker,
		getDefaultJoinMode,
		joinTurnGroup,
		eventFields,
	} = deps;

	// Process-external callers may supply arbitrary options. Nested ownership and
	// config-root metadata are internal capabilities issued only by scoped tools.
	/** Every refusal that needs no approval, so the owner is never asked about a doomed launch. */
	const checkDispatch = (type: string, options: SpawnOptions) => {
		// Cross-extension callers get the same dispatch contract as the LLM (#183).
		// The RPC layer already throws for an unresolvable model rather than falling
		// back silently; a bad agent type should not be quieter. Throws become error
		// envelopes at the RPC boundary. Reload first so an agent file added mid
		// session is spawnable here too, not only through the Agent tool.
		reloadCustomAgents();
		const dispatch = resolveSpawnType(type);
		if (!dispatch.ok) throw new Error(dispatch.message);
		const requiredTools = normalizeRequiredTools(options.requiredTools);
		const toolRefusal = validateStaticChildTools({
			type: dispatch.type,
			agentConfig: getAgentConfig(dispatch.type),
			fallbackConfig: getConfig(dispatch.type),
			isolated: options.isolated,
			requiredTools,
		});
		if (toolRefusal !== undefined) throw new Error(toolRefusal);
		return { dispatch, requiredTools };
	};

	/**
	 * Resolve the agent type and spawn. Trusts its options — every caller must
	 * either be in-process or have been through `parseOptions` first.
	 */
	const spawnResolved = (
		piRef: ExtensionAPI,
		ctxRef: ExtensionContext,
		type: string,
		prompt: string,
		options: SpawnOptions,
	) => {
		const { dispatch, requiredTools } = checkDispatch(type, options);
		// Every programmatic spawn lands here — cross-extension RPC, both `@handle`
		// mention paths, and the `Symbol.for("pi-subagents:manager")` registry — and
		// none came through the Agent tool, which is where the UI activity tracker is
		// otherwise created. Without one the widget and FleetView have no tool name
		// and no turn count, so the row reads `thinking…` for the agent's whole life
		// while the header's tool-use count climbs beside it (#181). Double-tracking
		// is not possible: the Agent tool calls `manager.spawn` directly. The tracker
		// callbacks are the funnel's own — a caller's are not honoured, since a
		// half-wired tracker renders worse than none.
		//
		// The turn limit is resolved rather than read off `options`, which a mention
		// spawn deliberately omits so the agent's own config can decide: a tracker
		// built with `undefined` renders `↻3` where the Agent tool renders `↻3≤20`.
		// Like the tool's own, it is a prediction — editing the agent file mid-run
		// leaves the displayed ceiling stale.
		const maxTurns = resolveTurnCap(options.maxTurns, getAgentConfig(dispatch.type)?.maxTurns);
		const { state, callbacks } = createActivityTracker(
			// `maxTurns` is already the tighter caller/definition cap: only the default and 0 remain.
			resolveEffectiveMaxTurns(maxTurns),
			undefined,
			clock,
		);
		// Repaints are left to the manager's `onStart` callback, which already starts
		// the widget/fleet timers for agents that enter this way.
		const id = manager.spawn(piRef, ctxRef, dispatch.type, prompt, {
			...options,
			requiredTools,
			maxTurns,
			...callbacks,
		});
		agentActivity.set(id, state);
		return id;
	};

	/**
	 * Narrow a caller's options once: a copy without internal capabilities, and
	 * the one-off fields it passes. Presence is what makes an override, even one
	 * equal to the configured default. Null or blank `model` and `thinkingLevel`
	 * mean unset.
	 */
	const parseOptions = (options: unknown) => {
		if (options != null && (typeof options !== "object" || Array.isArray(options)))
			throw new Error("Cannot launch agent: options must be an object.");
		const safeOptions: Record<string, unknown> = { ...options };
		if (safeOptions.signal != null && !(safeOptions.signal instanceof AbortSignal))
			throw new Error("Cannot launch agent: signal must be an AbortSignal.");
		if ("isolated" in safeOptions) safeOptions.isolated = Boolean(safeOptions.isolated);
		const params: OverrideRequest = {};
		for (const [key, field] of [
			["model", "model"],
			["thinkingLevel", "thinking"],
		] as const) {
			const value = safeOptions[key];
			if (value == null || (typeof value === "string" && !value.trim())) {
				delete safeOptions[key];
				continue;
			}
			const { provider, id } = value as { provider?: unknown; id?: unknown };
			if (typeof value === "string") params[field] = value;
			else if (key === "model" && typeof provider === "string" && typeof id === "string")
				params[field] = `${provider}/${id}`;
			else throw new Error(`Cannot launch agent: invalid \`${key}\` override of type ${typeof value}.`);
		}
		delete safeOptions.parentAgentId;
		delete safeOptions.depth;
		delete safeOptions.maxSubagentDepth;
		delete safeOptions.configCwd;
		delete safeOptions.configProjectTrusted;
		// Also internal: it names a transcript directory, so a forged value would
		// be a path-traversal primitive.
		delete safeOptions.rootSessionId;
		// Worse than rootSessionId: this one names a file to OPEN and replay as a
		// conversation. Only the mention dispatcher may set it, and only from a
		// path this extension itself recorded — never from anything a caller sent.
		delete safeOptions.resumeSessionFile;
		// Same rule: a forged check could wave through a transcript it should refuse.
		delete safeOptions.verifyResumeFile;
		// Bypasses handle allocation, so a forged value would duplicate a live
		// agent's name and make `@handle` ambiguous. Same rule: dispatcher only.
		delete safeOptions.reclaim;
		// Would make the new agent claim an evicted agent's id on lifecycle events.
		delete safeOptions.previousId;
		// Only a nested `Agent` call knows its own prompt; it says what text to replace.
		delete safeOptions.parentPrompt;
		// Every spawn through here is DETACHED — the caller gets an id back and
		// awaits nothing. A forged `blocking` would charge it to the foreground
		// pool and could defer it behind a queue whose gate nobody is holding.
		delete safeOptions.blocking;
		// The spawn path's own disclosure; a caller-supplied one could hide a
		// fallback or invent one. The runner reports the real outcome itself.
		delete safeOptions.modelFallback;
		delete safeOptions.modelSelection;
		delete safeOptions.modelTier;
		// Approval authority comes only from `manager.overrides`, never from a caller.
		delete safeOptions.overrideClaim;
		delete safeOptions.rpcCaller;
		delete safeOptions.recheckOverride;
		// Only a confirmed reopen may replace the effort its session file records.
		delete safeOptions.restoreConfiguredRoute;
		delete safeOptions.previousModelTier;
		delete safeOptions.previousModelFallback;
		return {
			safeOptions: safeOptions as unknown as SpawnOptions,
			params: overrideFields(params).length > 0 ? params : undefined,
		};
	};

	/**
	 * The synchronous spawn behind the manager registry and `@handle` mentions.
	 * It returns an id at once, so it can't wait for the owner: while approval is
	 * required it refuses `model` and `thinkingLevel`.
	 */
	const spawnTopLevel = (
		piRef: ExtensionAPI,
		ctxRef: ExtensionContext,
		type: string,
		prompt: string,
		options: unknown,
	) => {
		const { safeOptions, params } = parseOptions(options);
		if (params && manager.overrides.enabled)
			throw manager.overrides.refuse(
				params,
				"this synchronous spawn can't ask for the owner's approval; spawn over `subagents:rpc:spawn` instead",
				{ caller: "registry", type },
			);
		return spawnResolved(piRef, ctxRef, type, prompt, safeOptions);
	};

	/**
	 * `spawnTopLevel` for a caller that can wait: the RPC spawn. It selects the
	 * route for a `model` or `thinkingLevel` override and, while approval is
	 * required, asks the owner before anything is queued or admitted. Resolves
	 * once the agent has started, and rejects on a refusal or a failed start.
	 */
	const launchTopLevel = async (
		piRef: ExtensionAPI,
		ctxRef: ExtensionContext,
		type: string,
		prompt: string,
		options: unknown,
	): Promise<string> => {
		// A copy taken before any await: the caller can't change the approved call.
		let { safeOptions, params } = parseOptions(options);
		let resolvedType = type;
		if (params) {
			const { dispatch, requiredTools } = checkDispatch(type, safeOptions);
			safeOptions.requiredTools = requiredTools;
			resolvedType = dispatch.type;
			const config = getAgentConfig(resolvedType);
			// The event bus supplies data, not an authenticated extension identity. Bind
			// this invocation, never a caller-supplied name or reusable requestId.
			const rpcCaller = `rpc/anonymous/${nanoid()}`;
			const fail = (error: string, message = error): never => {
				const target = { caller: rpcCaller, type: resolvedType, definitionModel: config?.model };
				manager.overrides.selectionFailed(params, target, error);
				throw new Error(message);
			};
			if (safeOptions.model && !ctxRef.modelRegistry)
				fail("registry unavailable", `Model override "${params.model}" provided but ctx.modelRegistry is unavailable`);
			const selected = selectModel({
				homeDir: deps.homeDir,
				agentType: resolvedType,
				...definitionInputs(config),
				paramModel: manager.overrides.enabled ? params.model : safeOptions.model,
				parentModel: ctxRef.model,
				registry: ctxRef.modelRegistry,
				cwd: ctxRef.cwd,
			});
			const selection = typeof selected === "string" ? fail(selected) : selected;
			if (manager.overrides.enabled) {
				const overrideClaim = await manager.overrides.approve(
					{ caller: rpcCaller, type: resolvedType, prompt, selection },
					params,
					safeOptions.signal,
				);
				safeOptions = { ...safeOptions, overrideClaim, rpcCaller };
			}
			notifyScopeWarning(ctxRef, selection.scopeWarning, manager.warnedScopeMessages);
			safeOptions.modelSelection = selection;
		}
		const id = spawnResolved(piRef, ctxRef, resolvedType, prompt, safeOptions);
		// Same tick as the spawn: a failed start takes its startup entry with it.
		await manager.awaitStartup(id);
		return id;
	};

	/** Evicted ids waiting for the owner; nothing links a successor until the answer. */
	const awaitingReopenApproval = new Set<string>();

	/**
	 * Ask the owner again before an overridden conversation is reopened. The route
	 * shown is the one the reopened run takes: its type's configured route, never
	 * the old override. Returns that route, or why the conversation may not reopen.
	 */
	async function confirmReopen(
		ctx: ExtensionContext,
		entry: AgentTombstone,
		type: string,
		prompt: string,
		signal?: AbortSignal,
	): Promise<{ selection: ModelSelection; recheckOverride?: () => void } | { refusal: string }> {
		if (awaitingReopenApproval.has(entry.id)) return { refusal: "its override confirmation is already pending." };
		const config = getAgentConfig(type);
		const selection = selectModel({
			homeDir: deps.homeDir,
			agentType: type,
			...definitionInputs(config),
			parentModel: ctx.model,
			registry: ctx.modelRegistry,
			cwd: ctx.cwd,
		});
		if (typeof selection === "string") return { refusal: selection };
		// Without a configured model the session file would restore the one-off.
		if (entry.overrideRequest!.model && !selection.model)
			return {
				refusal: manager.overrides.refuse(entry.overrideRequest!, "no configured model to replace its override", {
					caller: "root",
					type,
					selection,
				}).message,
			};
		awaitingReopenApproval.add(entry.id);
		let recheckOverride: (() => void) | undefined;
		try {
			recheckOverride = await manager.overrides.confirmResume(
				{
					id: entry.id,
					handle: entry.handle,
					type,
					overrideRequest: entry.overrideRequest,
					modelSelection: selection,
				},
				{ prompt, caller: "root" },
				signal,
				"reopen",
			);
		} catch (err) {
			return { refusal: errorMessage(err) };
		} finally {
			awaitingReopenApproval.delete(entry.id);
		}
		// A session switch may have dropped the conversation while the owner decided.
		if (!manager.tombstoneById(entry.id)) return { refusal: "it is no longer reopenable in this session." };
		notifyScopeWarning(ctx, selection.scopeWarning, manager.warnedScopeMessages);
		return { selection, recheckOverride };
	}

	/**
	 * Reopen an evicted agent's conversation from its session file. An ordinary
	 * spawn carrying that file, so the new record picks up the widget, fleet row,
	 * transcript and completion notification unchanged, and `reclaim` hands it
	 * back the names the tombstone was holding. Always detached.
	 *
	 * Shared by `@handle message` and the Agent tool's `resume` of an evicted id
	 * (#330); they differ only in how they report the outcome, see
	 * `couldNotResume`. The evicted id is linked to the new one right after the
	 * spawn, so a second resume of the old id in the same turn finds the live
	 * record instead of reopening the file twice. An overridden conversation waits
	 * for the owner first; a second reopen is refused meanwhile.
	 */
	async function reopenEvicted(
		ctx: ExtensionContext,
		entry: AgentTombstone,
		prompt: string,
		opts: { maxTurns?: number; requiredTools?: string[]; toolCallId?: string; signal?: AbortSignal } = {},
	): Promise<{ ok: true; id: string } | { ok: false; failure: ReopenFailure }> {
		const saved = manager.getEvictedNote(entry.id);
		let verifyResumeFile: (() => string | undefined) | undefined;
		if (saved?.fromSavedSession) {
			// Bound to the transcript startup validated: a link retargeted since must not redirect it.
			const check = (bound: string, claimed?: boolean) =>
				savedSessionChecker(ctx, claimed)({ ...saved, canonicalSessionFile: bound }, saved.sessionFile!);
			const checked = check(entry.sessionFile);
			if ("refusal" in checked) return { ok: false, failure: { reason: "spawn-failed", message: checked.refusal } };
			entry = { ...entry, sessionFile: checked.file };
			// Checked again under the writer claim (#1247): another process may have
			// written it, or a link moved it, between this check and the open.
			const bound = checked.file;
			verifyResumeFile = () => {
				const recheck = check(bound, true);
				return "refusal" in recheck ? recheck.refusal : undefined;
			};
		}
		// Checked here rather than left to SessionManager.open: that runs inside
		// runAgent, whose rejection lands on the record as an agent error, not in
		// the catch below. A `/new` in another pi window or a manual delete makes
		// the conversation unrecoverable (Claude Code's `not_reachable`), so drop
		// the entry — a row that can only ever fail is worse than none — and say
		// so rather than quietly sending this message to an unrelated agent.
		if (!existsSync(entry.sessionFile)) {
			manager.dropTombstone(entry.handle);
			return { ok: false, failure: { reason: "session-gone" } };
		}
		// Without a parent journal row to validate, the transcript itself must prove a claim-aware writer
		// created it, both now and again under the claim.
		if (!saved?.fromSavedSession) {
			const refusal = writerClaimMarkerRefusal(entry.sessionFile);
			if (refusal) return { ok: false, failure: { reason: "spawn-failed", message: refusal } };
			verifyResumeFile = () => writerClaimMarkerRefusal(entry.sessionFile);
		}
		// An early answer for a transcript a live writer holds; the runner's claim
		// still decides. An I/O error reading the claim is reported as it is.
		let held: string | undefined;
		try {
			held = heldClaimRefusal(entry.sessionFile);
		} catch (err) {
			held = errorMessage(err);
		}
		if (held !== undefined) return { ok: false, failure: { reason: "spawn-failed", message: held } };

		// The Agent tool deliberately falls back to general-purpose for a type it
		// cannot resolve (#183), which covers a deleted file AND a merely
		// disabled one. A resume must not inherit that: reopening this
		// conversation under a different agent's prompt and tools is not
		// continuing it, and the new record would re-tombstone under the
		// substitute, so the handle would never find its way back.
		reloadCustomAgents();
		const dispatch = resolveSpawnType(entry.type);
		if (!dispatch.ok || dispatch.fellBackFrom !== undefined) {
			// The tombstone stays: re-enabling the agent makes the handle work
			// again, which a drop would foreclose.
			return { ok: false, failure: { reason: "type-unavailable", type: entry.type } };
		}

		let approvedSelection: ModelSelection | undefined;
		let recheckOverride: (() => void) | undefined;
		if (entry.overrideRequest && manager.overrides.enabled) {
			const confirmed = await confirmReopen(ctx, entry, dispatch.type, prompt, opts.signal);
			if ("refusal" in confirmed) return { ok: false, failure: { reason: "spawn-failed", message: confirmed.refusal } };
			approvedSelection = confirmed.selection;
			// A queued reopen fails after it was announced: the old id must stay reopenable.
			recheckOverride = () => {
				try {
					confirmed.recheckOverride?.();
				} catch (err) {
					manager.unlinkSuccessor(entry.id);
					throw err;
				}
			};
		}

		let id: string | undefined;
		try {
			// spawnResolved, not spawnTopLevel: the latter strips
			// `resumeSessionFile` and `reclaim` as untrusted. This path is the
			// exception — both come from a tombstone this extension wrote.
			id = spawnResolved(pi, ctx, dispatch.type, prompt, {
				description: entry.description,
				maxTurns: opts.maxTurns,
				requiredTools: opts.requiredTools,
				reclaim: { handle: entry.handle, alias: entry.alias },
				previousId: entry.id,
				// The approved reopen runs the configured route and effort, so the new record
				// carries no override: nothing of the one-off is left to confirm later.
				...(approvedSelection
					? { modelSelection: approvedSelection, restoreConfiguredRoute: true, recheckOverride }
					: {}),
				resumeSessionFile: entry.sessionFile,
				verifyResumeFile,
				// Historical disclosures never replace the continuation's current selection.
				...(entry.modelFallback ? { previousModelFallback: entry.modelFallback } : {}),
				...(entry.modelTier ? { previousModelTier: entry.modelTier } : {}),
				isBackground: true,
				toolCallId: opts.toolCallId,
			});
			manager.linkSuccessor(entry.id, id);
			// The agent may still be starting — wait, so a startup failure lands in
			// the catch below instead of being announced as a resume.
			await manager.awaitStartup(id);
			// The tombstone deliberately stays. `resolveMention` prefers the live
			// record holding these same names, so it cannot shadow the resume — and
			// if this run dies before establishing its own session, the original
			// transcript is still the right thing for the next mention to reopen.
			// Once the resumed record is evicted it overwrites this entry in place,
			// keyed by the same handle, so nothing accumulates.
			return { ok: true, id };
		} catch (err) {
			// The type is already settled above, so what is left is a spawn-time
			// failure: a strict worktree-isolation error, an unusable cwd.
			// A run that never started is no successor: the old id reopens again next time.
			if (id !== undefined) manager.unlinkSuccessor(entry.id);
			return { ok: false, failure: { reason: "spawn-failed", message: errorMessage(err) } };
		}
	}

	/**
	 * Launch a detached resume of an existing agent and wire everything a
	 * re-running agent needs: transcript anchoring, activity tracking, join-mode
	 * batching, the widget/fleet refresh, and the `subagents:created` event.
	 *
	 * Shared by the Agent tool's `resume` + `run_in_background` branch and the
	 * `@handle message` prompt mention — they differ only in how they report the
	 * outcome. Returns the record, or undefined when the manager refused because
	 * the agent is still running (see AgentManager.resume).
	 *
	 * Callers must have already established that the record has a session.
	 */
	async function startBackgroundResume(
		ctx: ExtensionContext,
		existing: AgentRecord,
		prompt: string,
		opts: {
			outputTranscript: boolean;
			maxTurns?: number;
			toolCallId?: string;
			requiredTools?: string[];
			signal?: AbortSignal;
			onAdmitted?: () => void;
		},
	): Promise<AgentRecord | undefined> {
		// Before any record state changes (see the Agent tool and `resumeAgent` for the other two layers).
		const resumeToolRefusal = validateResumeTools({
			type: existing.type,
			agentConfig: getAgentConfig(existing.type),
			session: existing.session!,
			requiredTools: opts.requiredTools,
			planPolicy: manager.resumePlanPolicy(existing),
		});
		if (resumeToolRefusal !== undefined) throw new Error(resumeToolRefusal);
		const id = existing.id;
		let priorSettleSeq: number | undefined;
		let resumeSeq = 0;
		let joinMode: JoinMode = "async";
		let transcriptAnchor = 0;
		// Runs only once the resume is allowed, so a refusal touches nothing.
		const prepare = () => {
			opts.onAdmitted?.();
			priorSettleSeq = existing.settleSeq;
			resumeSeq = manager.nextSequence();
			// A resume always runs detached, and a detached run joins by the default mode.
			joinMode = getDefaultJoinMode();
			// Assigned unconditionally: the completion notification carries this as
			// `<tool-use-id>`, so a mention-resume (which passes none) has to CLEAR the
			// id left by the spawn that created the record. Keeping it would point the
			// orchestrator's new result at a tool call that was answered runs ago.
			existing.joinMode = joinMode;
			// Reuse the agent's transcript rather than starting a fresh one: the
			// path is deterministic per agent+session, so writing an initial entry
			// would truncate the previous run's turns (see ensureOutputFile).
			if (opts.outputTranscript) {
				// Keep a transcript that still exists where it is: an ENOSPC/EROFS retry (#900) may have
				// relocated it under the temp root, and a recomputed path would start an empty file elsewhere.
				if (!existing.outputFile || !existsSync(existing.outputFile)) {
					existing.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId());
				}
				ensureOutputFile(existing.outputFile);
				// A fresh transcript for a later resume must still say what the agent ran on.
				if (existing.modelFallback) appendModelFallbackEntry(existing.outputFile, id, existing.modelFallback);
				if (existing.modelTier) appendModelTierEntry(existing.outputFile, id, existing.modelTier);
			}
			// Anchor streaming past the turns already on disk, captured BEFORE the
			// run starts. The resumed prompt lands as an ordinary user message at
			// this index, so it is written exactly once.
			// Both callers resume only a record that still holds its session.
			transcriptAnchor = existing.session!.messages.length;
		};

		const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(
			normalizeMaxTurns(opts.maxTurns),
			undefined,
			clock,
		);
		// resumeAgent has no onSessionCreated — the session predates this run —
		// so seed it directly, or the widget shows no context % for the agent.
		bgState.session = existing.session;

		// No `signal`: a background spawn deliberately omits it, and a detached
		// resume must behave the same. Passing it would abort this agent when
		// the parent turn is interrupted (user Esc), while agents started with
		// run_in_background in that same turn keep going.
		const record = await manager.resume(id, prompt, undefined, {
			isBackground: true,
			// A mention-resume has no call, so clear the previous run's id once admitted.
			toolCallId: opts.toolCallId ?? null,
			maxTurns: opts.maxTurns,
			requiredTools: opts.requiredTools,
			approvalSignal: opts.signal,
			onAdmitted: prepare,
			onTurnEnd: bgCallbacks.onTurnEnd,
			onTextDelta: bgCallbacks.onTextDelta,
			onModelCall: bgCallbacks.onModelCall,
			onToolActivity: bgCallbacks.onToolActivity,
			onAssistantUsage: bgCallbacks.onAssistantUsage,
			// Fires when the run actually starts — immediately, or on queue
			// drain. Wiring it here (rather than after resume() returns) means a
			// resume stopped while still queued never started streaming, so
			// there is no subscription left behind for a later run to trip over.
			onStarted: () => {
				const rec = manager.getRecord(id);
				if (rec?.session && rec.outputFile) {
					rec.outputCleanup = streamToOutputFile(rec.session, rec.outputFile, id, ctx.cwd, transcriptAnchor);
				}
			},
		});
		if (!record) return undefined;

		// Only a resume from an Agent call belongs to that call's turn.
		if (opts.toolCallId !== undefined) joinTurnGroup(id, joinMode);

		agentActivity.set(id, bgState);
		// This agent already finished once, so the widget holds a finished-age
		// for it that is past the linger limit — without clearing it, the
		// resumed run's ✓/✗ line never renders and the agent just vanishes.
		deps.widget.markRunning(id);
		deps.widget.ensureTimer();
		deps.widget.update();
		deps.fleet.ensureTimer();
		deps.fleet.update();

		// Resume ignores subagent_type (the record keeps the type it was
		// spawned with), so report the record's own identity — a "created"
		// event carrying the caller's type would re-register the agent under
		// the wrong one in cross-extension mirrors keyed by id.
		pi.events.emit(SUBAGENT_CREATED_EVENT, {
			id,
			type: existing.type,
			description: existing.description,
			isBackground: true,
			...(record.status === "queued" && priorSettleSeq !== undefined
				? { queuedAfterSettleSeq: priorSettleSeq, queuedResumeSeq: resumeSeq }
				: {}),
			...eventFields(existing),
		});

		return record;
	}

	return { spawnTopLevel, launchTopLevel, reopenEvicted, startBackgroundResume };
}
