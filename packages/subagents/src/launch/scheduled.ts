import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.ts";
import { normalizeMaxTurns } from "../agent-runner.ts";
import { getAgentConfig, resolveSpawnType } from "../agent-types.ts";
import { resolveTurnCap } from "../invocation-config.ts";
import type { ModelSelection } from "../model-selection.ts";
import type { ScheduledSubagent } from "../types.ts";
export function launchScheduledJob(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	manager: AgentManager,
	job: ScheduledSubagent,
	selection: ModelSelection,
): string {
	// Recheck the live type registry after admission; do not reload agent definitions from disk.
	const dispatch = resolveSpawnType(job.subagent_type);
	if (!dispatch.ok) throw new Error(dispatch.message);
	const maxTurns = resolveTurnCap(job.max_turns, getAgentConfig(dispatch.type)?.maxTurns);
	return manager.spawn(
		pi,
		ctx,
		dispatch.type,
		job.prompt,
		{
			description: job.description,
			isBackground: true,
			bypassQueue: true,
			model: selection.model,
			modelSelection: selection,
			maxTurns,
			isolated: job.isolated,
			thinkingLevel: job.thinking,
			isolation: job.isolation,
			invocation: {
				thinking: job.thinking,
				maxTurns: normalizeMaxTurns(maxTurns),
				isolated: job.isolated,
				runInBackground: true,
				isolation: job.isolation,
			},
		},
		"scheduled",
	);
}
