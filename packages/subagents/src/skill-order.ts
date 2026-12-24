import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Code-unit order, so the host locale can't change it. */
const byName = (a: string, b: string): number => Number(a > b) - Number(a < b);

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
		event.systemPromptOptions.skills?.sort((a, b) => byName(a.name, b.name));
	});
}

/**
 * The same order for a prompt that is already text. Between runs Pi renders it from its own options, which keep
 * the load order.
 */
export function sortRenderedSkills(prompt: string): string {
	const nameOf = (entry: string) => entry.split(/<\/?name>/)[1] as string;
	// Every run of entries: project context that quotes one comes before the real list.
	return prompt.replace(/(?: {2}<skill>\n[\s\S]*? {2}<\/skill>\n)+/g, (list) =>
		list
			.split(/(?<= {2}<\/skill>\n)(?!$)/)
			.sort((a, b) => byName(nameOf(a), nameOf(b)))
			.join(""),
	);
}
