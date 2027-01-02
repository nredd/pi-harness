// Strict static checks on the packaged resources: agents, skills, themes, settings defaults,
// declared external dependencies, and the host-import surface of the footer code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
	createCodingTools,
	createReadOnlyTools,
	getPackageDir,
	parseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import Schema from "typebox/schema";
import { test } from "vitest";
import { modelLeaks, modelValues, TIER_REF } from "../../test-lib/src/model-guard.ts";
import { RETIRED_WORKER_RULE, retiredWorkerRules } from "../../test-lib/src/review-policy.ts";
import {
	assessScriptOwnershipChange,
	missingCoherenceOwnershipClauses,
	parseCoherenceReport,
	validateOwnershipFinding,
} from "./fixtures/coherence-ownership.ts";
import { frontmatterOf, type Json, manifest, pkgRoot, readJson, readText, walk } from "./fixtures/package.ts";

const AGENTS = [
	"Explore",
	"Plan",
	"architect",
	"critic",
	"debugger",
	"general-purpose",
	"memory-sleep",
	"orchestrator",
	"principal-investigator",
	"researcher",
	"review-coherence",
	"review-spec",
	"review-standards",
	"verifier",
];
const PROMPTS = ["orchestrator"];
const SKILLS = [
	"code-review",
	"codebase-design",
	"coding-like-redd",
	"diagnosing-bugs",
	"get-it-merged",
	"orchestrator",
	"research",
	"ship-issue",
	"shipping-contract",
	"tdd",
	"writing-for-agents",
];
const THEMES = ["belafonte-day", "tokyonight-storm"];
const AGENT_KEYS = new Set([
	"name",
	"description",
	"tools",
	"isolated",
	"extensions",
	"exclude_extensions",
	"disallowed_tools",
	"skills",
	"thinking",
	"max_turns",
	"notification_result_chars",
	"prompt_mode",
	"allowed_subagents",
]);
const SHORT_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SELECTOR = /^ext:([a-z0-9][a-z0-9-]*)(?:\/[a-z0-9_]+)?$/;

const csv = (value: unknown): string[] =>
	String(value)
		.split(",")
		.map((v) => v.trim())
		.filter(Boolean);
const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : csv(value));
const piSchema = (name: string): Json =>
	JSON.parse(readFileSync(join(getPackageDir(), "schemas", `${name}.schema.json`), "utf8"));
/** Unwrap a lookup that the test has already established must succeed. */
function must<T>(value: T | undefined): T {
	assert.notEqual(value, undefined);
	return value as T;
}
const external = () => manifest().piPreset.externalResources;

test("code review discovers every documented standard and includes named sources", () => {
	const skill = readText("skills/code-review/SKILL.md");
	assert.ok(skill.includes("Search the repo for every file that documents how code should be written"));
	assert.ok(skill.includes("When `CODING_STANDARDS.md` or `CONTRIBUTING.md` exists, it must be on the list"));
});

test("TDD warns about mock drift and independent dependency contracts", () => {
	const skill = readText("skills/tdd/SKILL.md");
	assert.ok(skill.includes("**Mock drift**"));
	assert.ok(skill.includes("the real dependency never would"));
	assert.ok(skill.includes("a recorded response, the dependency's docs or types, a contract test"));
});

test("exactly the fourteen agents ship, each a well-formed definition", () => {
	assert.deepEqual(
		walk("agents").map((p) => p.replace(/^agents\/|\.md$/g, "")),
		AGENTS,
	);
	for (const agent of AGENTS) {
		const { frontmatter, body } = frontmatterOf(`agents/${agent}.md`);
		assert.equal(frontmatter.name, agent);
		assert.ok(String(frontmatter.description ?? "").length > 0, `${agent}: description`);
		assert.ok(body.trim().length > 0, `${agent}: body`);
		for (const key of Object.keys(frontmatter)) assert.ok(AGENT_KEYS.has(key), `${agent}: unknown key '${key}'`);
		assert.ok(["replace", "append"].includes(String(frontmatter.prompt_mode)), `${agent}: prompt_mode`);
	}
});

test("shell-less agents disclose their limits in the first sentence and stop on blocked commands", () => {
	for (const agent of AGENTS) {
		const { frontmatter, body } = frontmatterOf(`agents/${agent}.md`);
		const description = String(frontmatter.description);
		const firstSentence = description.split(/[.!?](?:\s|$)/)[0] ?? "";
		if (
			[
				"Explore",
				"Plan",
				"architect",
				"critic",
				"memory-sleep",
				"researcher",
				"review-coherence",
				"review-spec",
				"review-standards",
			].includes(agent)
		) {
			assert.ok(firstSentence.includes("no shell/ssh: cannot run commands"), agent);
			assert.ok(body.includes("FIRST turn, before any tool calls"), agent);
			assert.ok(body.includes("stop rather than spending a run on partial substitutes"), agent);
		} else {
			assert.ok(!description.includes("no shell/ssh"), agent);
		}
	}
	assert.ok(
		String(frontmatterOf("agents/critic.md").frontmatter.description).includes(
			"except existing tests via js_test/py_test/cargo_test",
		),
	);
});

test("principal-investigator is an experimental, unpinned verifier with clean-checkout discipline and a fixed output template", () => {
	const { frontmatter, body } = frontmatterOf("agents/principal-investigator.md");
	assert.equal(frontmatter.tools, "all");
	assert.equal(frontmatter.extensions, true);
	assert.deepEqual(list(frontmatter.exclude_extensions), ["pi-memory"]);
	assert.deepEqual(list(frontmatter.disallowed_tools), ["git_commit", "git_worktree_remove", "git_worktree_prune"]);
	assert.deepEqual(list(frontmatter.allowed_subagents), ["Explore", "researcher"]);
	assert.equal(frontmatter.skills, false);
	assert.equal(frontmatter.max_turns, 80);
	assert.equal(frontmatter.prompt_mode, "replace");
	for (const key of ["model", "thinking"]) {
		assert.ok(!(key in frontmatter), `principal-investigator: no ${key}`);
	}
	assert.match(String(frontmatter.description), /^Experimental principal investigator:/);
	assert.ok(String(frontmatter.description).includes("at most 3 acceptance items"));
	for (const part of [
		"$TMPDIR",
		"PI-reproduced",
		"caller-supplied",
		"Reviewed:",
		"Scratch:",
		"Not checked:",
		"Reproduced:",
		"Satisfied? YES|NO",
		"Factual concerns:",
	]) {
		assert.ok(body.includes(part), part);
	}
});

test("agents carry no model or logical-role references (strict roles are not implemented yet)", () => {
	for (const file of [...walk("agents"), ...walk("skills")]) {
		const text = readText(file);
		assert.ok(!/^model\s*:/m.test(text), `${file}: model: key`);
		assert.ok(!/\brole\s*:/i.test(text), `${file}: role: reference`);
	}
});

/** A shipped skill to plant cases into, so each case is checked against real surrounding text. */
test("skills and agents name tiers, never models", () => {
	for (const file of [...walk("agents"), ...walk("skills")]) assert.deepEqual(modelLeaks(readText(file)), [], file);
	assert.deepEqual(modelValues(readText("skills/code-review/SKILL.md")), []);
});

test("agent extension selectors use short names, never the scoped form", () => {
	for (const agent of AGENTS) {
		const { frontmatter } = frontmatterOf(`agents/${agent}.md`);
		for (const tool of list(frontmatter.tools ?? [])) {
			if (tool.startsWith("ext:")) assert.match(tool, SELECTOR, `${agent}: selector '${tool}'`);
		}
		const exts = frontmatter.extensions;
		if (typeof exts !== "boolean" && exts !== undefined) {
			for (const name of list(exts)) assert.match(name, SHORT_NAME, `${agent}: extensions entry '${name}'`);
		}
		for (const name of list(frontmatter.exclude_extensions ?? [])) assert.match(name, SHORT_NAME);
		assert.ok(!readText(`agents/${agent}.md`).includes("ext:@"), `${agent}: scoped selector`);
	}
});

/** Public tool names granted by the installed dev-tools dependency, not arbitrary selector strings. */
const DEV_TOOLS = new Set([
	"gh_issue_view",
	"gh_issue_list",
	"gh_pr_view",
	"gh_pr_list",
	"gh_pr_diff",
	"gh_pr_checks",
	"gh_run_view",
	"gh_api",
	"git_diff",
	"git_show",
	"git_log",
	"git_status",
	"js_test",
	"py_test",
	"cargo_test",
	"git_commit",
	"git_worktree_remove",
	"git_worktree_prune",
]);
const BUILTINS = new Set([...createCodingTools("."), ...createReadOnlyTools(".")].map((tool) => tool.name));
const validTool = (tool: string): boolean => {
	if (BUILTINS.has(tool) || DEV_TOOLS.has(tool)) return true;
	const selector = SELECTOR.exec(tool);
	if (!selector) return false;
	if (selector[1] === "pi-web-access") {
		return (
			tool === "ext:pi-web-access" ||
			["web_search", "fetch_content", "get_search_content", "source_check"].includes(tool.split("/")[1] ?? "")
		);
	}
	if (selector[1] === "pi-memory") {
		return ["memory_read", "memory_search", "memory_status"].includes(tool.split("/")[1] ?? "");
	}
	return selector[1] === "pi-dev-tools" && DEV_TOOLS.has(tool.split("/")[1] ?? "");
};

test("every agent tool list names real builtins or supported extension tools", () => {
	for (const agent of AGENTS) {
		const { frontmatter } = frontmatterOf(`agents/${agent}.md`);
		for (const field of ["tools", "disallowed_tools"]) {
			const tools = list(frontmatter[field] ?? []);
			assert.equal(new Set(tools).size, tools.length, `${agent}: duplicate ${field}`);
			if (field === "tools" && tools.length === 1 && tools[0] === "all") continue;
			for (const tool of tools) assert.ok(validTool(tool), `${agent}: unknown ${field} '${tool}'`);
		}
	}
	for (const bad of ["reed", "all, read", "ext:@nredd/pi-dev-tools/git_diff", "ext:pi-dev-tools/typo", "ext:unknown"]) {
		assert.equal(validTool(bad), false, bad);
	}
});

test("architect preloads the vocabulary with read-only and web tool grants", () => {
	const { frontmatter } = frontmatterOf("agents/architect.md");
	assert.deepEqual(list(frontmatter.skills), ["codebase-design"]);
	assert.deepEqual(list(frontmatter.extensions), ["pi-dev-tools", "pi-web-access"]);
	assert.equal(frontmatter.prompt_mode, "replace");
	assert.ok(!("allowed_subagents" in frontmatter));
	assert.deepEqual(list(frontmatter.tools), [
		"read",
		"grep",
		"find",
		"ext:pi-dev-tools/git_log",
		"ext:pi-dev-tools/git_diff",
		"ext:pi-dev-tools/git_show",
		"ext:pi-dev-tools/git_status",
		"ext:pi-dev-tools/gh_issue_view",
		"ext:pi-dev-tools/gh_issue_list",
		"ext:pi-dev-tools/gh_pr_view",
		"ext:pi-dev-tools/gh_pr_list",
		"ext:pi-dev-tools/gh_pr_diff",
		"ext:pi-dev-tools/gh_pr_checks",
		"ext:pi-dev-tools/gh_run_view",
		"ext:pi-dev-tools/gh_api",
		"ext:pi-web-access/web_search",
		"ext:pi-web-access/fetch_content",
		"ext:pi-web-access/get_search_content",
		"ext:pi-web-access/source_check",
	]);
});

test("architect and principal-investigator prompts name gh_* reads as tool calls, not commands", () => {
	for (const agent of ["architect", "principal-investigator"]) {
		const { body } = frontmatterOf(`agents/${agent}.md`);
		assert.ok(body.includes("`gh_*`"), `${agent}: gh_* tools unnamed`);
		assert.ok(body.includes("tool calls, not commands"), `${agent}: gh reads not framed as tool calls`);
	}
});

test("ported dotfiles shipping and agent policies remain explicit", () => {
	const pins: Record<string, string[]> = {
		"skills/code-review/SKILL.md": [
			"Wait for both reports without polling before you return",
			"Always run the Spec review.",
			"Never accept a self-reported review",
			"in the background if their completion wakes you, also in a delegated session",
			"Otherwise use blocking calls.",
			"record axis, mode, original base, review base, HEAD, identity and model.",
			"never abbreviated",
			"Do not abort or guess on a gap",
			"**Review roles & required slots:**",
			"do not discard or invalidate another healthy slot.",
		],
		"agents/review-standards.md": ["No praise, no summary, no restating the diff"],
		"agents/review-spec.md": ["No praise, no summary, no restating the diff"],
		"skills/shipping-contract/SKILL.md": [
			"never remove a PR's worktree before the PR is confirmed `MERGED`",
			"never `--force`",
		],
		"skills/get-it-merged/SKILL.md": [
			"slot table in `code-review` step 4",
			"Treat a required merge queue as deferred admission",
		],
		"skills/ship-issue/SKILL.md": [
			"Existing public fixture seams and low-risk reversible fixture choices are approved",
			"Implement routine in-scope safety work directly",
			"invariants and adversarial-cases note before safety implementation",
			"only when safety boundaries or tradeoffs are genuinely ambiguous or disputed",
			"Turn each confirmed critic scenario into a failing test, extending an existing test first",
			"Mutation-check the tests",
			"Self-review before dispatching reviewers",
			"Before committing each green step, run the repo's full gate",
			"Leave the worktree clean at that pushed HEAD before entering step 7",
			"Do NOT remove a PR's worktree before the PR lands",
		],
		"agents/architect.md": [
			"no edit, write, shell or agent tools",
			"replace-don't-layer",
			"(a few hundred commits)",
			"Trace it in code, not from file names.",
			"No change case, no candidate",
			"error modes, ordering, partial failure, concurrency",
			"which shallow tests get replaced by tests at the new interface",
			"Sequencing: 2-4 steps",
			'numbered so the caller can say "grill 3"',
			"Would not change:` with reasons such as passing the deletion test",
			"what it unblocks or makes cheaper among the others",
			"one on why the current shape holds",
			"never ask what a grep would answer",
			"Offer an ADR only for a load-bearing rejection.",
		],
		"agents/general-purpose.md": ["Delegate independent Standards and Spec reviews"],
	};
	for (const [path, phrases] of Object.entries(pins)) {
		const body = readText(path);
		for (const phrase of phrases) assert.ok(body.includes(phrase), `${path} missing ported policy: ${phrase}`);
	}
});

test("shipping contract owns duplicated critic and tracker rules", () => {
	const review = readText("skills/code-review/SKILL.md");
	const ship = readText("skills/ship-issue/SKILL.md");
	assert.ok(!review.includes("**Critic bundles:**"));
	assert.ok(!ship.includes("Reconcile every axis and critic transcript deterministically"));
	assert.ok(!ship.includes("and close only with evidence"));
});

test("general-purpose delegates only to read-only review leaves", () => {
	const agent = readText("agents/general-purpose.md");
	assert.ok(!agent.includes("Use subagents for analysis or implementation"));
	assert.match(agent, /do other\s+implementation and investigation inline/);
	const { frontmatter } = frontmatterOf("agents/general-purpose.md");
	assert.deepEqual(list(frontmatter.allowed_subagents), [
		"review-standards",
		"review-spec",
		"review-coherence",
		"critic",
	]);
	for (const target of ["review-standards", "review-spec", "review-coherence"]) {
		assert.ok(agent.includes(target), target);
	}
});

test("no preset agent pins thinking, so callers and pi defaults decide", () => {
	for (const agent of AGENTS) {
		const { frontmatter } = frontmatterOf(`agents/${agent}.md`);
		assert.ok(!("thinking" in frontmatter), `${agent}: pins thinking`);
	}
});

