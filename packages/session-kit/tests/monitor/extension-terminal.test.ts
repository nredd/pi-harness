import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { outcomes, toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, it, vi } from "vitest";
import { TASKS_CHANGED_EVENT, TASKS_QUERY_EVENT, type TasksChangedPayload } from "../../src/contracts.ts";
import { register } from "../../src/monitor/index.ts";
import { ControlledProcesses, configFor } from "../fixtures/session.ts";
import { TerminalFixture } from "../fixtures/terminal.ts";

let terminal: TerminalFixture | undefined;
afterEach(async () => {
	await terminal?.dispose();
	terminal = undefined;
	vi.restoreAllMocks();
});

it("publishes monitor tasks over pi-harness:tasks:v1 without mounting an aboveEditor widget and cleans up children", async () => {
	terminal = new TerminalFixture();
	const own = terminal;
	vi.spyOn(Date, "now").mockImplementation(() => own.clock.now());
	const children = new ControlledProcesses(own.clock);
	const widgets: string[] = [];
	const broadcasts: TasksChangedPayload[] = [];
	let queried: TasksChangedPayload | undefined;

	const monitor: ExtensionFactory = (pi) =>
		register(pi, configFor("monitor"), join(own.root, "monitors"), { clock: own.clock, spawnMonitor: children.spawn });
	const observe: ExtensionFactory = (pi) => {
		pi.events.on(TASKS_CHANGED_EVENT, (payload) => {
			broadcasts.push(payload as TasksChangedPayload);
		});
		pi.on("session_start", (_event, ctx) => {
			const setWidget = ctx.ui.setWidget.bind(ctx.ui);
			ctx.ui.setWidget = (key, content, options) => {
				widgets.push(key);
				if (typeof content === "function") return setWidget(key, content, options);
				return setWidget(key, content, options);
			};
		});
		pi.on("agent_end", () => {
			pi.events.emit(TASKS_QUERY_EVENT, {
				version: 1,
				reply: (state: TasksChangedPayload | undefined) => {
					queried = state;
				},
			});
		});
	};

	const host = await terminal.startTerminal(configFor(), {
		extensionFactories: [monitor, observe],
		allowedToolNames: ["monitor_start"],
	});
	host.harness.setResponses([
		toolCall("monitor_start", { argv: ["fixture"], name: "first" }),
		fauxAssistantMessage("started first"),
	]);
	await host.harness.session.prompt("first watcher");
	expect(outcomes(host.harness, "monitor_start")[0]?.isError).toBe(false);
	expect(widgets).not.toContain("session-kit:monitors");
	expect(broadcasts.at(-1)?.tasks.map((t) => t.title)).toEqual(["first"]);
	expect(queried?.tasks.map((t) => t.title)).toEqual(["first"]);

	await terminal.dispose();
	expect(children.children.map((child) => child.alive)).toEqual([false]);
	expect(terminal.clock.pending).toBe(0);
});
