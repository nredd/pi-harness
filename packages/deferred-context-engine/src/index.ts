/** Factory-style deferred context for registered Pi tools and skills. */
import type { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDeferredCommand } from "./commands.ts";
import {
	agePins,
	blockedToolsCautionWarnings,
	classifyAlwaysActive,
	heldPins,
	loadConfig,
	notePinUse,
	persistAlwaysActive,
	recordPins,
	withheldPinCautionWarnings,
} from "./config.ts";
import {
	isNativePromptOptions,
	normalizeSystemPromptText,
	optimizeSystemPrompt,
	projectPromptResources,
	projectSystemPrompt,
} from "./context.ts";
import { errorMessage, isFunction, isObject, uniqueNames } from "./decode.ts";
import { createDeferredController, SESSION_PINS_ENTRY } from "./engine.ts";
import { prioritizeContext, prioritizePayload, toolPriorityGuidance, toolPriorityText } from "./routing.ts";
import { registerDeferredTools } from "./tools.ts";
import type { Config, Dict, HostContext, NotifyLevel, PromptOptions, SkillLike } from "./types.ts";

export { parseDeferredCommand, parseSearchToolsParams, parseToolNames } from "./params.ts";

/**
 * Prompt options for optimizeSystemPrompt / skill catalog.
 * Pi: event.systemPromptOptions. OMP: often absent on the event; try ctx.getSystemPromptOptions.
 */
function resolveSystemPromptOptions(event: Dict | undefined, ctx: HostContext | undefined): PromptOptions {
	if (event?.systemPromptOptions && isObject(event.systemPromptOptions)) {
		return event.systemPromptOptions;
	}

	if (ctx && isFunction(ctx.getSystemPromptOptions)) {
		try {
			const options = ctx.getSystemPromptOptions?.();

			if (options && isObject(options)) return options;
		} catch {
			// Host without options: no skill catalog is available this turn.
		}
	}

	return {};
}

// Stable bytes for Anthropic tools/system cache: do NOT embed a changing
// deferred-tool count (MCP connect would rewrite the system prefix).
const DEFERRED_TOOLS_TEXT =
	"Some registered tools are deferred (schemas hidden). " +
	"Call search_tools with the capability you need; matching tools are promoted for this run. " +
	"Use promote_tools / list_capabilities only when those tools are in the active set.";

const DEFERRED_TOOLS_BLURB = `<deferred_tools>\n${DEFERRED_TOOLS_TEXT}\n</deferred_tools>`;

/** A host context that can ask the user to confirm. */
type ConfirmContext = HostContext & { ui: Required<NonNullable<HostContext["ui"]>> };

const CHILD_CONTEXT = Symbol.for("pi-subagents:child-session-context");

/** Read the optional pi-subagents loader marker at registration so child sessions never mutate global pins. */
function isChildActivation(): boolean {
	const globals = globalThis as typeof globalThis & { [CHILD_CONTEXT]?: AsyncLocalStorage<boolean> };

	return globals[CHILD_CONTEXT]?.getStore() === true;
}

/**
 * Event-bus channel that asks which tools their own extension is keeping inactive. The payload is
 * `{ version: 1, names }`: an extension that activates its tool itself (for example only while a
 * goal runs) listens and adds the name to the `names` set, synchronously, while it withholds the
 * tool. An `alwaysActive` pin does not force such a tool active.
 */
export const WITHHELD_TOOLS_CHANNEL = "pi-harness:deferred-tools:v1:withheld";