test("every selector's extension is a declared external extension and the declaration matches usage", () => {
	const declared = new Map(external().extensions.map((e) => [e.name, e]));
	const used = new Map();
	for (const agent of AGENTS) {
		const { frontmatter } = frontmatterOf(`agents/${agent}.md`);
		const names = new Set();
		for (const tool of list(frontmatter.tools ?? [])) {
			const hit = SELECTOR.exec(tool);
			if (hit) names.add(hit[1]);
		}
		if (typeof frontmatter.extensions !== "boolean" && frontmatter.extensions !== undefined) {
			for (const name of list(frontmatter.extensions)) names.add(name);
		}
		for (const name of names) used.set(name, [...(used.get(name) ?? []), `agents/${agent}.md`]);
	}
	assert.deepEqual([...used.keys()].sort(), [...declared.keys()].sort());
	for (const [name, files] of used) {
		const entry = must(declared.get(name));
		assert.deepEqual([...entry.requiredBy].sort(), files.sort(), `requiredBy for ${name}`);
		assert.equal(entry.selectorForm, "short-name");
		assert.ok(!entry.package.startsWith("@") || entry.package.endsWith(`/${name}`), `${name}: package`);
	}
});

test("skills an agent preloads are owned here or declared external, and external ones are not vendored", () => {
	const ownedNames = new Set(SKILLS);
	const declared = new Map(external().skills.map((s) => [s.name, s]));
	const used = new Map();
	for (const agent of AGENTS) {
		const { frontmatter } = frontmatterOf(`agents/${agent}.md`);
		const skills = frontmatter.skills;
		if (typeof skills === "boolean" || skills === undefined) continue;
		for (const name of list(skills)) {
			if (ownedNames.has(name)) continue;
			used.set(name, [...(used.get(name) ?? []), `agents/${agent}.md`]);
		}
	}
	assert.deepEqual([...used.keys()].sort(), [...declared.keys()].sort());
	for (const [name, files] of used) {
		const entry = must(declared.get(name));
		assert.deepEqual([...entry.requiredBy].sort(), files.sort());
		assert.equal(entry.license, "MIT");
		assert.match(entry.revision, /^[0-9a-f]{40}$/);
		assert.match(entry.source, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/);
		assert.ok(!SKILLS.includes(name));
		assert.ok(!walk("skills").some((p) => p.split("/")[1] === name), `${name} is vendored`);
	}
});

test("the eleven owned skills ship with valid SKILL.md files", () => {
	assert.deepEqual(
		walk("skills").map((p) => p.split("/").slice(1).join("/")),
		[
			"code-review/SKILL.md",
			"codebase-design/DEEPENING.md",
			"codebase-design/DESIGN-IT-TWICE.md",
			"codebase-design/SKILL.md",
			"coding-like-redd/SKILL.md",
			"diagnosing-bugs/SKILL.md",
			"get-it-merged/SKILL.md",
			"orchestrator/SKILL.md",
			"orchestrator/agents/openai.yaml",
			"research/SKILL.md",
			"ship-issue/SKILL.md",
			"shipping-contract/SKILL.md",
			"tdd/SKILL.md",
			"tdd/mocking.md",
			"tdd/tests.md",
			"writing-for-agents/SKILL-MECHANICS.md",
			"writing-for-agents/SKILL.md",
		],
	);
	for (const skill of SKILLS) {
		const { frontmatter, body } = frontmatterOf(`skills/${skill}/SKILL.md`);
		assert.equal(frontmatter.name, skill);
		assert.match(frontmatter.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
		assert.ok(frontmatter.name.length <= 64);
		const description = String(frontmatter.description ?? "");
		assert.ok(description.length > 0 && description.length <= 1024, `${skill}: description length`);
		assert.ok(body.trim().length > 0);
	}
});

test("the shipping contract is discoverable and every caller names it", () => {
	const { frontmatter, body } = frontmatterOf("skills/shipping-contract/SKILL.md");
	assert.match(String(frontmatter.description), /shipping review, admission, merge or tracker write/);
	for (const label of [
		"Original base",
		"Parent",
		"Finding disposition",
		"Safety escalation",
		"Parked lanes",
		"Tracker owner",
	]) {
		assert.match(body, new RegExp(`\\*\\*${label}(?::|\\*\\*)`));
	}
	assert.ok(body.includes("`Original base` rule in `code-review` step 1"));
	assert.ok(body.includes("`code-review` step 4 says who may review"));
	assert.match(body, /\*\*Capabilities, not names:\*\*[^\n]*In Pi, use the tool that `Pi:` names\./);
	assert.match(body, /\*\*Capabilities, not names:\*\*[^\n]*take the fallback written with the rule/);
	assert.ok(body.includes("Implementation workers link their PR and report blockers"));
	assert.ok(body.includes("required checks that enforce fresh review receipts for every new HEAD"));
	assert.ok(readText("skills/ship-issue/SKILL.md").includes("`Tracker owner` rule in the `shipping-contract` skill"));
	const mergeSkill = readText("skills/get-it-merged/SKILL.md");
	assert.ok(mergeSkill.includes("`Parent` rule in the `shipping-contract` skill"));
	assert.match(
		mergeSkill,
		/On `MERGED`:[^\n]*`Tracker owner` rule in the `shipping-contract` skill[^\n]*return to step 3/,
	);
	assert.deepEqual(list(frontmatterOf("agents/orchestrator.md").frontmatter.skills), [
		"orchestrator",
		"shipping-contract",
	]);
	for (const rel of [
		"prompts/orchestrator.md",
		...["orchestrator", "ship-issue", "get-it-merged", "code-review"].map((s) => `skills/${s}/SKILL.md`),
	]) {
		assert.match(readText(rel), /`(?:\/skill:)?shipping-contract`/, rel);
	}
});

/** Scan package source files, excluding generated dependency and coverage trees. */
function presetFiles(dir = ""): string[] {
	return readdirSync(join(pkgRoot, dir), { withFileTypes: true }).flatMap((entry) => {
		const rel = join(dir, entry.name);
		if (entry.isDirectory()) return ["node_modules", "coverage"].includes(entry.name) ? [] : presetFiles(rel);
		return entry.isFile() ? [rel] : [];
	});
}

test("all preset source files reject the retired contract path", () => {
	const retiredDirectory = ["~", ".agents", "contracts", ""].join("/");
	const retiredShipping = ["contracts", "shipping"].join("/");
	const retiredAgentDirectory = [".agents", "contracts"].join("/");
	const containsRetiredPath = (text: string) =>
		text.includes(retiredDirectory) || text.includes(retiredShipping) || text.includes(retiredAgentDirectory);
	for (const rel of presetFiles()) assert.ok(!containsRetiredPath(readText(rel)), rel);
	for (const example of [
		`${retiredDirectory}any.md`,
		retiredShipping,
		["$HOME", ".agents", "contracts"].join("/"),
		[".agents", "contracts", "shipping"].join("/"),
	])
		assert.ok(containsRetiredPath(example), example);
	assert.ok(!containsRetiredPath("shipping-contract"));
});

test("shipped prompts are well-formed and carry no model or role references", () => {
	assert.deepEqual(
		walk("prompts").map((p) => p.replace(/^prompts\/|\.md$/g, "")),
		PROMPTS,
	);
	for (const prompt of PROMPTS) {
		const rel = `prompts/${prompt}.md`;
		const { frontmatter, body } = frontmatterOf(rel);
		assert.ok(String(frontmatter.description ?? "").length > 0, `${prompt}: description`);
		assert.ok(body.trim().length > 0, `${prompt}: body`);
		const text = readText(rel);
		assert.ok(!/^model\s*:/m.test(text), `${rel}: model: key`);
		assert.ok(!/\brole\s*:/i.test(text), `${rel}: role: reference`);
		assert.deepEqual(modelLeaks(text), [], rel);
	}
});

const section = (text: string, heading: string): string => {
	const start = text.indexOf(`## ${heading}`);
	if (start < 0) return "";
	const next = text.indexOf("\n## ", start + 3);
	return text.slice(start, next < 0 ? undefined : next);
};

const missing = (clauses: Record<string, boolean>): string[] =>
	Object.entries(clauses)
		.filter(([, held]) => !held)
		.map(([name]) => name);

/** Names of the merge-step clauses the parent driver no longer carries. */
const missingDriveClauses = (policy: string): string[] => {
	const drive = section(policy, "4. Merge and advance (parent)");
	return missing({
		"pinned auto-merge": /gh pr merge <N> --auto --<method> --match-head-commit <full-sha>/.test(drive),
		"pinned explicit merge when unprotected":
			/Backend not proven protected[^\n]*keep auto-merge OFF[^\n]*gh pr merge <N> --<method> --match-head-commit <full-sha>/.test(
				drive,
			),
		"uncertain protection is unprotected":
			/A 403, plan-gated error, unknown, or uncertain bypass eligibility is NOT protected/.test(drive),
		"caller cannot bypass": drive.includes("the merging caller cannot bypass them"),
		"no --admin": drive.includes("Never use `--admin` or any bypass"),
		"CI wait": drive.includes("Wait for complete exact-HEAD workflow runs under the `Wait owner` rule"),
		"next PR loop": drive.includes("return to step 3 for the next unblocked PR"),
		"whole list": drive.includes("every requested PR is merged"),
		"continue ready lanes": drive.includes(
			"otherwise continue unrelated ready lanes and yield unfinished only when every remaining PR is blocked",
		),
		"no parent handoff": !/hand(?:s)? (?:the|it to the) parent/i.test(drive),
		"parent driver": /PARENT driver[^\n]*never hands the merge to "the parent": it IS the parent/.test(policy),
		"worker has no merge authority": /DELEGATED worker[^\n]*no merge authority/.test(policy),
	});
};

/** Names of the admission clauses that gate merge on critics without fabricated evidence. */
const missingCriticGate = (policy: string): string[] => {
	const bullets = section(policy, "3. Admit one candidate")
		.split("\n")
		.filter((line) => line.startsWith("- "));
	const checked = bullets.filter((line) => line.includes("`Checked:`"));
	return missing({
		"worker or permitted critic receipt first": /^- When a worker or permitted critic receipt is present/.test(
			bullets[0] ?? "",
		),
		"parent final critic gate last": /^- Gate: run the parent's own final critic on the exact HEAD[^\n]*mandatory/.test(
			bullets.at(-1) ?? "",
		),
		"checked scoped to axes": checked.every((line) => /Standards and Spec axes|for the critic/.test(line)),
		"no synthesized critic evidence": checked.some((line) =>
			line.includes("Never synthesize `Checked:` evidence for the critic"),
		),
	});
};

/** A forced model is any `model:` value that is not a tier reference. */
const assertNoForcedModel = (text: string): void =>
	assert.deepEqual(
		modelValues(text).filter((value) => !TIER_REF.test(value)),
		[],
	);

/** Replaces every occurrence of a clause that must exist, so a reworded skill fails as fixture drift. */
const mutate = (text: string, from: string, to: string): string => {
	assert.ok(text.includes(from), `fixture drift: ${from}`);
	return text.split(from).join(to);
};

/** Every documented `gh pr merge` command: inline code spans plus fenced lines with `\` continuations joined. */
const mergeCommands = (text: string): string[] => {
	const fenced: string[] = [];
	const prose = text.replace(
		/^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm,
		(_match, _fence, body: string) => {
			fenced.push(...body.replace(/[ \t]*\\\n[ \t]*/g, " ").split("\n"));
			return "";
		},
	);
	return [
		...[...prose.matchAll(/`gh pr merge [^`]*`/g)].map(([span]) => span),
		...fenced.filter((line) => /\bgh pr merge\b/.test(line)),
	];
};

/** Merge commands that are not head-pinned or that bypass protection. */
const unsafeMerges = (commands: string[]): string[] =>
	commands.filter(
		(command) =>
			!command.includes("--disable-auto") &&
			(!command.includes("--match-head-commit <full-sha>") || command.includes("--admin")),
	);

test("shipping skills pin every merge to the head, never bypass protection, and force no model", () => {
	let merges = 0;
	for (const skill of ["code-review", "ship-issue", "get-it-merged"]) {
		const text = readText(`skills/${skill}/SKILL.md`);
		assertNoForcedModel(text);
		const commands = mergeCommands(text);
		merges += commands.length;
		assert.deepEqual(unsafeMerges(commands), [], skill);
	}
	assert.ok(merges >= 2, "no merge commands scanned");
	const pinned = "gh pr merge 1 --auto --squash --match-head-commit <full-sha>";
	const cases: [string, string[]][] = [
		[`Run \`${pinned}\`.`, []],
		["Run `gh pr merge 1 --auto --squash`.", ["`gh pr merge 1 --auto --squash`"]],
		[
			"Run `gh pr merge 1 --squash\n--match-head-commit <full-sha> --admin`.",
			["`gh pr merge 1 --squash\n--match-head-commit <full-sha> --admin`"],
		],
		[`\`\`\`sh\n${pinned}\n\`\`\`\n`, []],
		["```sh\ngh pr merge 1 --squash\n```\n", ["gh pr merge 1 --squash"]],
		[
			"~~~\ngh pr merge 1 --squash \\\n  --match-head-commit <full-sha> --admin\n~~~\n",
			["gh pr merge 1 --squash --match-head-commit <full-sha> --admin"],
		],
		["```sh\ngh pr merge --disable-auto 1\n```\n", []],
		["- Merge:\n  ```sh\n  gh pr merge 1 --squash\n  ```\n", ["  gh pr merge 1 --squash"]],
	];
	for (const [text, expected] of cases) assert.deepEqual(unsafeMerges(mergeCommands(text)), expected, text);
	for (const override of ["model: opus", 'model: "sonnet"']) assert.throws(() => assertNoForcedModel(override));
	assertNoForcedModel('model: "@frontier"');
});

test("review-standards and review-spec ship 3-SHA receipt skeletons and read-only Git tools, including the no-spec branch", () => {
	const standards = readText("agents/review-standards.md");
	assert.match(
		standards,
		/^Axis: Standards\nMode: <mode>\nOriginal base: <full-git-object-id>\nReview base: <full-git-object-id>\nReviewed HEAD: <full-git-object-id>\nChecked:\n- /m,
	);
	assert.match(standards, /\nFindings:\n\[hard\|judgement\]/);
	assert.doesNotMatch(standards, /^Findings: \S/m);
	assert.ok(standards.includes("unused config knobs"));
	const spec = readText("agents/review-spec.md");
	assert.match(
		spec,
		/^Axis: Spec\nMode: <mode>\nOriginal base: <full-git-object-id>\nReview base: <full-git-object-id>\nReviewed HEAD: <full-git-object-id>\nChecked:\n- /m,
	);
	assert.match(spec, /\nFindings:\n\[hard\|judgement\]/);
	assert.doesNotMatch(spec, /^Findings: \S/m);
	assert.match(spec, /`Checked:` \/ `- No spec available\.`/);
	assert.match(spec, /\nChecked:\n- No spec available\.\nFindings:\nNone\./);
	for (const agent of ["review-standards", "review-spec"]) {
		const { frontmatter } = frontmatterOf(`agents/${agent}.md`);
		assert.deepEqual(list(frontmatter.tools), [
			"read",
			"grep",
			"find",
			"ext:pi-dev-tools/git_diff",
			"ext:pi-dev-tools/git_show",
			"ext:pi-dev-tools/git_log",
			"ext:pi-dev-tools/git_status",
			"ext:pi-web-access/web_search",
			"ext:pi-web-access/fetch_content",
			"ext:pi-web-access/get_search_content",
			"ext:pi-web-access/source_check",
		]);
		assert.equal(frontmatter.isolated, undefined);
		assert.deepEqual(list(frontmatter.extensions), ["pi-dev-tools", "pi-web-access"]);
		assert.equal(frontmatter.skills, false);
	}
});

test("critic ships the 3-SHA round binding without evidence bundle dependencies", () => {
	const critic = readText("agents/critic.md");
	assert.ok(critic.includes("**Review scope:**"));
	assert.ok(critic.includes("first non-empty line"));
	assert.ok(!critic.includes("evidence.mjs"));
	assert.ok(critic.includes("`Mode: <mode>; Original base: <sha>; Review base: <sha>; HEAD: <sha>`"));
});

