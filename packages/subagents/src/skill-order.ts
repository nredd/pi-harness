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
 * The entries of Pi's own list: the last `<skills>` section, opening with Pi's sentence, that closes before
 * `<model>` or `<cwd>`. Project context comes earlier and can quote entries. Only Pi's whole entry shape matches,
 * and Pi XML-escapes every field, so none can hold a tag. A whole section quoted word for word where Pi has no
 * list is still sorted, the limit `SKILLS_SECTION` in prompts.ts has too.
 */
const PI_SKILL_ENTRIES =
	/^([\s\S]*\n\n<skills>\nThe following skills provide specialized instructions(?:(?!<\/skills>)[\s\S])*?<available_skills>\n)((?: {2}<skill>\n {4}<name>[^<]*<\/name>\n {4}<description>[^<]*<\/description>\n {4}<location>[^<]*<\/location>\n {2}<\/skill>\n)+)(?=<\/available_skills>\n<\/skills>\n\n<(?:model|cwd)>\n)/;

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** The skill's name as loaded, so both orders compare the same text. */
const nameOf = (entry: string): string =>
	(entry.split(/<\/?name>/)[1] as string).replace(
		/&(amp|lt|gt|quot|apos);/g,
		(_, key: string) => XML_ENTITIES[key] as string,
	);

/**
 * The same order for a prompt that is already text. Between runs Pi renders it from its own options, which keep
 * the load order.
 */
export function sortRenderedSkills(prompt: string): string {
	return prompt.replace(PI_SKILL_ENTRIES, (_, head: string, entries: string) => {
		const sorted = entries.split(/(?<= {2}<\/skill>\n)/).sort((a, b) => byName(nameOf(a), nameOf(b)));
		return head + sorted.join("");
	});
}
