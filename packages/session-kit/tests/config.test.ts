import { writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { agentDir } from "../src/agent-dir.ts";
import { CHILD_ENTRY, isChildSession, isChildSessionName, registerChildIdentity } from "../src/child.ts";
import { configPath, defaultConfig, FEATURES, loadConfigWithDiagnostics, parseConfig } from "../src/config.ts";
import { createSessionKit } from "../src/index.ts";
import { createGoalHost } from "./fixtures/goal-host.ts";

vi.mock("node:os", async (importOriginal) => {
	const os = await importOriginal<typeof import("node:os")>();
	return { ...os, homedir: vi.fn(os.homedir) };
});

afterEach(() => vi.unstubAllEnvs());

vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), writeSync: vi.fn() }));

describe("parseConfig", () => {
	it("builds the config path from an injected agent directory", () => {
		vi.mocked(homedir).mockClear();
		expect(configPath("/isolated/agent")).toBe("/isolated/agent/pi-session-kit.json");
		expect(homedir).not.toHaveBeenCalled();
	});
	it("derives all default config paths from an injected home", () => {
		// Independent of the launcher's `PI_CODING_AGENT_DIR`, which `agent-dir.test.ts` pins as winning.
		vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
		expect(agentDir("/isolated/home")).toBe("/isolated/home/.pi/agent");
		expect(configPath(undefined, "/isolated/home")).toBe("/isolated/home/.pi/agent/pi-session-kit.json");
	});

	it("defaults every feature on", () => {
		expect(Object.values(defaultConfig().features).every(Boolean)).toBe(true);
	});
	it("honours per-feature enabled and titles.model, ignoring junk", () => {
		const c = parseConfig({ goal: { enabled: false }, loop: { enabled: "no" }, titles: { model: "a/b" }, extra: 1 });
		expect(c.features.goal).toBe(false);
		expect(c.features.loop).toBe(true);
		expect(c.titleModel).toBe("a/b");
	});
	it("preserves malformed titles.model values for fail-closed resolution", () => {
		expect(parseConfig({ titles: { model: "nope" } }).titleModel).toBe("nope");
		expect(parseConfig({ titles: { model: "" } }).titleModel).toBe("");
		expect(parseConfig({ titles: { model: 5 } }).titleModel).toBeUndefined();
		expect(parseConfig({ titles: null }).titleModel).toBeUndefined();
	});
	it("parses valid compaction settings and ignores invalid or out-of-range values", () => {
		const valid = parseConfig({
			compaction: {
				model: "  @fast  ",
				idlePrecompactMs: 0,
				idleThresholdPercent: 75,
				minNetSavingsTokens: 1_500,
			},
		});
		expect(valid.compaction).toEqual({
			model: "@fast",
			idlePrecompactMs: 0,
			idleThresholdPercent: 75,
			minNetSavingsTokens: 1_500,
		});

		const invalid = parseConfig({
			compaction: {
				model: "   ",
				idlePrecompactMs: -1,
				idleThresholdPercent: 0,
				minNetSavingsTokens: 1.5,
			},
		});
		expect(invalid.compaction).toEqual(defaultConfig().compaction);

		expect(
			parseConfig({
				compaction: { model: 42, idlePrecompactMs: 1.5, idleThresholdPercent: 101, minNetSavingsTokens: -1 },
			}).compaction,
		).toEqual(defaultConfig().compaction);
		expect(parseConfig({ compaction: null }).compaction).toEqual(defaultConfig().compaction);
	});
	it("loads the default path only under the explicitly disposable agent directory", () => {
		const dir = makeTestTempDir("kit-default-config-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		expect(loadConfigWithDiagnostics()).toEqual({ config: defaultConfig(), warnings: [] });
	});
	it("returns defaults for non-objects and a missing file", () => {
		expect(parseConfig(null)).toEqual(defaultConfig());
		expect(loadConfigWithDiagnostics("/nonexistent/pi-session-kit.json")).toEqual({
			config: defaultConfig(),
			warnings: [],
		});
	});
});

describe("isChildSessionName", () => {
	it("matches pi-subagents child names only", () => {
		expect(isChildSessionName("Explore#1a2b3c4d")).toBe(true);
		expect(isChildSessionName("fix the #bug")).toBe(false);
		expect(isChildSessionName(undefined)).toBe(false);
	});
});

describe("child identity", () => {
	it("does not infer child identity from a Plan fresh-session parent link or another session's marker", async () => {
		const fake = createGoalHost({ sessionName: "Plan fresh session" });
		fake.ctx.sessionManager.getHeader = () => ({ parentSession: "/sessions/parent.jsonl" }) as never;
		fake.entries.push(
			{ type: "custom", customType: CHILD_ENTRY, data: { version: 1, sessionId: "another-child" } },
			{ type: "custom", customType: CHILD_ENTRY, data: null },
			{ type: "custom", customType: CHILD_ENTRY, data: { version: 2, sessionId: fake.state.sessionId } },
		);
		registerChildIdentity(fake.pi);
		registerChildIdentity(fake.pi);
		expect(fake.handlers.get("session_start")).toHaveLength(1);
		await fake.emit("session_start");
		expect(isChildSession(fake.pi)).toBe(false);
		expect(fake.entries).toHaveLength(3);
	});
});

describe("config failure paths", () => {
	it("warns about invalid JSON and falls back to defaults", () => {
		const dir = makeTestTempDir("kit-config-", onTestFinished);
		const path = join(dir, "pi-session-kit.json");
		writeFileSync(path, "{ not json");
		expect(loadConfigWithDiagnostics(path)).toEqual({
			config: defaultConfig(),
			warnings: [expect.stringContaining("not valid JSON")],
		});
	});
	it("warns about an unreadable path (a directory) and falls back to defaults", () => {
		expect(loadConfigWithDiagnostics(makeTestTempDir("kit-config-", onTestFinished))).toEqual({
			config: defaultConfig(),
			warnings: [expect.stringContaining("cannot read")],
		});
	});
});

describe("createSessionKit", () => {
	it("writes malformed configuration to stderr in headless and RPC sessions", async () => {
		const dir = makeTestTempDir("kit-invalid-", onTestFinished);
		writeFileSync(join(dir, "pi-session-kit.json"), "{invalid");
		const fake = createGoalHost();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		createSessionKit({ agentDir: dir, monitorRoot: join(dir, "monitors") })(fake.pi);
		await fake.emit("session_start", {}, { ...fake.ctx, hasUI: false, mode: "print" });
		await fake.emit("session_start", {}, { ...fake.ctx, mode: "rpc" });
		expect(stderr.mock.calls.filter(([text]) => String(text).includes("not valid JSON"))).toHaveLength(2);
		stderr.mockRestore();
	});
	it("writes malformed configuration to stderr when the process exits unbound", () => {
		const dir = makeTestTempDir("kit-unbound-", onTestFinished);
		writeFileSync(join(dir, "pi-session-kit.json"), "{invalid");
		const before = process.listeners("exit");
		createSessionKit({ agentDir: dir, monitorRoot: join(dir, "monitors") })(createGoalHost().pi);
		const added = process.listeners("exit").filter((listener) => !before.includes(listener));
		onTestFinished(() => {
			for (const listener of added) process.removeListener("exit", listener);
		});
		for (const flush of added) flush(0);
		expect(writeSync).toHaveBeenCalledWith(2, expect.stringContaining("not valid JSON"));
	});

	it("loads the agent directory's config when none is injected and registers only enabled features", () => {
		const dir = makeTestTempDir("kit-agent-", onTestFinished);
		const disabled = Object.fromEntries(FEATURES.map((feature) => [feature, { enabled: feature === "diff" }]));
		writeFileSync(join(dir, "pi-session-kit.json"), JSON.stringify(disabled));
		const fake = createGoalHost();
		createSessionKit({ agentDir: dir })(fake.pi);
		expect([...fake.commands.keys()]).toEqual(["diff"]);
	});

	it("registers all enabled features by default without throwing", () => {
		const dir = makeTestTempDir("kit-all-", onTestFinished);
		const fake = createGoalHost();
		createSessionKit({ agentDir: dir, monitorRoot: join(dir, "monitors") })(fake.pi);
		expect(fake.commands.has("btw")).toBe(true);
		expect(fake.commands.has("handoff")).toBe(true);
		expect(fake.tools.has("bash")).toBe(true);
		expect(fake.tools.has("manage_task")).toBe(true);
		expect(fake.tools.has("schedule")).toBe(true);
	});
});
