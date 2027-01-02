/** A real package agent's scope, not a stub parser's interpretation of its frontmatter. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { toolCall, toolCalls } from "@nredd/pi-test-lib/faux";
import { git, makeGitFixture } from "@nredd/pi-test-lib/git";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { fauxAssistantMessage, getMessageText } from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
	isolateResearchPackages,
	isolateStackHome,
	loadExtension,
	packageDir,
} from "../../../subagents/tests/host/support.ts";
import {
	assessScriptOwnershipChange,
	missingCoherenceOwnershipClauses,
	parseCoherenceReport,
	validateOwnershipFinding,
} from "../fixtures/coherence-ownership.ts";
import { agentStack, ask, closeAgentStack, listTools, report, unavailable } from "./agents-support.ts";

let home: ReturnType<typeof isolateStackHome>;
let restoreDependencies: (() => void) | undefined;
let h: Harness;
let fixture: ReturnType<typeof makeGitFixture>;
let removeFixture: (() => void) | undefined;
beforeAll(async () => {
	home = isolateStackHome();
	restoreDependencies = isolateResearchPackages(home.root);
	fixture = makeGitFixture((cleanup) => {
		removeFixture = cleanup;
	});
});
beforeEach(async () => {
	// Read tools must use provisioned rg/fd, never a live latest-release download.
	vi.stubEnv("PI_OFFLINE", "1");
	h = await agentStack(home.root, {
		factories: [await loadExtension("web-access")],
		packages: [packageDir("web-access")],
	});
});
afterEach(async () => {
	try {
		if (h) await closeAgentStack(h);
	} finally {
		vi.unstubAllEnvs();
	}
});
afterAll(async () => {
	try {
		removeFixture?.();
	} finally {
		restoreDependencies?.();
		home.cleanup();
	}
});

it.each(["review-standards", "review-spec"])(
	"reviewer %s exposes read-only file, git, and web tools without edit, write, or shell",
	async (type) => {
		const answer = await ask(h, type, [listTools]);
		expect(answer.startsWith("TOOLS "), answer).toBe(true);
		expect(answer.slice(6).trim().split(",").sort()).toEqual([
			"fetch_content",
			"find",
			"get_search_content",
			"git_diff",
			"git_log",
			"git_show",
			"git_status",
			"grep",
			"read",
			"source_check",
			"web_search",
		]);
	},
);

it("reviewer review-coherence exposes read-only file, git, and nested review tools without web, edit, write, or shell", async () => {
	const answer = await ask(h, "review-coherence", [listTools]);
	expect(answer.startsWith("TOOLS "), answer).toBe(true);
	expect(answer.slice(6).trim().split(",").sort()).toEqual([
		"Agent",
		"find",
		"get_subagent_result",
		"git_diff",
		"git_log",
		"git_show",
		"git_status",
		"grep",
		"read",
		"steer_subagent",
		"stop_subagent",
	]);
});

it("depth-3 review-coherence fans out parallel review-coherence sub-passes whose depth-4 leaves have only the 7 read-only tools", async () => {
	const defaults = JSON.parse(readFileSync(join(packageDir("preset"), "settings/defaults.json"), "utf8")) as {
		subagents: { maxSubagentDepth: number; maxActiveSubagents: number; nestedSubagentReserve: number };
	};
	const nestedHome = isolateStackHome();
	const nested = await agentStack(nestedHome.root, {
		subagents: {
			maxSubagentDepth: defaults.subagents.maxSubagentDepth,
			maxActiveSubagents: defaults.subagents.maxActiveSubagents,
			nestedSubagentReserve: defaults.subagents.nestedSubagentReserve,
		},
	});
	try {
		const model = `${nested.getModel().provider}/${nested.getModel().id}`;
		const answer = await ask(nested, "orchestrator", [
			toolCall("Agent", {
				subagent_type: "general-purpose",
				description: "depth-2 worker",
				prompt: "run coherence review",
				model,
				run_in_background: false,
			}),
			toolCall("Agent", {
				subagent_type: "review-coherence",
				description: "depth-3 lead",
				prompt: "review large diff",
				model,
				run_in_background: false,
			}),
			toolCalls(
				{
					name: "Agent",
					args: {
						subagent_type: "review-coherence",
						description: "whole-change sub-pass",
						prompt: "Sub-pass: whole-change",
						run_in_background: false,
					},
				},
				{
					name: "Agent",
					args: {
						subagent_type: "review-coherence",
						description: "local-design sub-pass",
						prompt: "Sub-pass: local-design",
						run_in_background: false,
					},
				},
				{
					name: "Agent",
					args: {
						subagent_type: "review-coherence",
						description: "tests sub-pass",
						prompt: "Sub-pass: tests-and-fixtures",
						run_in_background: false,
					},
				},
			),
			listTools,
			listTools,
			listTools,
			report,
			report,
			report,
		]);
		const leafMatches = [...answer.matchAll(/TOOLS ([^\n]+)/g)].map((m) => m[1]?.trim());
		expect(leafMatches).toEqual([
			"find,git_diff,git_log,git_show,git_status,grep,read",
			"find,git_diff,git_log,git_show,git_status,grep,read",
			"find,git_diff,git_log,git_show,git_status,grep,read",
		]);
	} finally {
		try {
			await closeAgentStack(nested);
		} finally {
			nestedHome.cleanup();
		}
	}
});

it("reviewer executes read-only file and git inspection tools", async () => {
	// The checkout has a real bare remote.
	const { repo } = fixture;
	const calls: { name: string; args: Parameters<typeof toolCall>[1]; expectText?: string }[] = [
		{ name: "read", args: { path: join(repo, "a.txt") }, expectText: "one" },
		{ name: "git_diff", args: { cwd: repo } },
		{ name: "git_show", args: { cwd: repo, rev: "HEAD" } },
		{ name: "git_log", args: { cwd: repo } },
		{ name: "git_status", args: { cwd: repo } },
		{ name: "grep", args: { pattern: "one", path: join(repo, "a.txt") }, expectText: "one" },
		{ name: "find", args: { pattern: "a.txt", path: repo }, expectText: "a.txt" },
	];
	for (const entry of calls) {
		const answer = await ask(h, "review-standards", [toolCall(entry.name, entry.args), report]);
		expect(answer.startsWith("REPORT\n"), entry.name).toBe(true);
		expect(answer, entry.name).not.toMatch(unavailable());
		if (entry.expectText) expect(answer, entry.name).toContain(entry.expectText);
	}
});

it("reviewer rejects every explicit mutation", async () => {
	const path = join(home.root, "protected.txt");
	const original = "REVIEWER MUST NOT CHANGE THIS\n";
	writeFileSync(path, original);
	const calls: { name: string; args: Parameters<typeof toolCall>[1] }[] = [
		{ name: "edit", args: { path, oldText: original, newText: "CORRUPTED" } },
		{ name: "write", args: { path, content: "CORRUPTED\n" } },
		{ name: "bash", args: { command: `printf CORRUPTED > ${path}` } },
		{ name: "git_commit", args: { subject: "Corrupt fixture", paths: [path], push: false } },
		{ name: "git_worktree_add", args: { branch: "reviewer-mutation" } },
		{ name: "git_worktree_remove", args: { path: home.root, force: true } },
		{ name: "git_worktree_prune", args: { dry_run: false } },
	];
	for (const { name, args } of calls) {
		const answer = await ask(h, "review-standards", [toolCall(name, args), report]);
		expect(answer).toMatch(unavailable(name));
		expect(readFileSync(path, "utf8"), name).toBe(original);
	}
});

it("review-coherence inspects a 3-commit checkout and flags misplaced root script ownership even after local constant sync", async () => {
	const checkout = makeTestTempDir("pi-coherence-ownership-", onTestFinished);
	const seamRel = "packages/demo/src/setup.ts";
	const scriptRel = "scripts/demo-setup.mjs";
	const demoSetupModule = (configDir: string): string =>
		[
			`export const DEMO_CONFIG_DIR = "${configDir}";`,
			'export const DEMO_CONFIG_FILE = "config.json";',
			"export function resolveDemoConfigPath(baseDir) {",
			'\treturn [baseDir, DEMO_CONFIG_DIR, DEMO_CONFIG_FILE].join("/");',
			"}",
			"",
		].join("\n");

	git(checkout, "init", "-q");
	mkdirSync(join(checkout, "packages", "demo", "src"), { recursive: true });
	writeFileSync(
		join(checkout, "AGENTS.md"),
		"Package-specific setup and runtime belong inside packages/<name>; keep root scripts for repository-wide tooling.\n",
	);
	writeFileSync(join(checkout, seamRel), demoSetupModule(".demo-state"));
	git(checkout, "add", "AGENTS.md", seamRel);
	git(checkout, "commit", "-q", "-m", "Base package setup seam");
	const base = git(checkout, "rev-parse", "HEAD").trim();

	mkdirSync(join(checkout, "scripts"), { recursive: true });
	writeFileSync(join(checkout, scriptRel), demoSetupModule(".demo-legacy"));
	git(checkout, "add", scriptRel);
	git(checkout, "commit", "-q", "-m", "Add root setup helper with drifted config dir");
	const driftHead = git(checkout, "rev-parse", "HEAD").trim();

	writeFileSync(join(checkout, scriptRel), demoSetupModule(".demo-state"));
	git(checkout, "add", scriptRel);
	git(checkout, "commit", "-q", "-m", "Sync duplicated config dir constant in root script");
	const syncedHead = git(checkout, "rev-parse", "HEAD").trim();

	const toolOutputs: string[] = [];
	let childSystemPrompt = "";
	const answer = await ask(
		h,
		"review-coherence",
		[
			toolCall("read", { path: join(checkout, "AGENTS.md") }),
			toolCall("git_log", { cwd: checkout, ref: `${base}..${syncedHead}` }),
			toolCall("git_diff", { cwd: checkout, base: `${base}...${syncedHead}` }),
			toolCall("git_show", { cwd: checkout, rev: driftHead, paths: [scriptRel] }),
			toolCall("git_show", { cwd: checkout, rev: syncedHead, paths: [scriptRel] }),
			toolCall("find", { pattern: "setup.ts", path: checkout }),
			toolCall("grep", { pattern: "DEMO_CONFIG_DIR", path: checkout }),
			toolCall("read", { path: join(checkout, seamRel) }),
			(ctx) => {
				childSystemPrompt = getCurrentSystemPrompt(ctx.messages);
				for (const message of ctx.messages) {
					if (message.role === "toolResult") toolOutputs.push(getMessageText(message));
				}
				return fauxAssistantMessage(
					[
						`Mode: whole; Original base: ${base}; Review base: ${base}; HEAD: ${syncedHead}`,
						"",
						`[blocking] ${scriptRel}:1 -- Misplaced package ownership / cross-boundary duplication: package-owned demo setup is duplicated in a root script`,
						`  evidence: inspected \`${seamRel}:1\`, \`AGENTS.md\`, \`git_log\` (${driftHead.slice(0, 7)}..${syncedHead.slice(0, 7)}), and \`git_show\` on both commits; even after syncing \`DEMO_CONFIG_DIR\` to \`.demo-state\`, \`${scriptRel}\` still duplicates \`${seamRel}:1\``,
						"  maintenance-cost: splits package-owned config paths across checkout root and owning package, inviting future drift",
						`  simplification: remove \`${scriptRel}\` and extend \`${seamRel}:1\` so setup lives in the owning package`,
					].join("\n"),
				);
			},
		],
		{
			prompt: `Review ${base}...${syncedHead} in ${checkout} for misplaced package ownership.`,
		},
	);

	expect(missingCoherenceOwnershipClauses(childSystemPrompt)).toEqual([
		"description mentions misplaced package ownership",
	]);
	expect(toolOutputs).toHaveLength(8);
	const [agentsText, logText, diffText, driftShowText, syncedShowText, findText, grepText, seamText] = toolOutputs as [
		string,
		string,
		string,
		string,
		string,
		string,
		string,
		string,
	];
	expect(agentsText).toContain("Package-specific setup and runtime belong inside packages/<name>");
	expect(logText).toContain("Add root setup helper with drifted config dir");
	expect(logText).toContain("Sync duplicated config dir constant in root script");
	expect(diffText).toContain(scriptRel);
	expect(driftShowText).toContain(".demo-legacy");
	expect(syncedShowText).toContain(".demo-state");
	expect(findText).toContain("setup.ts");
	expect(grepText).toContain("DEMO_CONFIG_DIR");
	expect(grepText).toContain("demo-setup.mjs");
	expect(seamText).toContain('DEMO_CONFIG_DIR = ".demo-state"');

	const parsed = parseCoherenceReport(answer);
	expect(
		validateOwnershipFinding(parsed, {
			round: { mode: "whole", originalBase: base, reviewBase: base, head: syncedHead },
			misplacedPath: scriptRel,
			owningSeam: `${seamRel}:1`,
		}),
	).toEqual([]);
	expect(
		assessScriptOwnershipChange({
			scriptPath: scriptRel,
			scope: "package-specific",
			owningSeam: `${seamRel}:1`,
			constantsSynced: true,
		}),
	).toMatchObject({
		disposition: "blocking",
		requiredAction: "remove-and-reuse-seam",
		owningSeam: `${seamRel}:1`,
	});
});