test("review-coherence ships read-only git tools, round binding, refute-before-reporting, 4-field output, and disposition bar", () => {
	const { frontmatter, body } = frontmatterOf("agents/review-coherence.md");
	assert.deepEqual(list(frontmatter.tools), [
		"read",
		"grep",
		"find",
		"ext:pi-dev-tools/git_diff",
		"ext:pi-dev-tools/git_show",
		"ext:pi-dev-tools/git_log",
		"ext:pi-dev-tools/git_status",
	]);
	assert.deepEqual(list(frontmatter.extensions), ["pi-dev-tools"]);
	assert.equal(frontmatter.allowed_subagents, "review-coherence");
	assert.equal(frontmatter.skills, false);
	assert.equal(frontmatter.max_turns, 40);
	assert.equal(frontmatter.prompt_mode, "replace");
	assert.ok(body.includes("**Review scope:**"));
	assert.ok(body.includes("first non-empty line"));
	assert.ok(body.includes("`Mode: <mode>; Original base: <sha>; Review base: <sha>; HEAD: <sha>`"));
	assert.ok(body.includes("Refute before reporting"));
	assert.ok(body.includes("No findings."));
	assert.ok(!body.includes("is the expected good outcome"));
	for (const check of [
		"Single-adapter seam",
		"Shallow pass-through",
		"Parallel mechanism",
		"Complected concerns",
		"Stacked implicit micro-assumptions",
		"Chesterton's Fence",
		"Copy-paste script/infra or test/fixture bloat",
		"Misplaced package ownership / cross-boundary duplication",
	]) {
		assert.ok(body.includes(check), `review-coherence missing check: ${check}`);
	}
	for (const field of ["[blocking|advisory]", "evidence:", "maintenance-cost:", "simplification:"]) {
		assert.ok(body.includes(field), `review-coherence missing output field: ${field}`);
	}
	assert.ok(body.includes("`[blocking]`"));
	assert.ok(body.includes("`[advisory]`"));
	for (const clause of [
		"Map the touched packages before reading hunks.",
		"Isolate large diffs by slice",
		"Sub-pass: whole-change",
		"Sub-pass: local-design",
		"Sub-pass: tests-and-fixtures",
		"Evaluate additions per distinct capability, never per file alone",
		"unasked persistence, validation, or lifecycle machinery",
		"the interface is the test surface",
		"substantial duplicated test/fixture/infra harnesses",
		"No praise, no summary, no restating the diff.",
		"Output `No findings.` only for a clean and complete review.",
		"After the binding and findings or `No findings.`, give short `Whole change:` and `Local design:` conclusions with evidence, including tests and fixtures",
		"any material gaps",
		"Scope `Whole change:` to the prompt's review range (in `corrective`, how the delta affects the accepted design).",
	]) {
		assert.ok(body.includes(clause), `review-coherence missing clause: ${clause}`);
	}
});

test("review-coherence prompt enforces misplaced package ownership with mutation negative controls", () => {
	const raw = readText("agents/review-coherence.md");
	assert.deepEqual(missingCoherenceOwnershipClauses(raw), []);

	// Mutation negative controls: dropping each ownership clause must be caught.
	const mutations: [string, string, string][] = [
		["misplaced package ownership, and stacked", "and stacked", "description mentions misplaced package ownership"],
		[
			"Before accepting any new helper, root script (e.g. under `scripts/`), CLI, or subsystem, identify which package or module owns the domain, state, or configuration and inspect its existing setup, lifecycle, command, and entrypoint paths (`find`, `grep`, `read`).",
			"Inspect files before reporting.",
			"refute inspects owning package setup and entrypoint paths",
		],
		[
			"eight falsifiable structural checks",
			"seven falsifiable structural checks",
			"eight falsifiable structural checks",
		],
		[
			"8. **Misplaced package ownership / cross-boundary duplication**:",
			"8. **Other bloat**:",
			"check 8 misplaced package ownership",
		],
		[
			"distinguish genuinely repository-wide build, contract, coverage, checkout-installation, or read-only doctor tooling from single-package behavior",
			"flag every root script unconditionally",
			"distinguishes repo-wide tooling from single-package behavior",
		],
		["cite the owning package seam (`path:line`)", "mention the package name", "cites owning package seam path:line"],
		[
			"misplaced package ownership, cross-boundary duplication (even when duplicated constants currently match or a small local patch could synchronize drift while leaving the ownership split intact)",
			"misplaced ownership only when drifted",
			"blocking disposition covers misplaced ownership and matched constants",
		],
		[
			"self-contained internal verbosity within the right owning module without cross-seam leakage",
			"any non-crashing style issue",
			"advisory scoped to right owning module",
		],
		[
			"For parallel mechanisms, misplaced package ownership, or cross-boundary duplication, `simplification` must remove the misplaced script, helper, or subsystem and extend or reuse the owning package seam (`path:line`) -- never synchronize duplicated constants, align paths or env vars, or add drift-check tests that leave the ownership split intact.",
			"Prefer minimal local diffs.",
			"simplification requires removal and forbids local drift patches",
		],
	];
	for (const [from, to, expectedClause] of mutations) {
		assert.ok(
			missingCoherenceOwnershipClauses(mutate(raw, from, to)).includes(expectedClause),
			`mutation did not trip '${expectedClause}'`,
		);
	}
});

test("coherence ownership report validation rejects advisory downgrades and local drift patches", () => {
	const round = {
		mode: "whole",
		originalBase: "1".repeat(40),
		reviewBase: "1".repeat(40),
		head: "2".repeat(40),
	};
	const binding = `Mode: ${round.mode}; Original base: ${round.originalBase}; Review base: ${round.reviewBase}; HEAD: ${round.head}`;
	const seam = "packages/demo/src/setup.ts:12";
	const misplaced = "scripts/demo-setup.mjs";
	const validReport = [
		binding,
		"",
		`[blocking] ${misplaced}:1 -- Misplaced package ownership / cross-boundary duplication: package-owned setup logic lives in a root script`,
		`  evidence: inspected \`${seam}\` via find/grep/read; \`${misplaced}\` duplicates its config path and setup logic`,
		"  maintenance-cost: splits setup truth across checkout root and owning package so future changes drift",
		`  simplification: remove \`${misplaced}\` and extend \`${seam}\` so setup stays in the owning package`,
	].join("\n");
	assert.deepEqual(
		validateOwnershipFinding(parseCoherenceReport(validReport), {
			round,
			misplacedPath: misplaced,
			owningSeam: seam,
		}),
		[],
	);

	// Reject No findings., missing binding, advisory downgrade, and local drift workarounds (including dotted filenames).
	assert.deepEqual(
		validateOwnershipFinding(parseCoherenceReport(`${binding}\n\nNo findings.`), {
			round,
			misplacedPath: misplaced,
			owningSeam: seam,
		}),
		["unexpected No findings. for misplaced package ownership"],
	);
	assert.ok(
		validateOwnershipFinding(parseCoherenceReport(validReport.replace(`${binding}\n\n`, "")), {
			round,
			misplacedPath: misplaced,
			owningSeam: seam,
		}).includes("missing or mismatched round binding"),
	);
	assert.ok(
		validateOwnershipFinding(parseCoherenceReport(validReport.replace("[blocking]", "[advisory]")), {
			round,
			misplacedPath: misplaced,
			owningSeam: seam,
		}).includes("expected [blocking] disposition, got [advisory]"),
	);
	for (const localPatch of [
		`remove drift by synchronizing duplicated constants between \`${misplaced}\` and \`${seam}\``,
		`align paths and env vars in \`${misplaced}\` to match \`${seam}\` and delete the mismatch`,
		`remove drift by aligning \`${misplaced}\` paths with \`${seam}\` and extending \`${seam}\``,
		`keep the root script \`${misplaced}\` and add a drift-check test against \`${seam}\` to remove drift`,
	]) {
		const patched = validReport.replace(
			`remove \`${misplaced}\` and extend \`${seam}\` so setup stays in the owning package`,
			localPatch,
		);
		const errors = validateOwnershipFinding(parseCoherenceReport(patched), {
			round,
			misplacedPath: misplaced,
			owningSeam: seam,
		});
		assert.ok(
			errors.includes("simplification proposes a local drift workaround that leaves the ownership split intact"),
			`expected rejection for: ${localPatch}`,
		);
	}

	// Reject malformed/incomplete reports: wrong path, wrong check, missing seam/maintenance-cost/removal verb.
	assert.deepEqual(
		validateOwnershipFinding(
			parseCoherenceReport(`${binding}\n\npreamble line\n[blocking] other.ts:1 -- Parallel mechanism: x`),
			{
				misplacedPath: misplaced,
				owningSeam: seam,
			},
		),
		[`missing finding targeting '${misplaced}'`],
	);
	const incomplete = [
		`[blocking] ${misplaced}:1 -- Shallow pass-through: wrapper`,
		"  evidence: checked diff",
		"  simplification: keep wrapper",
	].join("\n");
	const incompleteErrors = validateOwnershipFinding(parseCoherenceReport(incomplete), {
		misplacedPath: misplaced,
		owningSeam: seam,
	});
	assert.equal(incompleteErrors.length, 5);
});

test("coherence ownership assessment distinguishes single-package root scripts from repository-wide tooling", () => {
	const seam = "packages/demo/src/setup.ts:12";
	const misplaced = "scripts/demo-setup.mjs";
	assert.equal(
		assessScriptOwnershipChange({
			scriptPath: misplaced,
			scope: "package-specific",
			owningSeam: seam,
			duplicatesPackageLogic: true,
		}).disposition,
		"blocking",
	);
	assert.equal(
		assessScriptOwnershipChange({
			scriptPath: misplaced,
			scope: "package-specific",
			owningSeam: seam,
			constantsSynced: true,
		}).disposition,
		"blocking",
	);
	for (const localWorkaround of ["sync-constants", "align-env-paths", "parity-test"] as const) {
		const res = assessScriptOwnershipChange({
			scriptPath: misplaced,
			scope: "package-specific",
			owningSeam: seam,
			localWorkaround,
		});
		assert.equal(res.disposition, "blocking");
		assert.equal(res.requiredAction, "remove-and-reuse-seam");
	}
	assert.equal(
		assessScriptOwnershipChange({
			scriptPath: misplaced,
			scope: "package-specific",
		}).owningSeam,
		"packages/<owner>",
	);
	assert.deepEqual(
		assessScriptOwnershipChange({
			scriptPath: "scripts/coverage.py",
			scope: "repository-wide",
		}),
		{
			disposition: "allowed",
			reason: "repository-wide tooling is legitimately owned at checkout root",
			requiredAction: "none",
		},
	);
});

test("orchestrator is an autonomous fleet driver preloading single-sourced skills/orchestrator/SKILL.md and shipping-contract, with no dotfiles-local paths", () => {
	const { frontmatter, body: agentBody } = frontmatterOf("agents/orchestrator.md");
	assert.ok(!("isolated" in frontmatter));
	assert.equal(frontmatter.tools, "all");
	assert.equal(frontmatter.extensions, true);
	assert.deepEqual(list(frontmatter.exclude_extensions), ["pi-memory"]);
	assert.deepEqual(list(frontmatter.skills), ["orchestrator", "shipping-contract"]);
	assert.deepEqual(list(frontmatter.allowed_subagents), [
		"general-purpose",
		"debugger",
		"architect",
		"researcher",
		"Explore",
		"Plan",
		"verifier",
		"critic",
		"review-standards",
		"review-spec",
		"review-coherence",
		"principal-investigator",
	]);
	assert.equal(frontmatter.prompt_mode, "append");
	assert.ok(!list(frontmatter.allowed_subagents).includes("orchestrator"));
	assert.ok(agentBody.includes("Never spawn a nested `orchestrator` child, wait on GitHub CI, or merge a PR"));
	const { frontmatter: skillFrontmatter, body: skillBody } = frontmatterOf("skills/orchestrator/SKILL.md");
	assert.equal(skillFrontmatter["disable-model-invocation"], true);
	const { body: promptBody } = frontmatterOf("prompts/orchestrator.md");
	const expanded = promptBody.replaceAll("$ARGUMENTS", "SCOPE-MARKER");
	assert.ok(expanded.includes("SCOPE-MARKER"));
	assert.ok(expanded.includes("/skill:orchestrator"));
	for (const phrase of [
		"repo or user `AGENTS.md` shipping contract, if any",
		"one tracker writer",
		"serialize heavy gates",
		"never merge past a blocker",
		"direct in-scope structural fixes at the parent tier",
		"escalate to the owner only on scope/tradeoff blockers or non-convergence after a parent-directed structural fix",
		"Main session loop:",
		"1. **Reconcile before dispatch.**",
		"7. **Refill on every event.**",
	]) {
		assert.ok(skillBody.includes(phrase), `orchestrator skill missing: ${phrase}`);
	}
	assert.ok(!promptBody.includes("Main session loop:"), "prompt delegates to single-sourced skill");
	for (const rel of [
		"agents/orchestrator.md",
		"prompts/orchestrator.md",
		"skills/orchestrator/SKILL.md",
		"skills/code-review/SKILL.md",
	]) {
		const text = readText(rel);
		assert.ok(!text.includes("~/.pi/agent/"), `${rel}: hardcoded ~/.pi/agent/ path`);
		assert.ok(!text.includes("~/.agents/"), `${rel}: hardcoded ~/.agents/ path`);
	}
	assert.ok(!skillBody.includes("orchestrator_checkpoint"), "the watchdog is Pi's own");
});

test("the original-base rule is pinned across code-review, get-it-merged and ship-issue", () => {
	const review = readText("skills/code-review/SKILL.md");
	for (const phrase of [
		"put `GIT_NO_REPLACE_OBJECTS=1` before each one",
		"GIT_NO_REPLACE_OBJECTS=1 git merge-base <target> <head>",
		"the merge-base recorded before its first shipping review round",
		"never overwritten",
		"Accept a caller-supplied base only if it equals the record",
		"never recompute",
	]) {
		assert.ok(review.includes(phrase), `code-review missing: ${phrase}`);
	}
	assert.ok(!review.includes("run `git merge-base <pr-base> HEAD` once"), "pre-#230 base rule is back");
	for (const rel of ["skills/get-it-merged/SKILL.md", "skills/ship-issue/SKILL.md"]) {
		assert.match(readText(rel), /`Original base` rule in `code-review` step 1/, `${rel}: original-base rule`);
	}
});

/** One top-level rule of the shipping contract, with its sub-bullets. */
const contractRule = (contract: string, label: string): string => {
	const start = contract.indexOf(`\n- **${label}`) + 1;
	const next = contract.indexOf("\n- **", start);
	return start === 0 ? "" : contract.slice(start, next < 0 ? undefined : next);
};

/** Names of the CI-wait protections a contract text no longer carries. */
const missingWaitClauses = (contract: string): string[] => {
	const rule = contractRule(contract, "Wait owner");
	const never = rule.split("\n").find((line) => line.trimStart().startsWith("Every option: never")) ?? "";
	const order = ["1. A background command that wakes you", "2. No wake:", "3. Neither:"].map((s) => rule.indexOf(s));
	return missing({
		"parent waits": rule.startsWith("- **Wait owner** is the parent"),
		"child hands back": rule.includes("A child hands back the run IDs and the command instead of waiting"),
		"bounded slow command": rule.includes(
			"`timeout 1500 gh run watch <run-id> --interval 60 --exit-status`, one per run",
		),
		"wake, then blocking, then pending": order.every((at, i) => at >= 0 && at > (order[i - 1] ?? -1)),
		"Pi monitor":
			/1\. [^\n]*Pi: `monitor_start`, discovered with `search_tools` if deferred; if unavailable, use option 3, never option 2\./.test(
				rule,
			),
		"blocking only when no lane is ready": /2\. No wake: once no other lane is ready/.test(rule),
		"pending names owner, runs and resume":
			/3\. Neither: leave CI pending with a named owner, the exact-HEAD run IDs and the command to resume/.test(rule),
		"no invented continuation": rule.includes("never claim that a continuation is armed"),
		"no watcher agent": never.includes("a watcher agent"),
		"one watcher per run":
			never.includes("a second watcher on the same run") && rule.split("second watcher").length === 2,
		"no gh pr checks --watch": never.includes("`gh pr checks --watch`"),
		"interval floor": never.includes("an interval under 60 s (120 s for PR state)"),
		"no exceptions": !/\b(?:except|exceptions?|unless)\b/i.test(rule),
		"what to do when the command ends": rule.includes(
			"start it again if the run is still going, watch its replacement if it was superseded, and go back to admission if `HEAD` moved",
		),
		"rate limit waits for the reset": rule.includes("On HTTP 403/429 wait until the recorded reset"),
		"timeout is no result": /A timeout, an early check rollup or arming auto-merge is not a terminal result/.test(rule),
	});
};

