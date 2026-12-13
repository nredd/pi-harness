/** Real stock renderers on a headless terminal. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { fauxAssistantMessage, fauxToolCall, type Harness } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it } from "vitest";
import { deferred, GoalStack, outcomes, routePhysical, tool } from "./goal-support.ts";
import { type InteractiveHost, startInteractive } from "./interactive.ts";
import { loadFork } from "./support.ts";
import { click, rowOf } from "./todo-support.ts";

let stack: GoalStack;
let host: InteractiveHost;
const releases: (() => void)[] = [];
afterEach(async () => {
	for (const release of releases.splice(0)) release();
	try {
		await host?.dispose();
	} finally {
		await stack?.cleanup();
	}
});

const FINAL = "ALL ROWS DONE";
/** All fixtures and fork clocks belong to this test; no installed package/config discovery. */
async function start(columns: number, rows: number, factories: ExtensionFactory[] = []): Promise<Harness> {
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "notes.txt"), "alpha\nbeta\n");
	host = await startInteractive({
		cwd,
		columns,
		rows,
		withConfiguredAuth: true,
		useModelRuntimeStream: true,
		initialActiveToolNames: ["bash", "read", "edit", "write", "grep", "find", "ls"],
		extensionFactories: factories,
	});
	return host.harness;
}

/** Exceed the stock five-line bash preview so disclosure changes real output. */
function builtins() {
	return [
		tool("bash", { command: "printf 'row-%s\\n' 1 2 3 4 5 6 7 8" }),
		tool("read", { path: "notes.txt" }),
		tool("edit", { path: "notes.txt", edits: [{ oldText: "beta", newText: "gamma" }] }),
		tool("write", { path: "new.txt", content: "one\ntwo\n" }),
	] as const;
}

