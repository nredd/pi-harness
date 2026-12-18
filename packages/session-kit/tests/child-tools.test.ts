/** Registry-level child isolation keeps parent-only goal/watchdog tools hidden while allowing child monitors. */
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished } from "vitest";
import { CHILD_ENTRY, isChildSession } from "../src/child.ts";
import { register as registerGoal } from "../src/goal/index.ts";
import { register as registerMonitor } from "../src/monitor/index.ts";
import { register as registerTasks } from "../src/tasks/index.ts";
import { register as registerWatchdog } from "../src/watchdog/index.ts";
import { CONFIG, createGoalHost } from "./fixtures/goal-host.ts";
import { TOOL_NAMES } from "./fixtures/monitor/helpers.ts";

const PARENT_ONLY = ["goal_update", "orchestrator_checkpoint", "schedule"];

describe("parent-only capabilities and child monitors", () => {
	it("withdraws parent-only declarations before child tool scoping while leaving monitor tools callable", async () => {
		const root = makeTestTempDir("child-tools-", onTestFinished);
		const fake = createGoalHost();
		registerGoal(fake.pi, CONFIG);
		registerWatchdog(fake.pi);
		registerMonitor(fake.pi, CONFIG, root);
		registerTasks(fake.pi, { monitorRoot: root });
		// Names are unavailable during factory loading; pi-subagents names before binding.
		fake.state.sessionName = "general-purpose#deadbeef";
		await fake.emit("session_start");
		// Mirror child renarrow and an independent promoter ignoring the kit's active set.
		fake.pi.setActiveTools(["read", ...PARENT_ONLY, ...TOOL_NAMES]);
		expect(fake.activeTools).toEqual(["read", ...TOOL_NAMES]);
		fake.state.sessionName = "renamed child";
		for (const name of PARENT_ONLY) {
			expect(fake.tool(name).exposure, name).toBe("hidden");
			const denied = await fake.emit("tool_call", { toolName: name });
			expect(denied).toEqual({ block: true, reason: `${name} is not available in subagents` });
			await expect(fake.tool(name).execute("id", {}, undefined, undefined, fake.ctx)).rejects.toThrow(
				`${name} is not available in subagents`,
			);
		}
		for (const name of TOOL_NAMES) {
			expect(fake.tool(name).exposure, name).not.toBe("hidden");
			expect(await fake.emit("tool_call", { toolName: name })).toBeUndefined();
		}
		// Without an active admission handler on the child bus, monitor_start fails closed.
		await expect(
			fake
				.tool("monitor_start")
				.execute("id", { argv: ["make", "check"], name: "ungranted" }, undefined, undefined, fake.ctx),
		).resolves.toMatchObject({ isError: true, content: [{ text: "child monitor admission is unavailable" }] });
		expect(await fake.emit("tool_call", { toolName: "read" })).toBeUndefined();
		await fake.emit("session_shutdown");
	});

	it("restores renamed child identity before goal/watchdog/monitor rebuilds after reload", async () => {
		const root = makeTestTempDir("child-tools-reload-", onTestFinished);
		const child = createGoalHost({ sessionName: "general-purpose#deadbeef" });
		registerGoal(child.pi, CONFIG);
		registerWatchdog(child.pi);
		registerMonitor(child.pi, CONFIG, root);
		registerTasks(child.pi, { monitorRoot: root });
		await child.emit("session_start");
		expect(child.entries.filter((entry) => entry.customType === CHILD_ENTRY)).toHaveLength(1);
		child.state.sessionName = "renamed child";
		await child.emit("session_shutdown");
		const reloaded = createGoalHost({ sessionName: child.state.sessionName, entries: child.entries });
		registerGoal(reloaded.pi, CONFIG);
		registerWatchdog(reloaded.pi);
		registerMonitor(reloaded.pi, CONFIG, root);
		registerTasks(reloaded.pi, { monitorRoot: root });
		await reloaded.emit("session_start");
		expect(isChildSession(reloaded.pi)).toBe(true);
		expect(reloaded.commands.has("goal")).toBe(false);
		await reloaded.commands.get("monitor")?.("list", reloaded.ctx);
		expect(reloaded.notices.at(-1)?.message).toBe("no monitors");
		reloaded.pi.setActiveTools(["read", ...PARENT_ONLY, ...TOOL_NAMES]);
		expect(reloaded.activeTools).toEqual(["read", ...TOOL_NAMES]);
		for (const name of PARENT_ONLY) {
			expect(reloaded.tool(name).exposure, name).toBe("hidden");
			expect(await reloaded.emit("tool_call", { toolName: name })).toEqual({
				block: true,
				reason: `${name} is not available in subagents`,
			});
			await expect(reloaded.tool(name).execute("id", {}, undefined, undefined, reloaded.ctx)).rejects.toThrow(
				`${name} is not available in subagents`,
			);
		}
		expect(reloaded.entries.filter((entry) => entry.customType === CHILD_ENTRY)).toHaveLength(1);
		await reloaded.settle();
		expect(reloaded.sent).toEqual([]);
		await reloaded.emit("session_shutdown");
	});

	it("clears identity when the runtime binds a replacement parent session", async () => {
		const fake = createGoalHost({ sessionName: "general-purpose#deadbeef" });
		registerGoal(fake.pi, CONFIG);
		await fake.emit("session_start");
		// Keep the inherited branch: a different session id must not inherit the marker.
		fake.state.sessionId = "replacement-parent";
		fake.state.sessionName = "parent";
		await fake.emit("session_start");
		expect(isChildSession(fake.pi)).toBe(false);
		expect(fake.tool("goal_update").exposure).not.toBe("hidden");
		expect(await fake.emit("tool_call", { toolName: "goal_update" })).toBeUndefined();
		await fake.commands.get("goal")?.("real parent objective", fake.ctx);
		await expect(
			fake
				.tool("goal_update")
				.execute("id", { status: "complete", evidence: "parent ran" }, undefined, undefined, fake.ctx),
		).resolves.toBeDefined();
		const fresh = createGoalHost();
		registerGoal(fresh.pi, CONFIG);
		await fresh.emit("session_start");
		expect(isChildSession(fresh.pi)).toBe(false);
		expect(fresh.tool("goal_update").exposure).not.toBe("hidden");
	});

	it("leaves parent capabilities available and never queries an unbound runtime", async () => {
		const fake = createGoalHost();
		fake.pi.getSessionName = () => {
			throw new Error("Extension runtime not initialized");
		};
		expect(() => registerGoal(fake.pi, CONFIG)).not.toThrow();
		fake.pi.getSessionName = () => undefined;
		await fake.emit("session_start");
		expect(fake.tool("goal_update").exposure).not.toBe("hidden");
		expect(await fake.emit("tool_call", { toolName: "goal_update" })).toBeUndefined();
	});
});