/** `gh` waits that are unbounded, faster than 60 s, or `gh pr checks --watch` outside a "never" sentence. */
const unsafeWaits = (text: string): string[] =>
	sentences(text).filter((sentence) => {
		if (/gh pr checks[^`\n]*--watch/i.test(sentence))
			return !/\bnever\b(?:(?!\buse\b)[^;])*gh pr checks/i.test(sentence);
		return [...sentence.matchAll(/(timeout\s+\d+\s+)?gh run watch([^`\n]*)/gi)].some(
			([, timeout, flags = ""]) => !timeout || Number(/--interval[ =](\d+)/.exec(flags)?.[1] ?? 0) < 60,
		);
	});

test("the shipping contract holds the CI wait once, with every protection; negative controls", () => {
	const contract = readText("skills/shipping-contract/SKILL.md");
	assert.deepEqual(missingWaitClauses(contract), []);
	const cases: [string, string, string[]][] = [
		["--interval 60", "--interval 5", ["bounded slow command"]],
		["`, one per run", "`", ["bounded slow command"]],
		[
			"Pi: `monitor_start`, discovered with `search_tools` if deferred; if unavailable, use option 3, never option 2.",
			"",
			["Pi monitor"],
		],
		["2. No wake: once no other lane is ready, run", "2. No wake: run", ["blocking only when no lane is ready"]],
		["3. Neither: leave CI pending", "3. Neither: start a poller", ["pending names owner, runs and resume"]],
		["never a watcher agent, a second", "never a second", ["no watcher agent"]],
		["a second watcher on the same run, ", "", ["one watcher per run"]],
		["`gh pr checks --watch`, ", "", ["no gh pr checks --watch"]],
		[" (120 s for PR state)", "", ["interval floor"]],
		["On HTTP 403/429 wait until the recorded reset.", "On HTTP 403/429 retry.", ["rate limit waits for the reset"]],
		["(120 s for PR state).", "(120 s for PR state), unless CI is queued.", ["no exceptions"]],
		[
			"is not a terminal result.",
			"is not a terminal result. If CI is queued, a second watcher may start.",
			["one watcher per run"],
		],
		["start it again if the run is still going, ", "", ["what to do when the command ends"]],
		["A child hands back the run IDs", "A child watches the run IDs", ["child hands back"]],
	];
	for (const [from, to, expected] of cases) {
		assert.deepEqual(missingWaitClauses(mutate(contract, from, to)), expected, to);
	}
	for (const rel of [...walk("skills"), ...walk("agents"), ...walk("prompts")].filter((r) => r.endsWith(".md"))) {
		const text = readText(rel);
		assert.deepEqual(unsafeWaits(text), [], rel);
		if (rel !== "skills/shipping-contract/SKILL.md")
			assert.ok(!text.includes("gh run watch"), `${rel}: second CI rule`);
	}
	for (const bad of [
		"Run `gh run watch <id> --interval 60`.",
		"Run `timeout 1500 gh run watch <id> --exit-status`.",
		"Run `timeout 1500 gh run watch <id> --interval 30`.",
		"No watcher agent; use `gh pr checks --watch`.",
		"If you never get a wake, use `gh pr checks --watch`.",
	]) {
		assert.notDeepEqual(unsafeWaits(bad), [], bad);
	}
	for (const skill of ["get-it-merged", "ship-issue", "orchestrator"]) {
		assert.ok(
			readText(`skills/${skill}/SKILL.md`).includes("`Wait owner` rule in the `shipping-contract` skill"),
			skill,
		);
	}
});

/** What the batch rules protect: the contract rule and the clause that decides it (#2075). */
const BATCH_PROTECTIONS: [name: string, rule: string, clause: string][] = [
	["default", "Integration batch", "The default for two or more issues in one repo, with or without an orchestrator"],
	["own PR is the exception", "Integration batch", "An issue gets its own PR only when the owner asks for it"],
	["own PR leaves the batch", "Integration batch", "from the target branch and outside the batch"],
	["joining ends", "Integration batch", "Issues can join until the PR's admission review starts"],
	[
		"shared files share a lane",
		"Integration batch",
		"Put issues that touch the same files or interface into one lane.",
	],
	["one writer", "Integration batch", "One writer per lane."],
	["dependents of a held lane", "Integration batch", "if the dependency is held, so is the dependent lane."],
	["one branch per lane", "Integration batch", "Every lane has its own branch off the integration `HEAD`."],
	["writers are isolated", "Integration batch", "Simultaneous writers never share a worktree"],
	[
		"a lone lane locks the worktree",
		"Integration batch",
		"nothing else is written or merged there until that lane is accepted or held.",
	],
	["switch back", "Integration batch", "The parent then switches it back to the integration branch."],
	["no start directory", "Integration batch", "or gives it the absolute path if the harness can't"],
	["no sub-agents", "Integration batch", "Without sub-agents, work the lanes one after another"],
	["lane gate", "Integration batch", "Run the repo's own check for every package the lane changed, or the full gate"],
	["no lane PR", "Integration batch", "Push the lane branch as backup, without a PR."],
	["lane slots", "Integration batch", "runs every slot that the table in `code-review` step 4 requires for a lane"],
	[
		"round cap",
		"Integration batch",
		"Two rounds, or three when the lane touches security, concurrency, persistence or a public interface.",
	],
	[
		"worker stops",
		"Integration batch",
		"At the cap the worker stops patching and hands its open findings to the parent.",
	],
	[
		"one directed fix, reviewed",
		"Integration batch",
		"at most one more in-scope fix for the blocking ones, checked by one last round in the mode the `Parent` rule picks.",
	],
	[
		"a blocked lane stays out",
		"Integration batch",
		"A lane that still blocks is held: it stays out of the integration branch",
	],
	[
		"held edits are saved",
		"Integration batch",
		"Its worker first commits unfinished edits to the lane branch, or saves them as a patch in its scratch if a hook refuses, and leaves the worktree clean.",
	],
	["no blocker through", "Integration batch", "The cap never lets a blocker through."],
	["reviewed before merged", "Integration batch", "As soon as a lane's review is accepted, check"],
	["merge on the right branch", "Integration batch", "the integration worktree is clean and on the integration branch"],
	["merge keeps the lane's commits", "Integration batch", "merge the lane with `git merge --no-ff`"],
	[
		"push only when green",
		"Integration batch",
		"Push the integration branch once they are green; until then, or until the merge is undone, merge no other lane and branch none off it.",
	],
	["checks on the merged result", "Integration batch", "rerun the affected checks on the merged result"],
	[
		"a red merge is undone",
		"Integration batch",
		"If a red result can't be fixed in scope, undo that unpushed merge and hold the lane.",
	],
	["full gate", "Integration batch", "Once every lane is merged or held, run the full gate on the integration branch"],
	[
		"whole admission review",
		"Integration batch",
		"and run the `PARENT-ADMISSION` round over the whole diff; the lane review cap does not apply",
	],
	["no empty PR", "Integration batch", "If no lane merged, open no PR"],
	["lane cleanup", "Worktree cleanup", "once the pushed integration branch contains the lane's `HEAD`"],
	[
		"lane branch is deleted where it is merged",
		"Worktree cleanup",
		"delete the local one from the integration worktree",
	],
	["a moved remote lane is kept", "Worktree cleanup", "Delete the remote one only while its tip is still that `HEAD`"],
	["integration worktree stays", "Worktree cleanup", "The integration worktree is the PR's worktree."],
	["escalation count", "Safety escalation", "(in a batch lane the `Lane review cap` counts instead)"],
];

/** Names of the batch protections a contract text no longer carries. */
const missingBatchProtections = (contract: string): string[] =>
	missing(
		Object.fromEntries(
			BATCH_PROTECTIONS.map(([name, rule, clause]) => [name, contractRule(contract, rule).includes(clause)]),
		),
	);

test("the shipping contract holds the integration batch rule, with every protection; negative controls", () => {
	const contract = readText("skills/shipping-contract/SKILL.md");
	assert.deepEqual(missingBatchProtections(contract), []);
	assert.ok(!/\b(?:Pi|unless)\b/.test(contractRule(contract, "Integration batch")), "no Pi hint, no exception");
	for (const [name, , clause] of BATCH_PROTECTIONS)
		assert.deepEqual(missingBatchProtections(mutate(contract, clause, "")), [name], clause);
});

/** The clauses that keep a one-off override to the dispatch the owner named. */
const LAUNCH_OVERRIDE_CLAUSES = [
	"Omit `model` and `thinking` on every sub-agent launch by default",
	"replacements, retries, siblings, nested reviewers and later rounds",
	"An owner's choice covers the one dispatch it names",
	"compaction summary or old receipt never carries it on",
	"never write up an inferred choice as an owner rule",
	"only the owner's answer to the dialog for the pending call approves it",
	"resubmit without both fields",
	"leave its review slot open",
	"No retry loop, weaker substitute or skipped slot",
];

test("launch overrides stay with one dispatch; callers point to the rule; negative controls", () => {
	const lacking = (contract: string): string[] => {
		const rule = contractRule(contract, "Launch overrides");
		return LAUNCH_OVERRIDE_CLAUSES.filter((clause) => !rule.includes(clause));
	};
	const contract = readText("skills/shipping-contract/SKILL.md");
	assert.deepEqual(lacking(contract), []);
	for (const clause of LAUNCH_OVERRIDE_CLAUSES)
		assert.deepEqual(lacking(mutate(contract, clause, "")), [clause], clause);
	for (const rel of ["skills/code-review/SKILL.md", "skills/orchestrator/SKILL.md"])
		assert.ok(readText(rel).includes("`Launch overrides` rule in the `shipping-contract` skill"), rel);
	const orchestrator = readText("skills/orchestrator/SKILL.md");
	assert.ok(orchestrator.includes("Initial dispatches, replacements and worker briefs follow"));
	assert.doesNotMatch(orchestrator, /`thinking`|owner rule|not authorization, and a worker brief/);
});

test("batch callers point to the integration batch rule and restate none of it", () => {
	const contract = readText("skills/shipping-contract/SKILL.md");
	assert.ok(contractRule(contract, "Implementer").includes("or one lane of an `Integration batch`"));
	for (const rel of [
		"skills/ship-issue/SKILL.md",
		"skills/code-review/SKILL.md",
		"skills/orchestrator/SKILL.md",
		"agents/orchestrator.md",
	]) {
		const text = readText(rel);
		assert.ok(text.includes("`Integration batch`"), `${rel}: no pointer`);
		assert.ok(!/\b(?:two|three|2|3) (?:review )?rounds\b|\bLanding\b/i.test(text), `${rel}: second copy`);
		assert.ok(!/one issue, one worktree|in dedicated worktrees|dedicated git worktree/i.test(text), `${rel}: old rule`);
	}
	assert.match(
		String(frontmatterOf("skills/ship-issue/SKILL.md").frontmatter.description),
		/two or more issues in one repo/,
	);
	const ship = readText("skills/ship-issue/SKILL.md");
	assert.ok(section(ship, "2. Worktree").includes("A single issue gets its own worktree"));
	assert.ok(section(ship, "5. Gate -- before review, not after").includes("`Lane gate`"));
	const round = section(ship, "7. Review round -- exact final HEAD");
	assert.ok(round.includes("`Lane review cap`"));
	assert.ok(round.includes("opens the PR, unless it works a lane,"));
	assert.ok(!/\b(?:all three|both) reports\b/.test(round), "the slot table is the only reviewer list");
	assert.ok(section(ship, "8. Open the PR").includes("`--head <integration-branch> --base <target-branch>`"));
	assert.ok(section(ship, "8. Open the PR").includes("A lane worker opens no PR"));
	assert.ok(section(ship, "8. Open the PR").includes("none for a held lane's issues"), "a merge must not close them");
	assert.ok(ship.includes("Each lane worker runs steps 1 to 7 and its handoff in step 9"));
	const review = readText("skills/code-review/SKILL.md");
	assert.ok(review.includes("For a lane of an `Integration batch` the target is the integration branch"));
});

/** Names of the reviewer protections `code-review` step 4 no longer carries. */
const missingReviewerClauses = (review: string): string[] => {
	const step4 = subsection(review, REVIEW_STEP);
	const pi = step4.split("\n").filter((line) => line.startsWith("Pi: "));
	const order = [
		"1. A named review agent",
		"2. A sub-agent that can't write",
		"3. A separate headless session",
		"4. A general sub-agent told not to edit",
		"None of them: the slot stays `PENDING`",
	].map((s) => step4.indexOf(s));
	return missing({
		"fresh context, never the author's": step4.includes(
			"a fresh context that didn't write the change and must not edit it, never the author's own",
		),
		"named, general, headless, pending": order.every((at, i) => at >= 0 && at > (order[i - 1] ?? -1)),
		"a parked or failed reviewer is not replaced": step4.includes(
			"A quota-parked or failed reviewer keeps it `PENDING` too: wait or retry, never move down the list, silently substitute a model or tier, or invent a receipt.",
		),
		"a forbidden agent goes to the parent": step4.includes(
			"An agent that your allowed-subagent list leaves out is the parent's to dispatch",
		),
		"a slot no worker option fits goes to the parent": step4.includes(
			"A delegated worker hands such a slot to its parent, which dispatches it on the worker's `HEAD`",
		),
		"design critic model without a tier name": step4.includes(
			"The `Parent design critic` gets the strongest model your harness lets you choose, else its default, except as the `Pi:` line below says",
		),
		"model recorded": step4.includes("Record the model your harness reports, else `not reported`"),
		"Pi keeps its named agents and routes": pi.some(
			(line) =>
				line.includes(
					"with that name as `subagent_type`, `run_in_background: true` (blocking calls in Plan mode) and no `model` or `thinking` override",
				) && line.includes("also for the `Parent design critic`, so `agentModels` picks every reviewer"),
		),
		"role texts are found through a link":
			step4.includes("`cd -P <this skill's folder>/../../agents`") &&
			step4.includes("If the role text is not there, the slot stays `PENDING`") &&
			step4.includes("Pass the body without its frontmatter"),
		"read-only is enforced, not claimed": step4.includes(
			"Options 1 to 3 count only if the harness itself blocks writes, also through a shell (running the repo's tests is fine). A name or a brief alone makes it option 4.",
		),
		"an option that can't start is skipped": step4.includes("An option your harness can't start at all"),
		"an option that can't read the diff is skipped": step4.includes("or one that can't read the diff"),
		"general agent checked": step4.includes(
			"Check afterwards that `HEAD` and the worktree are unchanged; otherwise its report does not count",
		),
	});
};

