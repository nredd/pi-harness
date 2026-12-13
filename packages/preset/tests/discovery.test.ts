// Real stock Pi 1.9.0 resource discovery over this package, as a configured local package.
// No model calls, no auth: only the resource loader and package manager run, against a temporary
// agent directory and project, so nothing under the real `~/.pi` is read or written.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
	ResolvedResource,
	DefaultResourceLoader as ResourceLoader,
	SettingsManager as Settings,
} from "@earendil-works/pi-coding-agent";
import { makeOwnedTempDir, makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, onTestFinished, test } from "vitest";

const PROMPTS = ["orchestrator"];
const SKILLS = [
	"code-review",
	"codebase-design",
	"coding-like-redd",
	"diagnosing-bugs",
	"get-it-merged",
	"research",
	"ship-issue",
	"shipping-contract",
	"tdd",
	"writing-for-agents",
];
const THEMES = ["belafonte-day", "tokyonight-storm"];

/**
 * Environment that can redirect Pi's filesystem reads/writes. Pi resolves `HOME` (user skills
 * under `~/.agents/skills`), `PI_CODING_AGENT_DIR` (default agent dir), and `os.tmpdir()` (scratch)
 * at call time, so they are saved, pointed into the sandbox, and restored. `PI_OFFLINE` stops any
 * network-capable path. The agent dir is also passed explicitly to every Pi API used below, so
 * the env redirection is a second layer, not the only one.
 *
 * Pi and its dependent fixtures are dynamically imported only after a disposable import environment
 * is established. Each test then supplies its own sandbox and explicit agent directory.
 */
const ISOLATED_ENV = [
	"HOME",
	"USERPROFILE",
	"PI_CODING_AGENT_DIR",
	"PI_OFFLINE",
	"PI_PACKAGE_DIR",
	"TMPDIR",
	"TMP",
	"TEMP",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
] as const;

const importDir = makeOwnedTempDir("pi-preset-import-");
const importRoot = realpathSync(importDir.dir);
const savedImportEnv = new Map(ISOLATED_ENV.map((key) => [key, process.env[key]]));
for (const key of ISOLATED_ENV) process.env[key] = key === "PI_OFFLINE" ? "1" : importRoot;
// Let Pi locate its installed package rather than an inherited package override.
delete process.env.PI_PACKAGE_DIR;
let pi: typeof import("@earendil-works/pi-coding-agent");
let agents: typeof import("@nredd/pi-subagents/src/custom-agents.ts");
let resources: typeof import("@nredd/pi-subagents/src/package-resources.ts");
let pkg: typeof import("./fixtures/package.ts");
try {
	pi = await import("@earendil-works/pi-coding-agent");
	agents = await import("@nredd/pi-subagents/src/custom-agents.ts");
	resources = await import("@nredd/pi-subagents/src/package-resources.ts");
	pkg = await import("./fixtures/package.ts");
} finally {
	for (const [key, value] of savedImportEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}
afterAll(() => importDir.remove());
const { DefaultPackageManager, DefaultResourceLoader, parseFrontmatter, SettingsManager, VERSION } = pi;
const { loadCustomAgents } = agents;
const { packageAgentDirs, resetPackageState, setPackageAgentsGate } = resources;
const { manifest, pkgRoot } = pkg;

interface Sandbox {
	root: string;
	home: string;
	agentDir: string;
	cwd: string;
	settingsManager: Settings;
}

/**
 * Temp HOME + agent dir + project that configures this package as a user-scope local package.
 * Results never depend on (or touch) the real user's resources, auth, or process state.
 */
async function withSandbox<T>(fn: (box: Sandbox) => Promise<T>): Promise<T> {
	const root = realpathSync(makeTestTempDir("pi-preset-discovery-", onTestFinished));
	const home = join(root, "home");
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const scratch = join(root, "tmp");
	for (const dir of [home, agentDir, cwd, scratch]) mkdirSync(dir);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkgRoot] }));
	const saved = new Map(ISOLATED_ENV.map((key) => [key, process.env[key]]));
	const redirected: Record<(typeof ISOLATED_ENV)[number], string> = {
		HOME: home,
		USERPROFILE: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		PI_PACKAGE_DIR: join(root, "pi-package"),
		TMPDIR: scratch,
		TMP: scratch,
		TEMP: scratch,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_CACHE_HOME: join(home, ".cache"),
		XDG_DATA_HOME: join(home, ".local/share"),
		XDG_STATE_HOME: join(home, ".local/state"),
	};
	Object.assign(process.env, redirected);
	try {
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		return await fn({ root, home, agentDir, cwd, settingsManager });
	} finally {
		resetPackageState();
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

async function load({ agentDir, cwd, settingsManager }: Sandbox): Promise<ResourceLoader> {
	const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noContextFiles: true });
	await loader.reload();
	return loader;
}

