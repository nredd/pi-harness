import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	blockedToolsCautionWarnings,
	emptyPinReplaceWarnings,
	hasBlockedConfig,
	IDLE_SESSION_LIMIT,
	listPins,
	loadConfig,
	removeBlockedTools,
	removePins,
	userConfigPath,
	withheldPinCautionWarnings,
} from "./config.ts";
import {
	effectivePolicy,
	isNativePromptOptions,
	normalizeSystemPromptText,
	optimizeSystemPrompt,
	projectPromptResources,
	schemaAudit,
} from "./context.ts";
import { errorMessage, isFunction } from "./decode.ts";
import type { createDeferredController, StateResult } from "./engine.ts";
import { openInspector } from "./inspector-client.ts";
import { type DeferredCommand, parseDeferredCommand, type UnblockCommand, type UnpinCommand } from "./params.ts";
import type { Config, HostContext, HostTools, NotifyLevel, PromptOptions } from "./types.ts";

type Controller = ReturnType<typeof createDeferredController>;

/** A command context whose `ui` is known to exist (commands only run with a UI surface). */
type CommandContext = HostContext & { ui: NonNullable<HostContext["ui"]> };

function notifyTransition(
	ctx: CommandContext,
	text: string,
	state: { setActiveError?: string } | undefined,
	level: NotifyLevel = "info",
): void {
	const failure = state?.setActiveError;
	ctx.ui.notify(text + (failure ? ` | host update failed: ${failure}` : ""), failure ? "error" : level);
}

function stateText(verb: string, state: StateResult): string {
	return (
		"deferred " +
		verb +
		". active=" +
		state.active.length +
		" deferred=" +
		state.deferred.length +
		" blocked=" +
		state.blocked.length
	);
}

function unblockUsage(controller: Controller, ctx: CommandContext): void {
	const names = controller.configuredBlockedNames();

	ctx.ui.notify(
		names.length === 0
			? "usage: /deferred unblock <tool>… [--persist]\n(no blocked tools right now -- /deferred blocked)"
			: "usage: /deferred unblock <tool>… [--persist]\n# blocked names (copy/paste):\n" +
					names.join("\n") +
					"\n# example: /deferred unblock " +
					names.join(" "),
		"warning",
	);
}

function sessionSummary(session: { unblocked: string[]; already: string[]; notBlocked: string[]; unknown: string[] }) {
	return {
		unblocked: session.unblocked,
		already: session.already,
		notBlocked: session.notBlocked,
		unknown: session.unknown,
	};
}