it.each([
	[120, 40],
	[80, 24],
])("bash disclosure and built-in output at %ix%i", async (columns, rows) => {
	stack = await GoalStack.create();
	const h = await start(columns, rows);
	h.setResponses([builtins()[0], fauxAssistantMessage(FINAL)]);
	await host.submit("go");
	const preview = () => {
		const screen = host.viewport().join("\n");
		expect(screen).toContain("$ printf");
		expect(screen).toContain("earlier lines");
		expect(screen).not.toContain("row-1");
		expect(screen).toContain("row-8");
	};
	preview();
	await click(host, 6, rowOf(host, /row-8/));
	expect(host.viewport().join("\n")).toContain("row-1");
	await click(host, 6, rowOf(host, /row-8/));
	preview();
	for (const [index, name] of ["read", "edit", "write"].entries()) {
		const step = builtins()[index + 1];
		if (!step) throw new Error("Missing built-in");
		h.setResponses([step, fauxAssistantMessage(FINAL)]);
		await host.submit("go");
		expect(outcomes(h, name).map((r) => r.isError)).toEqual([false]);
		const screen = host.viewport();
		expect(screen.join("\n")).toContain(`${name} ${name === "write" ? "new.txt" : "notes.txt"}`);
		expect(screen.join("\n")).toContain(["alpha", "gamma", "two"][index]);
		for (const row of screen) expect(visibleWidth(row)).toBeLessThanOrEqual(columns);
	}
});
it("stock transcript composes real built-ins, errors, todo and held children", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	const fetched = deferred<void>();
	const notified = deferred<void>();
	const completed = deferred<void>();
	releases.push(
		() => fetched.resolve(),
		() => notified.resolve(),
	);
	const observe: ExtensionFactory = (pi) => {
		pi.on("tool_call", (event) => {
			if (event.toolName === "get_subagent_result") fetched.resolve();
		});
		pi.events.on("subagents:completed", (event) => {
			if ((event as { description?: string }).description === "notified child") completed.resolve();
		});
	};
	const h = await start(140, 90, [
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		await loadFork("rpiv-todo"),
		observe,
	]);
	await routePhysical(h.session.modelRuntime, child);
	child.setResponses([
		fauxAssistantMessage("FOREGROUND CHILD DONE"),
		async () => {
			await fetched.promise;
			return fauxAssistantMessage("FETCHED CHILD DONE");
		},
		async () => {
			await notified.promise;
			return fauxAssistantMessage("NOTIFIED CHILD DONE");
		},
	]);
	const agent = (description: string, background: boolean) =>
		tool("Agent", {
			subagent_type: "general-purpose",
			description,
			prompt: "work",
			model: "kid/child",
			run_in_background: background,
		});
	h.setResponses([
		...builtins().slice(0, 1),
		tool("bash", { command: "echo boom >&2; exit 3" }),
		...builtins().slice(1),
		tool("grep", { pattern: "alpha", path: "." }),
		tool("find", { pattern: "*.txt" }),
		tool("ls", { path: "." }),
		tool("todo", { action: "create", subject: "Check every row" }),
		tool("no_such_tool", { anything: 1 }),
		agent("foreground child", false),
		agent("fetched child", true),
		() => {
			const result = h
				.eventsOfType("tool_execution_end")
				.filter((event) => event.toolName === "Agent")
				.at(-1)?.result as { details?: { agentId?: string } } | undefined;
			if (!result?.details?.agentId) throw new Error("Missing background ID");
			return tool("get_subagent_result", { agent_id: result.details.agentId, wait: true });
		},
		agent("notified child", true),
		async () => {
			notified.resolve();
			await completed.promise;
			return fauxAssistantMessage(FINAL);
		},
		fauxAssistantMessage("DONE"),
	]);
	await host.submit("go");
	// Stock retains multiline previews. Inspect the full transcript, not only its last viewport.
	host.resize(140, 200);
	await host.settle();
	const screen = host.viewport().join("\n");
	for (const expected of ["$ printf", "read notes.txt", "edit notes.txt", "write new.txt", "no_such_tool"])
		expect(screen).toContain(expected);
	expect(screen.match(/notified child/g)?.length, screen).toBeGreaterThanOrEqual(2);
	for (const name of ["read", "edit", "write", "grep", "find", "ls", "todo", "Agent", "get_subagent_result"]) {
		const results = outcomes(h, name);
		expect(results.length, name).toBeGreaterThan(0);
		expect(
			results.every((result) => !result.isError),
			results.map((result) => result.text).join("\n"),
		).toBe(true);
	}
	expect(outcomes(h, "bash").map((result) => result.isError)).toEqual([false, true]);

	expect(screen).toMatch(/todo .*Check every row/);
	expect(screen).toContain("boom");
	expect(screen).toContain(FINAL);
	expect(child.state.callCount).toBe(3);
	expect(screen).not.toContain("row-1");
	host.input("\x0f");
	await host.settle();
	expect(host.viewport().join("\n")).toContain("row-1");
	host.input("\x0f");
	await host.settle();
	expect(host.viewport().join("\n")).toContain("earlier lines");
});
// Stock records instants on messages, not in fork-specific separator labels.
it.each([
	[80, 24],
	[120, 40],
])("extension turns retain timestamps through resize at %ix%i", async (columns, rows) => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	const h = await start(columns, rows, [
		await stack.subagents(),
		stack.router([{ provider: "kid", id: "child" }]),
		await loadFork("rpiv-todo"),
	]);
	await routePhysical(h.session.modelRuntime, child);
	child.setResponses([fauxAssistantMessage("CHILD TIMESTAMP PROOF")]);

	h.setResponses([
		fauxAssistantMessage([fauxToolCall("todo", { action: "create", subject: "Timestamped task" })], {
			timestamp: Date.parse("2000-06-01T12:00:00Z"),
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(
			[
				fauxToolCall("Agent", {
					subagent_type: "general-purpose",
					description: "timestamp child",
					prompt: "work",
					model: "kid/child",
					run_in_background: false,
				}),
			],
			{ timestamp: Date.parse("2001-06-01T12:00:00Z"), stopReason: "toolUse" },
		),
		fauxAssistantMessage(FINAL, { timestamp: Date.parse("2002-06-01T12:00:00Z") }),
	]);

	await host.submit("go");
	expect(outcomes(h, "todo").map((r) => r.isError)).toEqual([false]);
	expect(outcomes(h, "Agent").map((r) => r.isError)).toEqual([false]);
	expect(host.viewport().join("\n")).toContain(FINAL);
	for (const width of [columns, 40, columns]) {
		host.resize(width, 90);
		await host.settle();
		const screen = host.viewport().join("\n");
		expect(screen).toContain("Timestamped task");
		expect(screen).toContain("timestamp child");
		expect(screen).toContain(FINAL);
		expect(
			h.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "assistant" ? [entry.message.timestamp] : [],
				),
		).toEqual([2000, 2001, 2002].map((year) => Date.parse(`${year}-06-01T12:00:00Z`)));
	}
});
