import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, test } from "vitest";
import {
	createDefaultConfig,
	describeConfig,
	getConfigPath,
	loadConfig,
	presetConfig,
	saveConfig,
	setConfig,
	setGroupingEnabled,
	setVerbosity,
	type ToolMode,
} from "../src/config.ts";
import { groupKindOrder, isGroupKind, kindMatches, resolvePolicy } from "../src/policy.ts";

beforeEach(() => {
	delete process.env.PI_COMPACT_TOOLS_CONFIG;
	setConfig(createDefaultConfig());
});

test("invalid config fields warn and retain valid defaults", () => {
	const { dir, remove } = makeOwnedTempDir("compact-invalid-");
	try {
		const path = getConfigPath(dir);
		const cases: unknown[] = [
			null,
			{ default: "compact", tools: [], grouping: [], verbosity: "extreme" },
			{ tools: { " ": {}, invalid: 1, missing: {}, bad: { mode: "wrong" }, constructor: { mode: "compact" } } },
			{ grouping: { enabled: "yes", kinds: [2, " "] } },
			{ grouping: { kinds: "read" }, previewMaxChars: -1, language: "invalid" },
			{ default: { mode: "bad" }, tools: null, grouping: { enabled: null, kinds: [] }, previewMaxChars: 0 },
			{ thinking: "compact" },
			{ thinking: { mode: "verbose", liveStatus: "yes" } },
			{
				default: { mode: 3 },
				tools: { x: { mode: "preview" } },
				grouping: { kinds: [null, " "] },
				previewMaxChars: 2.5,
			},
		];
		for (const value of cases) {
			writeFileSync(path, JSON.stringify(value));
			assert.ok(loadConfig(dir).warning, JSON.stringify(value));
		}
		rmSync(path);
		mkdirSync(path);
		assert.match(loadConfig(dir).warning ?? "", /failed to read config/);
	} finally {
		remove();
	}
});

test("default medium verbosity uses AGY defaults and inter-message grouping", () => {
	const config = createDefaultConfig();
	assert.equal(config.language, "en");
	assert.equal(config.verbosity, "medium");
	assert.equal(config.default.mode, "compact");
	assert.deepEqual(config.grouping.kinds, ["*"]);
	assert.deepEqual(config.thinking, { mode: "compact", liveStatus: true });

	assert.equal(resolvePolicy("read").density, "compact");
	assert.equal(resolvePolicy("edit").density, "diff");
	assert.equal(resolvePolicy("bash").density, "compact");
	assert.equal(resolvePolicy("powershell").density, "compact");
	assert.equal(resolvePolicy("codemode").density, "compact");
	assert.equal(resolvePolicy("get_subagent_result").density, "compact");
	assert.equal(resolvePolicy("steer_subagent").density, "compact");
	assert.equal(resolvePolicy("stop_subagent").density, "compact");
	assert.equal(resolvePolicy("git_status").density, "compact");
	assert.equal(resolvePolicy("search_tools").density, "compact");
	assert.equal(resolvePolicy("web_search").density, "compact");
	assert.equal(resolvePolicy("mystery").density, "compact");

	assert.equal(resolvePolicy("SubagentWorkflow").density, "native", "SubagentWorkflow");
	assert.equal(isGroupKind("SubagentWorkflow"), false, "SubagentWorkflow");
	// Without a block-row registration from their owner package, Agent and Plan tools stay native.
	for (const name of ["Agent", "plan_mode_question", "plan_mode_complete", "exit_plan_mode", "request_plan_review"]) {
		assert.equal(resolvePolicy(name).density, "native", name);
		assert.equal(isGroupKind(name), false, name);
	}

	assert.equal(isGroupKind("read"), true);
	assert.equal(isGroupKind("bash"), true);
	assert.equal(isGroupKind("codemode"), true);
	assert.equal(isGroupKind("get_subagent_result"), true);
	assert.equal(isGroupKind("steer_subagent"), true);
	assert.equal(isGroupKind("stop_subagent"), true);
	assert.equal(isGroupKind("git_status"), true);
	assert.equal(isGroupKind("edit"), true, "diff edits join activity at medium verbosity");
});

