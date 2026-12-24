import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * List the skills in name order in the prompt.
 *
 * Pi loads skills in directory order, which differs between Node and Bun. The handler sorts this run's copy of the
 * prompt options, so loading, name precedence and skill commands stay as Pi resolved them.
 *
 * A handler that returns `systemPrompt` renders it when it runs, so one that runs before this keeps the load order.
 * None of the harness's handlers does that on stock Pi.
 */
export function sortPromptSkills(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event) => {
		// Code units, so the host locale can't change the order.
		event.systemPromptOptions.skills?.sort((a, b) => Number(a.name > b.name) - Number(a.name < b.name));
	});
}
