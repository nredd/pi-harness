import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SpawnOptions } from "../agent-manager.ts";
import { getAgentConfig } from "../agent-types.ts";
import { notifyScopeWarning } from "../model-scope.ts";
import { type ModelSelection, selectModel } from "../model-selection.ts";
import type { ScheduledSubagent } from "../types.ts";

/** The manager consumes these fields directly after the ingress has chosen delivery. */
export interface LaunchDecision<K extends "wizard" | "scheduled" | "legacy"> {
	readonly kind: K;
	readonly type: string;
	readonly prompt: string;
	readonly options: SpawnOptions & { modelSelection: ModelSelection };
	readonly activity: K extends "wizard" | "scheduled" ? "untracked" : undefined;
}

/** Keep cwd/tool validation ahead of model resolution and scope notifications. */
export function resolveLaunchDecision(
	ctx: ExtensionContext,
	type: string,
	prompt: string,
	options: SpawnOptions,
	homeDir: string | undefined,
	warned: Set<string>,
	kind?: "wizard" | "scheduled",
): LaunchDecision<"wizard" | "scheduled" | "legacy"> {
	const selection =
		options.modelSelection ??
		selectModel({
			homeDir: options.homeDir ?? homeDir,
			agentType: type,
			definitionModel: getAgentConfig(type)?.model,
			paramModel: options.model,
			parentModel: ctx.model,
			registry: ctx.modelRegistry,
			cwd: options.configCwd ?? ctx.cwd,
			agentLabel: getAgentConfig(type)?.displayName,
		});
	if (typeof selection === "string") throw new Error(selection);
	if (!options.modelSelection) notifyScopeWarning(ctx, selection.scopeWarning, warned);
	return {
		kind: kind ?? "legacy",
		type,
		prompt,
		options: { ...options, model: selection.model, modelSelection: selection },
		activity: kind ? "untracked" : undefined,
	};
}

export interface ScheduledLaunchRequest {
	kind: "scheduled";
	job: ScheduledSubagent;
	selection: ModelSelection;
}