test("code-review says once who may review, with every protection; negative controls", () => {
	const review = readText("skills/code-review/SKILL.md");
	assert.deepEqual(missingReviewerClauses(review), []);
	const cases: [string, string, string[]][] = [
		[", never the author's own.", ".", ["fresh context, never the author's"]],
		["A sub-agent that can't write", "A general sub-agent", ["named, general, headless, pending"]],
		["None of them: the slot stays `PENDING`.", "", ["named, general, headless, pending"]],
		["never move down the list, ", "", ["a parked or failed reviewer is not replaced"]],
		["is the parent's to dispatch", "needs a substitute", ["a forbidden agent goes to the parent"]],
		[
			"hands such a slot to its parent, which",
			"skips such a slot unless it",
			["a slot no worker option fits goes to the parent"],
		],
		["the strongest model your harness lets you choose", "`@frontier`", ["design critic model without a tier name"]],
		[", else `not reported`", "", ["model recorded"]],
		["and no `model` or `thinking` override", "", ["Pi keeps its named agents and routes"]],
		["cd -P ", "cd ", ["role texts are found through a link"]],
		["A name or a brief alone makes it option 4.", "", ["read-only is enforced, not claimed"]],
	];
	for (const [from, to, expected] of cases) {
		assert.deepEqual(missingReviewerClauses(mutate(review, from, to)), expected, to);
	}
	for (const role of ["review-standards", "review-spec", "critic", "review-coherence"]) {
		assert.ok(review.includes(`\`${role}\``), role);
		assert.ok(realpathSync(join(pkgRoot, "skills/code-review", "../../agents", `${role}.md`)), role);
	}
	for (const skill of ["ship-issue", "get-it-merged", "orchestrator"]) {
		assert.ok(!readText(`skills/${skill}/SKILL.md`).includes("headless"), `${skill}: second reviewer rule`);
	}
});

/** A `###` subsection, up to the next heading of any level. */
const subsection = (text: string, heading: string): string => {
	const start = text.indexOf(`### ${heading}`);
	if (start < 0) return "";
	const next = text.slice(start + 4).search(/\n#{2,3} /);
	return text.slice(start, next < 0 ? undefined : start + 4 + next);
};

const REVIEW_STEP = "4. Dispatch the reviewers";
/** The review slots and when each is required (#1560). */
const REVIEW_SLOTS = [
	["Standards", "axis", "always", "always"],
	["Spec", "axis", "always", "always"],
	["Parent critic", "critic", "never", "always"],
	["Parent design critic", "critic", "never", "design-level work"],
	["Worker critic", "critic", "always", "never"],
	["Lane design critic", "critic", "every lane of an `Integration batch`", "never"],
];
const STATUS_LITERALS = ["`NOT REQUIRED`", "`PENDING`", "`ACCEPTED (replacement)`", "`ACCEPTED`"];
const ANY_STATUS = /`(?:NOT REQUIRED|PENDING|ACCEPTED)\b[^`]*`/g;
const BARE_SLOT_STATUS = /`[A-Z][a-z]+(?: [a-z]+)*: (?:PENDING|ACCEPTED)`/;
const BOOLS = [false, true];

const tableCells = (line: string): string[] =>
	line
		.slice(1, -1)
		.split(" | ")
		.map((cell) => cell.trim().replaceAll("\\|", "|"));

const tableBody = (lines: string[], header: string): string[][] => {
	const start = lines.findIndex((line) => line.startsWith(header));
	const body: string[][] = [];
	for (let i = start + 2; start >= 0 && lines[i]?.startsWith("|"); i++) body.push(tableCells(lines[i] ?? ""));
	return body;
};

/** Whether a table cell requires its slot. A cell this doesn't know throws, so a new rule can't go untested. */
const slotRequired = (rule: string, design: boolean, lane: boolean): boolean => {
	switch (rule) {
		case "always":
			return true;
		case "never":
			return false;
		case "design-level work":
			return design;
		case "every lane of an `Integration batch`":
			return lane;
		default:
			throw new Error(`unknown slot rule: ${rule}`);
	}
};

/** Sentences of a markdown passage, with bullets and line wraps folded in. */
const sentences = (text: string): string[] =>
	text
		.replace(/\s*\n\s*(?:- )?/g, " ")
		.split(/(?<=[.;])\s+/)
		.filter(Boolean);
const CONDITION = /\b(?:when|whenever|if|unless|until|only|while|after|once|provided)\b/i;
const AXIS_TERM = /\b(?:axis|axes|Standards|Spec)\b/;
const CRITIC_TERM = /\bcritic\b/i;
const STATUS_TERM = /PENDING|ACCEPTED|status|receipt|\bclears?\b/i;

/** Sentences that make an axis status conditional on the critic, or the critic's on the axes. */
const coupledStatus = (text: string): string[] =>
	sentences(text).filter((s) => CONDITION.test(s) && AXIS_TERM.test(s) && CRITIC_TERM.test(s) && STATUS_TERM.test(s));

test("code-review step 4 holds the slot table, independent per-slot retry, and status rules", () => {
	const review = readText("skills/code-review/SKILL.md");
	const step4 = subsection(review, REVIEW_STEP);
	const lines = step4.split("\n");
	assert.deepEqual(tableBody(lines, "| Slot |"), REVIEW_SLOTS);
	assert.ok(
		step4.includes("retry **only that slot** on the pinned round; do not discard or invalidate another healthy slot."),
	);
	assert.ok(step4.includes("A worker critic never fills a parent admission slot."));
	assert.ok(step4.includes("dispatches `review-coherence` in `Parent design critic`"));
	assert.ok(step4.includes("A worker allowed to dispatch `review-coherence` can also run it in `WORKER-CORRECTION`"));
	assert.ok(!review.includes("evidence.mjs"));
	const ship = readText("skills/ship-issue/SKILL.md");
	assert.ok(
		ship.includes("Follow `code-review` step 4 for who may review, the design triggers that add `review-coherence`"),
	);
	assert.ok(!ship.includes("code-reviewer"));
	for (const clause of [
		"For `review-coherence`, check its native binding and findings instead of the axis format.",
		"Verify both `Whole change:` and `Local design:` conclusions against the evidence, including changed tests and fixtures.",
		"the issue or spec, owner decisions, and applicable prior dispositions",
		"this critic cannot fetch the issue itself",
		"A material unread surface or other material gap leaves the slot `PENDING`",
		"a truncated diff recovered by path is not itself a gap",
		"Retry a materially incomplete slot once per pinned round, whatever the gap or holder, naming the gap; a handoff says the retry is spent.",
		"Then keep it `PENDING`: a worker hands it to its parent; a parent parks it for the owner with the exact gap.",
		"except a slot whose gap retry is spent",
	]) {
		assert.ok(step4.includes(clause), `review handoff missing clause: ${clause}`);
	}
	const spentRetryHandback = (reviewText: string, shipText: string): boolean =>
		reviewText.includes("except a slot whose gap retry is spent") &&
		shipText.includes("or one whose gap retry is spent");
	assert.ok(spentRetryHandback(review, ship));
	assert.ok(!spentRetryHandback(mutate(review, "except a slot whose gap retry is spent", ""), ship));
	assert.ok(!spentRetryHandback(review, mutate(ship, "or one whose gap retry is spent", "")));
	assert.ok(
		readText("skills/shipping-contract/SKILL.md").includes(
			"(verify `review-coherence` reports per `code-review` step 4)",
		),
	);
});

for (const status of STATUS_LITERALS) {
	test(`review status ${status} is reported verbatim by ship-issue step 8; negative control`, () => {
		const body = section(readText("skills/ship-issue/SKILL.md"), "8. Open the PR");
		assert.ok((body.match(ANY_STATUS) ?? ([] as string[])).includes(status), status);
		assert.ok(!(mutate(body, status, "`DONE`").match(ANY_STATUS) ?? ([] as string[])).includes(status));
	});
}

for (const [slot = ""] of REVIEW_SLOTS) {
	test(`review slot '${slot}' has its own step 8 line; negative control`, () => {
		const body = section(readText("skills/ship-issue/SKILL.md"), "8. Open the PR");
		const line = `\`${slot}: <status>\``;
		assert.ok(body.includes(line));
		assert.ok(!mutate(body, line, "`Critics: <status>`").includes(line));
	});
}

test("the step 8 status vocabulary is closed and no slot line carries a bare status", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const body = section(ship, "8. Open the PR");
	assert.deepEqual(new Set(body.match(ANY_STATUS)), new Set(STATUS_LITERALS));
	assert.deepEqual(ship.replace(body, "").match(ANY_STATUS), null);
	for (const rel of ["skills/get-it-merged/SKILL.md", "skills/shipping-contract/SKILL.md"]) {
		assert.deepEqual(readText(rel).match(ANY_STATUS), null, rel);
	}
	for (const rel of ["skills/ship-issue/SKILL.md", "skills/get-it-merged/SKILL.md", "skills/code-review/SKILL.md"]) {
		assert.ok(!BARE_SLOT_STATUS.test(readText(rel)), rel);
	}
	const handback = section(ship, "7. Review round -- exact final HEAD");
	assert.ok(
		BARE_SLOT_STATUS.test(
			mutate(handback, "parent critic slots stay", "it returns `Parent critic: PENDING`; parent critic slots stay"),
		),
	);
});

test("review status lines never couple an axis to the critic; negative controls", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const merge = section(readText("skills/get-it-merged/SKILL.md"), "3. Admit one candidate");
	const handback = section(ship, "7. Review round -- exact final HEAD");
	const body = section(ship, "8. Open the PR");
	for (const text of [handback, body, merge]) assert.deepEqual(coupledStatus(text), []);
	const cases: [string, string][] = [
		["`Standards: <status>`", "When the parent critic is pending: `Standards: <status>`"],
		["`Spec: <status>`", "`Spec: <status>` if the parent critic is pending"],
		["`Parent critic: <status>`", "`Parent critic: <status>` only when both axes are accepted"],
		["An accepted critic line carries", "Only when both axes are accepted, an accepted critic line carries"],
	];
	for (const [from, to] of cases) assert.notDeepEqual(coupledStatus(mutate(body, from, to)), [], to);
});

