import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { agentDir } from "../src/agent-dir.ts";
import { CHILD_ENTRY, isChildSession, isChildSessionName, registerChildIdentity } from "../src/child.ts";
import {
	configPath,
	DEFAULT_COLLAPSE_KEY,
	DEFAULT_MAX_WIDGET_LINES,
	defaultConfig,
	FEATURES,
	isValidKeySpec,
	loadConfig,
	parseConfig,
	resolveCollapseKey,
} from "../src/config.ts";
import { createSessionKit } from "../src/index.ts";
import { createGoalHost } from "./fixtures/goal-host.ts";

vi.mock("node:os", async (importOriginal) => {
	const os = await importOriginal<typeof import("node:os")>();
	return { ...os, homedir: vi.fn(os.homedir) };
});

afterEach(() => vi.unstubAllEnvs());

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
	});
	it("loads the default path only under the explicitly disposable agent directory", () => {
		const dir = makeTestTempDir("kit-default-config-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		expect(loadConfig()).toEqual(defaultConfig());
	});
	it("returns defaults for non-objects and a missing file", () => {
		expect(parseConfig(null)).toEqual(defaultConfig());
		expect(loadConfig("/nonexistent/pi-session-kit.json")).toEqual(defaultConfig());
	});
});

describe("monitor widget config", () => {
	it("defaults to ctrl+shift+m and 12 lines", () => {
		expect(defaultConfig().monitor).toEqual({ collapseKey: "ctrl+shift+m", maxWidgetLines: 12 });
		expect(DEFAULT_COLLAPSE_KEY).toBe("ctrl+shift+m");
		expect(DEFAULT_MAX_WIDGET_LINES).toBe(12);
	});
	it("trims, lowercases and accepts a valid collapseKey, and `off`", () => {
		expect(resolveCollapseKey("  Alt+O ")).toBe("alt+o");
		expect(resolveCollapseKey("super+alt+f5")).toBe("super+alt+f5");
		expect(resolveCollapseKey("OFF")).toBe("off");
		expect(parseConfig({ monitor: { collapseKey: "alt+m" } }).monitor.collapseKey).toBe("alt+m");
	});
	it.each(["", "  ", "ctr+]", "ctrl+ctrl+m", "ctrl++m", "+m", "ctrl+", "ctrl+nope", "ctrl+shift+f13", 5, null, {}])(
		"falls back to the default for %j",
		(raw) => {
			expect(resolveCollapseKey(raw)).toBe(DEFAULT_COLLAPSE_KEY);
			expect(parseConfig({ monitor: { collapseKey: raw } }).monitor.collapseKey).toBe(DEFAULT_COLLAPSE_KEY);
		},
	);
	it("validates the KeyId grammar strictly", () => {
		expect(isValidKeySpec("ctrl+]")).toBe(true);
		expect(isValidKeySpec("f12")).toBe(true);
		expect(isValidKeySpec("ctrl+shift+m")).toBe(true);
		expect(isValidKeySpec("hyper+m")).toBe(false);
	});
	it("takes maxWidgetLines only as an integer >= 4", () => {
		expect(parseConfig({ monitor: { maxWidgetLines: 4 } }).monitor.maxWidgetLines).toBe(4);
		for (const bad of [3, 0, 7.5, "9", null])
			expect(parseConfig({ monitor: { maxWidgetLines: bad } }).monitor.maxWidgetLines).toBe(12);
	});
	it("keeps monitor.enabled independent of the widget keys", () => {
		const c = parseConfig({ monitor: { enabled: false, collapseKey: "alt+m" } });
		expect(c.features.monitor).toBe(false);
		expect(c.monitor.collapseKey).toBe("alt+m");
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

describe("loadConfig failure paths", () => {
	it("reports invalid JSON on stderr and falls back to defaults", () => {
		const dir = makeTestTempDir("kit-config-", onTestFinished);
		const path = join(dir, "pi-session-kit.json");
		writeFileSync(path, "{ not json");
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(loadConfig(path)).toEqual(defaultConfig());
		expect(err).toHaveBeenCalledWith(expect.stringContaining("not valid JSON"));
		err.mockRestore();
	});
	it("reports an unreadable path (a directory) and falls back to defaults", () => {
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(loadConfig(makeTestTempDir("kit-config-", onTestFinished))).toEqual(defaultConfig());
		expect(err).toHaveBeenCalledWith(expect.stringContaining("cannot read"));
		err.mockRestore();
	});
});

describe("createSessionKit", () => {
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
