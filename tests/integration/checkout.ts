/** Every checkout extension in an isolated stock Pi session without a provider. */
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
import { type TestContext, vi } from "vitest";

/**
 * Isolate the environment, then load each package directory that declares extensions.
 *
 * @param onTestFinished - Cleanup hook of the current test.
 * @param agentFiles - JSON files to write in the agent directory before loading, by name.
 */
export async function loadCheckout(
	onTestFinished: TestContext["onTestFinished"],
	agentFiles: Record<string, unknown> = {},
) {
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
	vi.stubEnv("PI_SUBAGENTS_CONFIG_DIR", agentDir);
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
	// Use the same package directory settings as a dotfiles install, including for child discovery.
	const files = { ...agentFiles, "settings.json": { packages: packages.sort() } };
	for (const [name, content] of Object.entries(files)) writeFileSync(join(agentDir, name), JSON.stringify(content));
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
	/** Start a session without a model, so it cannot run a turn. The caller shuts it down. */
	async function createSession(sessionManager = SessionManager.inMemory(cwd)) {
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
			sessionManager,
		});
		return session;
	}
	return { loader, expected, createSession };
}