export default function piDeferredContextEngine(pi: ExtensionAPI): void {
	const childSession = isChildActivation();
	let config: Config = loadConfig();
	let skills: SkillLike[] = [];
	const controller = createDeferredController(pi, config, () => {
		const names = new Set<string>();

		// Hosts without an event bus have no way to withhold; nothing is skipped there.
		pi.events?.emit(WITHHELD_TOOLS_CHANNEL, { version: 1, names });

		return names;
	});

	// Pi and OMP deliver differently shaped events (e.g. `willContinue`, array prompts) that the handlers
	// validate structurally, so subscribe through one loosely typed seam instead of per-event host types.
	const on = pi.on.bind(pi) as unknown as (event: string, handler: (event: Dict, ctx: HostContext) => unknown) => void;

	registerDeferredTools(
		pi,
		controller,
		() => config,
		() => skills,
	);

	pi.registerCommand("deferred", {
		description: "Deferred context: status | audit | apply | reload | config | pins | unpin | blocked | unblock",
		handler: createDeferredCommand(
			pi,
			controller,
			() => config,
			(next: Config) => {
				config = next;
			},
		),
	});

	const promotionKeepAsked = new Set();
	let sessionRevision = 0;
	// Set for a session without a conversation until its first prompt is counted against the pin record.
	let countSession = false;

	/** Run a pin record write. False when the lock was busy, to try again; other failures are reported. */
	function updateRecord(ctx: HostContext | undefined, write: () => void): boolean {
		try {
			write();

			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "busy") return false;
			notify(ctx, `deferred pin record: ${errorMessage(error)}`, "warning");

			return true;
		}
	}

	// Calls of recorded pins the record doesn't show yet, because it was busy.
	const uncounted = new Set<string>();

	function countCalls(ctx: HostContext | undefined): void {
		for (const name of uncounted) if (updateRecord(ctx, () => notePinUse(name))) uncounted.delete(name);
	}

	/** The pins a conversation saved earlier, if it did. */
	function savedPins(entries: ReturnType<NonNullable<HostContext["sessionManager"]>["getEntries"]>) {
		const data = entries.findLast((entry) => entry.customType === SESSION_PINS_ENTRY)?.data;

		const names = (data as { names?: unknown } | null | undefined)?.names;

		return Array.isArray(names) ? uniqueNames(names) : undefined;
	}

	/**
	 * A new conversation reads the record and counts against it. A started one (resumed, forked or
	 * reloaded) is not another session and keeps the pins it saved, so its tool list stays the same.
	 */
	function startPins(ctx: HostContext | undefined): void {
		const entries = ctx?.sessionManager?.getEntries() ?? [];
		const started = entries.some((entry) => entry.type === "message");
		let names = started ? savedPins(entries) : undefined;
		const saved = names !== undefined;
		countSession = config.enabled && !childSession && !started;

		if (!saved) {
			updateRecord(ctx, () => {
				names = heldPins();
			});
		}

		controller.startPins(names ?? []);

		const keep = names && (controller.heldNames().length > 0 || config.promotionLifetime === "persist");

		// A child saves too: its own transcript is what a resumed child restores from.
		if (!saved && keep && config.enabled) controller.savePins();
	}

	// `/tree` moved to a branch that may lack the latest list, and a clone copies the branch alone.
	on("session_tree", () => {
		if (config.enabled && controller.heldNames().length > 0) controller.savePins({ again: true });
	});
	on("session_shutdown", () => {
		sessionRevision++;

		return controller.restoreCompaction();
	});
	on("session_start", async (_event, ctx) => {
		sessionRevision++;
		promotionKeepAsked.clear();
		startPins(ctx);

		await Promise.resolve(controller.clearSessionUnblocks());

		await Promise.resolve(controller.synchronize({ resetPromotions: true }));

		// Surface CAUTIONs once per session so operators notice deny-lists and pins that do nothing.
		if (isFunction(ctx?.ui?.notify)) {
			const cautions = [
				...blockedToolsCautionWarnings(config),
				...withheldPinCautionWarnings(controller.withheldPins()),
			];

			for (const warning of cautions) ctx.ui.notify(warning, "warning");
		}
	});
	on("before_agent_start", async (event, ctx) => {
		const promptOptions = resolveSystemPromptOptions(event, ctx);

		if (!config.enabled) {
			// Prompt-visible only when deferral is off.
			skills = (promptOptions.skills || []).filter((s) => !s.disableModelInvocation && s.hide !== true);

			return {};
		}

		if (countSession) countSession = !updateRecord(ctx, () => agePins());
		countCalls(ctx);

		await Promise.resolve(controller.synchronize());

		if (isNativePromptOptions(event.systemPromptOptions)) {
			const resources = projectPromptResources(promptOptions, config);
			const sections = { ...promptOptions.sections };
			const priority = toolPriorityText(config.toolPriority);
			delete sections.deferred_tools;
			delete sections.dce_tool_priority;

			if (controller.hasDeferred()) sections.deferred_tools = DEFERRED_TOOLS_TEXT;

			if (priority) sections.dce_tool_priority = priority;
			skills = resources.skills;
			promptOptions.contextFiles = resources.contextFiles;
			promptOptions.skills = resources.promptSkills;
			promptOptions.sections = sections;

			// Pi renders after all hooks and reconciles selectedTools with activation.
			return {};
		}

		const promptText = normalizeSystemPromptText(event.systemPrompt);
		const optimized = optimizeSystemPrompt(promptText, promptOptions, config);
		// Searchable catalog includes hide / disable-model-invocation skills so
		// lean installs can still activate them via search_tools -- when the host
		// supplies skills (Pi systemPromptOptions or OMP getSystemPromptOptions).
		skills = optimized.skills;

		// Fixed guidance only -- do not dump the full deferred catalog (that undoes schema savings).
		// Admin tools (promote_tools, list_capabilities) may themselves be deferred; search_tools is the spine.
		// Presence only (the blurb carries no count): hasDeferred answers from
		// sets, without building and sorting catalog rows.
		const blurb = [controller.hasDeferred() ? DEFERRED_TOOLS_BLURB : "", toolPriorityGuidance(config.toolPriority)]
			.filter(Boolean)
			.join("\n\n");

		return projectSystemPrompt(event.systemPrompt, promptText, optimized.systemPrompt, blurb);
	});

	// Captured declarations may predate reconciliation. Exclude registered tools
	// outside the live loadout, but leave provider-native tools unknown to Pi intact.
	// Policy deferral still wins when the host re-activated a tool (OMP MCP refresh,
	// or a setActiveTools write that did not land).
	function requestDeclarationFilter() {
		const active = new Set(pi.getActiveTools());
		const deferred = controller.deferredNames();

		const excluded = new Set(
			pi
				.getAllTools()
				.filter((tool) => tool.exposure === "hidden" || !active.has(tool.name) || deferred.has(tool.name))
				.map((tool) => tool.name),
		);

		return (name: string) => excluded.has(name) || controller.isNameBlocked(name);
	}

	// A later-loaded package may change activation after before_agent_start.
	// Repair policy at each request and project the already-captured transcript.
	on("context_with_system", async (event) => {
		if (!config.enabled) return;
		await Promise.resolve(controller.synchronize());
		const messages = prioritizeContext(event.messages, config.toolPriority, requestDeclarationFilter());

		if (messages !== event.messages) return { messages };
	});
	on("before_provider_request", async (event) => {
		if (!config.enabled) return;
		await Promise.resolve(controller.synchronize());
		const payload = prioritizePayload(event.payload, config.toolPriority, requestDeclarationFilter());

		if (payload !== event.payload) return payload;
	});
	on("tool_call", (event, ctx) => {
		if (!config.enabled) return;

		if (!controller.isNameBlocked(event.toolName)) {
			// Calls from subagent children count too: their instance writes the same record. So does a call
			// of an expired pin, which brings it back.
			uncounted.add(event.toolName);
			countCalls(ctx);

			return;
		}

		return {
			block: true,
			reason: `DCE blocks this tool: ${event.toolName}. Use /deferred unblock to change the policy.`,
		};
	});
	// Session-lifetime promotions survive across runs; at the end of a task
	// "session" offers ONCE per tool to pin it (alwaysActive) for future
	// sessions, while "persist" records a pin without a confirmation prompt,
	// which expires when the tool isn't used.
	// OMP has agent_end (not agent_settled); listen to both.

	function notify(ctx: HostContext | undefined, message: string, level: NotifyLevel): void {
		if (isFunction(ctx?.ui?.notify)) ctx.ui.notify(message, level);
	}

	function persistablePromotions(excludeAsked: boolean): string[] {
		const unpinned = controller.promotedNames().filter((name) => !controller.isSessionPin(name));
		const { added } = classifyAlwaysActive(unpinned, config);

		return excludeAsked ? added.filter((name) => !promotionKeepAsked.has(name)) : added;
	}

	async function resetIfRunLifetime(): Promise<boolean> {
		if (config.promotionLifetime !== "run") return false;
		await Promise.resolve(controller.synchronize({ resetPromotions: true }));

		return true;
	}

	async function persistPromotions(
		ctx: HostContext | undefined,
		candidates: string[],
		revision: number,
		confirmCtx: ConfirmContext | null,
	): Promise<void> {
		try {
			if (confirmCtx) {
				const keep = await confirmCtx.ui.confirm(
					"Keep promoted tools?",
					`Promoted this session: ${candidates.join(", ")}. Add to alwaysActive so future sessions start with them?`,
				);

				// A dialog belongs to the session that opened it, even if another
				// session promotes the same names or shutdown restored owned schemas.
				if (!config.enabled || revision !== sessionRevision) return;

				if (!keep) {
					await resetIfRunLifetime();

					return;
				}

				await Promise.resolve(controller.synchronize());

				if (!config.enabled || revision !== sessionRevision) return;
				const livePromoted = new Set(controller.promotedNames());
				candidates = candidates.filter((name) => livePromoted.has(name));

				if (candidates.length === 0) {
					await resetIfRunLifetime();

					return;
				}
			}

			const persisted = confirmCtx ? persistAlwaysActive(candidates) : recordPins(candidates);

			if (!confirmCtx) controller.keepPinned([...persisted.added, ...persisted.alreadyPinned]);

			// A skipped name means the file on disk no longer says what this session loaded.
			if (confirmCtx || persisted.skipped.length > 0) {
				// Another session may have unpinned something since; this conversation keeps it.
				controller.keepPinned(controller.heldNames());
				config = loadConfig(undefined, { strict: true });
				await Promise.resolve(
					controller.setConfig(config, {
						resetPromotions: config.promotionLifetime === "run",
						clearSessionUnblocks: false,
					}),
				);
				controller.keepPinned([]);
			}

			if (revision !== sessionRevision) return;

			if (persisted.added.length > 0) {
				const verb = confirmCtx ? "pinned alwaysActive" : "pinned";
				notify(ctx, `${verb}: ${persisted.added.join(", ")}`, "info");
			} else if (persisted.alreadyPinned.length > 0) {
				notify(ctx, `already pinned: ${persisted.alreadyPinned.join(", ")}`, "info");
			}
		} catch (error) {
			if (revision !== sessionRevision) return;
			notify(ctx, `deferred keep-promotion failed: ${errorMessage(error)}`, "error");
		}
	}

	function canConfirm(ctx: HostContext | undefined): ctx is ConfirmContext {
		return ctx?.hasUI !== false && isFunction(ctx?.ui?.confirm);
	}

	async function onAgentSettled(_event: Dict | undefined, ctx: HostContext | undefined) {
		if (!config.enabled) return;
		countCalls(ctx);
		const revision = sessionRevision;

		if (await resetIfRunLifetime()) return;

		if (childSession) return;

		if (config.promotionLifetime === "session" && !canConfirm(ctx)) return;
		// Reconcile before persisting or offering pins: a promoted name that left
		// the registry (MCP disconnect) must not be pinned.
		await Promise.resolve(controller.synchronize());

		if (!config.enabled || revision !== sessionRevision) return;

		if (await resetIfRunLifetime()) return;

		if (config.promotionLifetime === "persist") {
			const candidates = persistablePromotions(false);

			if (candidates.length > 0) await persistPromotions(ctx, candidates, revision, null);

			return;
		}

		if (!canConfirm(ctx)) return;
		const candidates = persistablePromotions(true);

		if (candidates.length === 0) return;

		for (const name of candidates) promotionKeepAsked.add(name);

		await persistPromotions(ctx, candidates, revision, ctx);
	}

	on("agent_settled", onAgentSettled);
	on("agent_end", (event, ctx) => {
		// Pi stays busy through retries/continuations; its agent_settled is final.
		// Older hosts without settlement keep the idle agent_end fallback.
		// OMP reports busy at agent_end and marks continuations with willContinue.
		if (event && Object.hasOwn(event, "willContinue")) {
			if (event.willContinue === true) return;
		} else if (isFunction(ctx?.isIdle) && !ctx?.isIdle?.()) return;

		return onAgentSettled(event, ctx);
	});
}
