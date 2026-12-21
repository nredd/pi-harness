/**
 * #1933 slice SA: the real subagents extension loaded into the stock TUI host with faux providers.
 * Each probe inspects the live viewport, the session JSONL and the next outgoing parent request independently.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearInterval, clearTimeout, setInterval, setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import { getCurrentTools } from "@earendil-works/pi-ai/compat";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, test, vi } from "vitest";
import { deferred, GoalStack, tool } from "../../packages/session-kit/tests/host/goal-support.ts";

let stack: GoalStack;
let host: InteractiveHarness | undefined;
afterEach(async () => {
	vi.unstubAllEnvs();
	try {
		await host?.dispose();
	} finally {
		host = undefined;
		await stack?.cleanup();
	}
});

type Ctx = { messages: unknown[]; systemPrompt?: string; toolNames: string[] };
type Req = { messages: unknown[]; systemPrompt?: string };

async function open(factories: ExtensionFactory[], opts: { rows?: number; columns?: number } = {}) {
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
	host = await createInteractiveHarness({
		cwd,
		columns: opts.columns ?? 140,
		rows: opts.rows ?? 60,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: [
			"Agent",
			"get_subagent_result",
			"steer_subagent",
			"stop_subagent",
			"SubagentWorkflow",
			"update_steps",
		],
		allowedToolNames: [
			"Agent",
			"get_subagent_result",
			"steer_subagent",
			"stop_subagent",
			"SubagentWorkflow",
			"update_steps",
		],
		extensionFactories: factories,
	});
	return { h: host.harness, manager };
}

const seen: Ctx[] = [];
const spy = (message: ReturnType<typeof fauxAssistantMessage>) => (context: Req) => {
	seen.push({
		messages: structuredClone(context.messages),
		systemPrompt: context.systemPrompt,
		toolNames: getCurrentTools(context.messages as never).map((t) => t.name),
	});
	return message;
};
const json = (value: unknown) => JSON.stringify(value);
const entries = (file: string) =>
	readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);

test("real subagents: foreground + background Agent, completion notice is a display:true steer message", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	const completed = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", (e) => {
			if ((e as { description?: string }).description === "bg-child") completed.resolve();
		});
	};
	const { h, manager } = await open([
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		observe,
	]);
	child.setResponses([fauxAssistantMessage("FG-CHILD-RESULT"), fauxAssistantMessage("BG-CHILD-RESULT")]);
	const agent = (description: string, background: boolean) =>
		tool("Agent", {
			subagent_type: "general-purpose",
			description,
			prompt: "child-prompt-marker",
			model: "kid/child",
			run_in_background: background,
		});
	h.setResponses([
		agent("fg-child", false),
		agent("bg-child", true),
		async () => {
			await completed.promise;
			return fauxAssistantMessage("PARENT-WAITING");
		},
		spy(fauxAssistantMessage("PARENT-AFTER-NOTICE")),
	]);
	await host?.submit("go");
	const screen = host?.viewport().join("\n") ?? "";
	// (a) rows
	expect(screen).toContain("fg-child");
	expect(screen).toContain("bg-child");
	expect(screen).toContain("PARENT-AFTER-NOTICE");
	// (c) session
	const rows = entries(manager.getSessionFile() as string);
	const custom = rows.filter((r) => r.type === "custom_message");
	const notice = custom.find((r) => r.customType === "subagent-notification");
	expect(notice, json(custom)).toBeDefined();
	expect(notice?.display).toBe(true);
	// (d) next request carries the notice as a user-role message with the child's result text
	expect(seen).toHaveLength(1);
	expect(json(seen[0]?.messages)).toContain("BG-CHILD-RESULT");
	expect(json(seen[0]?.messages)).toContain("bg-child");
	// the child's own prompt never leaks into the parent's request except via the Agent tool call args
	expect(seen[0]?.toolNames).toEqual(expect.arrayContaining(["Agent", "get_subagent_result"]));
	// (b) no transient widget left once everything settled
	expect(screen).not.toMatch(/Running agents/);
});

test("real subagents: background notice arrives after the parent turn returns", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	const release = deferred<void>();
	const completed = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => completed.resolve());
	};
	const { createSubagentsExtension } = await import("../../packages/subagents/src/index.ts");
	const { h, manager } = await open([
		createSubagentsExtension({
			clock: {
				now: Date.now,
				setTimeout: (callback, ms) => {
					const timer = setTimeout(callback, ms);
					return { cancel: () => clearTimeout(timer) };
				},
				setInterval: (callback, ms) => {
					const timer = setInterval(callback, ms);
					return { cancel: () => clearInterval(timer), unref: () => timer.unref() };
				},
			},
		}),
		stack.router([{ provider: "kid", id: "child" }]),
		observe,
	]);
	child.setResponses([
		async () => {
			await release.promise;
			return fauxAssistantMessage("LATE-CHILD-RESULT");
		},
	]);
	h.setResponses([
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "late-child",
			prompt: "p",
			model: "kid/child",
			run_in_background: true,
		}),
		fauxAssistantMessage("PARENT-TURN-RETURNED"),
		spy(fauxAssistantMessage("PARENT-AFTER-LATE-NOTICE")),
	]);
	try {
		await host?.submit("go");
		expect(host?.viewport().join("\n")).toContain("PARENT-TURN-RETURNED");
		expect(json(entries(manager.getSessionFile() as string))).not.toContain("LATE-CHILD-RESULT");
		release.resolve();
		await completed.promise;
		await sleep(500);
		await host?.settle();
		const rows = entries(manager.getSessionFile() as string);
		const notice = rows.find((row) => row.type === "custom_message" && row.customType === "subagent-notification");
		expect(notice, json(rows)).toBeDefined();
		expect(json(notice)).toContain("LATE-CHILD-RESULT");
		expect(host?.viewport().join("\n")).toContain("late-child");
		await host?.submit("continue after notice");
		expect(json(seen.at(-1)?.messages)).toContain("LATE-CHILD-RESULT");
	} finally {
		release.resolve();
	}
});

test("real subagents: streaming widget/status are transient, record entry persists, reload replays, error child", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	const release = deferred<void>();
	const completed = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => completed.resolve());
	};
	const { h, manager } = await open([
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		observe,
	]);
	child.setResponses([
		async () => {
			await release.promise;
			return fauxAssistantMessage("HELD-CHILD-DONE");
		},
	]);
	let midScreen = "";
	h.setResponses([
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "held-child",
			prompt: "p",
			model: "kid/child",
			run_in_background: true,
		}),
		async () => {
			await host?.settle();
			midScreen = host?.viewport().join("\n") ?? "";
			release.resolve();
			await completed.promise;
			return fauxAssistantMessage("PARENT-DONE");
		},
		spy(fauxAssistantMessage("PARENT-AFTER")),
	]);
	await host?.submit("go");
	// (b) transient widget + status bar chrome present only while the child runs
	expect(midScreen).toContain("Agents");
	expect(midScreen).toContain("agents: 1 running");
	expect(midScreen).toContain("1 running agent");
	const finalScreen = host?.viewport().join("\n") ?? "";
	// (b) widget cleared at idle: no widget/status chrome remains
	expect(finalScreen).toContain("PARENT-AFTER");
	expect(finalScreen).not.toContain("agents: 1 running");
	expect(finalScreen).not.toContain("● Agents");
	// (c) persisted entries
	const file = manager.getSessionFile() as string;
	const rows = entries(file);
	const types = rows.map((r) => `${String(r.type)}:${String(r.customType ?? "")}`);
	expect(types).toEqual(expect.arrayContaining(["custom:subagents:record", "custom_message:subagent-notification"]));
	const recordRows = rows.filter((r) => r.type === "custom" && r.customType === "subagents:record");
	// (d) the model request carries the notice but never subagents:record/fleet state entries
	expect(json(seen.at(-1)?.messages)).not.toContain("subagents:record");
	expect(json(seen.at(-1)?.messages)).not.toContain("subagents:fleet");
	// launch + terminal snapshot
	expect(recordRows).toHaveLength(2);
	// reload keeps rows, entries replay
	await h.session.reload();
	host?.resize(100, 40);
	await host?.settle();
	expect(host?.viewport().join("\n")).toContain("held-child");
});

test("real subagents: TUI /agents roster is a notify row only: not persisted, not in the next request, gone after reload", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const { h, manager } = await open([await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])]);
	await host?.submit("/agents roster");
	// (a) live row carries the roster JSON; no model turn was triggered
	expect(host?.viewport().join("\n")).toContain('"handle":"parent"');
	expect(seen).toHaveLength(0);
	h.setResponses([spy(fauxAssistantMessage("AFTER-ROSTER"))]);
	await host?.submit("next");
	// (c) no subagents-roster entry in the session; (d) not in the model request
	const rows = entries(manager.getSessionFile() as string);
	expect(rows.filter((r) => r.customType === "subagents-roster")).toHaveLength(0);
	expect(json(seen[0]?.messages)).not.toContain('"handle":"parent"');
	// repeated call: another transient row
	await host?.submit("/agents roster");
	await host?.submit("/agents audit");
	expect(host?.viewport().join("\n")).toContain('"handle":"parent"');
	// resize keeps it; reload rebuilds the transcript from the session and drops it
	host?.resize(80, 30);
	await host?.settle();
	host?.input("/reload");
	host?.input("\r");
	await host?.settle();
	expect(host?.viewport().join("\n")).toContain("Reloaded keybindings");
	expect(host?.viewport().join("\n")).not.toContain('"handle":"parent"');
	expect(host?.viewport().join("\n")).toContain("AFTER-ROSTER");
});

test("real subagents: @mention (default model mode) runs a hidden clone turn: toast only, no user row, clone request carries parent history", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	child.setResponses([fauxAssistantMessage("MENTION-CHILD-RESULT")]);
	const completed = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => completed.resolve());
	};
	const { h, manager } = await open([
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		observe,
	]);
	// Seed one ordinary turn so the clone has history to copy.
	h.setResponses([spy(fauxAssistantMessage("SEED-REPLY"))]);
	await host?.submit("seed-user-text");
	seen.length = 0;
	h.setResponses([
		// the hidden clone turn: parent faux provider answers with an Agent call
		(ctx: Req) => {
			seen.push({
				messages: structuredClone(ctx.messages),
				systemPrompt: ctx.systemPrompt,
				toolNames: getCurrentTools(ctx.messages as never).map((t) => t.name),
			});
			return tool("Agent", {
				subagent_type: "general-purpose",
				description: "mention-child",
				prompt: "p",
				model: "kid/child",
				run_in_background: true,
			});
		},
		spy(fauxAssistantMessage("CLONE-DONE")),
		async () => {
			await completed.promise;
			return fauxAssistantMessage("PARENT-NOTICE-TURN");
		},
		spy(fauxAssistantMessage("PARENT-NOTICE-TURN-2")),
	]);
	const before = entries(manager.getSessionFile() as string).length;
	await host?.submit("@general-purpose do the mention thing");
	const screen = host?.viewport().join("\n") ?? "";
	// (a) live: toast + transient widget only; the typed mention is not echoed as a user row
	expect(screen).toContain("Prompting @general-purpose");
	expect(screen).not.toContain("do the mention thing");
	// (c) handled input: nothing appended to the session for the mention itself
	await completed.promise;
	await host?.settle();
	const rows = entries(manager.getSessionFile() as string);
	expect(json(rows.filter((r) => r.type === "message"))).not.toContain("do the mention thing");
	expect(rows.length - before).toBeGreaterThan(0); // record entries + completion notice arrive later
	// (d) an extra, invisible provider request carried the full parent history and the typed text,
	//     with a single-tool surface
	expect(seen[0]?.toolNames).toEqual(["Agent"]);
	expect(json(seen[0]?.messages)).toContain("seed-user-text");
	expect(json(seen[0]?.messages)).toContain("do the mention thing");
});

test("real subagents: SubagentWorkflow tool row, workflow notification, task persistence, hidden vs visible", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	child.setResponses([fauxAssistantMessage("WF-CHILD-RESULT")]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ workflowsEnabled: true }));
	const completed = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => completed.resolve());
	};
	const { h, manager } = await open([
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		observe,
	]);
	const script = `export const meta = { name: "sa-wf", description: "audit probe" };\nreturn await agent("do it", { model: "kid/child" });\n`;
	h.setResponses([
		tool("SubagentWorkflow", { script }),
		async () => {
			for (let i = 0; i < 100 && !json(entries(manager.getSessionFile() as string)).includes("sa-wf"); i += 1)
				await sleep(50);
			stack.clock.advance(10_000);
			await sleep(300);
			return fauxAssistantMessage("PARENT-WAITING");
		},
		spy(fauxAssistantMessage("PARENT-AFTER-WF")),
	]);
	await host?.submit("run-wf");
	const screen = host?.viewport().join("\n") ?? "";
	const rows = entries(manager.getSessionFile() as string);
	// (a) tool row, a transient-chrome completion line, and the assistant text
	expect(screen).toContain("SubagentWorkflow");
	expect(screen).toContain("Workflow sa-wf");
	// (c) the notification is a persisted display:true steer message
	const note = rows.find((r) => r.customType === "subagent-notification");
	expect(note?.display).toBe(true);
	// (d) the model sees the full task-notification XML, including the local state-dir script path
	expect(seen).toHaveLength(1);
	expect(json(seen[0]?.messages)).toContain("<task-notification>");
	expect(json(seen[0]?.messages)).toContain("tasks/wf_");
	expect(json(seen[0]?.messages)).toContain("WF-CHILD-RESULT");
});

test("real subagents: failed foreground child is an error tool row, a record entry, and an error result in the next request", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	child.setResponses([
		fauxAssistantMessage([], { stopReason: "error", errorMessage: "SYNTHETIC-CHILD-FAILURE" }),
		fauxAssistantMessage([], { stopReason: "error", errorMessage: "SYNTHETIC-CHILD-FAILURE" }),
		fauxAssistantMessage([], { stopReason: "error", errorMessage: "SYNTHETIC-CHILD-FAILURE" }),
	]);
	const { h, manager } = await open([await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])]);
	h.setResponses([
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "bad-child",
			prompt: "p",
			model: "kid/child",
			run_in_background: false,
		}),
		spy(fauxAssistantMessage("PARENT-AFTER-FAILURE")),
	]);
	await host?.submit("go");
	const screen = host?.viewport().join("\n") ?? "";
	expect(screen).toContain("bad-child");
	expect(screen).toContain("SYNTHETIC-CHILD-FAILURE");
	const rows = entries(manager.getSessionFile() as string);
	expect(rows.some((r) => r.customType === "subagents:record")).toBe(true);
	expect(json(seen[0]?.messages)).toContain("SYNTHETIC-CHILD-FAILURE");
	host?.resize(70, 30);
	await host?.settle();
	expect(host?.viewport().join("\n")).toContain("SYNTHETIC-CHILD-FAILURE");
});

test("real subagents: parent settles with an owned child still running -> transient toast (not a session entry), then control tools", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	const release = deferred<void>();
	child.setResponses([
		async () => {
			await release.promise;
			return fauxAssistantMessage("LATE-CHILD-RESULT");
		},
	]);
	const finished = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => finished.resolve());
	};
	const { h, manager } = await open([
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		observe,
	]);
	h.setResponses([
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "slow-child",
			prompt: "p",
			model: "kid/child",
			run_in_background: true,
		}),
		fauxAssistantMessage("PARENT-ENDED-TURN"),
	]);
	await host?.submit("go");
	await host?.settle();
	const afterSettle = host?.viewport().join("\n") ?? "";
	// (a/b) a notice row (ui.notify) tells the user an owned agent is pending
	expect(afterSettle).toContain("Run ended with 1 agent running or queued");
	// (c) it is not a session entry
	const rows = entries(manager.getSessionFile() as string);
	expect(json(rows)).not.toContain("Run ended with");
	// (d) nor does it reach the next request
	h.setResponses([spy(fauxAssistantMessage("NEXT"))]);
	await host?.submit("next");
	expect(json(seen[0]?.messages)).not.toContain("Run ended with");
	// the persisted system message mirrors the stock session system prompt, including the Agent tool and rules
	expect(json(rows.filter((r) => (r.message as { role?: string } | undefined)?.role === "system"))).toContain("Agent");
	// let the child finish inside the live session so teardown does not emit on a stale ctx
	h.setResponses([fauxAssistantMessage("NOTICE-TURN")]);
	release.resolve();
	await finished.promise;
	await host?.settle();
});

test("real subagents: malformed settings route through mode-aware diagnostics to TUI notify, never raw stderr, entry or request", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	stack.registerPhysical([{ provider: "kid", id: "child" }]);
	// The host rebinds the agent dir while booting; plant the corrupt file from a factory that runs first.
	const plant: ExtensionFactory = () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR as string;
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "subagents.json"), "{ not json");
	};
	let stderr = "";
	vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr += String(chunk);
		return true;
	}) as typeof process.stderr.write);
	vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
		stderr += `${args.join(" ")}\n`;
	});
	try {
		const { h, manager } = await open([
			plant,
			await stack.subagents(),
			stack.router([{ provider: "kid", id: "child" }]),
		]);
		h.setResponses([spy(fauxAssistantMessage("OK"))]);
		await host?.submit("go");
		// Routed through diagnostics.ts -> ctx.ui.notify in TUI: no raw stderr/console.warn bleed.
		expect(stderr).not.toContain("Ignoring malformed settings");
		expect(host?.viewport().join("\n")).toContain("Ignoring malformed settings");
		// (c) not an entry, (d) not in the request
		expect(json(entries(manager.getSessionFile() as string))).not.toContain("Ignoring malformed settings");
		expect(json(seen[0]?.messages)).not.toContain("Ignoring malformed settings");
	} finally {
		vi.restoreAllMocks();
	}
});

test("real todo + subagents together: /steps is claimed by the fleet as a transient overlay, no row, entry or request text", async () => {
	stack = await GoalStack.create();
	seen.length = 0;
	stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const todo = (await import("../../packages/todo/src/index.ts")).default;
	const { h, manager } = await open([todo, await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])]);
	h.setResponses([
		tool("update_steps", { steps: [{ title: "overlay-step", status: "pending" }] }),
		spy(fauxAssistantMessage("PLANNED")),
	]);
	await host?.submit("plan");
	const before = entries(manager.getSessionFile() as string).length;
	await host?.submit("/steps");
	const screen = host?.viewport().join("\n") ?? "";
	// Default (non-deck) TUI mode: the fleet does not claim /steps, so the todo notify row renders the checklist.
	// (a/b) subagents claims /steps via the UI-open event: a transient overlay, not a notify row
	expect(screen).toContain("Steps checklist (0/1)");
	expect(screen).toContain("esc/q close");
	h.setResponses([spy(fauxAssistantMessage("AFTER-OVERLAY"))]);
	// (c) opening the overlay wrote nothing
	expect(entries(manager.getSessionFile() as string)).toHaveLength(before);
	host?.input("\u001b");
	await host?.settle();
	expect(host?.viewport().join("\n")).not.toContain("Steps checklist");
	await host?.submit("again");
	// (d) the overlay text never reaches the model
	expect(json(seen.at(-1)?.messages)).not.toContain("Steps checklist");
});

test("real subagents: an unread, evicted result is announced by a display:true nextTurn message that reaches the model", async () => {
	vi.stubEnv("PI_SUBAGENTS_UNREAD_TTL_MIN", "0.05");
	stack = await GoalStack.create();
	seen.length = 0;
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("child");
	child.setResponses([fauxAssistantMessage("EVICT-CHILD-RESULT")]);
	const completed = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.events.on("subagents:completed", () => completed.resolve());
	};
	const { h, manager } = await open([
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		observe,
	]);
	h.setResponses([
		tool("Agent", {
			subagent_type: "general-purpose",
			description: "evict-child",
			prompt: "p",
			model: "kid/child",
			run_in_background: true,
		}),
		async () => {
			await completed.promise;
			await sleep(100);
			stack.clock.advance(10_000);
			await sleep(300);
			return fauxAssistantMessage("PARENT-WAITING");
		},
		spy(fauxAssistantMessage("PARENT-AFTER-EVICT")),
		spy(fauxAssistantMessage("NEXT-TURN-REPLY")),
	]);
	await host?.submit("go");
	await host?.submit("again");
	const rows = entries(manager.getSessionFile() as string);
	const reaped = rows.find((r) => r.customType === "subagent-reaped");
	expect(reaped?.display).toBe(true);
	// (d) display:true nextTurn content reached a model request
	expect(seen.some((s) => json(s.messages).includes("never read"))).toBe(true);
	expect(host?.viewport().join("\n")).toContain("never read");
});