test("sandbox redirects every env var that can move Pi's reads, and restores them", async () => {
	const before = ISOLATED_ENV.map((key) => process.env[key]);
	await withSandbox(async (box) => {
		for (const key of ISOLATED_ENV) {
			const value = process.env[key];
			assert.ok(value?.startsWith(box.root) || key === "PI_OFFLINE", `${key} -> ${value}`);
		}
		assert.equal(tmpdir(), join(box.root, "tmp"));
		assert.equal(process.env.PI_OFFLINE, "1");
	});
	assert.deepEqual(
		ISOLATED_ENV.map((key) => process.env[key]),
		before,
	);
});

test("host is the declared stock Pi 1.9.0 release", () => {
	assert.equal(VERSION, "1.9.0");
	assert.equal(manifest().devDependencies["@earendil-works/pi-coding-agent"], VERSION);
});

test("resource loader discovers the footer, skills, and themes without diagnostics", () =>
	withSandbox(async (box) => {
		const loader = await load(box);

		const extensions = loader.getExtensions();
		assert.deepEqual(extensions.errors, []);
		// Unfiltered: with a sandboxed HOME/agent dir nothing but the package may contribute.
		assert.deepEqual(
			extensions.extensions.map((e) => e.path),
			[join(pkgRoot, "src/index.ts")],
		);

		const skills = loader.getSkills();
		assert.deepEqual(skills.diagnostics, []);
		assert.ok(skills.skills.every((s) => s.filePath.startsWith(`${pkgRoot}/`)));
		assert.deepEqual(skills.skills.map((s) => s.name).sort(), SKILLS);
		for (const skill of skills.skills) assert.ok(skill.description.length > 0, skill.name);

		const prompts = loader.getPrompts();
		assert.deepEqual(prompts.diagnostics, []);
		assert.deepEqual(prompts.prompts.map((p) => p.name).sort(), PROMPTS);
		assert.ok(prompts.prompts.every((p) => p.filePath.startsWith(`${pkgRoot}/`)));

		const themes = loader.getThemes();
		assert.deepEqual(themes.diagnostics, []);
		const names = themes.themes.map((t) => t.name);
		for (const name of THEMES) assert.ok(names.includes(name), `theme ${name} loaded`);
	}));

test("packed package resources load through Pi after an isolated npm install", () =>
	withSandbox(async (box) => {
		const tarballs = join(box.root, "tarballs");
		const consumer = join(box.root, "consumer");
		mkdirSync(tarballs);
		mkdirSync(consumer);
		const packed = JSON.parse(
			execFileSync("npm", ["pack", pkgRoot, "--pack-destination", tarballs, "--json", "--ignore-scripts"], {
				encoding: "utf8",
			}),
		) as Array<{ filename?: unknown }>;
		const filename = packed[0]?.filename;
		if (typeof filename !== "string") throw new Error("npm pack did not report a tarball filename");
		writeFileSync(join(consumer, "package.json"), '{"name":"preset-resource-contract","private":true}\n');
		execFileSync(
			"npm",
			[
				"install",
				"--ignore-scripts",
				"--legacy-peer-deps",
				"--offline",
				"--no-audit",
				"--no-fund",
				join(tarballs, filename),
			],
			{ cwd: consumer, encoding: "utf8" },
		);
		const installed = join(consumer, "node_modules/@nredd/pi-preset");
		box.settingsManager.setPackages([installed]);
		const loader = await load(box);
		assert.deepEqual(loader.getExtensions().errors, []);
		assert.deepEqual(loader.getSkills().diagnostics, []);
		assert.deepEqual(
			loader.getExtensions().extensions.map((entry) => entry.path),
			[join(installed, "src/index.ts")],
		);
		assert.deepEqual(
			loader
				.getSkills()
				.skills.map((entry) => entry.name)
				.sort(),
			SKILLS,
		);
		assert.ok(loader.getSkills().skills.every((entry) => entry.filePath.startsWith(`${installed}/`)));
		setPackageAgentsGate(["pi-preset"]);
		const agents = loadCustomAgents(box.cwd, true, { homeDir: box.home });
		assert.equal(agents.size, 9);
		assert.ok([...agents.values()].every((agent) => agent.source === "package"));
		assert.deepEqual(packageAgentDirs(box.cwd, { homeDir: box.home }), [join(installed, "agents")]);
	}));