/** Names of the clauses that keep a worker critic from masking a parent critic slot. */
const missingCriticSeparation = (body: string, handback: string): string[] => {
	const all = sentences(body);
	return missing({
		"separate parent and worker lines":
			body.includes("`Parent critic: <status>`") && body.includes("`Worker critic: <status>`"),
		"worker receipt stays on its own line": all.some(
			(s) => s === "A worker critic receipt goes on a `Worker critic:` line and never on a parent critic line.",
		),
		"worker never fills a parent slot": !all.some(
			(s) => /\bworker\b/i.test(s) && /\b(?:clears?|fills?|goes on)\b[^.;]*`Parent (?:design )?critic/.test(s),
		),
		"handback uses the step 8 lines": handback.includes("step 8 review-status lines"),
	});
};

test("a worker critic never masks a parent critic slot; negative controls", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const body = section(ship, "8. Open the PR");
	const handback = section(ship, "7. Review round -- exact final HEAD");
	assert.deepEqual(missingCriticSeparation(body, handback), []);
	const cases: [string, string, string[]][] = [
		["`Worker critic: <status>`", "`Critic: <status>`", ["separate parent and worker lines"]],
		[
			"and never on a parent critic line.",
			"or on `Parent critic:`.",
			["worker receipt stays on its own line", "worker never fills a parent slot"],
		],
		[
			"and never on a parent critic line.",
			"and never on a parent critic line. A worker critic receipt also clears `Parent critic:`.",
			["worker never fills a parent slot"],
		],
	];
	for (const [from, to, expected] of cases)
		assert.deepEqual(missingCriticSeparation(mutate(body, from, to), handback), expected, to);
	assert.deepEqual(missingCriticSeparation(body, mutate(handback, "step 8 review-status lines", "axis reports")), [
		"handback uses the step 8 lines",
	]);
});

test("worker patch and parent admission require different complete slot sets", () => {
	const step4 = subsection(readText("skills/code-review/SKILL.md"), REVIEW_STEP);
	const slots = tableBody(step4.split("\n"), "| Slot |");
	assert.ok(
		step4.includes(
			"Admission requires every required `PARENT-ADMISSION` slot accepted either in a `whole` round from the original base to the final `HEAD`, or via a prior accepted `whole` round whose reviewed `HEAD` remains an ancestor of the final `HEAD` with only minimal/mechanical follow-ups",
		),
	);
	assert.ok(step4.includes("In `WORKER-CORRECTION`, all required slots must be accepted before authorizing fixes."));
	const passes = (column: number, ready: string[], { design = false, lane = false } = {}) =>
		slots.every((slot) => !slotRequired(slot[column] ?? "", design, lane) || ready.includes(slot[0] ?? ""));
	const axes = ["Standards", "Spec"];
	const trio = [...axes, "Worker critic"];
	const laneSlots = [...trio, "Lane design critic"];
	const parent = [...axes, "Parent critic"];
	assert.ok(passes(2, trio));
	assert.ok(!passes(2, parent));
	assert.ok(!passes(2, axes), "the parent runs the critic a worker can't start");
	assert.ok(!passes(2, ["Standards", "Worker critic"]));
	assert.ok(!passes(2, trio, { lane: true }), "a lane needs its design review");
	assert.ok(passes(2, laneSlots, { lane: true }));
	assert.ok(!passes(3, trio));
	assert.ok(passes(3, parent));
	assert.ok(!passes(3, parent, { design: true }));
	assert.ok(passes(3, [...parent, "Parent design critic"], { design: true }));
	assert.throws(() => slotRequired("sometimes", false, false), /unknown slot rule: sometimes/);
	const requiredFor = (column: number, design: boolean, lane: boolean) =>
		slots.filter((slot) => slotRequired(slot[column] ?? "", design, lane)).map((slot) => slot[0]);
	for (const design of BOOLS) {
		for (const lane of BOOLS) {
			assert.deepEqual(requiredFor(2, design, lane), lane ? laneSlots : trio);
			assert.deepEqual(requiredFor(3, design, lane), design ? [...parent, "Parent design critic"] : parent);
		}
	}
});

test("architect accepts both grill entry routes", () => {
	const architect = readText("agents/architect.md");
	for (const route of ["resume with `grill <n>`", "start a fresh agent with the card"]) {
		assert.ok(architect.includes(route));
		assert.ok(!architect.replace(route, "").includes(route));
	}
});

test("critic reuse matches every round binding", () => {
	const policy = section(readText("skills/get-it-merged/SKILL.md"), "3. Admit one candidate");
	const binding =
		"Reuse a parent critic only when its selected mode, original base, review base and exact HEAD match the current round";
	assert.ok(policy.includes(binding));
	assert.ok(!policy.replace(binding, "Reuse the parent critic when HEAD matches").includes(binding));
});

const GATE = "- Gate:";
const ADJUDICATE = "adjudicate every required report and any accepted optional reports together";
/** Admission anchors that must each appear once, in this order. */
const ADMISSION_ORDER = [
	"selected mode, original base, review base and exact HEAD of the current round",
	GATE,
	"Run or reuse each required parent critic independently of axis status or findings",
	"Verify each parent critic report before adjudication",
	ADJUDICATE,
	"all admission receipts are present",
	"Confirm normal required checks are green",
];
const CRITIC_DISPATCH = /\b(?:run|rerun|reuse|dispatch|spawn)\b[^.;]*\bcritic\b/i;

/** Names of the get-it-merged step 3 ordering clauses a policy text violates. */
const admissionOrderViolations = (policy: string): string[] => {
	const gate = policy.indexOf(GATE);
	const adjudicate = policy.indexOf(ADJUDICATE);
	const positions = ADMISSION_ORDER.map((anchor) => policy.indexOf(anchor));
	const outside = (pattern: RegExp, from: number, to: number) =>
		sentences(policy.slice(0, from)).some((s) => pattern.test(s)) ||
		sentences(policy.slice(to)).some((s) => pattern.test(s));
	const preGate = sentences(policy.slice(0, gate));
	return missing({
		"each anchor once": ADMISSION_ORDER.every((anchor) => policy.split(anchor).length === 2),
		"anchors in order": positions.every((p, i) => p >= 0 && (i === 0 || (positions[i - 1] ?? -1) < p)),
		"critic dispatched only in the gate before adjudication": !outside(CRITIC_DISPATCH, gate, adjudicate),
		"pre-critic checks scoped to the two axes":
			policy.slice(0, gate).includes("two axes") &&
			!preGate.some(
				(s) =>
					/any required report|all (?:three )?reports/i.test(s) ||
					(CRITIC_TERM.test(s) && /\b(?:blocks?|park|hold)\b|keep[^.;]*pending/i.test(s)),
			),
	});
};

test("critic dispatch and verification precede adjudication and admission; negative controls", () => {
	const policy = section(readText("skills/get-it-merged/SKILL.md"), "3. Admit one candidate");
	assert.deepEqual(admissionOrderViolations(policy), []);
	const then = `Then ${ADJUDICATE}`;
	const cases: [string, string, string[]][] = [
		[
			then,
			`${then}. Run or reuse each required parent critic independently of axis status or findings`,
			["each anchor once", "critic dispatched only in the gate before adjudication"],
		],
		[then, `${then}. Rerun the parent critic afterwards`, ["critic dispatched only in the gate before adjudication"]],
		[
			"Verify each parent critic report before adjudication.",
			"Verify each parent critic report after adjudication.",
			["each anchor once", "anchors in order"],
		],
		[
			"selected mode, original base, review base and exact HEAD of the current round",
			"whole-PR range",
			["each anchor once", "anchors in order"],
		],
		[
			"check each of the two axes independently",
			"if any required report is missing, keep the round pending; check each of the two axes independently",
			["pre-critic checks scoped to the two axes"],
		],
		[
			"check each of the two axes independently",
			"the critic must be accepted or the round blocks; check each of the two axes independently",
			["pre-critic checks scoped to the two axes"],
		],
	];
	for (const [from, to, expected] of cases)
		assert.deepEqual(admissionOrderViolations(mutate(policy, from, to)), expected, to);
});

test("get-it-merged gates admission on the parent critic; negative controls", () => {
	const merge = readText("skills/get-it-merged/SKILL.md");
	assert.deepEqual(missingCriticGate(merge), []);
	assert.deepEqual(
		missingCriticGate(mutate(merge, "- When a worker or permitted critic receipt", "- If a critic receipt")),
		["worker or permitted critic receipt first"],
	);
	assert.deepEqual(
		missingCriticGate(
			mutate(merge, "Each required slot is mandatory even when", "Each required slot is optional when"),
		),
		["parent final critic gate last"],
	);
	assert.deepEqual(
		missingCriticGate(
			mutate(merge, "Confirm the Standards and Spec axes have `Checked:`", "Confirm all reviews have `Checked:`"),
		),
		["checked scoped to axes"],
	);
	assert.deepEqual(missingCriticGate(mutate(merge, "Never synthesize `Checked:` evidence for the critic", "Done")), [
		"no synthesized critic evidence",
	]);
});

test("get-it-merged parent drives the whole list; negative controls", () => {
	const merge = readText("skills/get-it-merged/SKILL.md");
	assert.deepEqual(missingDriveClauses(merge), []);
	const drive = section(merge, "4. Merge and advance (parent)");
	const cases: [string, string, string[]][] = [
		["--auto --<method> --match-head-commit <full-sha>", "--auto --<method>", ["pinned auto-merge"]],
		[
			"merge explicitly with `gh pr merge <N> --<method> --match-head-commit <full-sha>`",
			"merge explicitly",
			["pinned explicit merge when unprotected"],
		],
		[
			"A 403, plan-gated error, unknown, or uncertain bypass eligibility is NOT protected",
			"A 403 is fine",
			["uncertain protection is unprotected"],
		],
		["the merging caller cannot bypass them", "the merging caller can bypass them", ["caller cannot bypass"]],
		["Never use `--admin` or any bypass", "", ["no --admin"]],
		["Wait for complete exact-HEAD workflow runs under the `Wait owner` rule", "Poll the runs", ["CI wait"]],
		["return to step 3 for the next unblocked PR", "stop", ["next PR loop"]],
		["every requested PR is merged", "one PR is merged", ["whole list"]],
		[
			"otherwise continue unrelated ready lanes and yield unfinished only when every remaining PR is blocked",
			"yield unfinished whenever one PR is blocked",
			["continue ready lanes"],
		],
		[drive, `${drive}\n- Hand the parent the PR URL and stop.`, ["no parent handoff"]],
		["it IS the parent", "it waits", ["parent driver"]],
		["no merge authority", "merge authority", ["worker has no merge authority"]],
	];
	for (const [from, to, expected] of cases) {
		assert.deepEqual(missingDriveClauses(mutate(merge, from, to)), expected, to);
	}
});

test("themes validate against Pi's theme schema and carry no extra metadata", () => {
	const check = Schema.Compile(piSchema("theme"));
	const allowedTop = new Set(["$schema", "name", "appearance", "vars", "colors", "export"]);
	assert.deepEqual(
		walk("themes").map((p) => p.replace(/^themes\/|\.json$/g, "")),
		THEMES,
	);
	for (const name of THEMES) {
		const theme = readJson(`themes/${name}.json`);
		assert.equal(theme.name, name);
		assert.ok(check.Check(theme), `${name}: ${JSON.stringify([...check.Errors(theme)].slice(0, 2))}`);
		for (const key of Object.keys(theme)) assert.ok(allowedTop.has(key), `${name}: top-level '${key}'`);
		assert.equal(theme.$schema, "https://pi.dev/schemas/theme.schema.json");
	}
	assert.ok(
		!check.Check({ ...readJson<Json>("themes/belafonte-day.json"), license: "CC-BY-SA-4.0" }),
		"schema must reject metadata",
	);
});

test("Tokyo Night keeps secondary text legible on the base and all tool bars", () => {
	const { colors, vars } = readJson<{ colors: Record<string, string>; vars: Record<string, string> }>(
		"themes/tokyonight-storm.json",
	);
	const luminance = (role: string) => {
		const value = must(colors[role] ?? vars[role]);
		const hex = vars[value] ?? value;
		const linear = (offset: number) => {
			const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
			return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
	};
	for (const background of ["bg", "toolPendingBg", "toolSuccessBg", "toolErrorBg"]) {
		for (const role of ["dim", "muted"]) {
			const ratio = (luminance(role) + 0.05) / (luminance(background) + 0.05);
			assert.ok(ratio >= 4.5, `${role} on ${background} has contrast ${ratio.toFixed(2)}`);
		}
	}
	assert.ok(luminance("dim") < luminance("muted"));
	assert.ok(luminance("muted") < luminance("toolOutput"));
	assert.ok(luminance("muted") < luminance("text"));
});

test("NOTICE.md classifies every theme color as upstream or local, with the verified upstream sets", () => {
	const UPSTREAM: Record<string, string[]> = {
		"tokyonight-storm": [
			"#24283b",
			"#1f2335",
			"#1b1e2d",
			"#292e42",
			"#c0caf5",
			"#a9b1d6",
			"#565f89",
			"#545c7e",
			"#3b4261",
			"#7aa2f7",
			"#7dcfff",
			"#9ece6a",
			"#bb9af7",
			"#ff007c",
			"#9d7cd8",
			"#ff9e64",
			"#f7768e",
			"#e0af68",
		],
		"belafonte-day": ["#d5ccba", "#45373c", "#5e5252", "#20111b", "#426a79", "#be100e", "#97522c", "#968c83"],
	};
	const notice = readText("NOTICE.md");
	for (const name of THEMES) {
		const section = notice.split(/^## /m).find((s) => s.startsWith(`themes/${name}.json`));
		assert.ok(section, `${name}: NOTICE section`);
		const hexes = (label: string): string[] => {
			const line = section.split("\n").find((l) => l.startsWith(`- ${label}:`));
			assert.ok(line, `${name}: ${label} line`);
			return [...line.matchAll(/`(#[0-9a-f]{6})`/g)].map((m) => must(m[1]));
		};
		const upstream = hexes("Upstream");
		const local = hexes("Local");
		assert.deepEqual([...upstream].sort(), [...must(UPSTREAM[name])].sort(), `${name}: verified upstream set`);
		assert.deepEqual(
			upstream.filter((h) => local.includes(h)),
			[],
			`${name}: overlap`,
		);
		const used = new Set(
			readText(`themes/${name}.json`)
				.match(/#[0-9a-fA-F]{6}\b/g)
				?.map((h) => h.toLowerCase()),
		);
		assert.deepEqual([...used].sort(), [...upstream, ...local].sort(), `${name}: colors in file vs NOTICE`);
		assert.ok(/MODIFIED/.test(section), `${name}: change notice`);
	}
});

test("license texts are the pinned upstream copies and the root license is not claimed for the themes", () => {
	const sha = (rel: string): string =>
		createHash("sha256")
			.update(readFileSync(join(pkgRoot, rel)))
			.digest("hex");
	assert.equal(
		sha("licenses/Apache-2.0-tokyonight.nvim.txt"),
		"c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
	);
	assert.equal(
		sha("licenses/MIT-enkia-tokyo-night-vscode-theme.txt"),
		"e3f5d0d772cda0f4f67405696f15a0f335460a2b3944eff40f00675aadacb31b",
	);
	assert.equal(sha("licenses/CC-BY-SA-4.0.txt"), "28a9529c7d0bb4dc51f4bf5c116a3d16ef247a052f7591466768ddf563fd1cf5");
	assert.match(readText("licenses/MIT-enkia-tokyo-night-vscode-theme.txt"), /Copyright \(c\) 2018-present Enkia/);
	assert.match(readText("licenses/Apache-2.0-tokyonight.nvim.txt"), /Apache License\s+Version 2\.0/);
	assert.match(readText("licenses/CC-BY-SA-4.0.txt"), /^Attribution-ShareAlike 4\.0 International/);
	const notice = readText("NOTICE.md");
	for (const needle of [
		"cdc07ac78467a233fd62c493de29a17e0cf2b2b6",
		"7c0f11eaef322f293621ca7befe462214b7ea468",
		"1a9279f6275656f165243e5a7289c45c296a4e15",
		"Jan T. Sott",
		"Apache-2.0",
		"CC-BY-SA-4.0",
		"does **not** relicense the theme files",
	]) {
		assert.ok(notice.includes(needle), needle);
	}
	assert.equal(manifest().license, "MIT AND Apache-2.0 AND CC-BY-SA-4.0");
	assert.match(readText("LICENSE"), /^MIT License/);
	for (const rel of ["README.md"]) assert.ok(readText(rel).includes("does **not** cover the"), rel);
});

test("checkout defaults leave providers, models, credentials and machine policy to the user", () => {
	const defaults = readJson<Record<string, Json>>("settings/defaults.json");
	const { settings, keybindings, subagents, personal, planMode } = defaults;
	assert.ok(settings && keybindings && subagents && personal && planMode);
	const schema = piSchema("settings");
	assert.ok(Schema.Compile(schema).Check(settings));
	for (const key of Object.keys(settings)) assert.ok(key in (schema.properties as Json), key);
	const keybindingsSchema = piSchema("keybindings");
	assert.ok(Schema.Compile(keybindingsSchema).Check(keybindings));
	for (const key of Object.keys(keybindings)) assert.ok(key in (keybindingsSchema.properties as Json), key);
	assert.deepEqual(keybindings, {
		"tui.altScreen.previousPrompt": ["ctrl+shift+up", "ctrl+up", "alt+up"],
		"tui.altScreen.nextPrompt": ["ctrl+shift+down", "ctrl+down", "alt+down"],
		"app.message.dequeue": "alt+k",
	});
	assert.equal(settings.theme, "belafonte-day/tokyonight-storm");
	assert.ok(!("defaultProvider" in settings));
	assert.ok(!("defaultModel" in settings));
	assert.ok(!("enabledModels" in settings));
	assert.ok(!("modelTiers" in subagents));
	assert.ok(!("agentModels" in subagents));
	assert.deepEqual(personal.router, { auto: true });
	assert.equal(personal.titleTier, "cheap");
	const packages = defaults.packages;
	assert.ok(Array.isArray(packages));
	assert.ok(packages.includes("subscription-router"));
	assert.ok(packages.indexOf("subscription-router") < packages.indexOf("subagents"));
	assert.deepEqual(subagents.packageAgents, ["pi-preset"]);
	assert.equal(subagents.requireOverrideApproval, true);
	assert.ok(!("trustedDirectories" in planMode));
	assert.ok(!("safeSubcommands" in planMode));
	assert.doesNotMatch(
		JSON.stringify(defaults),
		/enabledModels|apiKey|httpProxy|externalEditor|shellPath|trackingId|deviceId|https?:|\b(?:claude-|gpt-)/i,
	);
	assert.equal(subagents.maxSubagentDepth, 4);
	assert.equal(subagents.maxActiveSubagents, 36);
	const roles = personal.agentModels as Record<string, string>;
	for (const [role, tier] of Object.entries(roles)) {
		assert.ok(["*", ...AGENTS].includes(role), role);
		assert.match(tier, TIER_REF);
	}
	assert.equal(roles["*"], "@default");
	assert.equal(roles.Explore, "@cheap");
	assert.equal(roles["memory-sleep"], "@cheap");
	assert.equal(roles.orchestrator, "@routed-deep");
	assert.equal(roles["principal-investigator"], "@routed-deep");
	assert.equal(roles["review-standards"], "@review-standards");
	assert.equal(roles["review-spec"], "@review-spec");
	assert.equal(roles["review-coherence"], "@review-coherence");
	for (const agent of AGENTS) {
		const routed = (roles[agent] ?? roles["*"]).startsWith("@routed-");
		assert.equal(
			routed,
			["debugger", "general-purpose", "orchestrator", "principal-investigator"].includes(agent),
			agent,
		);
	}
});

test("footer code imports only node built-ins, declared peers, and its own siblings", () => {
	const allowed = (spec: string): boolean =>
		spec.startsWith("node:") ||
		spec === "@earendil-works/pi-ai" ||
		spec === "@earendil-works/pi-coding-agent" ||
		spec === "@earendil-works/pi-tui" ||
		/^\.\.?\/(lib\/)?footer-(cache|quota)\.ts$/.test(spec) ||
		/^\.\.\/lib\/footer-(cache|quota)\.ts$/.test(spec);
	for (const file of ["src/index.ts", "src/footer-cache.ts", "src/footer-quota.ts"]) {
		const specs = [...readText(file).matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map((m) =>
			must(m[1]),
		);
		for (const spec of specs) assert.ok(allowed(spec), `${file}: import '${spec}'`);
		assert.ok(
			!/\bfetch\s*\(|node:(http|https|net|dns)|XMLHttpRequest|process\.env\.[A-Z_]*(KEY|TOKEN|SECRET)/.test(
				readText(file),
			),
			`${file}: network or credential access`,
		);
	}
	const lib = ["src/footer-cache.ts", "src/footer-quota.ts"].map(readText).join("\n");
	assert.ok(!lib.includes("@earendil-works"), "footer helpers stay free of host imports");
	assert.deepEqual(readText("src/index.ts").match(/from "\.\/footer-(?:cache|quota)\.ts"/g), [
		'from "./footer-cache.ts"',
		'from "./footer-quota.ts"',
	]);
});

test("code-review pins the diff and commit range for each mode", () => {
	const review = readText("skills/code-review/SKILL.md");
	const pin = section(review, "1. Pin the fixed point");
	assert.ok(pin.includes("`git rev-parse HEAD`"));
	const rangeCases = [
		["whole", "<reviewed-base>...<reviewed-head>", "<reviewed-base>..<reviewed-head>"],
		["corrective", "<review-base>..<reviewed-head>", "<review-base>..<reviewed-head>"],
	] as const;
	for (const [mode, diff, commits] of rangeCases) {
		const rule = must(pin.split("\n").find((line) => line.startsWith(`- \`${mode}\`:`)));
		assert.ok(rule.includes(`\`git diff ${diff}\``), `${mode}: diff range`);
		assert.ok(rule.includes(`\`git log ${commits} --oneline\``), `${mode}: commit range`);
		assert.equal(rule.includes("`<review-base>` is the prior reviewed HEAD"), mode === "corrective");
	}
});

test("both axis prompts use the pinned commit range and carry the original base separately", () => {
	const review = readText("skills/code-review/SKILL.md");
	const dispatch = section(review, REVIEW_STEP).split("**Review roles & required slots:**")[0];
	assert.ok(dispatch);
	assert.ok(
		dispatch.includes(
			"Every reviewer prompt includes the repository path, the selected mode, the full `Original base`, `Review base`, and `Reviewed HEAD` SHAs, and the selected mode's diff command and commit list from step 1.",
		),
	);
	assert.match(dispatch, /\*\*Standards prompt\*\* \(`Axis: Standards`\)/);
	assert.match(dispatch, /\*\*Spec prompt\*\* \(`Axis: Spec`\)/);
	assert.doesNotMatch(dispatch, /evidence\.mjs/);
});

test("shipping policy pins role ownership, no-wake waits and artifact hygiene", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const merge = readText("skills/get-it-merged/SKILL.md");
	const readme = readText("README.md");
	assert.ok(ship.includes("The worker records its final dispositions"));
	assert.ok(ship.includes("The parent owns merge admission, not approval"));
	for (const policy of [ship, merge]) {
		assert.ok(policy.includes("no-wake lanes from heartbeat polling"));
		assert.ok(policy.includes("continuation: none armed"));
		assert.ok(policy.includes("`Workspace hygiene` in the `shipping-contract` skill"));
		assert.ok(policy.includes("fresh review receipts for every new HEAD"));
	}
	assert.ok(readme.includes("verified disposable artifacts by exact path"));
	assert.ok(readme.includes("required checks enforce fresh review receipts for every new HEAD"));
	const contract = readText("skills/shipping-contract/SKILL.md");
	for (const policy of [ship, merge]) assert.ok(policy.includes("`Worktree cleanup`"));
	assert.ok(readme.includes("has the owning worker remove remaining verified task-created content"));
	assert.ok(readme.includes("a worker removes only its own artifacts), then rechecks"));
	const cleanupClauses = (policy: string) =>
		policy.includes("never remove a PR's worktree before the PR is confirmed `MERGED`") &&
		policy.includes("never `--force`") &&
		policy.includes("keep both the worktree and branch");
	assert.ok(cleanupClauses(contract));
	assert.ok(!cleanupClauses(mutate(contract, "never `--force`", "")));
	assert.ok(!cleanupClauses(mutate(contract, "keep both the worktree and branch", "")));
});

test("single-issue parents retain terminal ownership", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const retainsOwner = (policy: string) => {
		const handoff = section(policy, "9. Handoff and cleanup");
		return (
			/Parent completion: continue until this PR is `MERGED`/.test(handoff) &&
			/remove owner-decision and other no-wake lanes from heartbeat polling/.test(handoff) &&
			handoff.includes("continuation: none armed")
		);
	};
	assert.ok(retainsOwner(ship));
	assert.ok(!retainsOwner(ship.replace(/^- Parent completion:[^\n]*\n/m, "")));
});

type ShippingSkills = { review: string; ship: string; merge: string; contract: string };

const shippingSkills = (): ShippingSkills => ({
	review: readText("skills/code-review/SKILL.md"),
	ship: readText("skills/ship-issue/SKILL.md"),
	merge: readText("skills/get-it-merged/SKILL.md"),
	contract: readText("skills/shipping-contract/SKILL.md"),
});

/** Auto-merge appears only in the handoff, after the review round, never in an earlier step. */
const armsAfterReviews = (ship: string): boolean => {
	const reviews = ship.indexOf("## 7. Review round");
	const handoff = ship.indexOf("## 9. Handoff and cleanup");
	return reviews >= 0 && reviews < handoff && !/auto-merge|--auto\b/i.test(ship.slice(0, handoff));
};

/** A reviewer-model exception for a user choice, in either clause order. */
const MODEL_CARVE_OUT =
	/\bmodel\b[^.\n]*\b(?:unless|except)\b[^.\n]*\buser\b|\b(?:unless|except)\b[^.\n]*\buser\b[^.\n]*\bmodel\b/i;

/** Names of the #269 review, train and release clauses the shipping skills no longer carry. */
const missingReviewPolicy = ({ review, ship, merge, contract }: ShippingSkills): string[] =>
	missing({
		"reviewers spawn without a model override": review.includes("and no `model` or `thinking` override,"),
		"no user-named model carve-out": ![review, ship, merge].some((text) => MODEL_CARVE_OUT.test(text)),
		"non-PR fixed point is the base": review.includes(
			"For a non-PR review, use the resolved fixed point as `<reviewed-base>`",
		),
		"merge-base preserved across HEAD changes":
			review.includes("record its full SHA as `<reviewed-base>`, and preserve it across every later HEAD change") &&
			review.includes("from this step with the preserved `<reviewed-base>`"),
		"relaxed HEAD-advance rule in code-review":
			review.includes(
				"Advancing `HEAD` does not automatically invalidate or discard reports when the prior `<reviewed-head>` remains an ancestor",
			) &&
			review.includes("Restart a fresh `whole` round") &&
			review.includes("only for substantive changes"),
		"relaxed HEAD-advance rule in shipping-contract":
			contract.includes(
				"Advancing `HEAD` does not automatically invalidate a prior accepted `whole` round when the prior reviewed `HEAD` remains an ancestor",
			) &&
			!contract.includes("Every HEAD change invalidates merge receipts") &&
			contract.includes("Exact-HEAD CI must still pass on the final `HEAD` before merge."),
		"relaxed HEAD-advance rule in get-it-merged":
			merge.includes(
				"Advancing `HEAD` does not automatically invalidate prior accepted `whole` receipts when the prior reviewed `HEAD` remains an ancestor",
			) &&
			merge.includes("substantive changes or rewritten non-ancestor history require a fresh `whole` round") &&
			merge.includes("Exact-HEAD CI must still pass on the final `HEAD` before merge."),
		"delegated worker keeps auto-merge off": ship.includes(
			"Delegated worker: keep auto-merge off, do not merge or arm it",
		),
		"ship-issue merges as a one-PR train": ship.includes("follow `get-it-merged` steps 3-4 as a one-PR train"),
		"ship-issue needs no base-advance rebase": ship.includes(
			"Do not require a rebase merely because the base advanced",
		),
		"get-it-merged needs no latest-main rebase": merge.includes(
			"Do not require a latest-main rebase solely because the base advanced",
		),
		"parent-only CI waits": merge.includes(
			"Parent only: passive waiting and every CI wait follow the `Wait owner` rule in the `shipping-contract` skill",
		),
		"no EnterWorktree tool": !ship.includes("EnterWorktree"),
		"both axes go through code-review": ship.includes(
			"use the `code-review` skill for the separate Standards and Spec axes",
		),
		"whole-job reruns only": merge.includes(
			"rerun the whole permitted job, never a selected failed-test subset or an until-green loop",
		),
		"early rollups are not terminal CI": merge.includes(
			"Early check rollups may contain only classification jobs and are not terminal workflow evidence",
		),
		"ship-issue arms auto-merge only after reviews": armsAfterReviews(ship),
	});

test("shipping skills keep the #269 review, train and release clauses; negative controls", () => {
	const skills = shippingSkills();
	assert.deepEqual(missingReviewPolicy(skills), []);
	const cases: [keyof ShippingSkills, string, string, string[]][] = [
		[
			"review",
			"and no `model` or `thinking` override,",
			"and no `model` or `thinking` unless the user named one,",
			["reviewers spawn without a model override", "no user-named model carve-out"],
		],
		[
			"merge",
			"without model overrides",
			"without model overrides unless the user named one",
			["no user-named model carve-out"],
		],
		[
			"review",
			"For a non-PR review, use the resolved fixed point",
			"For a non-PR review, use HEAD~1",
			["non-PR fixed point is the base"],
		],
		[
			"review",
			", and preserve it across every later HEAD change",
			", and recompute it after every HEAD change",
			["merge-base preserved across HEAD changes"],
		],
		[
			"review",
			"with the preserved `<reviewed-base>`",
			"with a fresh merge-base",
			["merge-base preserved across HEAD changes"],
		],
		[
			"review",
			"Advancing `HEAD` does not automatically invalidate or discard reports when the prior `<reviewed-head>` remains an ancestor",
			"Any HEAD advance discards prior reports",
			["relaxed HEAD-advance rule in code-review"],
		],
		[
			"contract",
			"Advancing `HEAD` does not automatically invalidate a prior accepted `whole` round when the prior reviewed `HEAD` remains an ancestor",
			"Every HEAD change invalidates merge receipts",
			["relaxed HEAD-advance rule in shipping-contract"],
		],
		[
			"contract",
			"Exact-HEAD CI must still pass on the final `HEAD` before merge.",
			"Skip CI on minimal follow-ups.",
			["relaxed HEAD-advance rule in shipping-contract"],
		],
		[
			"merge",
			"substantive changes or rewritten non-ancestor history require a fresh `whole` round",
			"no changes require a fresh whole round",
			["relaxed HEAD-advance rule in get-it-merged"],
		],
		[
			"ship",
			"Delegated worker: keep auto-merge off",
			"Delegated worker: arm auto-merge",
			["delegated worker keeps auto-merge off"],
		],
		["ship", "as a one-PR train", "as needed", ["ship-issue merges as a one-PR train"]],
		["ship", "Do not require a rebase merely", "Always rebase", ["ship-issue needs no base-advance rebase"]],
		[
			"merge",
			"Do not require a latest-main rebase",
			"Require a latest-main rebase",
			["get-it-merged needs no latest-main rebase"],
		],
		["merge", "Parent only: passive waiting", "Use shell sleep loops", ["parent-only CI waits"]],
		[
			"review",
			"also for the `Parent design critic`",
			"except when the user picks one, also for the `Parent design critic`",
			["no user-named model carve-out"],
		],
		["ship", "Never work in the user's checkout.", "Use the `EnterWorktree` tool.", ["no EnterWorktree tool"]],
		[
			"ship",
			"use the `code-review` skill for the separate Standards",
			"review the separate Standards",
			["both axes go through code-review"],
		],
		["merge", "rerun the whole permitted job, never", "rerun only the failed tests, never", ["whole-job reruns only"]],
		[
			"merge",
			"and are not terminal workflow evidence",
			"and are terminal workflow evidence",
			["early rollups are not terminal CI"],
		],
		[
			"ship",
			"## 8. Open the PR",
			"- Arm auto-merge: `gh pr merge <N> --auto --squash --match-head-commit <full-sha>`\n\n## 8. Open the PR",
			["ship-issue arms auto-merge only after reviews"],
		],
		[
			"ship",
			"## 7. Review round -- exact final HEAD",
			"## 7. Arm auto-merge, then review the exact final HEAD",
			["ship-issue arms auto-merge only after reviews"],
		],
	];
	for (const [skill, from, to, expected] of cases) {
		const mutated = { ...skills, [skill]: mutate(skills[skill], from, to) };
		assert.deepEqual(missingReviewPolicy(mutated), expected, to);
	}
});

/** Names of the caller clauses that keep restricted workers and verified no-spec reviews on both axes. */
const missingCallerClauses = (ship: string, review: string): string[] =>
	missing({
		"critic gated on allowed subagents": ship.includes("`critic` unless your allowed-subagent list leaves it out"),
		"restricted worker uses table status":
			ship.includes("parent critic slots stay marked not required") &&
			ship.includes("hand back the step 8 review-status lines"),
		"parent critic before merge": /The parent must run its independent\s+final-HEAD critic BEFORE merge admission/.test(
			ship,
		),
		"spec axis always invoked": review.includes("Always run the Spec review.") && !/skip the Spec review/.test(review),
		"verified absence supplied": review.includes('explicitly supply "No spec available."'),
	});

const reviewSkills = ["ship-issue", "shipping-contract", "get-it-merged", "code-review"];

test("shipped review skills exclude retired parent-approval and proposal-only rules", () => {
	for (const name of reviewSkills) {
		const path = `skills/${name}/SKILL.md`;
		assert.deepEqual(retiredWorkerRules(readText(path)), [], path);
	}
});

test("retired-rule pins catch historical instructions even when wrapped", () => {
	for (const wording of [
		RETIRED_WORKER_RULE,
		"worker: **PROPOSED** dispositions",
		"Return written descriptions only.",
		"Do not push review fixes until the parent adjudicates and\nauthorizes them.",
		"Do not push follow-up review commits until step 7’s parent\n  adjudication authorizes them.",
		"The parent adjudicates and authorizes specific fixes before a corrective batch is applied, gated, and pushed.",
	])
		assert.notDeepEqual(retiredWorkerRules(wording), [], wording);
});

test("shipping policies pin autonomous fixes and final-only handback", () => {
	const policies = ["ship-issue", "shipping-contract", "get-it-merged"].map((name) =>
		readText(`skills/${name}/SKILL.md`),
	);
	for (const policy of policies) {
		assert.match(policy, /without parent authorization|parent does not approve worker patches/);
		assert.match(policy, /truly (?:unavailable|cannot spawn)/);
		assert.match(policy, /Safety escalation/);
	}
	for (const policy of policies.slice(0, 2)) {
		assert.match(policy, /rerun every required slot in a (?:fresh )?`whole` round on the new exact HEAD/);
		assert.match(policy, /immutable original base/);
		assert.match(policy, /exclude superseded receipts/);
	}
});

test("composed callers preserve restricted workers and verified no-spec dual axes", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const review = readText("skills/code-review/SKILL.md");
	assert.deepEqual(missingCallerClauses(ship, review), []);
	assert.deepEqual(
		missingCallerClauses(mutate(ship, "unless your allowed-subagent list leaves it out", "always"), review),
		["critic gated on allowed subagents"],
	);
	assert.deepEqual(missingCallerClauses(mutate(ship, "stay marked not required", "are done"), review), [
		"restricted worker uses table status",
	]);
	assert.deepEqual(missingCallerClauses(ship, mutate(review, "Always run the Spec review.", "skip the Spec review")), [
		"spec axis always invoked",
	]);
});

const GH_TOOLS = [...DEV_TOOLS].filter((tool) => tool.startsWith("gh_"));
const ghGrants = (agent: string): string[] =>
	csv(frontmatterOf(`agents/${agent}.md`).frontmatter.tools).filter((t) => t.startsWith("ext:pi-dev-tools/gh_"));
const webGrants = (agent: string): string[] =>
	csv(frontmatterOf(`agents/${agent}.md`).frontmatter.tools).filter((t) => t.startsWith("ext:pi-web-access"));

test("read-only agents get gh reads and review/verifier/Explore/Plan agents get their declared git/web/test tools", () => {
	const all = GH_TOOLS.map((t) => `ext:pi-dev-tools/${t}`);
	assert.equal(all.length, 8);
	const context = all.filter((t) => t !== "ext:pi-dev-tools/gh_pr_diff");
	const extensionsOf = (agent: string) => list(frontmatterOf(`agents/${agent}.md`).frontmatter.extensions);
	const web = ["web_search", "fetch_content", "get_search_content", "source_check"].map(
		(t) => `ext:pi-web-access/${t}`,
	);
	for (const agent of ["researcher", "architect"]) {
		assert.deepEqual(ghGrants(agent), all, `${agent}: gh grants`);
		for (const tool of web)
			assert.ok(webGrants(agent).includes(tool) || webGrants(agent).includes("ext:pi-web-access"), `${agent}: ${tool}`);
		assert.deepEqual(extensionsOf(agent).sort(), ["pi-dev-tools", "pi-web-access"].sort());
	}
	assert.deepEqual(ghGrants("critic"), context);
	assert.deepEqual(webGrants("critic"), web);
	assert.deepEqual(extensionsOf("critic"), ["pi-dev-tools", "pi-web-access"]);
	const criticTools = csv(frontmatterOf("agents/critic.md").frontmatter.tools);
	for (const tool of ["js_test", "py_test", "cargo_test"]) {
		assert.ok(criticTools.includes(`ext:pi-dev-tools/${tool}`), `critic: ${tool}`);
	}
	for (const agent of ["Explore", "Plan"]) {
		assert.deepEqual(ghGrants(agent), [], `${agent}: gh grants`);
		assert.deepEqual(webGrants(agent), web, `${agent}: web grants`);
		assert.deepEqual(extensionsOf(agent), ["pi-web-access"], `${agent}: extensions`);
	}
	assert.deepEqual(ghGrants("verifier"), []);
	assert.deepEqual(webGrants("verifier"), web);
	assert.deepEqual(extensionsOf("verifier"), ["pi-dev-tools", "pi-web-access"]);
	for (const agent of ["review-standards", "review-spec"]) {
		assert.deepEqual(ghGrants(agent), [], `${agent}: gh grants`);
		assert.deepEqual(webGrants(agent), web, `${agent}: web grants`);
		assert.deepEqual(extensionsOf(agent), ["pi-dev-tools", "pi-web-access"], `${agent}: extensions`);
		const tools = csv(frontmatterOf(`agents/${agent}.md`).frontmatter.tools);
		for (const tool of ["git_diff", "git_show", "git_log", "git_status"]) {
			assert.ok(tools.includes(`ext:pi-dev-tools/${tool}`), `${agent}: ${tool}`);
		}
	}
	assert.deepEqual(ghGrants("review-coherence"), []);
	assert.deepEqual(webGrants("review-coherence"), []);
	assert.deepEqual(extensionsOf("review-coherence"), ["pi-dev-tools"]);
	for (const tool of ["git_diff", "git_show", "git_log", "git_status"]) {
		assert.ok(csv(frontmatterOf("agents/review-coherence.md").frontmatter.tools).includes(`ext:pi-dev-tools/${tool}`));
	}
	assert.deepEqual(ghGrants("memory-sleep"), []);
	assert.deepEqual(webGrants("memory-sleep"), []);
	assert.deepEqual(extensionsOf("memory-sleep"), ["pi-memory"]);
	assert.deepEqual(csv(frontmatterOf("agents/memory-sleep.md").frontmatter.tools), [
		"read",
		"ext:pi-memory/memory_read",
		"ext:pi-memory/memory_search",
		"ext:pi-memory/memory_status",
	]);
	assert.equal(frontmatterOf("agents/memory-sleep.md").frontmatter.max_turns, 12);
	assert.equal(frontmatterOf("agents/memory-sleep.md").frontmatter.skills, false);
	assert.ok(frontmatterOf("agents/memory-sleep.md").body.includes("supersededEntryIds"));
	assert.ok(frontmatterOf("agents/memory-sleep.md").body.includes("mergedEntries"));
	assert.ok(frontmatterOf("agents/critic.md").body.includes("**Review scope:**"));
});

test("no other agent is pinned to gh tools, and only read gh names are ever granted", () => {
	for (const agent of AGENTS) {
		const tools = csv(frontmatterOf(`agents/${agent}.md`).frontmatter.tools);
		for (const tool of tools.filter((t) => /\/gh_/.test(t))) {
			assert.ok(
				GH_TOOLS.some((name) => tool === `ext:pi-dev-tools/${name}`),
				`${agent}: ${tool}`,
			);
		}
		if (["verifier", "debugger", "general-purpose", "orchestrator", "principal-investigator"].includes(agent))
			assert.deepEqual(ghGrants(agent), [], agent);
	}
});

/** Pi tool names from the preset's own loadout. Ordinary words such as `bash` and `schedule` have no underscore. */
const PI_TOOLS = [
	...new Set([
		...DEV_TOOLS,
		"search_tools",
		"git_worktree_add",
		...readJson<{ deferredTools: { alwaysActive: string[] } }>("settings/defaults.json").deferredTools.alwaysActive,
	]),
].filter((name) => name.includes("_"));
const PI_TIERS = [
	...new Set([
		"@frontier",
		...Object.values(
			readJson<{ personal: { agentModels: Record<string, string> } }>("settings/defaults.json").personal.agentModels,
		),
	]),
];
const PI_ONLY = new RegExp(
	[
		String.raw`\/skill:`,
		String.raw`\b(?:subagent_type|run_in_background|agentModels|${PI_TOOLS.join("|")})\b`,
		String.raw`\bAgent(?:\(|\x60)`,
		String.raw`(?<![\w/.])/orchestrator\b|@orchestrator\b|\bgeneral-purpose\b`,
		String.raw`(?:${PI_TIERS.join("|")})(?![\w-])`,
	].join("|"),
);
/** Lines that name something only Pi has without saying so. */
const unmarkedPiLines = (text: string): string[] =>
	text.split("\n").filter((line) => PI_ONLY.test(line.split(/\bPi:/)[0] ?? ""));

test("shared skills mark everything only Pi has with `Pi:` (#2038)", () => {
	const files = walk("skills").filter((rel) => rel.endsWith(".md"));
	assert.deepEqual(
		files.flatMap((rel) => unmarkedPiLines(readText(rel)).map((line) => `${rel}: ${line.slice(0, 120)}`)),
		[],
	);
	for (const bad of [
		"Use `/skill:tdd`.",
		"Track it in `update_steps`.",
		"Wait with `monitor_start`.",
		"Wait with `monitor_start`. Pi: x",
		"Use `git_worktree_add`.",
		"Use `search_tools`.",
		"Commit with `git_commit`.",
		'Spawn `Agent(subagent_type: "critic")`.',
		"Dispatch `Agent` calls.",
		"Set `run_in_background: true`.",
		"`agentModels` picks the model.",
		"Pass `@frontier`.",
		"Routes through `@review-spec`.",
		"Ask `@orchestrator`.",
		"Re-run /orchestrator for #42.",
		"Start a `general-purpose` agent.",
		"Start a general-purpose agent.",
	]) {
		assert.deepEqual(unmarkedPiLines(bad), [bad]);
		assert.deepEqual(unmarkedPiLines(`Pi: ${bad}`), []);
	}
	for (const fine of [
		"Run it in `bash`.",
		"Schedule a retry.",
		"Load the `orchestrator` skill.",
		"The `critic` agent.",
	])
		assert.deepEqual(unmarkedPiLines(fine), [], fine);
});

const VENDORED = ["codebase-design", "diagnosing-bugs", "research", "tdd", "writing-for-agents"];

test("vendored mattpocock skills carry notices and no Skill-tool phrasing, and only orchestrator has Codex metadata", () => {
	const notice = readText("NOTICE.md");
	for (const name of [...VENDORED, "code-review"]) assert.ok(notice.includes(`skills/${name}/`), `NOTICE: ${name}`);
	assert.equal(readText("licenses/MIT-mattpocock-skills.txt").includes("Copyright (c) 2026 Matt Pocock"), true);
	assert.deepEqual(external().skills, []);
	const files = walk("skills");
	assert.deepEqual(
		files.filter((p) => p.endsWith("openai.yaml")),
		["skills/orchestrator/agents/openai.yaml"],
	);
	// Codex ignores `disable-model-invocation`, and reads this file instead.
	assert.deepEqual(parseFrontmatter(`---\n${readText("skills/orchestrator/agents/openai.yaml")}---\n`).frontmatter, {
		policy: { allow_implicit_invocation: false },
	});
	for (const rel of files.filter((p) => /\.(?:md|sh)$/.test(p))) {
		const text = readText(rel);
		assert.ok(!text.includes("Skill tool"), `${rel}: Skill tool phrasing`);
		assert.ok(!text.includes("setup-matt-pocock-skills"), `${rel}: upstream setup dependency`);
		assert.ok(!/\b[Hh][Tt][Mm][Ll] report\b/.test(text), `${rel}: HTML report`);
	}
	assert.ok(readText("skills/research/SKILL.md").includes('subagent_type: "researcher"'));
	assert.ok(
		readText("skills/shipping-contract/SKILL.md").includes(
			"A parent that fixes inline uses the `PARENT-ADMISSION` slot set",
		),
	);
	assert.ok(readText("skills/tdd/SKILL.md").includes("state the proposed seams to the parent"));
});

test("architect uses GLOSSARY.md and text-only candidate cards", () => {
	const architect = readText("agents/architect.md");
	assert.ok(!architect.includes("CONTEXT.md"));
	assert.ok(architect.includes("`GLOSSARY.md`"));
	assert.ok(architect.includes("never an HTML file, diagram or other visual report"));
});

test("shipping family keeps one home per rule and no private source details", () => {
	const contract = readText("skills/shipping-contract/SKILL.md");
	assert.ok(!/dotfiles|private_dot_agents|[0-9a-f]{40}/.test(contract));
	assert.ok(!/private_dot_agents|284d4548/.test(readText("README.md")));
	for (const rel of ["agents/orchestrator.md", "prompts/orchestrator.md", "skills/orchestrator/SKILL.md"]) {
		const text = readText(rel);
		assert.ok(!text.includes("Prune only eligible"), `${rel}: prune contradiction`);
	}
	assert.ok(contract.includes("tool-routing metadata where the harness reports it"));
	for (const skill of ["code-review", "get-it-merged", "orchestrator", "ship-issue"]) {
		assert.ok(!readText(`skills/${skill}/SKILL.md`).includes("routing metadata"), `${skill}: second receipt rule`);
	}
	const orchSkill = readText("skills/orchestrator/SKILL.md");
	assert.ok(orchSkill.includes("**Start slow:**") && orchSkill.includes("**Briefs:**"));
	const ship = readText("skills/ship-issue/SKILL.md");
	assert.ok(!ship.includes("\u{1F916}"), "no robot-emoji footer");
	assert.ok(ship.includes("under `$TMPDIR`"));
	assert.ok(ship.includes("## Resolving conflicts"));
	assert.ok(ship.includes("never abort"));
	assert.match(ship, /stage the resolved paths by name, never `-A`, and check the staged list/);
	assert.ok(ship.includes("`git diff --cached --no-renames --no-relative --name-only HEAD`"));
	assert.ok(ship.includes("run `git commit --no-edit` without paths: git refuses a partial commit during a merge"));
	assert.ok(ship.includes("Pi: `git_commit`, naming EVERY path on that list"));
	assert.ok(ship.includes("run `GIT_EDITOR=true git rebase --continue`"));
	assert.ok(ship.includes("naming the agent that did the work"));
	assert.ok(!/Co-Authored-By: Claude/.test(ship));
	const disarm = ship.indexOf("disable any armed auto-merge BEFORE any commit or push");
	assert.ok(disarm >= 0 && disarm < ship.indexOf("Merge path:"));
	assert.ok(ship.includes("default for a routine change is a title-only PR"));
});

test("coding-like-redd drops tox, requires 100% branch coverage and covers TypeScript", () => {
	const text = readText("skills/coding-like-redd/SKILL.md");
	assert.ok(!/tox/i.test(text));
	assert.ok(text.includes("--cov-branch --cov-fail-under=100"));
	assert.ok(text.includes("capture_output=True, text=True, check=False"));
	assert.ok(text.includes("never merge `stderr` into `stdout`"));
	assert.ok(text.includes("docs/coverage.md"));
	assert.ok(!text.includes("find -O3"));
	for (const name of ["codebase-design", "tdd"]) assert.ok(text.includes(`the \`${name}\` skill`), name);
	for (const phrase of ["one home per fact", "examples checked against the source", "every export documented"]) {
		assert.ok(text.includes(phrase), phrase);
	}
	assert.match(text, /^## TypeScript Development$/m);
	assert.ok(text.includes("biome") && text.includes("tsc --noEmit") && text.includes("Bun"));
	assert.deepEqual(
		walk("skills").filter((p) => /typescript/i.test(p)),
		[],
	);
});

test("codebase-design is the only home of the design and repo tooling rules (#2109)", () => {
	const skill = readText("skills/codebase-design/SKILL.md");
	assert.match(skill, /^description: [^\n]*Read before the first edit to code/m);
	assert.match(skill, /^## Smallest change$/m);
	const approval = "Get the owner's explicit approval before adding a repository-level script, workflow, action";
	assert.ok(section(skill, "Repo tooling").includes(approval));
	// A repo that is itself one package gets no exemption.
	const scope = "Everything is repository-level except what serves one package of a multi-package repo and lives in it";
	assert.ok(section(skill, "Repo tooling").includes(scope));
	assert.ok(section(skill, "Repo tooling").includes("Product source and tests don't count, a standalone script does"));
	// Reviewers get the file by path, because only Pi can preload a skill into a named agent.
	const review = readText("skills/code-review/SKILL.md");
	const sources = subsection(review, "3. Identify the standards sources");
	assert.ok(sources.includes("`cd -P <this skill's folder>/../codebase-design`"));
	assert.ok(sources.includes("`no approval found`"));
	assert.ok(realpathSync(join(pkgRoot, "skills/code-review", "../codebase-design/SKILL.md")));
	const briefs = subsection(review, REVIEW_STEP).split("\n");
	for (const slot of ["Standards", "Design critic"]) {
		const brief = briefs.find((line) => line.startsWith(`- **${slot} prompt**`));
		assert.ok(brief?.includes("the `codebase-design` path"), slot);
	}
	for (const agent of ["review-standards", "review-coherence"]) {
		assert.ok(readText(`agents/${agent}.md`).includes("`codebase-design` file your prompt names"), agent);
	}
	assert.ok(readText("agents/review-standards.md").includes("is always `hard` with `no approval found`"));
	const contract = readText("skills/shipping-contract/SKILL.md");
	const rule = contract.split("\n").find((line) => line.startsWith("- **Owner approval:**"));
	for (const clause of [
		"under `codebase-design`",
		"The worker asks its parent",
		"then asks the owner",
		"Only a lane that has nothing to ship without it is held",
	]) {
		assert.ok(rule?.includes(clause), clause);
	}
	assert.match(contract, /^- \*\*Implementer\*\*[^\n]*each owner approval, quoted with who gave it and where/m);
	const ship = readText("skills/ship-issue/SKILL.md");
	assert.ok(section(ship, "3. Read the repo's rules").includes("`codebase-design`"));
	assert.ok(section(ship, "8. Open the PR").includes("Quote the owner's approval, with who gave it and where"));
	// Copies that moved here must not come back.
	const coding = readText("skills/coding-like-redd/SKILL.md");
	assert.ok(!/coverage-check\.sh|Matrix testing/.test(coding));
	assert.ok(coding.includes("--fail-uncovered-lines 0 --fail-uncovered-functions 0 --fail-uncovered-regions 0"));
	const debug = frontmatterOf("agents/debugger.md");
	assert.ok(!debug.body.includes("root cause after tracing"));
	assert.ok(list(debug.frontmatter.skills).includes("codebase-design"));
});

test("reviewer role texts work in a harness that reads through a shell (#2109)", () => {
	for (const agent of ["review-standards", "review-spec", "review-coherence", "critic"]) {
		const { body } = frontmatterOf(`agents/${agent}.md`);
		assert.ok(body.includes("In Pi you have no shell"), agent);
		assert.ok(body.includes("In another harness the tool names here stand for its own"), agent);
		// A flat ban made another harness's reviewer refuse to read the diff.
		assert.ok(!/no edit, write or shell|commands you cannot run/.test(body), agent);
	}
});

test("two-tier Safety escalation keeps forward progress autonomous and gives parents structural authority", () => {
	const contract = readText("skills/shipping-contract/SKILL.md");
	const ship = readText("skills/ship-issue/SKILL.md");
	const merge = readText("skills/get-it-merged/SKILL.md");
	const orchestrator = readText("skills/orchestrator/SKILL.md");
	for (const phrase of [
		"Autonomous forward progress:",
		"Worker -> parent trigger:",
		"Parent triage & structural authority:",
		"Parent -> owner trigger:",
		"Owner escalation bar:",
		"three total corrective rounds on the PR finish without a clean review",
		"No cap authorizes merging past a blocker.",
	]) {
		assert.ok(contract.includes(phrase), `shipping-contract missing: ${phrase}`);
	}
	assert.ok(
		!contract.includes(
			"same safety invariant failed again after a fix or two corrective batches on any PR were unsuccessful",
		),
		"retired blanket owner-escalation rule must not return",
	);
	assert.ok(
		contract.includes("(5) a fix would add persistence, validation or lifecycle machinery the issue did not ask for"),
	);
	assert.ok(ship.includes("escalate to the parent only when a worker escalation trigger fires"));
	assert.ok(
		merge.includes(
			"directing an in-scope structural fix directly when `Safety escalation` triggers at the parent tier",
		),
	);
	assert.ok(orchestrator.includes("direct in-scope structural fixes at the parent tier"));
});