export function createDeferredCommand(
	pi: HostTools,
	controller: Controller,
	getConfig: () => Config,
	setConfig: (next: Config) => void,
) {
	function report(ctx: CommandContext, title: string, body: string, level: NotifyLevel = "info"): void {
		if (
			!(pi as Partial<ExtensionAPI>).events?.emit ||
			!openInspector(pi as ExtensionAPI, ctx as ExtensionContext, { title, body })
		) {
			const { mode, hasUI, ui } = ctx as ExtensionContext;
			if (mode === "tui" && hasUI && body.includes("\n")) void ui.editor(`${title} (inspector unavailable)`, body);
			else ctx.ui.notify(body, level);
		}
	}

	function notices(ctx: CommandContext, warnings: string[]): void {
		for (const warning of warnings) ctx.ui.notify(warning, "warning");
	}

	async function reload(_parsed: DeferredCommand, ctx: CommandContext) {
		const config = loadConfig(userConfigPath(), { strict: true });

		setConfig(config);
		notices(ctx, emptyPinReplaceWarnings(config));
		notices(ctx, blockedToolsCautionWarnings(config));
		const state = await controller.setConfig(config, { resetPromotions: true, clearSessionUnblocks: true });

		notices(ctx, withheldPinCautionWarnings(controller.withheldPins()));
		notifyTransition(ctx, stateText("reloaded", state), state);
	}

	async function apply(_parsed: DeferredCommand, ctx: CommandContext) {
		const state = await controller.synchronize({ resetPromotions: true });

		notifyTransition(ctx, stateText("applied", state), state);
	}

	function blocked(_parsed: DeferredCommand, ctx: CommandContext) {
		const names = controller.configuredBlockedNames();
		const session = controller.status().sessionUnblocked || [];

		if (names.length === 0 && session.length === 0) {
			report(ctx, "Deferred blocked tools", "no blocked tools (blockedTools/blockedPrefixes empty)");

			return;
		}

		const lines = [];

		if (names.length > 0)
			lines.push(
				"# blocked (copy names into: /deferred unblock <name>… [--persist])",
				...names,
				`# example: /deferred unblock ${names.join(" ")}`,
			);

		if (session.length > 0) lines.push(`# session-unblocked (new session or reload clears): ${session.join(", ")}`);
		report(ctx, "Deferred blocked tools", lines.join("\n"));
	}

	async function persistUnblock(names: string[], ctx: CommandContext) {
		const persisted = removeBlockedTools(names, userConfigPath());
		const config = loadConfig(userConfigPath(), { strict: true });

		setConfig(config);
		await controller.setConfig(config, { resetPromotions: false, clearSessionUnblocks: false });
		const session = await controller.sessionUnblock(names, { activate: true });
		const persistedNowOpen = persisted.removed.filter((name) => session.notBlocked.includes(name));
		const promotion = persistedNowOpen.length > 0 ? await controller.promote(persistedNowOpen) : session.promotion;

		notifyTransition(
			ctx,
			"persist removed from blockedTools: " +
				(persisted.removed.join(", ") || "(none)") +
				(persisted.missing.length ? ` | not in blockedTools: ${persisted.missing.join(", ")}` : "") +
				" | session: " +
				JSON.stringify(sessionSummary(session)),
			session.promotion.setActiveError ? session.promotion : promotion,
		);
	}

	async function unblock(parsed: DeferredCommand, ctx: CommandContext) {
		const { names, persist } = parsed as UnblockCommand;

		if (names.length === 0) return unblockUsage(controller, ctx);

		if (persist) return persistUnblock(names, ctx);
		const session = await controller.sessionUnblock(names, { activate: true });

		notifyTransition(
			ctx,
			"session unblock " +
				JSON.stringify({ ...sessionSummary(session), activated: session.promotion.added }) +
				" (new session or reload clears; --persist to edit config)",
			session.promotion,
		);
	}

	function pins(_parsed: DeferredCommand, ctx: CommandContext) {
		const { preset, pins: listed } = listPins(userConfigPath());

		if (listed.length === 0) {
			report(ctx, "Deferred pins", "no pins besides the preset's");

			return;
		}

		const rows = listed.map(({ name, idle }) =>
			idle === undefined
				? `${name} (alwaysActive)`
				: `${name} (kept after promotion, unused for ${idle} of ${IDLE_SESSION_LIMIT} sessions)`,
		);

		report(
			ctx,
			"Deferred pins",
			[
				`# ${preset ? "pins the preset did not ship" : "all pins, no preset list found"} (drop with /deferred unpin <name>…)`,
				...rows,
				// Without the preset's list, such a command would take the preset's pins out too.
				...(preset ? [`# example: /deferred unpin ${listed.map(({ name }) => name).join(" ")}`] : []),
			].join("\n"),
		);
	}

	function unpin(parsed: DeferredCommand, ctx: CommandContext) {
		const { names } = parsed as UnpinCommand;

		if (names.length === 0) {
			ctx.ui.notify("usage: /deferred unpin <tool>… (/deferred pins lists them)", "warning");

			return;
		}

		const { removed, shipped, missing } = removePins(names, userConfigPath());

		// The running tool list stays as it is; only later conversations start without the pin.
		controller.keepPinned(removed.filter((name) => controller.heldNames().includes(name)));
		const parts = [
			removed.length && `unpinned: ${removed.join(", ")} (from the next conversation)`,
			shipped.length && `kept (shipped by the preset or built in): ${shipped.join(", ")}`,
			missing.length && `not pinned: ${missing.join(", ")}`,
		];

		ctx.ui.notify(parts.filter(Boolean).join(" | "), removed.length ? "info" : "warning");
	}

	function audit(_parsed: DeferredCommand, ctx: CommandContext) {
		const options = (isFunction(ctx.getSystemPromptOptions) ? ctx.getSystemPromptOptions() || {} : {}) as PromptOptions;
		const prompt = isFunction(ctx.getSystemPrompt) ? ctx.getSystemPrompt() : "";
		const text = normalizeSystemPromptText(prompt);
		const schemas = schemaAudit(pi.getAllTools(), pi.getActiveTools());
		const config = getConfig();
		const policy = effectivePolicy(config);
		let summary: string;

		if (isNativePromptOptions(options)) {
			const resources = projectPromptResources(options, policy);
			// Resource counts are exact; rendering the future prompt belongs to Pi.
			summary =
				"prompt=" +
				text.length +
				" chars | context-files=" +
				(options.contextFiles?.length || 0) +
				"→" +
				resources.contextFiles.length +
				" | skills=" +
				resources.visibleSkillCount +
				"→" +
				resources.promptSkills.length;
		} else {
			const optimized = optimizeSystemPrompt(text, options, policy);
			summary =
				"prompt=" +
				optimized.stats.beforeChars +
				"→" +
				optimized.stats.afterChars +
				" chars | duplicate-context=" +
				optimized.stats.duplicateContextChars +
				" | deferred-skills=" +
				optimized.stats.deferredSkills;
		}

		report(ctx, "Deferred audit", `${summary} | schemas=${schemas.activeBytes}/${schemas.allBytes} bytes`);
	}

	function statusExtras(state: ReturnType<Controller["status"]>): string {
		return (
			(state.blockedNames?.length ? ` | blockedNames=${state.blockedNames.join(",")} (see /deferred blocked)` : "") +
			(state.sessionUnblocked?.length ? ` | sessionUnblocked=${state.sessionUnblocked.join(",")}` : "") +
			(state.withheldPins ? ` | withheldPins=${state.withheldPins.join(",")}` : "") +
			(state.missingPins ? ` | MISSING PINS: ${state.missingPins.join(", ")}` : "")
		);
	}

	function status(_parsed: DeferredCommand, ctx: CommandContext) {
		const state = controller.status();
		const config = getConfig();

		notices(ctx, blockedToolsCautionWarnings(config));
		const body =
			"deferred " +
			(state.enabled ? "on" : "off") +
			" | all=" +
			state.all +
			" active=" +
			state.active +
			" deferred=" +
			state.deferred +
			" blocked=" +
			state.blocked +
			" hidden=" +
			(state.hidden || 0) +
			" promoted=" +
			state.promoted +
			" lifetime=" +
			config.promotionLifetime +
			statusExtras(state) +
			(state.setActiveError ? ` | host update failed: ${state.setActiveError}` : "");
		report(
			ctx,
			"Deferred status",
			body,
			state.setActiveError
				? "error"
				: state.missingPins || state.withheldPins || hasBlockedConfig(config)
					? "warning"
					: "info",
		);
	}

	const handlers: Record<string, (parsed: DeferredCommand, ctx: CommandContext) => unknown> = {
		reload,
		apply,
		pins,
		unpin,
		blocked,
		unblock,
		audit,
		status,
		config: (_parsed: DeferredCommand, ctx: CommandContext) =>
			report(ctx, "Deferred config", `config: ${userConfigPath()}`),
	};

	return async (args: unknown, ctx: CommandContext): Promise<void> => {
		const parsed = parseDeferredCommand(args);

		if (!parsed.ok) {
			ctx.ui.notify(parsed.error, "warning");

			return;
		}

		try {
			await handlers[parsed.value](parsed, ctx);
		} catch (error) {
			ctx.ui.notify(`deferred error: ${errorMessage(error)}`, "error");
		}
	};
}