test("footer-only source filters load the extension without skills, prompts or themes", () =>
	withSandbox(async (box) => {
		box.settingsManager.setPackages([
			{
				source: pkgRoot,
				extensions: ["src/index.ts"],
				skills: [],
				prompts: [],
				themes: [],
			},
		]);
		const loader = await load(box);
		assert.deepEqual(loader.getExtensions().errors, []);
		assert.deepEqual(
			loader.getExtensions().extensions.map((e) => e.path),
			[join(pkgRoot, "src/index.ts")],
		);
		assert.deepEqual(loader.getSkills().skills, []);
		assert.deepEqual(loader.getPrompts().prompts, []);
		assert.ok(loader.getThemes().themes.every((theme) => !THEMES.includes(theme.name ?? "")));
	}));

test("an existing global skill of the same name wins; the packaged one is reported, not loaded", () =>
	withSandbox(async (box) => {
		const globalSkill = join(box.home, ".agents/skills/ship-issue");
		mkdirSync(globalSkill, { recursive: true });
		writeFileSync(join(globalSkill, "SKILL.md"), "---\nname: ship-issue\ndescription: Local override.\n---\nLocal.\n");
		const skills = (await load(box)).getSkills();
		const winner = skills.skills.find((s) => s.name === "ship-issue");
		assert.equal(winner?.filePath, join(globalSkill, "SKILL.md"));
		const collisions = skills.diagnostics.filter((d) => d.type === "collision");
		assert.equal(collisions.length, 1);
		assert.equal(collisions[0]?.collision?.loserPath, join(pkgRoot, "skills/ship-issue/SKILL.md"));
		assert.equal(collisions[0]?.collision?.winnerPath, join(globalSkill, "SKILL.md"));
	}));

test("package manager resolves the same resources and a package install root", () =>
	withSandbox(async (box) => {
		const manager = new DefaultPackageManager({
			cwd: box.cwd,
			agentDir: box.agentDir,
			settingsManager: box.settingsManager,
		});
		const [configured] = manager.listConfiguredPackages();
		assert.equal(configured?.scope, "user");
		assert.equal(configured?.installedPath, pkgRoot);

		const resolved = await manager.resolve(async () => "skip");
		const enabled = (list: ResolvedResource[]): string[] =>
			list.filter((r) => r.enabled && r.path.startsWith(pkgRoot)).map((r) => r.path);
		assert.deepEqual(enabled(resolved.extensions), [join(pkgRoot, "src/index.ts")]);
		assert.deepEqual(
			enabled(resolved.skills)
				.map((p) => p.split("/").at(-2))
				.sort(),
			SKILLS,
		);
		assert.deepEqual(
			enabled(resolved.themes)
				.map((p) => p.split("/").at(-1))
				.sort(),
			THEMES.map((t) => `${t}.json`),
		);
	}));

