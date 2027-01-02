/**
 * Real child isolation and child-owned monitor lifecycle (#1727):
 * - parent-only `goal_update` and `orchestrator_checkpoint` stay hidden and rejected in children
 * - eligible `extensions: true` children (`general-purpose`, `orchestrator`) can start, wake on, read,
 *   and finish their own per-session monitors, isolated from parent monitors and reaped on settle
 * - narrowed read-only children (`architect`) cannot execute `monitor_start`
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { describe, expect, it } from "vitest";
import {
	agentStack,
	ask,
	closeAgentStack,
	jsonFile,
	listTools,
	ROOT,
	report,
	unavailable,
} from "../../../preset/tests/host/agents-support.ts";
import { createSessionKit } from "../../../session-kit/src/index.ts";
import { ControlledProcesses, configFor } from "../../../session-kit/tests/fixtures/session.ts";
import { resolveTrustedExecutable } from "../../src/child-monitors.ts";
import childProbe from "./fixtures/child-probe.ts";
import { OPTIONS } from "./fixtures/pi-session-kit/index.ts";
import { isolateStackHome, loadExtension, packageDir } from "./support.ts";

const MONITORS = ["monitor_start", "monitor_read", "monitor_stop"];
const PARENT_ONLY = ["goal_update", "orchestrator_checkpoint"];

it.each([false, true])(
	"children keep parent-only tools hidden while owning isolated per-child monitors: kitFirst=%s",
	async (kitFirst) => {
		const home = isolateStackHome();
		const clock = new FakeClock();
		const processes = new ControlledProcesses(clock);
		const kitOptions = {
			config: configFor("goal", "monitor", "watchdog"),
			clock,
			spawnMonitor: processes.spawn,
			agentDir: join(home.root, "agent"),
			monitorRoot: join(home.root, "monitors"),
		};
		(globalThis as Record<symbol, unknown>)[OPTIONS] = kitOptions;
		const kit = createSessionKit(kitOptions);
		const kitPackage = fileURLToPath(new URL("fixtures/pi-session-kit", import.meta.url));
		const subagentsPackage = join(ROOT, "packages/subagents");
		const packages = kitFirst ? [kitPackage, subagentsPackage] : [subagentsPackage, kitPackage];
		jsonFile(join(home.root, "agent/deferred-tools.json"), {
			alwaysActive: ["Agent", "session_kit_child_scope_probe", "monitor_read"],
			neverDefer: ["Agent", "session_kit_child_scope_probe", "monitor_read"],
		});
		jsonFile(join(home.root, "agent/settings.json"), {});
		const h = await agentStack(home.root, {
			first: kitFirst ? [kit] : [],
			factories: [...(kitFirst ? [] : [kit]), childProbe, await loadExtension("deferred-context-engine")],
			packages: [...packages, packageDir("deferred-context-engine")],
		});
		jsonFile(join(home.root, "agent/settings.json"), {
			packages: [join(ROOT, "packages/preset"), ...packages, packageDir("deferred-context-engine")],
			extensions: [fileURLToPath(new URL("fixtures/child-probe.ts", import.meta.url))],
		});
		try {
			// Parent promotes and starts its own monitor ("parent-mon") to prove cross-owner isolation.
			h.setResponses([
				toolCall("search_tools", { query: "background monitor", kind: "tool" }),
				toolCall("monitor_start", { argv: ["/controlled/parent"], name: "parent-mon" }),
				listTools,
			]);
			await h.session.prompt("promote and start parent monitor");
			const parentProc = processes.last;
			expect(processes.calls).toHaveLength(1);

			// Child 1 (`general-purpose`) probes parent-only tools (denied), cannot read parent's monitor,
			// is denied unapproved argv / match / wake / long timeout / wrong cwd with ZERO spawns,
			// starts approved `make check`, yields, gets woken on exit, reads output, and hands back!
			const resolvedMake = resolveTrustedExecutable("make");
			if (!resolvedMake) throw new Error("make binary missing in trusted dirs");
			const answer = await ask(h, "general-purpose", [
				toolCall("session_kit_child_scope_probe", {}),
				toolCall("goal_update", { status: "complete", evidence: "forbidden" }),
				toolCall("orchestrator_checkpoint", { action: "status" }),
				toolCall("monitor_read", { id: "parent-mon" }),
				toolCall("monitor_stop", { id: "parent-mon" }),
				toolCall("monitor_start", { argv: ["gh", "run", "watch", "1"], name: "ci-denied" }),
				toolCall("monitor_start", { argv: ["sh", "-c", "echo pwn"], name: "sh-denied" }),
				toolCall("monitor_start", { argv: ["./make", "check"], name: "rel-denied" }),
				toolCall("monitor_start", { argv: ["make", "check", "EXTRA=1"], name: "args-denied" }),
				toolCall("monitor_start", { argv: ["make", "check"], name: "wake-denied", wake: true }),
				toolCall("monitor_start", { argv: ["make", "check"], name: "match-denied", match: "PASS" }),
				toolCall("monitor_start", { argv: ["make", "check"], name: "timeout-denied", timeout_s: 7200 }),
				toolCall("monitor_start", { argv: ["make", "check"], name: "dev-check" }),
				() => {
					const childProc = processes.last;
					setTimeout(() => {
						void childProc.stdout("LOCAL CHECK GREEN\n").then(() => childProc.exit(0));
					}, 10);
					return fauxAssistantMessage("waiting on dev-check monitor...");
				},
				toolCall("monitor_read", { id: "dev-check" }),
				report,
			]);
			expect(answer).toContain("LOCAL CHECK GREEN");
			expect(processes.calls).toHaveLength(2);
			expect(processes.calls[1]).toEqual({ argv: [resolvedMake, "check"], cwd: realpathSync(home.root) });
			expect(parentProc.terminations).toEqual([]);

			const snapshot = JSON.parse(readFileSync(join(home.root, "child-scope.json"), "utf8")) as {
				name: string;
				tools: { name: string; exposure: string; source?: unknown }[];
				active: string[];
			};
			expect(snapshot.name).toMatch(/^general-purpose#/);
			for (const name of PARENT_ONLY) {
				const entry = snapshot.tools.find((t) => t.name === name);
				expect(entry?.exposure, name).toBe("hidden");
				expect(snapshot.active).not.toContain(name);
			}
			for (const name of MONITORS) {
				const entry = snapshot.tools.find((t) => t.name === name);
				expect(entry?.exposure, name).not.toBe("hidden");
				expect(snapshot.active).toContain(name);
			}
			expect(JSON.stringify(snapshot.tools)).toContain(kitPackage);

			const calls = readFileSync(join(home.root, "child-calls.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line): { name: string; isError: boolean; result: unknown } => JSON.parse(line));
			for (const blocked of PARENT_ONLY) {
				const hit = calls.find((c) => c.name === blocked);
				expect(hit?.isError, blocked).toBe(true);
				expect(JSON.stringify(hit?.result)).toMatch(/not available|not found/);
			}
			const crossOwnerRead = calls.find((c) => c.name === "monitor_read");
			expect(crossOwnerRead?.isError).toBe(true);
			expect(JSON.stringify(crossOwnerRead?.result)).toContain("parent-mon");
			const deniedStarts = calls.filter((c) => c.name === "monitor_start");
			expect(deniedStarts.filter((c) => c.isError)).toHaveLength(7);

			// Child 2 (`general-purpose`, retained in memory after settle) starts a monitor and hits its turn
			// limit while the monitor is still running; `childMonitors.stopActive()` reaps the child's leftover
			// monitor at settle without touching the parent's monitor, and a late exit after settle sends no wake.
			const cappedAnswer = await ask(
				h,
				"general-purpose",
				[
					toolCall("search_tools", { query: "background monitor", kind: "tool" }),
					toolCall("monitor_start", { argv: ["make", "check"], name: "leftover-mon" }),
					report,
				],
				{ max_turns: 2 },
			);
			expect(cappedAnswer).toContain('started m1 "leftover-mon"');
			expect(processes.calls).toHaveLength(3);
			const leftoverProc = processes.last;
			expect(leftoverProc.alive).toBe(false);
			expect(parentProc.terminations).toEqual([]);

			// Child 3 starts `make check`, explicitly stops it with monitor_stop, and also tests timeout wake.
			const timeoutAnswer = await ask(h, "general-purpose", [
				toolCall("search_tools", { query: "background monitor", kind: "tool" }),
				toolCall("monitor_start", { argv: ["make", "check"], name: "stop-me" }),
				toolCall("monitor_stop", { id: "stop-me" }),
				toolCall("monitor_start", { argv: ["make", "check"], name: "time-me", timeout_s: 5 }),
				() => {
					const proc = processes.last;
					setTimeout(() => {
						clock.advance(5_000);
						proc.exit(null, "SIGTERM");
					}, 10);
					return fauxAssistantMessage("waiting for timeout...");
				},
				toolCall("monitor_read", { id: "time-me" }),
				report,
			]);
			expect(timeoutAnswer).toContain("timeout (SIGTERM)");
			expect(processes.calls).toHaveLength(5);

			// Narrowed read-only child (`architect`) does not load session-kit and cannot spawn a monitor.
			const archAnswer = await ask(h, "architect", [
				toolCall("monitor_start", { argv: ["make", "check"], name: "nope" }),
				report,
			]);
			expect(archAnswer).toMatch(unavailable("monitor_start"));
			expect(processes.calls).toHaveLength(5);
		} finally {
			await closeAgentStack(h);
			delete (globalThis as Record<symbol, unknown>)[OPTIONS];
			home.cleanup();
		}
	},
	20_000,
);

it("stops a child background bash on settle without stopping the parent's task", async () => {
	const home = isolateStackHome();
	const processes = new ControlledProcesses(new FakeClock());
	const kitOptions = {
		config: configFor("tasks"),
		spawnMonitor: processes.spawn,
		agentDir: join(home.root, "agent"),
		monitorRoot: join(home.root, "monitors"),
	};
	(globalThis as Record<symbol, unknown>)[OPTIONS] = kitOptions;
	const kitPackage = fileURLToPath(new URL("fixtures/pi-session-kit", import.meta.url));
	const subagentsPackage = join(ROOT, "packages/subagents");
	jsonFile(join(home.root, "agent/settings.json"), {
		packages: [join(ROOT, "packages/preset"), subagentsPackage, kitPackage],
	});
	const h = await agentStack(home.root, {
		factories: [createSessionKit(kitOptions)],
		packages: [subagentsPackage, kitPackage],
	});
	try {
		h.setResponses([toolCall("bash", { command: "parent", waitMsBeforeAsync: 500 }), report]);
		await h.session.prompt("start a parent task");
		const parentProc = processes.last;
		await ask(h, "general-purpose", [toolCall("bash", { command: "child", waitMsBeforeAsync: 500 }), report]);
		expect(processes.calls).toHaveLength(2);
		expect(processes.last.alive).toBe(false);
		expect(parentProc.alive).toBe(true);

		const [first] = h.eventsOfType("tool_execution_end").filter((e) => e.toolName === "Agent");
		const resume = (first as { result: { details: { agentId: string } } }).result.details.agentId;
		h.setResponses([
			toolCall("Agent", {
				subagent_type: "general-purpose",
				description: "resume",
				prompt: "again",
				resume,
				run_in_background: false,
			}),
			toolCall("bash", { command: "again", waitMsBeforeAsync: 500 }),
			report,
			fauxAssistantMessage("PARENT DONE"),
		]);
		await h.session.prompt("resume the child");
		expect(processes.calls).toHaveLength(3);
		expect(processes.last.alive).toBe(false);
		expect(parentProc.alive).toBe(true);
	} finally {
		await closeAgentStack(h);
		delete (globalThis as Record<symbol, unknown>)[OPTIONS];
		home.cleanup();
	}
}, 20_000);

describe("real child monitor process reaping", () => {
	function isAlive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	it("reaps real `make check` leader and background grandchild on child settle without leaks", async () => {
		const home = isolateStackHome();
		const monitorRoot = join(home.root, "monitors");
		const kitOptions = {
			config: configFor("monitor"),
			agentDir: join(home.root, "agent"),
			monitorRoot,
		};
		const OPTIONS_KEY = Symbol.for("pi-stack-tests:kit-options");
		(globalThis as Record<symbol, unknown>)[OPTIONS_KEY] = kitOptions;
		const kit = createSessionKit(kitOptions);
		const kitPackage = fileURLToPath(new URL("fixtures/pi-session-kit", import.meta.url));
		const subagentsPackage = join(ROOT, "packages/subagents");
		const pidFile = join(home.root, "grandchild.pid");
		const pidTmp = `${pidFile}.tmp`;
		writeFileSync(
			join(home.root, "Makefile"),
			`check:\n\t@sh -c 'sleep 30 & pid=$$!; echo "$$pid" > "${pidTmp}" && mv "${pidTmp}" "${pidFile}"; wait'\n`,
		);
		jsonFile(join(home.root, "agent/settings.json"), {
			packages: [join(ROOT, "packages/preset"), subagentsPackage, kitPackage],
		});
		const h = await agentStack(home.root, {
			factories: [kit],
			packages: [subagentsPackage, kitPackage],
		});
		try {
			const reply = await ask(
				h,
				"general-purpose",
				[
					toolCall("monitor_start", { argv: ["make", "check"], name: "real-make" }),
					async () => {
						const waitDeadline = Date.now() + 20_000;
						while (!existsSync(pidFile) && Date.now() < waitDeadline) {
							await new Promise((r) => setTimeout(r, 25));
						}
						return toolCall("monitor_read", { id: "real-make" });
					},
					report,
				],
				{ max_turns: 2 },
			);
			const pidMatch = /pid (\d+)/.exec(reply);
			const leaderPid = Number(pidMatch?.[1]);
			expect(Number.isInteger(leaderPid) && leaderPid > 0, reply).toBe(true);
			expect(isAlive(leaderPid)).toBe(false);
			expect(existsSync(pidFile)).toBe(true);
			const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
			expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
			const deadline = Date.now() + 10_000;
			while (isAlive(grandchildPid) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 25));
			}
			expect(isAlive(grandchildPid)).toBe(false);
		} finally {
			await closeAgentStack(h);
			delete (globalThis as Record<symbol, unknown>)[OPTIONS_KEY];
			home.cleanup();
		}
	}, 45_000);
});
