/** Stock Pi reads its home from `process.env.HOME`; a child for any other home is refused, never silently built. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "typebox";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { runAgent } from "../src/agent-runner.ts";
import { registerAgents } from "../src/agent-types.ts";
import { runMentionClone } from "../src/mention-clone.ts";
import { normalizeResourceSettings } from "../src/resource-loader.ts";
import { preloadSkills } from "../src/skill-loader.ts";
import type { AgentConfig } from "../src/types.ts";

const REFUSAL = /does not support a distinct child home/;
let ambient: string;
let injected: string;
let cwd: string;

beforeEach(() => {
	const root = makeTestTempDir("refused-home-", onTestFinished);
	ambient = join(root, "ambient");
	injected = join(root, "injected");
	cwd = join(root, "project");
	for (const dir of [ambient, injected, cwd]) mkdirSync(dir, { recursive: true });
	vi.stubEnv("HOME", ambient);
	registerAgents(
		new Map<string, AgentConfig>([
			[
				"home-fixture",
				{
					name: "home-fixture",
					description: "fixture",
					builtinToolNames: [],
					extensions: true,
					skills: false,
					systemPrompt: "fixture",
					promptMode: "replace",
					persistSession: false,
				},
			],
		]),
	);
});
afterEach(() => {
	vi.unstubAllEnvs();
	registerAgents(new Map());
});

const ctx = () =>
	({
		cwd: undefined as never,
		model: undefined,
		modelRegistry: {},
		getSystemPrompt: () => "fixture",
		isProjectTrusted: () => true,
		sessionManager: { getBranch: () => [] },
	}) as unknown as ExtensionContext;

it("refuses a runner child for a home that is not the process home", async () => {
	const context = { ...ctx(), cwd };
	await expect(
		runAgent(context, "home-fixture", "fixture", {
			pi: {} as ExtensionAPI,
			homeDir: injected,
			modelSelection: { source: "parent", outcome: "inherited", model: undefined },
		}),
	).rejects.toThrow(REFUSAL);
});

it("refuses a mention clone for a home that is not the process home", async () => {
	const result = await runMentionClone({
		ctx: { ...ctx(), cwd },
		homeDir: injected,
		type: "home-fixture",
		message: "fixture",
		agentTool: {
			name: "Agent",
			label: "Agent",
			description: "fixture",
			parameters: Type.Object({}),
			async execute() {
				throw new Error("No model may run");
			},
		},
	});
	expect(result.error).toMatch(REFUSAL);
});

it("refuses skill preloading for a home that is not the process home", async () => {
	const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const agentDir = join(injected, ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	await expect(
		preloadSkills(["review"], cwd, {
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: false }),
			homeDir: injected,
		}),
	).rejects.toThrow(REFUSAL);
});

it("normalizes copied settings and package filters without changing other source forms", () => {
	const settings = {
		extensions: [
			"~/ext.js",
			"!~/skip/**",
			"+~/include.js",
			"-~/exclude.js",
			"builtin:mcp",
			"relative.js",
			"file:///tmp/ext.js",
		],
		skills: ["~/skills"],
		prompts: ["~/prompts"],
		themes: ["~/themes"],
		packages: ["~/package", "npm:fixture", { source: "~/filtered", extensions: ["!~/skip/**", "./index.js"] }],
	};
	const snapshot = structuredClone(settings);
	const normalized = normalizeResourceSettings(settings, "/injected");
	expect(normalized.extensions).toEqual([
		"/injected/ext.js",
		"!/injected/skip/**",
		"+/injected/include.js",
		"-/injected/exclude.js",
		"builtin:mcp",
		"relative.js",
		"file:///tmp/ext.js",
	]);
	expect(normalized.packages).toEqual([
		"/injected/package",
		"npm:fixture",
		{ source: "/injected/filtered", extensions: ["!/injected/skip/**", "./index.js"] },
	]);
	expect(normalized.skills).toEqual(["/injected/skills"]);
	expect(normalized.prompts).toEqual(["/injected/prompts"]);
	expect(normalized.themes).toEqual(["/injected/themes"]);
	expect(settings).toEqual(snapshot);
});
