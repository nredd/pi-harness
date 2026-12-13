import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import type { AgentUsage } from "../src/agent.js";
import { MAX_AGENTS_PER_RUN } from "../src/config.js";
import { createWorkflowSnapshot, type WorkflowSnapshot } from "../src/display.js";
import { WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import { WorkflowManager } from "../src/workflow-manager.js";
import { createWorkflowStorage } from "../src/workflow-saved.js";
import { createWorkflowTool, resumeFailureText, reviseHint } from "../src/workflow-tool.js";
import { withFakeHomeAsync } from "./fixtures/fake-home.js";

const ONE_AGENT = `export const meta = { name: 'cov_tool', description: 'one agent' }
const a = await agent('do it', { label: 'a' })
return { a }`;

function agentReporting(usage: Partial<AgentUsage>, result: unknown = "ok") {
	return {
		async run(_prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
			options?.onUsage?.({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0, ...usage });
			return result;
		},
	};
}

function withCwd(fn: (cwd: string) => Promise<void>) {
	return async () => {
		const cwd = makeOwnedTempDir("pi-dw-tool-cov-").dir;
		const home = makeOwnedTempDir("pi-dw-tool-cov-home-").dir;
		try {
			await withFakeHomeAsync(home, () => fn(cwd));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
			rmSync(home, { recursive: true, force: true });
		}
	};
}

const call = (tool: ReturnType<typeof createWorkflowTool>, params: Record<string, unknown>, ...rest: unknown[]) =>
	(tool.execute as (...a: unknown[]) => Promise<any>)("id", params, rest[0], rest[1], rest[2]);

const textOf = (result: { content: Array<{ text?: string }> }) => result.content[0].text ?? "";

// ------------------------------------------------------------ lazy default manager

test(
	"without a shared manager the tool builds one lazily, once, bound to its cwd",
	withCwd(async (cwd) => {
		const tool = createWorkflowTool({ cwd, defaultAgentTimeoutMs: 5000 });
		await assert.rejects(call(tool, { script: ONE_AGENT, resumeFromRunId: "missing" }), /no run with that ID/);
		// The second call reuses the cached manager and reports the same state.
		await assert.rejects(call(tool, { script: ONE_AGENT, resumeFromRunId: "missing" }), /no run with that ID/);
	}),
);

test(
	"a lazily built manager resolves saved workflows through the tool's storage",
	withCwd(async (cwd) => {
		const storage = createWorkflowStorage(cwd);
		storage.save({
			name: "child",
			description: "saved child",
			script: "export const meta = { name: 'child', description: 'child' }\nreturn 5",
			location: "project",
		});
		const tool = createWorkflowTool({ cwd, storage });
		const script = `export const meta = { name: 'outer', description: 'calls a saved workflow' }
return await workflow('child')`;
		// The child resolved (otherwise this would be a script validation error); it ran no agent.
		await assert.rejects(call(tool, { script, background: false }), /must call agent\(\) at least once/);
	}),
);

test(
	"the lazy manager falls back to the process directory when the tool has no cwd",
	withCwd(async () => {
		const tool = createWorkflowTool();
		await assert.rejects(call(tool, { script: ONE_AGENT, resumeFromRunId: "missing" }), /no run with that ID/);
	}),
);

// ------------------------------------------------------------ input validation

test("execute rejects calls that carry neither a script nor a name", async () => {
	const tool = createWorkflowTool({ cwd: process.cwd(), manager: {} as WorkflowManager });
	await assert.rejects(call(tool, {}), /requires either `script` or `name`/);
});

test("resumeMode without resumeFromRunId is rejected", async () => {
	const tool = createWorkflowTool({ cwd: process.cwd(), manager: {} as WorkflowManager });
	await assert.rejects(
		call(tool, { script: ONE_AGENT, resumeMode: "prefix" }),
		/`resumeMode` only applies together with `resumeFromRunId`/,
	);
});

test("prepareArguments validates and normalizes `name` alongside `script`", () => {
	const prepare = createWorkflowTool().prepareArguments as (value: unknown) => Record<string, unknown>;
	assert.throws(
		() => prepare({ name: "deep-research", script: 5 }),
		/`script` must be a string when provided alongside `name`/,
	);
	assert.deepEqual(prepare({ name: "  deep-research  " }), { name: "deep-research", script: undefined });
	assert.deepEqual(prepare({ name: "deep-research", script: "```js\nreturn 1\n```", args: { q: 1 } }), {
		name: "deep-research",
		script: "return 1",
		args: { q: 1 },
	});
	assert.throws(() => prepare({ name: "   " }), /requires either `script` or `name` to be a string/);
});

// ------------------------------------------------------------ foreground results

test(
	"a foreground run reports cost and omits the result block when the workflow returns nothing",
	withCwd(async (cwd) => {
		const manager = new WorkflowManager({
			cwd,
			agent: agentReporting({ input: 1200, output: 300, total: 1500, cost: 0.5 }),
		});
		manager.on("error", () => {});
		const tool = createWorkflowTool({ cwd, manager });
		const script = `export const meta = { name: 'quiet', description: 'no return value' }
await agent('x', { label: 'x' })`;
		const out = await call(tool, { script, background: false });
		assert.match(textOf(out), /Token usage: .*\(\$0\.50\)/);
		assert.doesNotMatch(textOf(out), /```json/);
		assert.equal("result" in out.structuredContent, false);
	}),
);

test("a foreground run the manager reports without usage prints no token line", async () => {
	const manager = {
		async runSync() {
			return {
				runId: "replayed-1",
				meta: { name: "replayed", description: "d" },
				agentCount: 2,
				phases: [],
				logs: [],
				durationMs: 5,
				result: "from journal",
				tokenUsage: undefined,
			};
		},
	} as unknown as WorkflowManager;
	const tool = createWorkflowTool({ cwd: process.cwd(), manager });
	const out = await call(tool, { script: ONE_AGENT, background: false });
	assert.doesNotMatch(textOf(out), /Token usage/);
	assert.match(textOf(out), /completed with \*\*2\*\* agent/);
	assert.match(textOf(out), /from journal/);
});

test(
	"checkpoint() reaches the human through ctx.ui.confirm when the host has a UI",
	withCwd(async (cwd) => {
		const manager = new WorkflowManager({ cwd, agent: agentReporting({}) });
		manager.on("error", () => {});
		const tool = createWorkflowTool({ cwd, manager });
		const script = `export const meta = { name: 'gate', description: 'asks first' }
const ok = await checkpoint('Proceed?')
await agent('x', { label: 'x' })
return { ok }`;
		const asked: Array<{ self: unknown; title: string; message: string }> = [];
		const ui = {
			async confirm(this: unknown, title: string, message: string) {
				asked.push({ self: this, title, message });
				return true;
			},
		};
		const out = await call(tool, { script, background: false }, undefined, undefined, { hasUI: true, ui });
		assert.equal(asked.length, 1);
		assert.equal(asked[0].self, ui, "confirm keeps its receiver");
		assert.equal(asked[0].title, "Workflow checkpoint");
		assert.equal(asked[0].message, "Proceed?");
		assert.deepEqual(JSON.parse(JSON.stringify(out.structuredContent.result)), { ok: true });
	}),
);

test(
	"progress is coalesced into trailing updates while agents run",
	withCwd(async (cwd) => {
		const manager = new WorkflowManager({
			cwd,
			agent: {
				async run(_prompt: string, options?: { onUsage?: (u: AgentUsage) => void }) {
					await new Promise((resolve) => setTimeout(resolve, 350));
					options?.onUsage?.({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0 });
					return "slow";
				},
			},
		});
		manager.on("error", () => {});
		const tool = createWorkflowTool({ cwd, manager });
		const updates: unknown[] = [];
		const out = await call(tool, { script: ONE_AGENT, background: false }, undefined, (u: unknown) => updates.push(u));
		assert.ok(updates.length >= 2, `expected coalesced progress frames, got ${updates.length}`);
		assert.match(textOf(out), /completed with \*\*1\*\* agent/);
	}),
);

// ------------------------------------------------------------ abort handling

function liveSnapshot(statuses: Array<"running" | "done">): WorkflowSnapshot {
	const snapshot = createWorkflowSnapshot({ name: "live", description: "live" });
	snapshot.agents = statuses.map((status, index) => ({
		id: index + 1,
		label: `agent-${index + 1}`,
		prompt: "p",
		status,
	})) as WorkflowSnapshot["agents"];
	return snapshot;
}

test("an aborted foreground run marks running agents skipped and reports a plain abort", async () => {
	const updates: Array<{ details?: WorkflowSnapshot }> = [];
	const manager = {
		async runSync(_script: string, _args: unknown, options: { onProgress(live: WorkflowSnapshot): void }) {
			options.onProgress(liveSnapshot(["done", "running"]));
			throw new WorkflowError("stopped", WorkflowErrorCode.WORKFLOW_ABORTED);
		},
	} as unknown as WorkflowManager;
	const tool = createWorkflowTool({ cwd: process.cwd(), manager });
	await assert.rejects(
		call(tool, { script: ONE_AGENT, background: false }, undefined, (u: { details?: WorkflowSnapshot }) =>
			updates.push(u),
		),
		/^Error: Workflow was aborted$/,
	);
	const last = updates.at(-1)?.details;
	assert.deepEqual(
		last?.agents.map((a) => [a.status, a.error]),
		[
			["done", undefined],
			["skipped", "aborted"],
		],
	);
});

test("an aborted signal is reported as an abort even when the manager throws something else", async () => {
	const controller = new AbortController();
	const manager = {
		async runSync() {
			controller.abort();
			throw new Error("agent loop torn down");
		},
	} as unknown as WorkflowManager;
	const tool = createWorkflowTool({ cwd: process.cwd(), manager });
	await assert.rejects(call(tool, { script: ONE_AGENT, background: false }, controller.signal), /Workflow was aborted/);
});

test("a non-abort failure is rethrown unchanged", async () => {
	const failure = new Error("boom");
	const manager = {
		async runSync() {
			throw failure;
		},
	} as unknown as WorkflowManager;
	const tool = createWorkflowTool({ cwd: process.cwd(), manager });
	await assert.rejects(call(tool, { script: ONE_AGENT, background: false }), (error) => error === failure);
});

// ------------------------------------------------------------ rendering

const theme = { fg: (_color: string, text: string) => `<${text}>`, bold: (text: string) => `*${text}*` };
const render = (component: { render(width: number): string[] }) =>
	component
		.render(200)
		.map((line) => line.trimEnd())
		.join("\n");

test("renderCall titles the tool", () => {
	const tool = createWorkflowTool();
	assert.match(render(tool.renderCall?.({}, theme as never, undefined as never) as never), /<\*workflow\*>/);
});

test("renderResult renders a snapshot, or strips markdown from the content fallback", () => {
	const tool = createWorkflowTool();
	const result = (details: unknown, content: unknown[]) => ({ details, content }) as never;
	const view = (r: never, isPartial = false) =>
		render(tool.renderResult?.(r, { isPartial, expanded: false }, theme as never, undefined as never) as never);

	const snapshot = createWorkflowSnapshot({ name: "snap", description: "d" });
	assert.match(view(result(snapshot, [])), /snap/);

	assert.equal(view(result({}, [{ type: "text", text: "**Bold**\n```json\n{}\n```\n## Head" }])), "Bold\n{}\nHead");
	assert.equal(view(result({}, [])), "<workflow>", "missing content falls back to a muted label");
	assert.equal(view(result({}, [{ type: "image" }])), "<workflow>", "non-text content falls back to a muted label");
	assert.equal(
		view(result({}, [{ type: "text", text: "```" }])),
		"<workflow>",
		"text that strips to nothing falls back too",
	);
});

// ------------------------------------------------------------ helpers

test("reviseHint is empty without a run id", () => {
	assert.equal(reviseHint(undefined), "");
	assert.equal(reviseHint(""), "");
	assert.match(reviseHint("r1"), /resumeFromRunId="r1"/);
});

type FakeRun = { status: string } | undefined;
type FakePersisted = { status: string; script?: string; maxAgents?: number } | undefined;
function failureFor(active: FakeRun, persisted: FakePersisted, maxAgents?: number): string {
	const manager = {
		getRun: () => active,
		getPersistence: () => ({ load: () => persisted }),
	} as unknown as WorkflowManager;
	return resumeFailureText(manager, "r1", maxAgents);
}

test("resumeFailureText names the concrete reason a run cannot be resumed", () => {
	assert.match(failureFor({ status: "running" }, undefined), /still running/);
	assert.match(failureFor(undefined, undefined), /no run with that ID was found/);
	assert.match(failureFor(undefined, { status: "completed", script: "s" }), /already completed/);
	assert.match(failureFor(undefined, { status: "aborted", script: "s" }), /stopped\/aborted/);
	assert.match(failureFor({ status: "aborted" }, { status: "failed", script: "s" }), /stopped\/aborted/);
	assert.match(failureFor(undefined, { status: "failed" }), /no persisted script/);
	assert.match(failureFor(undefined, { status: "failed", script: "s" }), /not currently resumable/);
});

test("resumeFailureText explains an unusable maxAgents request", () => {
	const persisted = { status: "failed", script: "s", maxAgents: 10 };
	assert.match(failureFor(undefined, persisted, 10), /cannot lower or keep maxAgents at 10; pass maxAgents > 10/);
	assert.match(failureFor(undefined, persisted, 9.5), /cannot lower or keep maxAgents at 10/);
	assert.match(failureFor(undefined, persisted, 11), /not currently resumable/);
	assert.match(failureFor(undefined, persisted, Number.NaN), /not currently resumable/);
	assert.match(
		failureFor(undefined, { status: "failed", script: "s" }, MAX_AGENTS_PER_RUN),
		new RegExp(`maxAgents at ${MAX_AGENTS_PER_RUN}`),
	);
});