test("verbosity high and low adjust defaults while honoring explicit overrides", () => {
	setVerbosity("high");
	assert.equal(resolvePolicy("read").density, "native");
	assert.equal(resolvePolicy("edit").density, "native");
	assert.equal(resolvePolicy("bash").density, "native");
	assert.equal(isGroupKind("read"), false);

	const highOverride = createDefaultConfig();
	highOverride.verbosity = "high";
	highOverride.tools.read = { mode: "compact" };
	setConfig(highOverride);
	assert.equal(resolvePolicy("read").density, "compact");
	assert.equal(resolvePolicy("bash").density, "native");

	setConfig(createDefaultConfig());
	setVerbosity("low");
	assert.equal(resolvePolicy("edit").density, "compact");
	assert.equal(isGroupKind("edit"), true);
	for (const helper of ["get_subagent_result", "steer_subagent", "stop_subagent"]) {
		assert.equal(resolvePolicy(helper).density, "compact", helper);
		assert.equal(isGroupKind(helper), true, helper);
	}
	assert.equal(resolvePolicy("SubagentWorkflow").density, "native");
	assert.equal(resolvePolicy("Agent").density, "native");
	assert.equal(resolvePolicy("exit_plan_mode").density, "native");
});

test("config path checks PI_COMPACT_TOOLS_CONFIG, then primary, then legacy fallback", () => {
	const { dir, remove } = makeOwnedTempDir("compact-paths-");
	try {
		const primary = join(dir, "pi-compact-tools.json");
		const legacyDir = join(dir, "extensions", "pi-compact-tools");
		const legacy = join(legacyDir, "config.json");

		assert.equal(getConfigPath(dir), primary);

		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(legacy, JSON.stringify({ verbosity: "low" }));
		assert.equal(getConfigPath(dir), legacy);
		assert.equal(loadConfig(dir).config.verbosity, "low");

		writeFileSync(primary, JSON.stringify({ verbosity: "high" }));
		assert.equal(getConfigPath(dir), primary);
		assert.equal(loadConfig(dir).config.verbosity, "high");

		const envPath = join(dir, "custom.json");
		writeFileSync(envPath, JSON.stringify({ language: "zh-CN" }));
		process.env.PI_COMPACT_TOOLS_CONFIG = `  ${envPath}  `;
		assert.equal(getConfigPath(dir), envPath);
		assert.equal(loadConfig(dir).config.language, "zh-CN");
	} finally {
		delete process.env.PI_COMPACT_TOOLS_CONFIG;
		remove();
	}
});

test("policy falls back safely for missing or malformed entries", () => {
	const config = createDefaultConfig();
	config.tools.custom = { mode: "diff" };
	config.tools.invalid = { mode: "not-a-mode" as unknown as ToolMode };
	config.tools.empty = {};
	config.default = { mode: "diff" };
	setConfig(config);
	assert.equal(resolvePolicy("read").density, "preview");
	assert.equal(resolvePolicy("custom").density, "preview");
	assert.equal(resolvePolicy("invalid").density, "compact");
	assert.equal(resolvePolicy("empty").density, "preview");
	assert.equal(resolvePolicy("unknown").density, "preview");
	assert.equal(resolvePolicy("unknown:child").density, "preview");

	config.default = {};
	config.grouping.kinds = [];
	setConfig(config);
	assert.equal(resolvePolicy("unknown").density, "compact");
	assert.deepEqual(groupKindOrder(), ["*"]);

	config.default = { mode: "invalid" as unknown as ToolMode };
	setConfig(config);
	assert.equal(resolvePolicy("unknown").density, "compact");

	config.grouping.enabled = false;
	setConfig(config);
	assert.equal(isGroupKind("read"), false);
});

test("MCP kinds match by shorthand, prefix wildcard, and global wildcard", () => {
	const config = createDefaultConfig();
	config.grouping.kinds = ["mcp"];
	setConfig(config);
	assert.equal(isGroupKind("mcp__docs__search"), true, "bare `mcp` covers every MCP tool");
	assert.equal(isGroupKind("mcp__git__commit"), true);
	assert.equal(isGroupKind("read"), false);

	config.grouping.kinds = ["mcp__docs__*", "read"];
	setConfig(config);
	assert.equal(isGroupKind("mcp__docs__search"), true, "server wildcard covers its own tools");
	assert.equal(isGroupKind("mcp__git__commit"), false, "server wildcard stays on one server");
	assert.equal(isGroupKind("read"), true);
	assert.equal(isGroupKind("readonly"), false, "a plain kind stays exact");

	config.default = { mode: "native" };
	config.grouping.kinds = ["mcp"];
	setConfig(config);
	assert.equal(isGroupKind("mcp__docs__search"), false, "native rows never own a group head");

	config.default = { mode: "preview" };
	setConfig(config);
	assert.equal(kindMatches("*", "read"), true, "bare `*` covers compact tools");
	assert.equal(kindMatches("mcp__docs__*", "mcp__docs__search"), true);
	assert.equal(kindMatches("mcp__docs", "mcp__docs__search"), false, "without `*` it stays exact");
});

