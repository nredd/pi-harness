import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { test } from "vitest";

import initializeExtension from "../src/index.ts";
import { runNode } from "./fixtures/run-node.ts";

const indexUrl = new URL("../src/index.ts", import.meta.url).href;
const _indexSrc = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const readmeSrc = readFileSync(new URL("../README.md", import.meta.url), "utf8");

async function runRegistration(config) {
	return await runRegistrationWithConfig(`${JSON.stringify(config)}\n`);
}

async function runRegistrationWithConfig(configText) {
	const root = mkdtempSync(join(tmpdir(), "pi-web-access-tool-names-"));
	writeFileSync(join(root, "web-search.json"), configText, "utf8");
	return await runNode(["--input-type=module"], {
		input: `
			const { default: initializeExtension } = await import(${JSON.stringify(indexUrl)});
			const tools = [];
			const commands = [];
			let active = [];
			initializeExtension({
				registerTool(tool) { tools.push({ name: tool.name, description: tool.description, promptSnippet: tool.promptSnippet, parameters: tool.parameters }); active.push(tool.name); },
				registerCommand(name) { commands.push(name); },
				registerShortcut() {},
				on() { return () => {}; },
				getAllTools() { return tools; },
				getActiveTools() { return active; },
				setActiveTools(names) { active = [...names]; },
			});
			console.log(JSON.stringify({ tools, commands }));
		`,
		encoding: "utf8",
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: root,
			XDG_CONFIG_HOME: "",
			HOME: join(root, "home"),
			USERPROFILE: join(root, "home"),
		},
	});
}

async function registered(config) {
	const child = await runRegistration(config);
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout);
}

async function registeredToolNames(config) {
	return (await registered(config)).tools.map((tool) => tool.name);
}

async function registeredTool(config, name) {
	return (await registered(config)).tools.find((tool) => tool.name === name);
}

async function registeredCommandNames(config) {
	return (await registered(config)).commands;
}

async function registrationError(config) {
	const child = await runRegistration(config);
	assert.notEqual(child.status, 0, child.stdout);
	return child.stderr;
}

test("malformed config falls back during extension registration", async () => {
	const child = await runRegistrationWithConfig("{");
	assert.equal(child.status, 0, child.stderr);
	const registered = JSON.parse(child.stdout);
	assert.deepEqual(
		registered.tools.map((tool) => tool.name),
		["web_search", "source_check", "fetch_content", "get_search_content", "web_enable"],
	);
});

test("default public execution tool definitions retain their compatibility hashes", async () => {
	const expected = {
		web_search: "e6ebcc35a67b6310c5cf5313ff9057e4b10b3f36553d0203514f9e1354c172c3",
		source_check: "39c08349c54eef4284f393c3324dfd79f7af86803d3f9a75482ef8e1826a5c9f",
		fetch_content: "cdf7a6b6e612edce16c3cf4b0fb5377c3b05c3855814363ffd8501e16775047c",
		get_search_content: "e1c7597fc085a811c0c6fcde365a96571c275c70b93a48206a38be06a7a45a5f",
	};
	const tools = (await registered({})).tools.filter((tool) => tool.name !== "web_enable");
	assert.deepEqual(
		Object.fromEntries(
			tools.map(({ name, description, parameters }) => [
				name,
				createHash("sha256").update(JSON.stringify({ name, description, parameters })).digest("hex"),
			]),
		),
		expected,
	);
});