test("package agents load with the shared skills, independently of Pi's source filters", () =>
	withSandbox(async (box) => {
		for (const entry of [
			pkgRoot,
			{ source: pkgRoot, extensions: [], skills: ["skills/**"], themes: [], prompts: [] },
		]) {
			box.settingsManager.setPackages([entry]);
			setPackageAgentsGate(["pi-preset"]);
			assert.deepEqual(packageAgentDirs(box.cwd, { homeDir: box.home }), [join(pkgRoot, "agents")]);
			const agents = loadCustomAgents(box.cwd, true, { homeDir: box.home });
			assert.deepEqual([...agents.keys()].sort(), [
				"architect",
				"code-reviewer",
				"critic",
				"debugger",
				"general-purpose",
				"orchestrator",
				"principal-investigator",
				"researcher",
				"verifier",
			]);
			assert.ok([...agents.values()].every((agent) => agent.source === "package"));
			assert.deepEqual(
				(await load(box))
					.getSkills()
					.skills.map((skill) => skill.name)
					.sort(),
				SKILLS,
			);
			setPackageAgentsGate(false);
			assert.equal(loadCustomAgents(box.cwd, true, { homeDir: box.home }).size, 0);
			assert.deepEqual(
				(await load(box))
					.getSkills()
					.skills.map((skill) => skill.name)
					.sort(),
				SKILLS,
			);
		}
	}));

test("a global agent copy shadows the packaged agent until it is retired, then only package agents load", () =>
	withSandbox(async (box) => {
		box.settingsManager.setPackages([
			{ source: pkgRoot, extensions: ["src/index.ts"], skills: ["skills/**"], prompts: [], themes: [] },
		]);
		setPackageAgentsGate(["pi-preset"]);
		const copy = join(box.agentDir, "agents/critic.md");
		mkdirSync(join(box.agentDir, "agents"));
		writeFileSync(copy, "---\nname: critic\ndescription: Local copy.\n---\nLocal.\n");
		type Origin = [name: string, source: string | undefined, path: string | undefined];
		const sources = (): Origin[] =>
			[...loadCustomAgents(box.cwd, true, { homeDir: box.home }).entries()]
				.map(([name, agent]): Origin => [name, agent.source, agent.sourcePath])
				.sort(([a], [b]) => a.localeCompare(b));
		const overlap = sources();
		assert.equal(overlap.length, 9);
		assert.deepEqual(
			overlap.find(([name]) => name === "critic"),
			["critic", "global", copy],
		);
		assert.ok(overlap.filter(([name]) => name !== "critic").every(([, source]) => source === "package"));
		rmSync(copy);
		const retired = sources();
		assert.equal(retired.length, 9);
		assert.ok(
			retired.every(([name, source, path]) => source === "package" && path === join(pkgRoot, `agents/${name}.md`)),
		);
	}));

test("a trusted project agent copy also shadows the packaged agent, an untrusted one does not", () =>
	withSandbox(async (box) => {
		box.settingsManager.setPackages([
			{ source: pkgRoot, extensions: ["src/index.ts"], skills: ["skills/**"], prompts: [], themes: [] },
		]);
		setPackageAgentsGate(["pi-preset"]);
		const copy = join(box.cwd, ".pi/agents/critic.md");
		mkdirSync(join(box.cwd, ".pi/agents"), { recursive: true });
		writeFileSync(copy, "---\nname: critic\ndescription: Project copy.\n---\nProject.\n");
		const origin = (projectTrusted: boolean) => {
			const critic = loadCustomAgents(box.cwd, true, { homeDir: box.home, projectTrusted }).get("critic");
			return [critic?.source, critic?.sourcePath];
		};
		assert.deepEqual(origin(true), ["project", copy]);
		assert.deepEqual(origin(false), ["package", join(pkgRoot, "agents/critic.md")]);
	}));

test("declared subagent agents resolve inside the package and parse with Pi's frontmatter reader", () => {
	const { pi } = manifest();
	assert.deepEqual(pi.subagents, { agents: ["./agents"] });
	const dir = resolve(pkgRoot, pi.subagents.agents[0] ?? "");
	assert.ok(dir.startsWith(`${pkgRoot}/`));
	const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
	assert.equal(files.length, 9);
	for (const file of files) {
		const { frontmatter } = parseFrontmatter(readFileSync(join(dir, file), "utf8"));
		assert.equal(frontmatter.name, file.replace(/\.md$/, ""));
		assert.ok(typeof frontmatter.description === "string" && frontmatter.description.length > 0, file);
	}
});
