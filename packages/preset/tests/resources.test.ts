// Strict static checks on the packaged resources: agents, skills, themes, settings defaults,
// declared external dependencies, and the host-import surface of the footer code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCodingTools, createReadOnlyTools, getPackageDir } from "@earendil-works/pi-coding-agent";
import Schema from "typebox/schema";
import { test } from "vitest";
import { modelLeaks, modelValues, TIER_REF } from "../../test-lib/src/model-guard.ts";
import { RETIRED_WORKER_RULE, retiredWorkerRules } from "../../test-lib/src/review-policy.ts";
import { frontmatterOf, type Json, manifest, pkgRoot, readJson, readText, walk } from "./fixtures/package.ts";

const AGENTS = [
	"architect",
	"code-reviewer",
	"critic",
	"debugger",
	"general-purpose",
	"orchestrator",
	"principal-investigator",
	"researcher",
	"verifier",
];
const PROMPTS = ["orchestrator"];
const SKILLS = [
	"code-review",
	"codebase-design",
	"coding-like-redd",
	"diagnosing-bugs",
	"get-it-merged",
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
	"prompt_mode",
	"allowed_subagents",
]);
const SHORT_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SELECTOR = /^ext:([a-z0-9][a-z0-9-]*)(?:\/[a-z0-9_]+)?$/;

interface Settings extends Json {
	enabledModels: string[];
	defaultProvider: string;
	defaultModel: string;
}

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

test("exactly the nine agents ship, each a well-formed definition", () => {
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
		if (["architect", "code-reviewer", "critic", "principal-investigator", "researcher"].includes(agent)) {
			assert.ok(firstSentence.includes("no shell/ssh: cannot run commands"), agent);
			assert.ok(body.includes("FIRST turn, before any tool calls"), agent);
			assert.ok(body.includes("stop rather than spending a run on partial substitutes"), agent);
		} else {
			assert.ok(!description.includes("no shell/ssh"), agent);
		}
	}
	for (const agent of ["critic", "principal-investigator"]) {
		assert.ok(
			String(frontmatterOf(`agents/${agent}.md`).frontmatter.description).includes(
				"except existing tests via py_test/cargo_test",
			),
			agent,
		);
	}
});

