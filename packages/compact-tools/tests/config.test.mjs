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
} from "../src/config.ts";
import { groupKindOrder, isGroupKind, kindMatches, resolvePolicy } from "../src/policy.ts";

beforeEach(() => setConfig(createDefaultConfig()));

test("invalid config fields warn and retain valid defaults", () => {
	const { dir, remove } = makeOwnedTempDir("compact-invalid-");
	try {
		const path = getConfigPath(dir);
		mkdirSync(join(dir, "extensions", "pi-compact-tools"), { recursive: true });
		const cases = [
			null,
			{ default: "compact", tools: [], grouping: [] },
			{ tools: { " ": {}, invalid: 1, missing: {}, bad: { mode: "wrong" }, constructor: { mode: "compact" } } },
			{ grouping: { enabled: "yes", kinds: [2, " ", "*"] } },
			{ grouping: { kinds: "read" }, previewMaxChars: -1, language: "invalid" },
			{ default: { mode: "bad" }, tools: null, grouping: { enabled: null, kinds: [] }, previewMaxChars: 0 },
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
		assert.match(loadConfig(dir).warning, /读取配置失败/);
	} finally {
		remove();
	}
});

test("default policy keeps per-tool densities and grouping on", () => {
	assert.equal(resolvePolicy("read").density, "compact");
	assert.equal(resolvePolicy("edit").density, "diff");
	assert.equal(resolvePolicy("bash").density, "compact");
	assert.equal(resolvePolicy("powershell").density, "compact");
	for (const name of [
		"Agent",
		"get_subagent_result",
		"steer_subagent",
		"stop_subagent",
		"SubagentWorkflow",
		"search_tools",
		"list_capabilities",
		"promote_tools",
		"demote_tools",
		"todo",
		"plan_mode_question",
		"plan_mode_complete",
		"web_search",
		"fetch_content",
		"get_search_content",
	]) {
		assert.equal(resolvePolicy(name).density, "native");
	}
	assert.equal(resolvePolicy("mystery").density, "preview");
	assert.equal(isGroupKind("read"), true);
	assert.equal(isGroupKind("todo"), false);
	assert.equal(isGroupKind("bash"), false);
});

test("policy falls back safely for missing or malformed entries", () => {
	const config = createDefaultConfig();
	delete config.tools.read;
	config.tools.custom = { mode: "diff" };
	config.tools.invalid = { mode: "not-a-mode" };
	config.tools.empty = {};
	config.default = { mode: "diff" };
	setConfig(config);
	assert.equal(resolvePolicy("read").density, "compact");
	assert.equal(resolvePolicy("custom").density, "preview");
	assert.equal(resolvePolicy("invalid").density, "compact");
	assert.equal(resolvePolicy("empty").density, "preview");
	assert.equal(resolvePolicy("unknown").density, "preview");
	assert.equal(resolvePolicy("unknown:child").density, "preview");
	config.default = {};
	config.grouping.kinds = [];
	setConfig(config);
	assert.equal(resolvePolicy("unknown").density, "preview");
	assert.deepEqual(groupKindOrder(), ["read", "grep", "find", "ls"]);
	config.default = { mode: "invalid" };
	setConfig(config);
	assert.equal(resolvePolicy("unknown").density, "preview");
	config.grouping.enabled = false;
	setConfig(config);
	assert.equal(isGroupKind("read"), false);
});

test("MCP kinds match by shorthand and by server wildcard", () => {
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
	assert.equal(kindMatches("*", "read"), false, "a bare `*` must not pull every tool into a group");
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
		mkdirSync(join(dir, "extensions", "pi-compact-tools"), { recursive: true });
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

test("presets map to the expected modes", () => {
	const quiet = presetConfig("quiet");
	assert.equal(quiet.tools.read.mode, "compact");
	assert.equal(quiet.tools.edit.mode, "compact");
	assert.equal(quiet.tools.bash.mode, "compact");
	assert.equal(quiet.default.mode, "compact");

	const verbose = presetConfig("verbose");
	assert.equal(verbose.tools.read.mode, "preview");
	assert.equal(verbose.tools.edit.mode, "diff");
	assert.equal(verbose.tools.bash.mode, "preview");
	assert.equal(verbose.default.mode, "preview");

	const balanced = presetConfig("balanced");
	assert.equal(balanced.tools.read.mode, "compact");
	assert.equal(balanced.tools.edit.mode, "diff");
	assert.equal(balanced.tools.bash.mode, "compact");
});

test("loadConfig reads a real file under an isolated agent dir", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		mkdirSync(join(dir, "extensions", "pi-compact-tools"), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				language: "en",
				default: { mode: "line" },
				tools: { bash: { mode: "count" }, read: { mode: "native" } },
				grouping: { enabled: false, kinds: ["read"] },
				previewMaxChars: 128,
			}),
		);
		const result = loadConfig(dir);
		assert.equal(result.warning, undefined);
		assert.equal(result.config.language, "en");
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
		mkdirSync(join(dir, "extensions", "pi-compact-tools"), { recursive: true });
		writeFileSync(path, JSON.stringify({ grouping: { kinds: [" mcp ", "read", "   "] } }));
		const result = loadConfig(dir);
		assert.deepEqual(result.config.grouping.kinds, ["mcp", "read"]);
		assert.match(result.warning ?? "", /空白项/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a bare `*` kind is kept but warned about", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		mkdirSync(join(dir, "extensions", "pi-compact-tools"), { recursive: true });
		writeFileSync(path, JSON.stringify({ grouping: { kinds: ["*"] } }));
		const result = loadConfig(dir);
		assert.deepEqual(result.config.grouping.kinds, ["*"], "the entry is kept so `show` reflects what was written");
		assert.match(result.warning ?? "", /不是通配/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("invalid JSON falls back to defaults with a warning", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		mkdirSync(join(dir, "extensions", "pi-compact-tools"), { recursive: true });
		writeFileSync(path, "{ nope");
		const result = loadConfig(dir);
		assert.ok(result.warning?.includes("JSON"));
		assert.equal(result.config.tools.read?.mode, "compact");
		assert.equal(result.config.grouping.enabled, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("invalid fields are ignored with warnings instead of crashing", () => {
	const dir = makeOwnedTempDir("pi-compact-config-").dir;
	try {
		const path = getConfigPath(dir);
		mkdirSync(join(dir, "extensions", "pi-compact-tools"), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				language: "fr",
				default: { mode: "wat" },
				tools: { bash: { mode: "nope" } },
				grouping: { enabled: "yes", kinds: [] },
				previewMaxChars: -1,
			}),
		);
		const result = loadConfig(dir);
		assert.ok(result.warning);
		assert.equal(result.config.language, "zh-CN");
		assert.equal(result.config.default.mode, "preview");
		assert.equal(result.config.tools.edit?.mode, "diff");
		assert.equal(result.config.tools.bash?.mode, "compact");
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
		mkdirSync(join(dir, "extensions", "pi-compact-tools"), { recursive: true });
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

test("describeConfig reports grouping, modes and path", () => {
	const text = describeConfig(createDefaultConfig(), "/tmp/config.json").join("\n");
	assert.match(text, /grouping on/);
	assert.match(text, /read=compact/);
	assert.match(text, /\/tmp\/config\.json/);

	const off = createDefaultConfig();
	off.grouping.enabled = false;
	off.default = {};
	off.tools.read = {};
	const offText = describeConfig(off, "/tmp/off.json").join("\n");
	assert.match(offText, /grouping off/);
	assert.match(offText, /default=unset/);
	assert.match(offText, /read=unset/);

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
