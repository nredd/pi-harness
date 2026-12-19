/** How one family of tools reads in an activity line. */
export interface ActivityVerb {
	/** Stable identity: calls of one family share a phrase. */
	id: string;
	/** What the settled calls did, as in `Read` or `Updated steps`. */
	past: string;
	/** What a call in flight is doing, as in `Reading`. */
	live: string;
	/** What a call acts on, singular and plural. Without them a repeat reads `3 times`. */
	nouns?: readonly [one: string, many: string];
	/** What one call counts as in a folded summary, singular and plural, as in `6 reads`. */
	tally: readonly [one: string, many: string];
	/** A fixed phrase is complete on its own, so a live call adds no target to it. */
	fixed?: boolean;
	/** Bookkeeping follows the work in a sentence, however often it ran. */
	aside?: boolean;
	/** Order between families with equal counts. Changes come first. */
	rank: number;
}

const EDIT: ActivityVerb = {
	id: "edit",
	past: "Edited",
	live: "Editing",
	nouns: ["file", "files"],
	tally: ["edit", "edits"],
	rank: 0,
};
const WRITE: ActivityVerb = {
	id: "write",
	past: "Wrote",
	live: "Writing",
	nouns: ["file", "files"],
	tally: ["write", "writes"],
	rank: 1,
};
const RUN: ActivityVerb = {
	id: "run",
	past: "Ran",
	live: "Running",
	nouns: ["command", "commands"],
	tally: ["command", "commands"],
	rank: 2,
};
const READ: ActivityVerb = {
	id: "read",
	past: "Read",
	live: "Reading",
	nouns: ["file", "files"],
	tally: ["read", "reads"],
	rank: 3,
};
const SEARCH: ActivityVerb = {
	id: "search",
	past: "Searched",
	live: "Searching",
	tally: ["search", "searches"],
	rank: 4,
};
const LIST: ActivityVerb = {
	id: "list",
	past: "Listed",
	live: "Listing",
	nouns: ["directory", "directories"],
	tally: ["listing", "listings"],
	rank: 5,
};
const FETCH: ActivityVerb = {
	id: "fetch",
	past: "Fetched",
	live: "Fetching",
	nouns: ["page", "pages"],
	tally: ["fetch", "fetches"],
	rank: 6,
};
const STEPS: ActivityVerb = {
	id: "steps",
	past: "Updated steps",
	live: "Updating steps",
	tally: ["step update", "step updates"],
	fixed: true,
	aside: true,
	rank: 7,
};
const MEMORY: ActivityVerb = {
	id: "memory",
	past: "Saved memory",
	live: "Saving memory",
	tally: ["memory save", "memory saves"],
	fixed: true,
	aside: true,
	rank: 8,
};
const FALLBACK_RANK = 9;

const VERBS = new Map<string, ActivityVerb>([
	["edit", EDIT],
	["write", WRITE],
	["bash", RUN],
	["powershell", RUN],
	["read", READ],
	["grep", SEARCH],
	["find", SEARCH],
	["web_search", SEARCH],
	["memory_search", SEARCH],
	["search_tools", SEARCH],
	["ls", LIST],
	["fetch_content", FETCH],
	["get_search_content", FETCH],
	["update_steps", STEPS],
	["memory_write", MEMORY],
]);

/**
 * The verb for a tool. A tool outside the table takes arbitrary arguments, so it
 * reads as `Used <label>`, where the label is its name or the kind that covers it.
 */
export function activityVerb(toolName: string, label = toolName): ActivityVerb {
	return (
		VERBS.get(toolName) ?? {
			id: `tool:${label}`,
			past: `Used ${label}`,
			live: `Using ${label}`,
			tally: ["other", "other"],
			fixed: true,
			rank: FALLBACK_RANK,
		}
	);
}

/** `Read 3 files`, `Searched 3 times`, `Updated steps`: the phrase that still reads without a target. */
export function countedPhrase(verb: ActivityVerb, count: number): string {
	if (verb.nouns) return `${verb.past} ${count} ${verb.nouns[count === 1 ? 0 : 1]}`;
	return count === 1 ? verb.past : `${verb.past} ${count} times`;
}

/** Sort families for reading: bookkeeping last, then the most calls, then changes ahead of what only looked. */
export function byWeight(a: { verb: ActivityVerb; count: number }, b: { verb: ActivityVerb; count: number }): number {
	return (
		Number(a.verb.aside ?? false) - Number(b.verb.aside ?? false) || b.count - a.count || a.verb.rank - b.verb.rank
	);
}