test("principal-investigator is a read-only, unpinned judge with a fixed output template", () => {
	const { frontmatter, body } = frontmatterOf("agents/principal-investigator.md");
	assert.deepEqual(csv(frontmatter.tools), [
		"read",
		"grep",
		"find",
		"ext:pi-dev-tools/git_diff",
		"ext:pi-dev-tools/git_show",
		"ext:pi-dev-tools/git_log",
		"ext:pi-dev-tools/git_status",
		"ext:pi-dev-tools/py_test",
		"ext:pi-dev-tools/cargo_test",
		"ext:pi-dev-tools/gh_issue_view",
		"ext:pi-dev-tools/gh_issue_list",
		"ext:pi-dev-tools/gh_pr_view",
		"ext:pi-dev-tools/gh_pr_list",
		"ext:pi-dev-tools/gh_pr_diff",
		"ext:pi-dev-tools/gh_pr_checks",
		"ext:pi-dev-tools/gh_run_view",
		"ext:pi-dev-tools/gh_api",
		"ext:pi-web-access",
	]);
	assert.deepEqual(list(frontmatter.extensions), ["pi-dev-tools", "pi-web-access"]);
	for (const key of ["model", "thinking", "allowed_subagents", "disallowed_tools"]) {
		assert.ok(!(key in frontmatter), `principal-investigator: no ${key}`);
	}
	assert.ok(!csv(frontmatter.tools).some((t) => /bash|edit|write|ssh/.test(t)));
	assert.match(String(frontmatter.description), /^Read-only principal investigator, no shell\/ssh/);
	assert.ok(String(frontmatter.description).includes("at most 3 acceptance items"));
	for (const part of ["Reviewed:", "Not checked:", "Reproduced:", "Satisfied? YES|NO", "Factual concerns:"]) {
		assert.ok(body.includes(part), part);
	}
	assert.ok(body.includes("caller-supplied"));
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
	const ship = readText("skills/ship-issue/SKILL.md");
	assert.deepEqual(modelValues(ship), ["@frontier"]);
	assert.match(ship, /If either route\s+is quota-parked, wait; do not silently substitute a model or another tier\./);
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
			"Never pass a truncated tool result",
			"Binary/submodule/unsupported changes",
			"accept transcript paths from agent-written prose",
			"one bounded read-only Scout first",
			"Copy relevant source at the pinned commits",
			"Labels `diff`, `commits`, `head-file`, `context` and `inventory` are reserved",
			"tool-free, with a normal stop",
			"never remove the transcript anchor or another caller's bundle. Report any cleanup failure.",
			"uses background calls when the runtime supports them (#1490)",
			"Use blocking calls when required by the runtime, including Plan mode.",
			"An agent-written path is not a native handle",
			"record axis, mode, both bases, HEAD, manifest digest, identity and model",
			"never an abbreviation",
			"Do not aggregate an incomplete report as a pass.",
			"**Review-state table.**",
			"Superseded attempts cannot supply replacement receipts.",
		],
		"skills/shipping-contract/SKILL.md": [
			"Tools no longer available: monitor_start",
			"Never run `git worktree remove` or `git branch -D` by hand",
			"--handback-head <full-commit-id>",
		],
		"skills/get-it-merged/SKILL.md": [
			"review-state table in `code-review` step 5",
			"Treat a required merge queue as deferred admission",
		],
		"skills/ship-issue/SKILL.md": [
			"Existing public fixture seams and low-risk reversible fixture choices are approved",
			"invariants and adversarial-cases note before safety implementation",
			"Turn each critic scenario into a failing test",
			"Mutation-check the tests",
			"Self-review before dispatching reviewers",
			"Before committing each green step, run the repo's full gate",
			"Leave the worktree clean at that pushed HEAD before entering step 7",
			"Never run `git worktree remove` or `git branch -D` by hand",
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
	assert.deepEqual(list(frontmatter.allowed_subagents), ["code-reviewer", "critic"]);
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

test("the ten owned skills ship with valid SKILL.md files, evidence.mjs, and the sweep guard", () => {
	assert.deepEqual(
		walk("skills").map((p) => p.split("/").slice(1).join("/")),
		[
			"code-review/SKILL.md",
			"code-review/scripts/evidence.mjs",
			"codebase-design/DEEPENING.md",
			"codebase-design/DESIGN-IT-TWICE.md",
			"codebase-design/SKILL.md",
			"coding-like-redd/SKILL.md",
			"diagnosing-bugs/SKILL.md",
			"get-it-merged/SKILL.md",
			"research/SKILL.md",
			"ship-issue/SKILL.md",
			"ship-issue/sweep_guard.py",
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
	assert.ok(body.includes("`Original base` rule in `/skill:code-review` step 1"));
	assert.ok(body.includes("`/skill:code-review` step 5's review-state table"));
	assert.ok(body.includes("Workers link their PR and report blockers"));
	assert.ok(body.includes("required checks that enforce fresh review receipts for every new HEAD"));
	assert.ok(readText("skills/ship-issue/SKILL.md").includes("`Tracker owner` rule in `/skill:shipping-contract`"));
	const mergeSkill = readText("skills/get-it-merged/SKILL.md");
	assert.ok(mergeSkill.includes("`Parent` rule in `/skill:shipping-contract`"));
	assert.match(
		mergeSkill,
		/On `MERGED`:[^\n]*`Tracker owner` rule in `\/skill:shipping-contract`[^\n]*return to step 3/,
	);
	assert.deepEqual(list(frontmatterOf("agents/orchestrator.md").frontmatter.skills), ["shipping-contract"]);
	for (const rel of [
		"prompts/orchestrator.md",
		...["ship-issue", "get-it-merged", "code-review"].map((s) => `skills/${s}/SKILL.md`),
	]) {
		assert.ok(readText(rel).includes("/skill:shipping-contract"), rel);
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
		"native monitor": drive.includes("Start `monitor_start` (discover via `search_tools` if deferred)"),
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

test("code-reviewer ships the portable-evidence 3-SHA receipt skeleton, including the no-spec branch", () => {
	const reviewer = readText("agents/code-reviewer.md");
	assert.match(
		reviewer,
		/^Axis: <Standards\|Spec>\nMode: <mode>\nOriginal base: <full-git-object-id>\nReview base: <full-git-object-id>\nReviewed HEAD: <full-git-object-id>\nChecked:\n- /m,
	);
	assert.match(reviewer, /\nFindings:\n\[hard\|judgement\]/);
	assert.doesNotMatch(reviewer, /^Findings: \S/m);
	assert.match(reviewer, /`Checked:` \/ `- No spec available\.`/);
	const { frontmatter } = frontmatterOf("agents/code-reviewer.md");
	assert.deepEqual(list(frontmatter.tools), ["read"]);
	assert.equal(frontmatter.isolated, true);
	assert.equal(frontmatter.extensions, false);
	assert.equal(frontmatter.skills, false);
});

test("critic ships the portable-evidence 3-SHA round binding", () => {
	const critic = readText("agents/critic.md");
	assert.ok(critic.includes("portable-evidence read ledger"));
	assert.ok(critic.includes("first non-empty line"));
	assert.ok(critic.includes("manifest.json"));
	assert.ok(critic.includes("`Mode: whole; Original base: <sha>; Review base: <sha>; HEAD: <sha>`"));
});

test("orchestrator is a read-only coordinator with GitHub reads and its skill, with a matching prompt and no dotfiles-local paths", () => {
	const { frontmatter } = frontmatterOf("agents/orchestrator.md");
	// Not isolated: `isolated` drops extensions and the declared skill, so the child would lose both.
	assert.ok(!("isolated" in frontmatter));
	assert.deepEqual(list(frontmatter.tools), [
		"read",
		"grep",
		"find",
		"ls",
		...["git_status", "git_log", "git_diff", "git_show"].map((t) => `ext:pi-dev-tools/${t}`),
		...["gh_issue_view", "gh_issue_list", "gh_pr_view", "gh_pr_list", "gh_pr_checks", "gh_run_view", "gh_api"].map(
			(t) => `ext:pi-dev-tools/${t}`,
		),
		...["web_search", "fetch_content", "get_search_content", "source_check"].map((t) => `ext:pi-web-access/${t}`),
	]);
	assert.deepEqual(list(frontmatter.extensions), ["pi-dev-tools", "pi-web-access"]);
	assert.deepEqual(list(frontmatter.skills), ["shipping-contract"]);
	// One tracker writer: no write, shell or PR diff path; web research is offered.
	assert.ok(!list(frontmatter.tools).some((t) => /bash|edit|write|ssh|git_commit|git_worktree|gh_pr_diff/.test(t)));
	assert.equal(frontmatter.prompt_mode, "replace");
	const { body: agentBody } = frontmatterOf("agents/orchestrator.md");
	const { body: promptBody } = frontmatterOf("prompts/orchestrator.md");
	// The main session only sees the expanded prompt, never the agent body: carry the loop verbatim (single source: the agent)
	const expanded = promptBody.replaceAll("$ARGUMENTS", "SCOPE-MARKER");
	assert.ok(expanded.includes("SCOPE-MARKER"));
	assert.ok(expanded.includes(agentBody.trim()), "prompt must embed the agent body verbatim");
	for (const phrase of [
		"repo or user `AGENTS.md` shipping contract, if any",
		"one tracker writer",
		"serialize heavy gates",
		"never merge past a blocker",
		"escalate after two failed corrective batches",
	]) {
		assert.ok(agentBody.includes(phrase), `orchestrator fallback missing: ${phrase}`);
	}
	for (const phrase of ["Main session loop:", "1. **Reconcile before dispatch.**", "7. **Refill on every event.**"]) {
		assert.ok(expanded.includes(phrase), `expanded prompt missing: ${phrase}`);
	}
	assert.ok(!promptBody.includes("Follow the packaged"), "prompt must not defer to an unreadable agent file");
	for (const rel of ["agents/orchestrator.md", "prompts/orchestrator.md", "skills/code-review/SKILL.md"]) {
		const text = readText(rel);
		assert.ok(!text.includes("~/.pi/agent/"), `${rel}: hardcoded ~/.pi/agent/ path`);
		assert.ok(!text.includes("~/.agents/"), `${rel}: hardcoded ~/.agents/ path`);
	}
	const reviewSkill = readText("skills/code-review/SKILL.md");
	for (const cmd of ["evidence.mjs prepare", "evidence.mjs verify", "evidence.mjs reconcile", "evidence.mjs cleanup"]) {
		assert.ok(reviewSkill.includes(cmd), `code-review skill missing ${cmd}`);
	}
});

test("the original-base rule is pinned across code-review, get-it-merged and ship-issue", () => {
	const review = readText("skills/code-review/SKILL.md");
	for (const phrase of [
		"export GIT_NO_REPLACE_OBJECTS=1",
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
		assert.match(
			readText(rel),
			/`Original base` rule in `(?:\/skill:)?code-review` step 1/,
			`${rel}: original-base rule`,
		);
	}
});

function monitorWaitViolations(text: string): string[] {
	const violations: string[] = [];
	for (const line of text.split("\n")) {
		const patterns = [
			/gh pr checks[^`\n]*--watch/gi,
			/gh run watch[^`\n]*/gi,
			/foreground\s+(?:wait|poll)\w*|(?:wait|poll)\w*(?:\s+\w+){0,5}\s+in the foreground/gi,
		];
		for (const pattern of patterns) {
			for (const match of line.matchAll(pattern)) {
				const prefix = line.slice(0, match.index);
				const negation = /^gh /i.test(match[0])
					? /\b(?:never|do not|don't|must not)(?:\s+use)?\s*`?$/i
					: /\b(?:never|do not|don't|must not)\s+$/i;
				if (negation.test(prefix)) continue;
				if (/^gh run watch/i.test(match[0])) {
					const interval = /--interval[ =](\d+)/.exec(match[0]);
					const monitorArgument = /\bmonitor(?:_start)?`?\s+(?:for|around|running)\s+`?(?:timeout\s+\d+\s+)?$/i.test(
						prefix,
					);
					if (monitorArgument && interval && Number(interval[1]) >= 60) continue;
				}
				violations.push(line);
			}
		}
	}
	return violations;
}

test("shipped skills and agents never instruct a foreground CI wait (monitor-only)", () => {
	const files = [...walk("skills"), ...walk("agents"), ...walk("prompts")].filter((rel) => rel.endsWith(".md"));
	assert.ok(files.includes("skills/get-it-merged/SKILL.md"));
	for (const rel of files) {
		assert.deepEqual(monitorWaitViolations(readText(rel)), [], rel);
	}
	const merge = readText("skills/get-it-merged/SKILL.md");
	const contract = readText("skills/shipping-contract/SKILL.md");
	assert.ok(contract.includes("CI waits are MONITOR-ONLY"));
	assert.ok(contract.includes("timeout 1500 gh run watch <run-id> --interval 60 --exit-status"));
	assert.ok(merge.includes("`Wait owner` rule in `/skill:shipping-contract`"));
	assert.ok(!merge.includes("bounded foreground waits"));
	for (const bad of [
		"If monitor_start is unavailable, run `timeout 1500 gh run watch <id> --interval 60 --exit-status` until it finishes; no watcher agent",
		"wait in the foreground",
		"poll CI in the foreground",
		"no watcher agent; use `gh pr checks --watch`",
		"Use `monitor_start` if available, otherwise run `gh run watch <id> --interval 60 --exit-status`",
		"If you cannot use monitor_start, run `gh run watch <id> --interval 60`",
		"do not stop polling in the foreground",
	]) {
		assert.notDeepEqual(monitorWaitViolations(`${merge}\n${bad}`), [], bad);
	}
	for (const rel of ["skills/get-it-merged/SKILL.md", "skills/ship-issue/SKILL.md"]) {
		const text = readText(rel);
		for (const phrase of [
			"no monitor is available",
			"nothing else is ready",
			"YIELD",
			"owner, exact-HEAD run IDs",
			"continuation: none armed",
			"exact resume action to arm a monitor",
		]) {
			assert.ok(text.includes(phrase), `${rel}: missing ${phrase}`);
		}
	}
});

/** A `###` subsection, up to the next heading of any level. */
const subsection = (text: string, heading: string): string => {
	const start = text.indexOf(`### ${heading}`);
	if (start < 0) return "";
	const next = text.slice(start + 4).search(/\n#{2,3} /);
	return text.slice(start, next < 0 ? undefined : start + 4 + next);
};

const REVIEW_STEP = "5. Spawn both sub-agents in parallel";
/** The review states the owner requires, in table order (#1560). */
const REVIEW_STATES = [
	"Not required",
	"Not dispatched",
	"No handle",
	"Running",
	"Rejected",
	"Critic-only failure",
	"Invalidated",
	"Retry succeeded",
	"Accepted",
];
/** The review slots and when each is required (#1560). */
const REVIEW_SLOTS = [
	["Standards", "axis", "always", "always"],
	["Spec", "axis", "always", "always"],
	["Parent critic", "critic", "never", "always"],
	["Parent design critic", "critic", "never", "design-level work"],
	["Worker critic", "critic", "worker can spawn critic", "never"],
];
const FACTS = [
	"axis",
	"critic",
	"required",
	"dispatched",
	"awaiting",
	"handle",
	"reported",
	"reconciled",
	"replacement",
	"axes-ok",
	"invalidated",
];
const STATUS_LITERAL = /`(?:NOT REQUIRED|PENDING \([a-z -]+\)|ACCEPTED(?: \([a-z]+\))?)`/g;
/** Any backticked status-like literal, including a bare `PENDING`. */
const ANY_STATUS = /`(?:NOT REQUIRED|PENDING|ACCEPTED)\b[^`]*`/g;
/** A slot line carrying a bare status, e.g. `Parent critic: PENDING`, instead of a table status. */
const BARE_SLOT_STATUS = /`[A-Z][a-z]+(?: [a-z]+)*: (?:PENDING|ACCEPTED)`/;

type Facts = Record<string, boolean>;
interface Literal {
	fact: string;
	held: boolean;
}
interface StateRow {
	name: string;
	/** Disjunctive normal form: any conjunction of literals holds. */
	condition: Literal[][];
	status: string;
	report: string;
	next: string;
}
interface ReviewTable {
	slots: string[][];
	rows: StateRow[];
	prose: string;
}

const tableCells = (line: string): string[] =>
	line
		.slice(1, -1)
		.split(" | ")
		.map((cell) => cell.trim().replaceAll("\\|", "|"));

/** Body rows of the markdown table whose header row starts with `header`. */
const tableBody = (lines: string[], header: string): string[][] => {
	const start = lines.findIndex((line) => line.startsWith(header));
	const body: string[][] = [];
	for (let i = start + 2; start >= 0 && lines[i]?.startsWith("|"); i++) body.push(tableCells(lines[i] ?? ""));
	return body;
};

const parseCondition = (cell: string): Literal[][] =>
	cell
		.replace(/^`|`$/g, "")
		.split("||")
		.map((conjunction) =>
			conjunction.split("&&").map((raw) => {
				const literal = raw.trim();
				const held = !literal.startsWith("!");
				return { fact: held ? literal : literal.slice(1), held };
			}),
		);

/** The `code-review` step 5 slot and review-state tables, and the step's prose outside them. */
const reviewStateTable = (review: string): ReviewTable => {
	const lines = subsection(review, REVIEW_STEP).split("\n");
	const rows = tableBody(lines, "| State |").map(
		([state = "", condition = "", status = "", report = "", next = ""]) => ({
			name: /^\*\*([^*]+)\*\*$/.exec(state)?.[1] ?? state,
			condition: parseCondition(condition),
			status,
			report,
			next,
		}),
	);
	return {
		slots: tableBody(lines, "| Slot |"),
		rows,
		prose: lines.filter((line) => !line.startsWith("|")).join("\n"),
	};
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

/** Sentences that restate the paired-retry outcome instead of pointing at its table row. */
const restatedPairedRetry = (text: string): string[] =>
	sentences(text).filter((s) => /\bboth axes\b/i.test(s) && /\bpending\b/i.test(s));

/** One review attempt's own facts; `bundleOk` is whether the bundle it read still passes `verify`. */
interface Attempt {
	dispatched: boolean;
	awaiting: boolean;
	handle: boolean;
	reported: boolean;
	reconciled: boolean;
	replacement: boolean;
	invalidated: boolean;
	bundleOk: boolean;
}

const BOOLS = [false, true];
/** Every attempt the review lifecycle can reach, under the fact definitions in `code-review` step 5. */
const ATTEMPTS: Attempt[] = BOOLS.flatMap((dispatched) =>
	BOOLS.flatMap((handle) =>
		BOOLS.flatMap((reported) =>
			BOOLS.flatMap((reconciled) =>
				BOOLS.flatMap((replacement) =>
					BOOLS.flatMap((invalidated) =>
						BOOLS.flatMap((bundleOk) =>
							BOOLS.map((awaiting) => ({
								dispatched,
								awaiting,
								handle,
								reported,
								reconciled,
								replacement,
								invalidated,
								bundleOk,
							})),
						),
					),
				),
			),
		),
	),
).filter(
	(a) =>
		(a.dispatched || (!a.awaiting && !a.handle && !a.reported && !a.replacement)) &&
		(!a.awaiting || !a.reported) &&
		(!a.handle || a.awaiting || a.reported) &&
		(!a.reconciled || (a.handle && a.reported)) &&
		(!a.invalidated || a.reconciled) &&
		// A receipt on a bundle that no longer verifies is discarded.
		(!a.reconciled || a.bundleOk || a.invalidated),
);
const rejectedReport = (a: Attempt): boolean => a.handle && a.reported && !a.reconciled;

/** A slot tuple: which slot, under which round, in which attempt. */
interface SlotCase {
	slot: string;
	design: boolean;
	mode: "whole" | "corrective";
	attempt: Attempt;
	facts: Facts;
}

const slotRequired = (rule: string, design: boolean, canSpawn: boolean): boolean =>
	rule === "always" || (rule === "design-level work" && design) || (rule === "worker can spawn critic" && canSpawn);

const WORKER_CORRECTION_COLUMN = 2;
const PARENT_ADMISSION_COLUMN = 3;

/**
 * Every reachable slot tuple of a round. Axes share one bundle and couple through the paired
 * retry, so both axes are enumerated jointly; a critic row depends only on its own attempt and
 * the round facts (`axes-ok`, design-level work, mode), so the cross product factorizes there.
 */
const reachableCases = (slots: string[][]): SlotCase[] =>
	[WORKER_CORRECTION_COLUMN, PARENT_ADMISSION_COLUMN].flatMap((column) =>
		BOOLS.flatMap((canSpawn) => roundCases(slots, column, canSpawn)),
	);

const roundCases = (slots: string[][], column: number, canSpawn: boolean): SlotCase[] => {
	const cases: SlotCase[] = [];
	const axes = slots.filter(([, kind]) => kind === "axis");
	const critics = slots.filter(([, kind]) => kind === "critic");
	const factsOf = (kind: string, required: boolean, axesOk: boolean, a: Attempt): Facts => ({
		axis: kind === "axis",
		critic: kind === "critic",
		required,
		dispatched: a.dispatched,
		awaiting: a.awaiting,
		handle: a.handle,
		reported: a.reported,
		reconciled: a.reconciled,
		replacement: a.replacement,
		"axes-ok": axesOk,
		invalidated: a.invalidated,
	});
	for (const design of BOOLS) {
		for (const mode of ["whole", "corrective"] as const) {
			for (const first of ATTEMPTS) {
				for (const second of ATTEMPTS) {
					// Both axes read the axes bundle; a peer's rejection invalidates a current valid receipt.
					if (first.bundleOk !== second.bundleOk) continue;
					if (first.reconciled && rejectedReport(second) && !first.invalidated) continue;
					if (second.reconciled && rejectedReport(first) && !second.invalidated) continue;
					[first, second].forEach((attempt, i) => {
						const row = axes[i] ?? [];
						const [slot = "", kind = ""] = row;
						const facts = factsOf(kind, slotRequired(row[column] ?? "", design, canSpawn), first.bundleOk, attempt);
						cases.push({ slot, design, mode, attempt, facts });
					});
				}
			}
			for (const row of critics) {
				const [slot = "", kind = ""] = row;
				for (const axesOk of BOOLS) {
					for (const attempt of ATTEMPTS) {
						if (
							attempt.dispatched &&
							((slot.startsWith("Parent") && column === WORKER_CORRECTION_COLUMN) ||
								(slot === "Parent design critic" && !design) ||
								(slot === "Worker critic" && !canSpawn))
						)
							continue;
						// Unlike an axis, only a failed bundle can invalidate a critic receipt.
						if (attempt.reconciled && attempt.invalidated === attempt.bundleOk) continue;
						const facts = factsOf(kind, slotRequired(row[column] ?? "", design, canSpawn), axesOk, attempt);
						cases.push({ slot, design, mode, attempt, facts });
					}
				}
			}
		}
	}
	return cases;
};

const holds = (row: StateRow, facts: Facts): boolean =>
	row.condition.some((conjunction) => conjunction.every(({ fact, held }) => facts[fact] === held));

/** Expected lifecycle outcome independent of the parsed Markdown predicates. */
const expectedState = ({ attempt, facts }: SlotCase): string => {
	if (!attempt.dispatched) return facts.required ? "Not dispatched" : "Not required";
	if (attempt.awaiting) return "Running";
	if (!attempt.handle) return "No handle";
	if (attempt.reconciled) {
		if (attempt.invalidated) return "Invalidated";
		return attempt.replacement ? "Retry succeeded" : "Accepted";
	}
	return facts.critic && facts["axes-ok"] ? "Critic-only failure" : "Rejected";
};

/** Overlapping, uncovered, misclassified and unreachable rows over every reachable slot tuple. */
const tableViolations = (table: ReviewTable): string[] => {
	const violations = new Set<string>();
	const reached = new Set<string>();
	for (const row of table.rows) {
		for (const { fact } of row.condition.flat()) if (!FACTS.includes(fact)) violations.add(`unknown fact ${fact}`);
	}
	for (const tuple of reachableCases(table.slots)) {
		const matches = table.rows.filter((row) => holds(row, tuple.facts)).map((row) => row.name);
		const expected = expectedState(tuple);
		if (matches.length === 1) reached.add(matches[0] ?? "");
		if (matches.length !== 1 || matches[0] !== expected) {
			violations.add(`${tuple.slot} ${JSON.stringify(tuple.facts)} -> [${matches.join(", ")}], expected ${expected}`);
		}
	}
	for (const row of table.rows) if (!reached.has(row.name)) violations.add(`unreachable ${row.name}`);
	return [...violations];
};

/** The row a slot with these facts sits in, for the scenario checks. */
const rowFor = (table: ReviewTable, facts: Facts): string[] =>
	table.rows.filter((row) => holds(row, facts)).map((row) => row.name);

const REVIEW_TABLE = reviewStateTable(readText("skills/code-review/SKILL.md"));

test("code-review step 5 holds the slot and review-state tables with every required state", () => {
	const { rows, slots } = REVIEW_TABLE;
	assert.deepEqual(slots, REVIEW_SLOTS);
	assert.deepEqual(
		rows.map((row) => row.name),
		REVIEW_STATES,
	);
	for (const row of rows) {
		assert.match(row.status, new RegExp(`^${STATUS_LITERAL.source}$`), row.name);
		assert.ok(row.report.length > 0 && row.next.length > 0, row.name);
	}
	assert.equal(new Set(rows.map((row) => row.status)).size, rows.length, "a status identifies one row");
	const accepted = rows.filter((row) => row.status.startsWith("`ACCEPTED")).map((row) => row.name);
	assert.deepEqual(accepted, ["Retry succeeded", "Accepted"]);
});

test("every reachable slot tuple maps to exactly one review-state row", () => {
	assert.deepEqual(tableViolations(REVIEW_TABLE), []);
});

test("review-state disjointness catches overlap, gaps and unknown facts; negative controls", () => {
	const review = readText("skills/code-review/SKILL.md");
	const cases: [string, string, RegExp][] = [
		// A replacement also matching the first-attempt row (finding 3).
		["`reconciled && !invalidated && !replacement`", "`reconciled && !invalidated`", /\[Retry succeeded, Accepted\]/],
		// A background slot awaiting a wake can lack a handle without being eligible for redispatch.
		["`awaiting` |", "`awaiting && handle` |", /-> \[\], expected Running/],
		["`dispatched && !awaiting && !handle`", "`dispatched && !handle`", /\[No handle, Running\]/],
		// Rejection without the critic-only split.
		[
			"`axis && handle && reported && !reconciled \\|\\| critic && handle && reported && !reconciled && !axes-ok`",
			"`handle && reported && !reconciled`",
			/\[Rejected, Critic-only failure\]/,
		],
		// A dead row and an undefined fact.
		["`reconciled && invalidated`", "`reconciled && invalidated && !reconciled`", /unreachable Invalidated/],
		["`required && !dispatched`", "`required && !dispatched && queued`", /unknown fact queued/],
	];
	for (const [from, to, expected] of cases) {
		const violations = tableViolations(reviewStateTable(mutate(review, from, to)));
		assert.ok(
			violations.some((v) => expected.test(v)),
			`${to}: ${violations.slice(0, 3).join("; ")}`,
		);
	}
});

test("disjoint predicates still have to classify first attempts and retries correctly", () => {
	const review = readText("skills/code-review/SKILL.md");
	const swapped = review.replace(
		/reconciled && !invalidated && (!?)replacement/g,
		(_, negation: string) => `reconciled && !invalidated && ${negation ? "" : "!"}replacement`,
	);
	const violations = tableViolations(reviewStateTable(swapped));
	assert.ok(violations.length > 0);
	assert.ok(violations.every((v) => /-> \[(?:Accepted|Retry succeeded)\], expected /.test(v)));
});

test("rejecting one axis relabels only an otherwise valid peer receipt (finding 1)", () => {
	const base = { axis: true, critic: false, required: true, dispatched: true, replacement: false, "axes-ok": true };
	const peer = (
		handle: boolean,
		awaiting: boolean,
		reported: boolean,
		reconciled: boolean,
		invalidated: boolean,
	): string[] => rowFor(REVIEW_TABLE, { ...base, handle, awaiting, reported, reconciled, invalidated });
	// No handle on return is distinct from an outstanding attempt waiting for its wake.
	assert.deepEqual(peer(false, false, true, false, false), ["No handle"]);
	assert.deepEqual(peer(false, true, false, false, false), ["Running"]);
	assert.deepEqual(peer(true, true, false, false, false), ["Running"]);
	assert.deepEqual(peer(true, false, true, false, false), ["Rejected"]);
	assert.deepEqual(peer(true, false, true, true, true), ["Invalidated"]);
	// The critic's failed-bundle branch: a rejected critic with a failing axes bundle stays Rejected.
	const critic = {
		...base,
		axis: false,
		critic: true,
		handle: true,
		awaiting: false,
		reported: true,
		reconciled: false,
		invalidated: false,
	};
	assert.deepEqual(rowFor(REVIEW_TABLE, { ...critic, "axes-ok": false }), ["Rejected"]);
	assert.deepEqual(rowFor(REVIEW_TABLE, critic), ["Critic-only failure"]);
	const { prose, rows } = REVIEW_TABLE;
	assert.match(prose, /axis rejection schedules a fresh attempt for both axes/);
	assert.match(prose, /otherwise schedule fresh attempts for both axes and this critic/);
	assert.match(
		prose,
		/Only otherwise valid axis receipts move to \*\*Invalidated\*\*; every other axis keeps its own row/,
	);
	assert.match(prose, /another critic's rejected report alone never invalidates a critic receipt/);
	assert.match(must(rows.find((row) => row.name === "Running")).next, /never holds back dispatching any other slot/);
});

for (const row of REVIEW_TABLE.rows) {
	test(`review state '${row.name}' is reported verbatim by ship-issue step 8; negative control`, () => {
		const body = section(readText("skills/ship-issue/SKILL.md"), "8. Open the PR");
		const reported = (text: string) => new Set(text.match(STATUS_LITERAL) ?? []).has(row.status);
		assert.ok(reported(body), row.status);
		assert.ok(!reported(mutate(body, row.status, "`DONE`")));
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

test("the step 8 status vocabulary is exactly the table's statuses", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const body = section(ship, "8. Open the PR");
	const table = new Set(REVIEW_TABLE.rows.map((row) => row.status));
	assert.deepEqual(new Set(body.match(ANY_STATUS)), table);
	// Status literals live only in the table and the step 8 vocabulary; no slot line carries a bare status.
	assert.deepEqual(ship.replace(body, "").match(ANY_STATUS), null);
	for (const rel of ["skills/get-it-merged/SKILL.md", "skills/shipping-contract/SKILL.md"]) {
		assert.deepEqual(readText(rel).match(ANY_STATUS), null, rel);
	}
	assert.deepEqual(REVIEW_TABLE.prose.match(ANY_STATUS), null);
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

/** Step 8 demands a transcript handle where the row has none (finding 5). */
const handleDemands = (body: string): string[] =>
	sentences(body).filter((s) =>
		/\b(?:every|each|all) pending line\b[^.]*\bhandles?\b|concrete review handles/i.test(s),
	);

test("missing handles are reported as a reason and next owner, never demanded; negative controls", () => {
	const body = section(readText("skills/ship-issue/SKILL.md"), "8. Open the PR");
	assert.deepEqual(handleDemands(body), []);
	assert.ok(body.includes("each with the status cell and report cell of its row"));
	for (const row of REVIEW_TABLE.rows) {
		const handleless = ["Not required", "Not dispatched", "No handle"].includes(row.name);
		assert.equal(/transcript handle/.test(row.report), !handleless && row.status.startsWith("`PENDING"), row.name);
		if (row.status.startsWith("`PENDING") && handleless) assert.match(row.report, /next owner and action/, row.name);
		if (row.name === "Running") assert.match(row.report, /if available; otherwise the native attempt ID/, row.name);
	}
	assert.notDeepEqual(handleDemands(`${body} Every pending line names its concrete review handles.`), []);
});

test("review status lines never couple an axis to the critic; negative controls", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const merge = section(readText("skills/get-it-merged/SKILL.md"), "3. Admit one candidate");
	const handback = section(ship, "7. Review round -- exact final HEAD");
	const body = section(ship, "8. Open the PR");
	for (const text of [handback, body, merge, REVIEW_TABLE.prose]) assert.deepEqual(coupledStatus(text), []);
	const cases: [string, string][] = [
		// Axis status coupled to the critic, including a conditional prefix.
		["`Standards: <status>`", "When the parent critic is pending: `Standards: <status>`"],
		["`Spec: <status>`", "`Spec: <status>` if the parent critic is pending"],
		// Reverse coupling: the critic receipt only once both axes are accepted.
		["`Parent critic: <status>`", "`Parent critic: <status>` only when both axes are accepted"],
		["An accepted critic line carries", "Only when both axes are accepted, an accepted critic line carries"],
	];
	for (const [from, to] of cases) assert.notDeepEqual(coupledStatus(mutate(body, from, to)), [], to);
});

test("only the table states the paired-retry outcome; negative controls", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const merge = readText("skills/get-it-merged/SKILL.md");
	const contract = readText("skills/shipping-contract/SKILL.md");
	for (const text of [ship, merge, contract, REVIEW_TABLE.prose]) assert.deepEqual(restatedPairedRetry(text), []);
	for (const text of [
		section(ship, "7. Review round -- exact final HEAD"),
		section(ship, "8. Open the PR"),
		merge,
		contract,
	]) {
		assert.ok(text.includes("review-state table"), "callers reference the table");
	}
	// The retired code-review final sentence, scoped outside the table, contradicts the critic-only row.
	const review = readText("skills/code-review/SKILL.md");
	const late = reviewStateTable(
		mutate(
			review,
			"\n### 6. Aggregate",
			"\nUntil replacement receipts are accepted, both axes are `PENDING`; critic status is separate.\n\n### 6. Aggregate",
		),
	);
	assert.notDeepEqual(restatedPairedRetry(late.prose), []);
	assert.notEqual(late.prose.match(ANY_STATUS), null);
	const body = section(ship, "8. Open the PR");
	assert.notDeepEqual(
		restatedPairedRetry(
			mutate(
				body,
				"Each line comes from its own row",
				"After paired invalidation both axes are `PENDING`. Each line comes from its own row",
			),
		),
		[],
	);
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
	const { prose, slots, rows } = REVIEW_TABLE;
	const patch = sentences(prose).find((line) => line.startsWith("Patch: in `WORKER-CORRECTION`")) ?? "";
	assert.ok(
		prose.includes("Admission needs every required slot in an accepted row of a `whole` `PARENT-ADMISSION` round"),
	);
	assert.ok(prose.includes("a `corrective` round never admits"));
	assert.ok(
		patch.includes("a `corrective` round can authorize only a corrective batch") ||
			prose.includes("a `corrective` round can authorize only a corrective batch"),
	);
	const patchRows = new Set([...patch.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1]));
	const accepted = new Set(rows.filter((row) => row.status.startsWith("`ACCEPTED")).map((row) => row.name));
	assert.deepEqual(patchRows, accepted);
	const passes = (column: number, ready: string[], design = false, canSpawn = true) =>
		slots.every((slot) => !slotRequired(slot[column] ?? "", design, canSpawn) || ready.includes(slot[0] ?? ""));
	const axes = ["Standards", "Spec"];
	const trio = [...axes, "Worker critic"];
	const parent = [...axes, "Parent critic"];
	assert.ok(passes(2, trio));
	assert.ok(!passes(2, parent));
	assert.ok(!passes(2, ["Standards", "Worker critic"]));
	assert.ok(passes(2, axes, true, false));
	assert.ok(!passes(3, trio));
	assert.ok(passes(3, parent));
	assert.ok(!passes(3, parent, true));
	assert.ok(passes(3, [...parent, "Parent design critic"], true));
	const requiredFor = (column: number, design: boolean, canSpawn: boolean) =>
		slots.filter((slot) => slotRequired(slot[column] ?? "", design, canSpawn)).map((slot) => slot[0]);
	for (const design of BOOLS) {
		for (const canSpawn of BOOLS) {
			assert.deepEqual(requiredFor(2, design, canSpawn), canSpawn ? trio : axes);
			assert.deepEqual(requiredFor(3, design, canSpawn), design ? [...parent, "Parent design critic"] : parent);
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
	"Reconcile each parent critic and place it in its review-state table row before adjudication",
	ADJUDICATE,
	"all admission receipts are present",
	"Confirm normal required checks are green",
];
const CRITIC_DISPATCH = /\b(?:run|rerun|reuse|dispatch|spawn)\b[^.;]*\bcritic\b/i;
const CRITIC_RECONCILE = /\breconcil\w*\b[^.;]*\bcritic\b|\bcritic\b[^.;]*\breconcil/i;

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
		"critic reconciled only in the gate before adjudication": !outside(CRITIC_RECONCILE, gate, adjudicate),
		"pre-critic checks scoped to the two axes":
			policy.slice(0, gate).includes("two axes") &&
			!preGate.some(
				(s) =>
					/any required report|all (?:three )?reports/i.test(s) ||
					(CRITIC_TERM.test(s) && /\b(?:blocks?|park|hold)\b|keep[^.;]*pending/i.test(s)),
			),
	});
};

test("critic dispatch and reconciliation precede adjudication and admission; negative controls", () => {
	const policy = section(readText("skills/get-it-merged/SKILL.md"), "3. Admit one candidate");
	assert.deepEqual(admissionOrderViolations(policy), []);
	const then = `Then ${ADJUDICATE}`;
	const cases: [string, string, string[]][] = [
		// Duplicated or out-of-order critic instruction.
		[
			then,
			`${then}. Run or reuse each required parent critic independently of axis status or findings`,
			["each anchor once", "critic dispatched only in the gate before adjudication"],
		],
		[then, `${then}. Rerun the parent critic afterwards`, ["critic dispatched only in the gate before adjudication"]],
		// Late critic reconciliation after adjudication.
		[
			"Reconcile each parent critic and place it in its review-state table row before adjudication.",
			"Reconcile each parent critic and place it in its review-state table row after adjudication.",
			["each anchor once", "anchors in order"],
		],
		[then, `${then}. Reconcile the critic transcript`, ["critic reconciled only in the gate before adjudication"]],
		// Selected-round binding lost before the critic.
		[
			"selected mode, original base, review base and exact HEAD of the current round",
			"whole-PR range",
			["each anchor once", "anchors in order"],
		],
		// A pre-critic bullet that parks a fresh round on the not-yet-dispatched critic.
		[
			"place each of the two axes",
			"if any required report is missing, keep the round pending; place each of the two axes",
			["pre-critic checks scoped to the two axes"],
		],
		[
			"place each of the two axes",
			"the critic must be accepted or the round blocks; place each of the two axes",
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
		["monitor_start", "poll", ["native monitor"]],
		["Start `monitor_start` (discover via `search_tools` if deferred)", "Start `monitor_start`", ["native monitor"]],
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

test("settings defaults are a public-safe subset of keys Pi knows", () => {
	const settings = readJson<Settings>("settings/personal-defaults.json");
	const schema = piSchema("settings");
	assert.ok(
		Schema.Compile(schema).Check(settings),
		JSON.stringify([...Schema.Compile(schema).Errors(settings)].slice(0, 2)),
	);
	const ALLOWED = [
		"$schema",
		"defaultProvider",
		"defaultModel",
		"defaultThinkingLevel",
		"theme",
		"tuiMode",
		"fullscreenExitOutput",
		"hideThinkingBlock",
		"outputPad",
		"quietStartup",
		"compaction",
		"terminal",
		"warnings",
		"enabledModels",
	];
	assert.deepEqual(Object.keys(settings).sort(), [...ALLOWED].sort());
	for (const key of ALLOWED.filter((k) => k !== "$schema"))
		assert.ok(key in (schema.properties as Json), `Pi knows '${key}'`);
	for (const forbidden of [
		"packages",
		"externalEditor",
		"shellPath",
		"httpProxy",
		"npmCommand",
		"sessionDir",
		"extensions",
		"skills",
		"themes",
		"prompts",
		"trackingId",
		"deviceId",
	]) {
		assert.ok(!(forbidden in settings), forbidden);
	}
	assert.ok(!("enableInstallTelemetry" in settings), "stock Pi 1.9.0 removed install telemetry");
	assert.equal(settings.theme, "belafonte-day/tokyonight-storm");
	for (const model of settings.enabledModels) {
		assert.match(model, /^[a-z][a-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/);
		assert.ok(!model.startsWith("router/"), "router models belong to the personal router profile");
	}
	assert.ok(settings.enabledModels.includes(`${settings.defaultProvider}/${settings.defaultModel}`));
	assert.deepEqual(JSON.stringify(settings).match(/https?:\/\/[^"]+/g), [
		"https://pi.dev/schemas/settings.schema.json",
	]);
});

test("footer code imports only node built-ins, declared peers, and its own siblings", () => {
	const allowed = (spec: string): boolean =>
		spec.startsWith("node:") ||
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

test("both axis prompts use only the verified bundle range and carry the original base separately", () => {
	const review = readText("skills/code-review/SKILL.md");
	const dispatch = section(review, REVIEW_STEP).split("**Review-state table.**")[0];
	assert.ok(dispatch);
	assert.match(
		dispatch,
		/Both axis prompts include the selected mode, full review-base and reviewed HEAD SHAs, and the full original reviewed-base SHA as a separate field/,
	);
	assert.ok(
		dispatch.includes(
			"Include only the selected mode's immutable diff command and matching commit list from step 1, bound to the same range as the verified bundle",
		),
	);
	assert.match(dispatch, /\*\*Standards prompt\*\* \(`Axis: Standards`\)/);
	assert.match(dispatch, /\*\*Spec prompt\*\* \(`Axis: Spec`\)/);
	assert.doesNotMatch(dispatch, /whole-PR diff|`git (?:diff|log) /);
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
		assert.ok(policy.includes("`Workspace hygiene` in `/skill:shipping-contract`"));
		assert.ok(policy.includes("fresh review receipts for every new HEAD"));
	}
	assert.ok(readme.includes("verified disposable artifacts by exact path"));
	assert.ok(readme.includes("required checks enforce fresh review receipts for every new HEAD"));
	const contract = readText("skills/shipping-contract/SKILL.md");
	for (const policy of [ship, merge]) assert.ok(policy.includes("`Worktree sweep` rule in `/skill:shipping-contract`"));
	for (const policy of [contract, readme]) {
		assert.ok(policy.includes("--worktree <registered-worktree-path> --handback-head <full-commit-id>"));
		assert.ok(policy.includes("Inspect named paths separately, including ignored and out-of-tree artifacts"));
		assert.ok(!policy.includes("diff-index --cached --name-only -z HEAD --"));
		assert.ok(policy.includes("has the owning worker remove remaining verified task-created content"));
		assert.ok(policy.includes("a worker removes only its own artifacts), then rechecks"));
	}
	const guardClauses = (policy: string) =>
		policy.includes("A `keep` verdict never authorizes deletion") &&
		policy.includes("not remove worktrees or branches through the guard");
	assert.ok(guardClauses(contract));
	assert.ok(merge.includes("A `keep` verdict never authorizes deletion"));
	assert.ok(!guardClauses(mutate(contract, "A `keep` verdict never authorizes deletion", "")));
	assert.ok(!guardClauses(mutate(contract, "not remove worktrees or branches through the guard", "")));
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

type ShippingSkills = { review: string; ship: string; merge: string };

const shippingSkills = (): ShippingSkills => ({
	review: readText("skills/code-review/SKILL.md"),
	ship: readText("skills/ship-issue/SKILL.md"),
	merge: readText("skills/get-it-merged/SKILL.md"),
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
const missingReviewPolicy = ({ review, ship, merge }: ShippingSkills): string[] =>
	missing({
		"reviewers spawn without a model override": review.includes("and no `model` override."),
		"no user-named model carve-out": ![review, ship, merge].some((text) => MODEL_CARVE_OUT.test(text)),
		"non-PR fixed point is the base": review.includes(
			"For a non-PR review, use the resolved fixed point as `<reviewed-base>`",
		),
		"merge-base preserved across HEAD changes":
			review.includes("record its full SHA as `<reviewed-base>`, and preserve it across every later HEAD change") &&
			review.includes("restart from this step with the preserved `<reviewed-base>`"),
		"corrective delta supplemental in code-review": review.includes(
			"A corrective-delta review is supplemental only and never replaces either required whole-PR axis",
		),
		"corrective delta supplemental in get-it-merged": merge.includes("corrective-delta reviews are supplemental only"),
		"delegated worker keeps auto-merge off": ship.includes(
			"Delegated worker: keep auto-merge off, do not merge or arm it",
		),
		"ship-issue merges as a one-PR train": ship.includes("follow `/skill:get-it-merged` steps 3-4 as a one-PR train"),
		"ship-issue needs no base-advance rebase": ship.includes(
			"Do not require a rebase merely because the base advanced",
		),
		"get-it-merged needs no latest-main rebase": merge.includes(
			"Do not require a latest-main rebase solely because the base advanced",
		),
		"frozen combined gate before publish/deploy": /frozen combined gate immediately before\s+publish\/deploy/.test(
			merge,
		),
		"parent-only native monitors": merge.includes(
			"Parent only: passive waiting and every CI wait follow the `Wait owner` rule in `/skill:shipping-contract` (native `monitor_start`, discover via `search_tools` if deferred;",
		),
		"no EnterWorktree tool": !ship.includes("EnterWorktree"),
		"no ambiguous /code-review command":
			ship.includes("use `/skill:code-review` for the separate Standards") &&
			ship.includes("do not use the ambiguous `/code-review` workflow command"),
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
			"and no `model` override.",
			"and no `model` unless the user named one.",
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
			"A corrective-delta review is supplemental only",
			"A corrective-delta review replaces the axes",
			["corrective delta supplemental in code-review"],
		],
		[
			"merge",
			"corrective-delta reviews are supplemental only",
			"corrective-delta reviews replace both axes",
			["corrective delta supplemental in get-it-merged"],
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
		[
			"merge",
			"frozen combined gate immediately before",
			"usual gate after",
			["frozen combined gate before publish/deploy"],
		],
		["merge", "Parent only: passive waiting", "Use shell sleep loops", ["parent-only native monitors"]],
		["merge", ", discover via `search_tools` if deferred;", ";", ["parent-only native monitors"]],
		[
			"review",
			"and no `model` override.",
			"and no `model` override. Except when the user picks one, pass that model.",
			["no user-named model carve-out"],
		],
		["ship", "Never work in the user's checkout.", "Use the `EnterWorktree` tool.", ["no EnterWorktree tool"]],
		[
			"ship",
			"do not use the ambiguous `/code-review` workflow command",
			"run the `/code-review` workflow command",
			["no ambiguous /code-review command"],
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
		"critic gated on allowed subagents": ship.includes("only when your actual allowed-subagent list permits it"),
		"restricted worker uses table status":
			ship.includes("parent critic slots stay in the table's **Not required** row") &&
			ship.includes("hand back the step 8 review-status lines"),
		"parent critic before merge": /The parent must run its independent\s+final-HEAD critic BEFORE merge admission/.test(
			ship,
		),
		"spec axis always invoked":
			review.includes("Always invoke the Spec sub-agent.") && !/skip the Spec sub-agent/.test(review),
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
		assert.match(policy, /rerun and reconcile Standards, Spec and critic on the new exact HEAD/);
		assert.match(policy, /immutable original base/);
		assert.match(policy, /exclude superseded receipts|only final reconciled whole-round receipts/);
	}
});

test("composed callers preserve restricted workers and verified no-spec dual axes", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const review = readText("skills/code-review/SKILL.md");
	assert.deepEqual(missingCallerClauses(ship, review), []);
	assert.deepEqual(
		missingCallerClauses(mutate(ship, "only when your actual allowed-subagent list permits it", "always"), review),
		["critic gated on allowed subagents"],
	);
	assert.deepEqual(missingCallerClauses(mutate(ship, "stay in the table's **Not required** row", "are done"), review), [
		"restricted worker uses table status",
	]);
	assert.deepEqual(
		missingCallerClauses(ship, mutate(review, "Always invoke the Spec sub-agent.", "skip the Spec sub-agent")),
		["spec axis always invoked"],
	);
});

const GH_TOOLS = [...DEV_TOOLS].filter((tool) => tool.startsWith("gh_"));
const ghGrants = (agent: string): string[] =>
	csv(frontmatterOf(`agents/${agent}.md`).frontmatter.tools).filter((t) => t.startsWith("ext:pi-dev-tools/gh_"));
const webGrants = (agent: string): string[] =>
	csv(frontmatterOf(`agents/${agent}.md`).frontmatter.tools).filter((t) => t.startsWith("ext:pi-web-access"));

test("read-only agents get gh reads except the isolated bundle-only reviewer", () => {
	const all = GH_TOOLS.map((t) => `ext:pi-dev-tools/${t}`);
	assert.equal(all.length, 8);
	const context = all.filter((t) => t !== "ext:pi-dev-tools/gh_pr_diff");
	const extensionsOf = (agent: string) => list(frontmatterOf(`agents/${agent}.md`).frontmatter.extensions);
	const web = ["web_search", "fetch_content", "get_search_content", "source_check"].map(
		(t) => `ext:pi-web-access/${t}`,
	);
	assert.deepEqual(ghGrants("orchestrator"), context);
	assert.deepEqual(webGrants("orchestrator"), web);
	assert.deepEqual(extensionsOf("orchestrator"), ["pi-dev-tools", "pi-web-access"]);
	for (const agent of ["researcher", "architect", "principal-investigator"]) {
		assert.deepEqual(ghGrants(agent), all, `${agent}: gh grants`);
		// Web research is non-negotiable for these three: pin every tool, not just "some".
		for (const tool of web)
			assert.ok(webGrants(agent).includes(tool) || webGrants(agent).includes("ext:pi-web-access"), `${agent}: ${tool}`);
		assert.deepEqual(extensionsOf(agent).sort(), ["pi-dev-tools", "pi-web-access"].sort());
	}
	assert.deepEqual(ghGrants("critic"), context);
	assert.deepEqual(webGrants("critic"), [
		"ext:pi-web-access/web_search",
		"ext:pi-web-access/fetch_content",
		"ext:pi-web-access/get_search_content",
		"ext:pi-web-access/source_check",
	]);
	assert.deepEqual(extensionsOf("critic"), ["pi-dev-tools", "pi-web-access"]);
	assert.deepEqual(ghGrants("code-reviewer"), []);
	assert.deepEqual(webGrants("code-reviewer"), []);
	assert.equal(frontmatterOf("agents/code-reviewer.md").frontmatter.extensions, false);
	assert.ok(frontmatterOf("agents/critic.md").body.includes("pinned evidence bundle"));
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
		if (["verifier", "debugger", "general-purpose"].includes(agent)) assert.deepEqual(ghGrants(agent), [], agent);
	}
});

const VENDORED = ["codebase-design", "diagnosing-bugs", "research", "tdd", "writing-for-agents"];

test("vendored mattpocock skills carry notices, no Codex metadata and no Skill-tool phrasing", () => {
	const notice = readText("NOTICE.md");
	for (const name of [...VENDORED, "code-review"]) assert.ok(notice.includes(`skills/${name}/`), `NOTICE: ${name}`);
	assert.equal(readText("licenses/MIT-mattpocock-skills.txt").includes("Copyright (c) 2026 Matt Pocock"), true);
	assert.deepEqual(external().skills, []);
	const files = walk("skills");
	assert.deepEqual(
		files.filter((p) => p.endsWith("openai.yaml")),
		[],
	);
	for (const rel of files.filter((p) => /\.(?:md|sh)$/.test(p))) {
		const text = readText(rel);
		assert.ok(!text.includes("Skill tool"), `${rel}: Skill tool phrasing`);
		assert.ok(!text.includes("setup-matt-pocock-skills"), `${rel}: upstream setup dependency`);
		assert.ok(!/\b[Hh][Tt][Mm][Ll] report\b/.test(text), `${rel}: HTML report`);
	}
	assert.ok(readText("skills/research/SKILL.md").includes('name: "deep-research"'));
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
	for (const rel of ["agents/orchestrator.md", "prompts/orchestrator.md"]) {
		const text = readText(rel);
		assert.ok(!text.includes("Prune only eligible"), `${rel}: prune contradiction`);
		assert.ok(text.includes("**Start slow:**") && text.includes("**Briefs:**"), `${rel}: harvested patterns`);
	}
	const ship = readText("skills/ship-issue/SKILL.md");
	assert.ok(!ship.includes("\u{1F916}"), "no robot-emoji footer");
	assert.ok(ship.includes("under `$TMPDIR`"));
	assert.ok(ship.includes("## Resolving conflicts"));
	assert.ok(ship.includes("never abort"));
	assert.ok(
		ship.includes(
			"`git_commit` and named paths, naming EVERY path `git diff --cached --no-renames --no-relative --name-only HEAD` lists",
		),
	);
	assert.ok(ship.includes("run `git rebase --continue` (`git_commit` cannot finish a rebase)"));
	const disarm = ship.indexOf("disable any armed auto-merge BEFORE any commit or push");
	assert.ok(disarm >= 0 && disarm < ship.indexOf("Merge path:"));
	assert.ok(ship.includes("default for a routine change is a title-only PR"));
});

test("coding-like-redd drops tox, requires 100% branch coverage and covers TypeScript", () => {
	const text = readText("skills/coding-like-redd/SKILL.md");
	assert.ok(!/tox/i.test(text));
	assert.ok(text.includes("--cov-branch --cov-fail-under=100"));
	assert.ok(text.includes("docs/coverage.md"));
	assert.ok(!text.includes("find -O3"));
	for (const name of ["codebase-design", "tdd"]) assert.ok(text.includes(`/skill:${name}`), name);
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