test("exact tool config beats sub-tool key and default", () => {
	const config = createDefaultConfig();
	config.default = { mode: "line" };
	config.tools.read = { mode: "preview" };
	config.tools.mcp = { mode: "count" };
	setConfig(config);

	assert.equal(resolvePolicy("read").density, "preview");
	assert.equal(resolvePolicy("mcp:search").density, "compact");
	assert.equal(resolvePolicy("unknown").density, "compact");
});

test("legacy line/count/stat normalize to compact", () => {
	const config = createDefaultConfig();
	config.default = { mode: "line" };
	config.tools.grep = { mode: "count" };
	config.tools.write = { mode: "stat" };
	setConfig(config);

	assert.equal(resolvePolicy("unknown").density, "compact");
	assert.equal(resolvePolicy("grep").density, "compact");
	assert.equal(resolvePolicy("write").density, "compact");
});

test("legacy generic normalizes to preview", () => {
	const dir = makeOwnedTempDir("pi-compact-generic-").dir;
	try {
		const path = getConfigPath(dir);
		writeFileSync(
			path,
			JSON.stringify({
				default: { mode: "generic" },
				tools: { read: { mode: "generic" }, edit: { mode: "diff" } },
			}),
		);
		const result = loadConfig(dir);
		assert.equal(result.warning, undefined);
		assert.equal(result.config.default.mode, "preview");
		assert.equal(result.config.tools.read?.mode, "preview");
		assert.equal(result.config.tools.edit?.mode, "diff");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("diff outside edit falls back to preview", () => {
	const config = createDefaultConfig();
	config.tools.read = { mode: "diff" };
	config.default = { mode: "diff" };
	setConfig(config);

	assert.equal(resolvePolicy("read").density, "preview");
	assert.equal(resolvePolicy("mystery").density, "preview");
	assert.equal(resolvePolicy("edit").density, "diff");
});

test("grouping.enabled and kinds are live", () => {
	const config = createDefaultConfig();
	config.grouping.enabled = false;
	setConfig(config);
	assert.equal(isGroupKind("read"), false);

	setGroupingEnabled(true);
	assert.equal(isGroupKind("read"), true);
});

test("presets map to the expected verbosity and default modes", () => {
	const quiet = presetConfig("quiet");
	assert.equal(quiet.verbosity, "low");
	assert.equal(quiet.default.mode, "compact");
	setConfig(quiet);
	assert.equal(resolvePolicy("read").density, "compact");
	assert.equal(resolvePolicy("edit").density, "compact");
	assert.equal(resolvePolicy("bash").density, "compact");

	const verbose = presetConfig("verbose");
	assert.equal(verbose.verbosity, "medium");
	assert.equal(verbose.default.mode, "preview");
	setConfig(verbose);
	assert.equal(resolvePolicy("read").density, "preview");
	assert.equal(resolvePolicy("edit").density, "diff");
	assert.equal(resolvePolicy("bash").density, "preview");

	const balanced = presetConfig("balanced");
	assert.equal(balanced.verbosity, "medium");
	assert.equal(balanced.default.mode, "compact");
	setConfig(balanced);
	assert.equal(resolvePolicy("read").density, "compact");
	assert.equal(resolvePolicy("edit").density, "diff");
	assert.equal(resolvePolicy("bash").density, "compact");
});

test("loadConfig reads a real file under an isolated agent dir", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		writeFileSync(
			path,
			JSON.stringify({
				language: "zh-CN",
				verbosity: "low",
				default: { mode: "line" },
				tools: { bash: { mode: "count" }, read: { mode: "native" } },
				grouping: { enabled: false, kinds: ["read"] },
				previewMaxChars: 128,
			}),
		);
		const result = loadConfig(dir);
		assert.equal(result.warning, undefined);
		assert.equal(result.config.language, "zh-CN");
		assert.equal(result.config.verbosity, "low");
		assert.equal(result.config.default.mode, "compact");
		assert.equal(result.config.tools.bash?.mode, "compact");
		assert.equal(result.config.tools.read?.mode, "native");
		assert.equal(result.config.grouping.enabled, false);
		assert.deepEqual(result.config.grouping.kinds, ["read"]);
		assert.equal(result.config.previewMaxChars, 128);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("grouping.kinds trims entries and drops blanks", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		writeFileSync(path, JSON.stringify({ grouping: { kinds: [" mcp ", "read", "   "] } }));
		const result = loadConfig(dir);
		assert.deepEqual(result.config.grouping.kinds, ["mcp", "read"]);
		assert.match(result.warning ?? "", /blank items/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a bare `*` kind is accepted without warnings", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		writeFileSync(path, JSON.stringify({ grouping: { kinds: ["*"] } }));
		const result = loadConfig(dir);
		assert.deepEqual(result.config.grouping.kinds, ["*"]);
		assert.equal(result.warning, undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("invalid JSON falls back to defaults with a warning", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		writeFileSync(path, "{ nope");
		const result = loadConfig(dir);
		assert.ok(result.warning?.includes("JSON"));
		assert.equal(result.config.verbosity, "medium");
		assert.equal(result.config.grouping.enabled, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("invalid fields are ignored with warnings instead of crashing", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		writeFileSync(
			path,
			JSON.stringify({
				language: "fr",
				verbosity: "ultra",
				default: { mode: "wat" },
				tools: { bash: { mode: "nope" } },
				grouping: { enabled: "yes", kinds: [] },
				previewMaxChars: -1,
			}),
		);
		const result = loadConfig(dir);
		assert.ok(result.warning);
		assert.equal(result.config.language, "en");
		assert.equal(result.config.verbosity, "medium");
		assert.equal(result.config.default.mode, "compact");
		assert.equal(result.config.grouping.enabled, true);
		assert.equal(result.config.previewMaxChars, 64 * 1024);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a __proto__ tool key is rejected without polluting the config", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		writeFileSync(path, '{"tools":{"__proto__":{"mode":"native"},"read":{"mode":"native"}}}');
		const result = loadConfig(dir);
		assert.ok(result.warning?.includes("__proto__"));
		assert.equal(Object.getPrototypeOf(result.config.tools), Object.prototype);
		assert.equal(result.config.tools.read?.mode, "native");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed save removes its temporary file", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		mkdirSync(path, { recursive: true });
		assert.throws(() => saveConfig(createDefaultConfig(), dir));
		assert.equal(existsSync(`${path}.tmp`), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("describeConfig reports grouping, verbosity, modes and path", () => {
	const base = createDefaultConfig();
	const text = describeConfig(base, "/tmp/config.json").join("\n");
	assert.match(text, /grouping on/);
	assert.match(text, /verbosity=medium/);
	assert.match(text, /default=compact/);
	assert.match(text, /\/tmp\/config\.json/);

	const off = createDefaultConfig();
	off.grouping.enabled = false;
	off.thinking = { mode: "native", liveStatus: false };
	off.default = {};
	off.tools.read = {};
	off.tools.bash = { mode: "preview" };
	const offText = describeConfig(off, "/tmp/off.json").join("\n");
	assert.match(offText, /grouping off/);
	assert.match(offText, /thinking=native\(live=off\)/);
	assert.match(offText, /default=unset/);
	assert.match(offText, /read=unset/);

	const thinkingDir = makeOwnedTempDir("compact-thinking-valid-");
	try {
		const path = getConfigPath(thinkingDir.dir);
		writeFileSync(path, JSON.stringify({ thinking: { mode: "native", liveStatus: false } }));
		const loaded = loadConfig(thinkingDir.dir);
		assert.equal(loaded.warning, undefined);
		assert.deepEqual(loaded.config.thinking, { mode: "native", liveStatus: false });
		writeFileSync(path, JSON.stringify({ thinking: {} }));
		const emptyThinking = loadConfig(thinkingDir.dir);
		assert.equal(emptyThinking.warning, undefined);
		assert.deepEqual(emptyThinking.config.thinking, { mode: "compact", liveStatus: true });
	} finally {
		thinkingDir.remove();
	}

	const dir = makeOwnedTempDir("pi-compact-save-default-").dir;
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const saved = saveConfig();
		assert.equal(saved, getConfigPath(dir));
		assert.equal(existsSync(saved), true);
		assert.match(describeConfig().join("\n"), new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
