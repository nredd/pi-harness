// Retired shipping-contract sentence used to exercise the policy against a real regression.
export const RETIRED_WORKER_RULE =
	"A delegated worker returns its reports and proposed fixes as written descriptions only (target file, defect, and planned change), keeping the worktree clean at the pushed reviewed HEAD with no uncommitted edits and without committing or pushing review fixes until the parent adjudicates and authorizes them.";

const retiredRules = [
	/\bproposed dispositions\b/i,
	/\bwritten descriptions only\b/i,
	/\bproposed fixes as written descriptions\b/i,
	/\buntil (?:the )?parent (?:adjudicates and )?(?:authorizes|approves)\b/i,
	/\buntil step \d+(?:'s)? parent adjudication authorizes\b/i,
	/\bthe parent adjudicates and authorizes specific fixes\b/i,
	/\bparent (?:approval|authorization) (?:is )?required before (?:patching|(?:committing|pushing) review fixes)\b/i,
	/\bthe parent applies the same adjudication rule before patching inline\b/i,
	/\bthe table's patch rule before authorizing a corrective batch\b/i,
	/\ba permitted worker may also run a critic; its receipt is supplementary\b/i,
];

/** Find retired worker-correction instructions even when wrapped or formatted as Markdown. */
export function retiredWorkerRules(policy: string): string[] {
	const prose = policy.replace(/[`*]/g, "").replace(/[‘’]/g, "'").replace(/\s+/g, " ");
	return retiredRules.flatMap((rule) => prose.match(rule)?.[0] ?? []);
}
