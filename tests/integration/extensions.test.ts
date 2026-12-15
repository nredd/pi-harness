import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";

test("all checkout extensions coexist in one stock Pi session", async ({ onTestFinished }) => {
	const root = makeTestTempDir("pi-registration-", onTestFinished);
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	for (const dir of [cwd, agentDir]) mkdirSync(dir);
	const expected = readdirSync("packages", { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap(({ name }) => {
			const dir = join("packages", name);
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			return (manifest.pi?.extensions ?? []).map((path: string) => realpathSync(join(dir, path)));
		})
		.sort();
	// An independent product expectation catches a missing manifest declaration too.
	const witness: Record<string, string | null> = {
		"computer-use": "find_roots",
		"deferred-context-engine": "search_tools",
		"dev-tools": "git_worktree_list",
		memory: "memory_write",
		"plan-mode": "plan_mode_enter",
		preset: null,
		"session-kit": "monitor_start",
		subagents: "Agent",
		"subscription-router": "subscription_usage",
		todo: "todo",
		"web-access": "fetch_content",
	};
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		noContextFiles: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalExtensionPaths: expected,
	});
	await loader.reload();
	const { extensions, errors, warnings = [] } = loader.getExtensions();
	console.log(process.version, process.platform, process.arch, extensions.length, "loaded of", expected.length);
	assert.deepEqual(errors, []);
	assert.deepEqual(warnings, []);
	assert.deepEqual(extensions.map((e) => e.resolvedPath).sort(), expected);
	const owners = extensions.map((e) => e.resolvedPath.split("/packages/").at(-1)?.split("/")[0]);
	assert.deepEqual([...owners].sort(), Object.keys(witness).sort());
	extensions.forEach((extension, index) => {
		const owner = owners[index];
		assert(owner);
		const tool = witness[owner];
		if (tool) assert(extension.tools.has(tool), owners[index] + " missing " + tool);
		else assert(extension.handlers.has("session_start"), "Missing preset startup handler");
	});
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		resourceLoader: loader,
		settingsManager: SettingsManager.inMemory({}),
		sessionManager: SessionManager.inMemory(cwd),
	});
	const issues: unknown[] = [];
	try {
		await session.bindExtensions({ onError: (e) => issues.push(e.error) });
		const registered = extensions.flatMap((e) => [...e.tools.keys()]);
		const tools = new Set(session.getAllTools().map((t) => t.name));
		assert.equal(new Set(registered).size, registered.length, "Duplicate extension tool name");
		assert.deepEqual(
			registered.filter((name) => !tools.has(name)),
			[],
		);
		console.log(registered.length, "unique extension tools,", tools.size, "including builtins");
	} finally {
		try {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			session.dispose();
		}
	}
	assert.deepEqual(issues, []);
});
