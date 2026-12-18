import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
import { test, vi } from "vitest";

test("all checkout extensions coexist in one stock Pi session", async ({ onTestFinished }) => {
	const root = makeTestTempDir("pi-registration-", onTestFinished);
	const cwd = join(root, "work");
	const agentDir = join(root, "agent");
	for (const dir of [cwd, agentDir]) mkdirSync(dir);
	// Memory resolves its directory on import and probes qmd on session_start.
	// A temporary HOME alone doesn't protect an explicit store or a system qmd.
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	vi.stubEnv("PATH", cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_CONFIG_DIR", agentDir);
	vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", join(agentDir, "deferred-tools.json"));
	vi.stubEnv("PI_MEMORY_DIR", join(root, "memory"));
	vi.stubEnv("PI_MEMORY_EXIT_SUMMARY", "0");
	vi.stubEnv("PI_WEB_ACCESS_CACHE_ROOT", join(root, "web-cache"));
	vi.stubEnv("PI_ALLOW_BROWSER_COOKIES", "0");
	const packages: string[] = [];
	const expected = readdirSync("packages", { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.flatMap(({ name }) => {
			const dir = join("packages", name);
			const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
			const entries: string[] = manifest.pi?.extensions ?? [];
			if (entries.length) packages.push(realpathSync(dir));
			return entries.map((path) => realpathSync(join(dir, path)));
		})
		.sort();
	// An independent product expectation catches a missing manifest declaration too.
	const witness: Record<string, string | null> = {
		"compact-tools": null,
		"computer-use": "find_roots",
		"deferred-context-engine": "search_tools",
		"dev-tools": "git_worktree_list",
		memory: "memory_write",
		"plan-mode": "plan_mode_enter",
		preset: null,
		"session-kit": "monitor_start",
		subagents: "Agent",
		"subscription-router": "subscription_usage",
		todo: "update_steps",
		"web-access": "fetch_content",
	};
	// Use the same package directory settings as a dotfiles install, including for child discovery.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: packages.sort() }));
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		noContextFiles: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		settingsManager,
	});
	await loader.reload();
	const { extensions, errors, warnings = [] } = loader.getExtensions();
	const runtime = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
	console.log(runtime, process.platform, process.arch, extensions.length, "loaded of", expected.length);
	assert.deepEqual(errors, []);
	assert.deepEqual(warnings, []);
	assert.deepEqual(extensions.map((e) => e.resolvedPath).sort(), expected);
	const owners = extensions.map((e) => e.resolvedPath.split("/packages/").at(-1)?.split("/")[0]);
	assert.deepEqual([...owners].sort(), Object.keys(witness).sort());
	extensions.forEach((extension, index) => {
		const owner = owners[index];
		assert(owner);
		const tool = witness[owner];
		if (tool) assert(extension.tools.has(tool), `${owner} missing ${tool}`);
		else assert(extension.handlers.has("session_start"), `Missing ${owner} startup handler`);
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
		settingsManager,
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
