// Retired shipping-contract sentence used to exercise the policy against a real regression.
export const RETIRED_WORKER_RULE =
	"A delegated worker returns its reports and proposed fixes as written descriptions only (target file, defect, and planned change), keeping the worktree clean at the pushed reviewed HEAD with no uncommitted edits and without committing or pushing review fixes until the parent adjudicates and authorizes them.";

const retiredRules = [
	/\bproposed dispositions\b/i,
	/\bwritten descriptions only\b/i,
	/\bproposed fixes as written descriptions\b/i,
	/\b(?:until|before|without|pending) (?:the )?parent (?:adjudicates and )?(?:authorizes|approves)\b/i,
	/\bwithout (?:the )?parent (?:adjudicating and )?(?:authorizing|approving)\b/i,
	/\bpending (?:the )?parent(?:'s)? (?:authorization|approval)\b/i,
	/\bwait for (?:the )?parent\b/i,
	/\buntil step \d+(?:'s)? parent adjudication authorizes\b/i,
	/\bthe parent adjudicates and authorizes specific fixes\b/i,
	/\bparent (?:approval|authorization) (?:is )?required before (?:patching|(?:committing|pushing) review fixes)\b/i,
	/\bthe parent applies the same adjudication rule before patching inline\b/i,
	/\bthe table's patch rule before authorizing a corrective batch\b/i,
	/\ba permitted worker may also run a critic; its receipt is supplementary\b/i,
];

/** Match known retired worker-correction wording, not arbitrary policy paraphrases. */
export function retiredWorkerRules(policy: string): string[] {
	const prose = policy.replace(/[`*_]/g, "").replace(/[‘’]/g, "'").replace(/\s+/g, " ");
	return retiredRules.flatMap((rule) => prose.match(rule)?.[0] ?? []);
}
