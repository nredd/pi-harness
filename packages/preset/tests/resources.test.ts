// Strict static checks on the packaged resources: agents, skills, themes, settings defaults,
// declared external dependencies, and the host-import surface of the footer code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createCodingTools, createReadOnlyTools, getPackageDir } from "@earendil-works/pi-coding-agent";
import { modelLeaks, modelValues, TIER_REF } from "@nredd/pi-test-lib/model-guard";
import Schema from "typebox/schema";
import { test } from "vitest";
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
const SKILLS = ["code-review", "coding-like-redd", "get-it-merged", "ship-issue", "shipping-contract"];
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
			"only when each yields an identifiable transcript handle",
			"record axis, mode, both bases, HEAD, manifest digest, identity and model",
			"never an abbreviation",
			"Do not aggregate an incomplete report as a pass.",
			"**Review-state table.**",
			"Keep discarded attempts verbatim for the record, never as receipts",
		],
		"skills/get-it-merged/SKILL.md": [
			"Tools no longer available: monitor_start",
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
			"Never run `git worktree remove` or\n  `git branch -D` by hand",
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
		"agents/general-purpose.md": ["Delegate only independent Standards and Spec reviews"],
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

test("general-purpose delegates only to code-reviewer leaves", () => {
	const agent = readText("agents/general-purpose.md");
	assert.ok(!agent.includes("Use subagents for analysis or implementation"));
	assert.match(agent, /do other\s+implementation and investigation inline/);
	const { frontmatter } = frontmatterOf("agents/general-purpose.md");
	assert.deepEqual(list(frontmatter.allowed_subagents), ["code-reviewer"]);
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

test("the five owned skills ship with valid SKILL.md files, evidence.mjs, and the sweep guard", () => {
	assert.deepEqual(
		walk("skills").map((p) => p.split("/").slice(1).join("/")),
		[
			"code-review/SKILL.md",
			"code-review/evidence.mjs",
			"coding-like-redd/SKILL.md",
			"get-it-merged/SKILL.md",
			"ship-issue/SKILL.md",
			"ship-issue/sweep_guard.py",
			"shipping-contract/SKILL.md",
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
	assert.ok(readText("skills/get-it-merged/SKILL.md").includes("`Parent` rule in `/skill:shipping-contract`"));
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

test("orchestrator is an isolated read-only coordinator with a matching prompt and no dotfiles-local paths", () => {
	const { frontmatter } = frontmatterOf("agents/orchestrator.md");
	assert.deepEqual(list(frontmatter.tools), ["read", "grep", "find", "ls"]);
	assert.equal(frontmatter.isolated, true);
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
	assert.ok(merge.includes("CI waits are MONITOR-ONLY"));
	assert.ok(merge.includes("timeout 1500 gh run watch <run-id> --interval 60 --exit-status"));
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
	"Not dispatched",
	"No handle",
	"Rejected",
	"Paired retry",
	"Critic-only failure",
	"Retry succeeded",
	"Accepted",
];
const UNAFFECTED = "unaffected";
const STATUS_LITERAL = /`(?:PENDING \([a-z -]+\)|ACCEPTED(?: \([a-z]+\))?)`/g;
/** Any backticked status-like literal, including a bare `PENDING`. */
const ANY_STATUS = /`(?:PENDING|ACCEPTED)\b[^`]*`/g;
const isStatus = (cell: string): boolean => new RegExp(`^${STATUS_LITERAL.source}$`).test(cell);

interface StateRow {
	name: string;
	axis: string;
	critic: string;
	next: string;
}

/** The `code-review` step 5 review-state table, and the step's prose outside it. */
const reviewStateTable = (review: string): { rows: StateRow[]; prose: string } => {
	const lines = subsection(review, REVIEW_STEP).split("\n");
	const rows = lines
		.filter((line) => line.startsWith("|"))
		.slice(2)
		.map((line) => {
			const [state = "", axis = "", critic = "", next = ""] = line
				.slice(1, -1)
				.split(" | ")
				.map((cell) => cell.trim());
			return { name: /^\*\*([^*]+)\*\*/.exec(state)?.[1] ?? state, axis, critic, next };
		});
	return { rows, prose: lines.filter((line) => !line.startsWith("|")).join("\n") };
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

/** Table statuses (one per row and column) that the PR-body vocabulary lacks. */
const unreportable = (rows: StateRow[], body: string): string[] => {
	const vocabulary = new Set(body.match(STATUS_LITERAL) ?? []);
	return rows.flatMap((row) => [row.axis, row.critic]).filter((s) => s !== UNAFFECTED && !vocabulary.has(s));
};

const REVIEW_TABLE = reviewStateTable(readText("skills/code-review/SKILL.md"));

test("code-review step 5 holds one well-formed review-state table with every required state", () => {
	const { rows } = REVIEW_TABLE;
	assert.deepEqual(
		rows.map((row) => row.name),
		REVIEW_STATES,
	);
	for (const row of rows) {
		for (const cell of [row.axis, row.critic]) assert.ok(cell === UNAFFECTED || isStatus(cell), `${row.name}: ${cell}`);
		assert.ok(row.next.length > 0, `${row.name}: next action`);
	}
	for (const column of ["axis", "critic"] as const) {
		const statuses = rows.map((row) => row[column]).filter((s) => s !== UNAFFECTED);
		assert.equal(new Set(statuses).size, statuses.length, `${column} statuses identify one row each`);
	}
	const byName = new Map(rows.map((row) => [row.name, row]));
	const accepted = new Set(["Retry succeeded", "Accepted"]);
	for (const row of rows) {
		for (const cell of [row.axis, row.critic].filter((s) => s !== UNAFFECTED)) {
			assert.equal(cell.startsWith("`ACCEPTED"), accepted.has(row.name), `${row.name}: ${cell}`);
		}
	}
	// Paired retry leaves the critic alone; a critic-only failure leaves accepted axes accepted.
	assert.equal(must(byName.get("Paired retry")).critic, UNAFFECTED);
	assert.equal(must(byName.get("Critic-only failure")).axis, UNAFFECTED);
	assert.match(must(byName.get("Critic-only failure")).next, /only the critic/);
	assert.match(must(byName.get("Rejected")).next, /Paired retry/);
	assert.match(must(byName.get("Rejected")).next, /Critic-only failure/);
});

for (const row of REVIEW_TABLE.rows) {
	test(`review state '${row.name}' is reportable in the PR body; negative control`, () => {
		const body = section(readText("skills/ship-issue/SKILL.md"), "8. Open the PR");
		assert.deepEqual(unreportable([row], body), []);
		for (const status of new Set([row.axis, row.critic].filter((s) => s !== UNAFFECTED))) {
			assert.deepEqual(
				unreportable([row], mutate(body, status, "`DONE`")),
				[row.axis, row.critic].filter((s) => s === status),
			);
		}
	});
}

test("the PR-body status vocabulary is exactly the table's statuses", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const body = section(ship, "8. Open the PR");
	const table = new Set(REVIEW_TABLE.rows.flatMap((row) => [row.axis, row.critic]).filter((s) => s !== UNAFFECTED));
	assert.deepEqual(new Set(body.match(STATUS_LITERAL)), table);
	// Status literals live only in the table and the step 8 vocabulary.
	assert.deepEqual(ship.replace(body, "").match(ANY_STATUS), null);
	assert.deepEqual(readText("skills/get-it-merged/SKILL.md").match(ANY_STATUS), null);
	assert.deepEqual(readText("skills/shipping-contract/SKILL.md").match(ANY_STATUS), null);
	assert.deepEqual(REVIEW_TABLE.prose.match(ANY_STATUS), null);
	assert.deepEqual(new Set(body.match(ANY_STATUS)), table);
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
		[
			"Only an accepted parent critic receipt clears",
			"Only when both axes are accepted, an accepted parent critic receipt clears",
		],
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
	// The retired code-review final sentence, scoped outside the axis-retry row, contradicts the critic-only row.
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

/** Names of the clauses that keep a worker critic from masking the pending parent critic. */
const missingCriticSeparation = (body: string, handback: string): string[] => {
	const all = sentences(body);
	return missing({
		"separate parent and worker lines":
			body.includes("`Parent critic: <status>`") && body.includes("`Worker critic: <status>`"),
		"only the parent receipt clears": all.some((s) =>
			/^Only an accepted parent critic receipt clears `Parent critic: PENDING`\.$/.test(s),
		),
		"worker never clears": !all.some((s) => /\bworker\b/i.test(s) && /\bclears?\b[^.;]*`Parent critic/.test(s)),
		"handback uses the step 8 lines": handback.includes("step 8 review-status lines"),
	});
};

test("a worker critic never masks the pending parent critic; negative controls", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const body = section(ship, "8. Open the PR");
	const handback = section(ship, "7. Review round -- exact final HEAD");
	assert.deepEqual(missingCriticSeparation(body, handback), []);
	const cases: [string, string, string[]][] = [
		["`Worker critic: <status>`", "`Critic: <status>`", ["separate parent and worker lines"]],
		[
			"Only an accepted parent critic receipt clears",
			"An accepted worker or parent critic receipt clears",
			["only the parent receipt clears", "worker never clears"],
		],
		[
			"Only an accepted parent critic receipt clears `Parent critic: PENDING`.",
			"Only an accepted parent critic receipt clears `Parent critic: PENDING`. A worker critic receipt also clears `Parent critic: PENDING`.",
			["worker never clears"],
		],
	];
	for (const [from, to, expected] of cases)
		assert.deepEqual(missingCriticSeparation(mutate(body, from, to), handback), expected, to);
	assert.deepEqual(missingCriticSeparation(body, mutate(handback, "step 8 review-status lines", "axis reports")), [
		"handback uses the step 8 lines",
	]);
});

test("corrective rounds authorize fixes, only whole rounds admit; negative controls", () => {
	const admits = (prose: string): boolean =>
		prose.includes("Admission: a `corrective` round never admits.") &&
		prose.includes("Admission needs both axes and the parent critic in accepted rows of a `whole` round") &&
		prose.includes("a `corrective` round can authorize only a corrective batch");
	assert.ok(admits(REVIEW_TABLE.prose));
	assert.ok(!admits(mutate(REVIEW_TABLE.prose, "a `corrective` round never admits", "a `corrective` round admits")));
	assert.ok(!admits(mutate(REVIEW_TABLE.prose, "of a `whole` round", "of any round")));
	assert.ok(section(readText("skills/ship-issue/SKILL.md"), "8. Open the PR").includes("`Round: <mode>"));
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
		"Reuse the parent critic only when its selected mode, original base, review base and exact HEAD match the current round";
	assert.ok(policy.includes(binding));
	assert.ok(!policy.replace(binding, "Reuse the parent critic when HEAD matches").includes(binding));
});

const GATE = "- Gate:";
const ADJUDICATE = "adjudicate all three reports together";
/** Admission anchors that must each appear once, in this order. */
const ADMISSION_ORDER = [
	"selected mode, original base, review base and exact HEAD of the current round",
	GATE,
	"Run or reuse the parent critic regardless of axis status or findings",
	"Reconcile the parent critic and place it in its review-state table row before adjudication",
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
			`${then}. Run or reuse the parent critic regardless of axis status or findings`,
			["each anchor once", "critic dispatched only in the gate before adjudication"],
		],
		[then, `${then}. Rerun the parent critic afterwards`, ["critic dispatched only in the gate before adjudication"]],
		// Late critic reconciliation after adjudication.
		[
			"Reconcile the parent critic and place it in its review-state table row before adjudication.",
			"Reconcile the parent critic and place it in its review-state table row after adjudication.",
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
	assert.deepEqual(missingCriticGate(mutate(merge, "It is mandatory even when", "It is optional when")), [
		"parent final critic gate last",
	]);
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
		"enableInstallTelemetry",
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
	assert.equal(settings.enableInstallTelemetry, false);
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

test("code-review binds both axes to one immutable whole-PR range", () => {
	const review = readText("skills/code-review/SKILL.md");
	assert.match(review, /git rev-parse HEAD/);
	assert.match(review, /git diff <reviewed-base>\.\.\.<reviewed-head>/);
	const promptBinding =
		/The full original reviewed-base SHA, full reviewed HEAD SHA, and immutable whole-PR diff command/g;
	assert.equal(review.match(promptBinding)?.length, 2, "both axis prompts carry the immutable range");
});

test("shipping policy pins role ownership, no-wake waits and artifact hygiene", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const merge = readText("skills/get-it-merged/SKILL.md");
	const readme = readText("README.md");
	assert.ok(ship.includes("worker records only PROPOSED dispositions"));
	assert.ok(ship.includes("parent records final dispositions"));
	for (const policy of [ship, merge]) {
		assert.ok(policy.includes("no-wake lanes from heartbeat polling"));
		assert.ok(policy.includes("continuation: none armed"));
		assert.ok(policy.includes("verified disposable artifacts by exact path"));
		assert.ok(policy.includes("fresh review receipts for every new HEAD"));
	}
	assert.ok(readme.includes("verified disposable artifacts by exact path"));
	assert.ok(readme.includes("required checks enforce fresh review receipts for every new HEAD"));
	for (const policy of [ship, merge, readme]) {
		const hardened =
			"git --no-optional-locks --no-pager -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.untrackedCache=false -C <worktree>";
		assert.ok(policy.includes(`${hardened} ls-files --others -z`));
		assert.ok(policy.includes(`${hardened} diff-index --cached --name-only -z HEAD --`));
		assert.ok(policy.includes("Tracked worktree content is not verified by these commands"));
		assert.ok(policy.includes("treat handback evidence as incomplete, not clean"));
		assert.ok(policy.includes("has the owning worker remove remaining verified task-created content"));
		assert.ok(policy.includes("a worker removes only its own artifacts), then rechecks"));
	}
	const guardClauses = (policy: string) =>
		policy.includes("A `keep` verdict never authorizes deletion") &&
		policy.includes("not remove worktrees or branches through the guard");
	assert.ok(guardClauses(merge));
	assert.ok(!guardClauses(mutate(merge, "A `keep` verdict never authorizes deletion", "")));
	assert.ok(!guardClauses(mutate(merge, "not remove worktrees or branches through the guard", "")));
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
			"Parent only: use native session-kit monitors (`monitor_start`, discover via `search_tools` if deferred)",
		),
		"no EnterWorktree tool": ship.includes("Do NOT use the `EnterWorktree` tool"),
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
		["merge", "Parent only: use native session-kit monitors", "Use shell sleep loops", ["parent-only native monitors"]],
		["merge", ", discover via `search_tools` if deferred)", ")", ["parent-only native monitors"]],
		[
			"review",
			"and no `model` override.",
			"and no `model` override. Except when the user picks one, pass that model.",
			["no user-named model carve-out"],
		],
		["ship", "Do NOT use the `EnterWorktree` tool", "Use the `EnterWorktree` tool", ["no EnterWorktree tool"]],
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
		"restricted worker returns PENDING": ship.includes("Parent critic: PENDING"),
		"parent critic before merge": /The parent must run its independent\s+final-HEAD critic BEFORE merge admission/.test(
			ship,
		),
		"spec axis always invoked":
			review.includes("Always invoke the Spec sub-agent.") && !/skip the Spec sub-agent/.test(review),
		"verified absence supplied": review.includes('explicitly supply "No spec available."'),
	});

test("composed callers preserve restricted workers and verified no-spec dual axes", () => {
	const ship = readText("skills/ship-issue/SKILL.md");
	const review = readText("skills/code-review/SKILL.md");
	assert.deepEqual(missingCallerClauses(ship, review), []);
	assert.deepEqual(
		missingCallerClauses(mutate(ship, "only when your actual allowed-subagent list permits it", "always"), review),
		["critic gated on allowed subagents"],
	);
	assert.deepEqual(missingCallerClauses(mutate(ship, "Parent critic: PENDING", "critic done"), review), [
		"restricted worker returns PENDING",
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
	for (const agent of ["researcher", "architect", "principal-investigator"]) {
		assert.deepEqual(ghGrants(agent), all, `${agent}: gh grants`);
		assert.ok(webGrants(agent).length > 0, `${agent}: web grants`);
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
