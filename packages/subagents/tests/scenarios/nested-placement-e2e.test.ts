/**
 * A nested agent is told where it runs, not where its parent does (#1987), through the real stack:
 * real loader, real extension, real `runAgent`, real git worktrees and two levels of child sessions,
 * on a faux model.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { registerAgents } from "../../src/agent-types.ts";
import { loadCustomAgents } from "../../src/custom-agents.ts";
import { resetBudgetForTests } from "../../src/process-budget.ts";
import {
	agentCall,
	type FauxReply,
	fauxToolResults,
	messageText,
	runPrintMode,
} from "../fixtures/print-mode-runner.ts";

vi.setConfig({ testTimeout: 30_000 });

const PARENT_TASK = "Delegate this downward.";
const CHILD_TASK = "Do the leaf work.";
type Isolation = { isolation?: "worktree" };

afterEach(resetBudgetForTests);

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=h", "-c", "user.email=h@h", "-c", "commit.gpgsign=false", ...args], {
		cwd,
		stdio: "pipe",
	});
}

/** A committed repo, so worktree copies carry the two append agents. */
function repo(orchestratorMode = "append", orchestratorExtra = "", orchestratorTools = "read"): string {
	const cwd = realpathSync(makeTestTempDir("nested-placement-", onTestFinished));
	const agents = join(cwd, ".pi", "agents");
	mkdirSync(agents, { recursive: true });
	for (const [name, mode, extra, tools] of [
		["orchestrator", orchestratorMode, `allowed_subagents: worker\n${orchestratorExtra}`, orchestratorTools],
		["worker", "append", "", "read"],
	]) {
		writeFileSync(
			join(agents, `${name}.md`),
			`---\nname: ${name}\ndescription: ${name}\ntools: ${tools}\nextensions: false\nprompt_mode: ${mode}\n${extra}---\n`,
		);
	}
	git(cwd, "init", "-q", "-b", "main");
	git(cwd, "add", ".pi");
	git(cwd, "commit", "-qm", "initial");
	return cwd;
}

/** Delegate twice and hand back the system prompt each of the two children was given. */
async function delegate(cwd: string, parent: Isolation, child: Isolation, systemPrompt?: string) {
	const prompts = { parent: "", child: "" };
	const respond = (context: Context): FauxReply => {
		const first = context.messages.find((message) => message.role === "user");
		const task = first ? messageText(first) : "";
		const prompt = getCurrentSystemPrompt(context.messages) ?? "";
		if (task.includes(CHILD_TASK)) {
			prompts.child = prompt;
			return "leaf done";
		}
		const results = fauxToolResults(context, "Agent");
		if (results.length > 0) return results[0]!;
		if (task.includes(PARENT_TASK)) {
			prompts.parent = prompt;
			return agentCall({ subagent_type: "worker", description: "leaf", prompt: CHILD_TASK, ...child });
		}
		return agentCall({
			subagent_type: "orchestrator",
			description: "delegate",
			prompt: PARENT_TASK,
			run_in_background: false,
			...parent,
		});
	};
	const run = await runPrintMode({
		prompt: "Delegate the work.",
		cwd,
		respond,
		systemPrompt,
		live: false,
		beforeRun: () => {
			registerAgents(loadCustomAgents(cwd));
		},
	});
	await run.dispose();
	expect(prompts.parent).toContain('<active_agent name="orchestrator"/>');
	expect(prompts.child).toContain('<active_agent name="worker"/>');
	return prompts;
}

const directories = (prompt: string) => [...prompt.matchAll(/^Working directory: (.*)$/gm)].map((match) => match[1]!);
const worktreeSources = (prompt: string) =>
	[...prompt.matchAll(/isolated git worktree copy of (.*)\.$/gm)].map((match) => match[1]!);
const agentTags = (prompt: string) =>
	[...prompt.matchAll(/<active_agent name="([^"]*)"\/>/g)].map((match) => match[1]!);

describe("nested agent placement (real git, real pi-mono, faux model)", () => {
	it("names only the child's directory, and no worktree, when neither is isolated", async () => {
		const cwd = repo();
		const { child } = await delegate(cwd, {}, {});
		expect(agentTags(child)).toEqual(["worker"]);
		expect(directories(child)).toEqual([cwd]);
		expect(worktreeSources(child)).toEqual([]);
	});

	it("tells an isolated child about its own copy of an unisolated parent's directory", async () => {
		const cwd = repo();
		const { child } = await delegate(cwd, {}, { isolation: "worktree" });
		expect(directories(child)).toHaveLength(1);
		expect(directories(child)).not.toContain(cwd);
		expect(worktreeSources(child)).toEqual([cwd]);
	});

	it("tells a child that shares its parent's worktree about it once", async () => {
		const cwd = repo();
		const { parent, child } = await delegate(cwd, { isolation: "worktree" }, {});
		expect(agentTags(child)).toEqual(["worker"]);
		expect(directories(child)).toEqual(directories(parent));
		expect(worktreeSources(child)).toEqual([cwd]);
	});

	it("names only the child's own copy under an isolated parent", async () => {
		const cwd = repo();
		const { parent, child } = await delegate(cwd, { isolation: "worktree" }, { isolation: "worktree" });
		const [copy] = directories(parent);
		expect(directories(child)).toHaveLength(1);
		expect(directories(child)).not.toContain(copy);
		expect(worktreeSources(child)).toEqual([copy]);
		// The main checkout stays off limits, though the child is not a copy of it.
		expect(child).toContain(`never in ${copy} or ${cwd}, even`);
	});

	it("leaves the parent's memory directory out of what its child inherits", async () => {
		const cwd = repo("append", "memory: project\n", "read, write, edit");
		const { parent, child } = await delegate(cwd, { isolation: "worktree" }, {});
		expect(parent).toContain("agent-memory/orchestrator");
		expect(child).not.toContain("# Agent Memory");
		expect(child).not.toContain("agent-memory/orchestrator");
	});

	it("leaves a replace-mode parent's name and directory out of what its child inherits", async () => {
		const cwd = repo("replace");
		const { child } = await delegate(cwd, { isolation: "worktree" }, {});
		expect(child).toContain("You are a pi coding agent sub-agent.");
		expect(agentTags(child)).toEqual(["worker"]);
		expect(directories(child)).toHaveLength(1);
		expect(worktreeSources(child)).toEqual([cwd]);
	});

	it("keeps project text that quotes the parent's own block", async () => {
		const cwd = repo();
		const { parent } = await delegate(cwd, {}, {});
		const block = parent.slice(parent.indexOf('<active_agent name="orchestrator"/>'), parent.indexOf("Platform: "));
		const quote = `Example of what an agent is told:\n${block}Platform: ${process.platform}`;
		const quoted = await delegate(cwd, {}, {}, quote);
		expect(quoted.child).toContain(quote);
		expect(agentTags(quoted.child)).toEqual(["orchestrator", "worker"]);
		expect(directories(quoted.child)).toEqual([cwd, cwd]);
	});
});
