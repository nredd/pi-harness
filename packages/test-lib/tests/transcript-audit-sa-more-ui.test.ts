/**
 * #1933 slice SA evidence conversion: Ctrl+B handoff toast (S20), /agents submenus (S10),
 * Settings persist/notify (S17), ConversationViewer overlay (S22), and fleet-state entry write (S6).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { deferred, GoalStack, tool } from "../../session-kit/tests/host/goal-support.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";

async function waitForScreen(
	host: Awaited<ReturnType<typeof createInteractiveHarness>>,
	predicate: (screen: string) => boolean,
	timeoutMs = 5_000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const screen = host.viewport().join("\n");
		if (predicate(screen)) return screen;
		await sleep(25);
	}
	return host.viewport().join("\n");
}

test("subagents S20: ctrl+b hands foreground Agent to background with transient notify toast (not persisted, not in next request)", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const childStarted = deferred<void>();
	const releaseChild = deferred<void>();
	const releaseParent = deferred<void>();
	const childDone = deferred<void>();
	child?.setResponses([
		async () => {
			childStarted.resolve();
			await releaseChild.promise;
			return fauxAssistantMessage("CTRL_B_BG_CHILD_DONE");
		},
	]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["Agent"],
		allowedToolNames: ["Agent"],
		extensionFactories: [
			await stack.subagents(),
			stack.router([{ provider: "kid", id: "child" }]),
			(pi) => {
				pi.events.on("subagents:completed", () => childDone.resolve());
			},
		],
	});
	const requests: string[] = [];
	try {
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("Agent", {
					subagent_type: "general-purpose",
					description: "fg-handoff-target",
					prompt: "hold for ctrl-b",
					model: "kid/child",
					run_in_background: false,
				});
			},
			async (context) => {
				requests.push(JSON.stringify(context));
				await releaseParent.promise;
				return fauxAssistantMessage("PARENT_AFTER_HANDOFF");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("PARENT_AFTER_BG_FINISH");
			},
		]);

		const submitPromise = host.submit("start fg agent");
		await childStarted.promise;
		await sleep(40);
		// Send Ctrl+B (\x02) while foreground Agent is running.
		host.input("\x02");
		// Capture the transient notify toast before agent_end overwrites the status row with S4.
		const toastScreen = await waitForScreen(host, (s) => s.includes("Sent 1 agent to the background."));
		expect(toastScreen).toContain("Sent 1 agent to the background.");

		releaseParent.resolve();
		await submitPromise;

		// Let the backgrounded child complete cleanly before disposal.
		releaseChild.resolve();
		await childDone.promise;
		await sleep(50);

		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("Sent 1 agent to the background.");
		expect(requests.join("\n")).not.toContain("Sent 1 agent to the background.");
	} finally {
		releaseParent.resolve();
		releaseChild.resolve();
		await host.dispose();
		await stack.cleanup();
	}
}, 15_000);

test("subagents S10 + S17: /agents menu -> Settings submenu toggles setting and shows transient notify only", async () => {
	const stack = await GoalStack.create();
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	const prevCwd = process.cwd();
	process.chdir(cwd);
	const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		...stack.prepareModels(),
		extensionFactories: [await stack.subagents()],
	});
	const requests: string[] = [];
	try {
		// Open /agents menu (blocks until dismissed).
		const menuDone = host.submit("/agents");
		const menuScreen = await waitForScreen(host, (s) => s.includes("Settings") && s.includes("Agent types"));
		expect(menuScreen).toContain("Settings");

		// Navigate down until "Settings" is highlighted by the selection indicator.
		for (let i = 0; i < 10; i += 1) {
			const cur = host.viewport().join("\n");
			if (cur.split("\n").some((line) => line.includes("→") && line.includes("Settings"))) break;
			host.input("\x1b[B");
			await sleep(20);
		}
		host.input("\r");

		const settingsScreen = await waitForScreen(
			host,
			(s) => s.includes("Report usage to session") || s.includes("Show cost"),
		);
		expect(settingsScreen).toMatch(/Report usage to session|Show cost|Viewer markdown/);

		// Navigate down to "Show cost" (a boolean toggle) and press Enter -> triggers notifyApplied + subagents.json write.
		for (let i = 0; i < 12; i += 1) {
			const cur = host.viewport().join("\n");
			if (cur.split("\n").some((line) => line.includes("→") && line.includes("Show cost"))) break;
			host.input("\x1b[B");
			await sleep(20);
		}
		host.input("\r");
		await sleep(80);
		// Close Settings (Esc) and close /agents menu (Esc).
		host.input("\x1b");
		await sleep(50);
		host.input("\x1b");
		await menuDone;

		const afterMenu = host.viewport().join("\n");
		// Settings notify row rendered in TUI; menu overlay is gone.
		expect(afterMenu).toMatch(/Scope models (enabled|disabled)|Cost display (enabled|disabled)/);

		// Next turn verifies neither menu nor settings notify entered session JSONL or model request.
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("AFTER_SETTINGS_MENU");
			},
		]);
		await host.submit("check-after-settings");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("Create new agent");
		expect(persisted).not.toContain("Scope models enabled");
		expect(requests[0]).not.toContain("Create new agent");
		expect(requests[0]).not.toContain("Scope models enabled");
	} finally {
		process.chdir(prevCwd);
		await host.dispose();
		await stack.cleanup();
	}
}, 15_000);

test("subagents S22 + S6: ConversationViewer overlay via /agents is transient; ctrl+shift+a writes subagents:fleet-state entry", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const holdChild = deferred<void>();
	const childDone = deferred<void>();
	child?.setResponses([
		async () => {
			await holdChild.promise;
			return fauxAssistantMessage("VIEWER_CHILD_DONE");
		},
	]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["Agent"],
		allowedToolNames: ["Agent"],
		extensionFactories: [
			await stack.subagents(),
			stack.router([{ provider: "kid", id: "child" }]),
			(pi) => {
				pi.events.on("subagents:completed", () => childDone.resolve());
			},
		],
	});
	const requests: string[] = [];
	try {
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("Agent", {
					subagent_type: "general-purpose",
					description: "viewer-probe-child",
					prompt: "hold for viewer",
					model: "kid/child",
					run_in_background: true,
				});
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("LAUNCHED_VIEWER_CHILD");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("AFTER_VIEWER_CHILD_DONE");
			},
		]);
		await host.submit("launch child for viewer");

		// S6: Press ctrl+shift+a (Kitty CSI 97;6u) to toggle fleet disclosure, then advance fake clock to flush.
		host.input("\x1b[97;6u");
		await sleep(30);
		stack.clock.advance(5_000);
		await sleep(30);

		// S22: Open /agents -> Running agents (1) -> select child -> ConversationViewer overlay.
		const menuDone = host.submit("/agents");
		const menuScreen = await waitForScreen(host, (s) => s.includes("Running agents (1)"));
		expect(menuScreen).toContain("Running agents (1)");
		host.input("\r");
		const listScreen = await waitForScreen(host, (s) => s.includes("viewer-probe-child"));
		expect(listScreen).toContain("viewer-probe-child");
		host.input("\r");
		const viewerScreen = await waitForScreen(
			host,
			(s) => s.includes("viewer-probe-child") && /esc|close|steer|kill|stop|running/i.test(s),
		);
		expect(viewerScreen).toContain("viewer-probe-child");

		// Close ConversationViewer (Esc), close running list (Esc), close /agents menu (Esc).
		host.input("\x1b");
		await sleep(40);
		host.input("\x1b");
		await sleep(40);
		host.input("\x1b");
		await menuDone;

		// Let background child finish cleanly.
		holdChild.resolve();
		await childDone.promise;
		await sleep(80);

		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		// S6: subagents:fleet-state entry persisted, never in next provider request.
		expect(persisted).toContain('"customType":"subagents:fleet-state"');
		expect(requests.join("\n")).not.toContain("subagents:fleet-state");
	} finally {
		holdChild.resolve();
		await host.dispose();
		await stack.cleanup();
	}
}, 15_000);