test("search tools constrain numResults to integer values from 1 through 20", async () => {
	for (const name of ["web_search", "source_check"]) {
		const schema = (await registeredTool({}, name)).parameters.properties.numResults;
		assert.equal(schema.type, "integer");
		assert.equal(schema.minimum, 1);
		assert.equal(schema.maximum, 20);
		for (const value of [0, -1, 1.5, 21, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.equal(Value.Check(schema, value), false, `${name} accepts ${value}`);
		}
		for (const value of [1, 5, 20]) {
			assert.equal(Value.Check(schema, value), true, `${name} rejects ${value}`);
		}
	}
});

test("tool registration gates support legacy and per-tool config", async () => {
	assert.deepEqual(await registeredToolNames({ webSearch: { enabled: false } }), [
		"fetch_content",
		"get_search_content",
		"web_enable",
	]);
	assert.deepEqual(
		await registeredToolNames({
			webSearch: { enabled: false },
			tools: { webSearch: { enabled: true }, sourceCheck: { enabled: true }, fetchContent: { enabled: false } },
		}),
		["web_search", "source_check", "get_search_content", "web_enable"],
	);
	assert.deepEqual(
		await registeredToolNames({
			tools: { sourceCheck: { enabled: false }, getSearchContent: { enabled: false } },
		}),
		["web_search", "fetch_content", "web_enable"],
	);
});

test("command registration gates default to enabled", async () => {
	assert.deepEqual(await registeredCommandNames({}), ["websearch", "curator", "google-account", "search"]);
	assert.deepEqual(
		await registeredCommandNames({
			commands: { websearch: { enabled: false }, search: { enabled: false } },
		}),
		["curator", "google-account"],
	);
});

test("fetch_content schema exposes auth profile opt-in", async () => {
	const schema = (await registeredTool({}, "fetch_content")).parameters.properties.auth;
	assert.ok(schema);
	assert.deepEqual(
		schema.anyOf.map((option) => option.type),
		["string", "boolean"],
	);
});

test("fetch_content schema offers only the same-origin redirect policy", async () => {
	const schema = (await registeredTool({}, "fetch_content")).parameters.properties.redirects;
	assert.equal(Value.Check(schema, "same-origin"), true);
	assert.equal(Value.Check(schema, "follow"), false);
});

test("registered tools do not advertise disabled get_search_content", async () => {
	const fetchTool = await registeredTool({ tools: { getSearchContent: { enabled: false } } }, "fetch_content");
	assert.ok(fetchTool);
	assert.doesNotMatch(fetchTool.description, /get_search_content/);
	assert.match(fetchTool.description, /retrieval tool is not registered/);
	assert.doesNotMatch(
		(await registeredTool({ tools: { getSearchContent: { enabled: false } } }, "web_search")).description,
		/get_search_content/,
	);
	assert.match(
		(await registeredTool({ toolNames: { getSearchContent: "open_content" } }, "web_search")).description,
		/retrieval with open_content /,
	);
});

test("web activity shortcut renders through the supported string-array API", async () => {
	const shortcuts = [];
	initializeExtension({
		registerTool() {},
		registerCommand() {},
		registerShortcut(name, shortcut) {
			shortcuts.push({ name, shortcut });
		},
		// @ts-expect-error -- untyped upstream test double
		on() {},
	});

	const activityShortcut = shortcuts.find(({ shortcut }) => shortcut.description === "Toggle web search activity");
	assert.ok(activityShortcut, "activity shortcut was not registered");
	const widgets = [];
	const ctx = {
		ui: {
			theme: { fg: (_color, text) => text },
			setWidget(key, content) {
				widgets.push({ key, content });
			},
		},
	};

	await activityShortcut.shortcut.handler(ctx);
	assert.equal(widgets[0].key, "web-activity");
	assert.ok(Array.isArray(widgets[0].content), "activity widget content must be a string array");
	assert.ok(widgets[0].content.length > 0);

	await activityShortcut.shortcut.handler(ctx);
});

test("tool names can be configured without changing defaults", async () => {
	assert.deepEqual(await registeredToolNames({}), [
		"web_search",
		"source_check",
		"fetch_content",
		"get_search_content",
		"web_enable",
	]);
	assert.deepEqual(
		await registeredToolNames({
			toolNames: {
				webSearch: "research_web",
				sourceCheck: "verify_sources",
				fetchContent: "grab_content",
				getSearchContent: "open_content",
			},
		}),
		["research_web", "verify_sources", "grab_content", "open_content", "web_enable"],
	);
});

test("tool config rejects invalid, duplicate, or reserved names and invalid activation or exposure", async () => {
	assert.match(await registrationError({ toolNames: { webSearch: "1bad" } }), /toolNames\.webSearch/);
	assert.match(
		await registrationError({ toolNames: { webSearch: "same_name", fetchContent: "same_name" } }),
		/duplicates/,
	);
	assert.match(await registrationError({ toolActivation: "lazy" }), /toolActivation.*"auto", "dynamic", or "eager"/);
	assert.match(await registrationError({ toolExposure: "hidden" }), /toolExposure.*"direct" or "deferred"/);
	assert.match(
		await registrationError({ toolExposure: "deferred", toolActivation: "eager" }),
		/toolExposure "deferred".*toolActivation "eager"/,
	);
	assert.match(await registrationError({ toolNames: { webSearch: "web_enable" } }), /reserved loader name web_enable/i);
});

test("webSearch.enabled false registers only fetch tools and ignores disabled-name duplicates", async () => {
	assert.deepEqual(
		await registeredToolNames({
			webSearch: { enabled: false },
			toolNames: {
				webSearch: "content_only",
				sourceCheck: "content_only",
				fetchContent: "grab_content",
				getSearchContent: "open_content",
			},
		}),
		["grab_content", "open_content", "web_enable"],
	);
	assert.match(
		await registrationError({
			webSearch: { enabled: false },
			toolNames: { fetchContent: "same_name", getSearchContent: "same_name" },
		}),
		/duplicates/,
	);
});

test("README documents registration gates and toolNames", () => {
	assert.match(readmeSrc, /"tools": \{/);
	assert.match(readmeSrc, /"commands": \{/);
	assert.match(readmeSrc, /Pi restart is required for tool and command registration changes/);
	assert.match(readmeSrc, /`toolNames` can opt into alternate public tool names/);
});
