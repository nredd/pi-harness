/**
 * The prompt lists skills by name. Pi keeps directory order, which differs between Node and Bun, so these tests
 * name the skill paths in settings: Pi keeps that order, whatever the filesystem does.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCurrentSystemPrompt, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import {
	type AgentSession,
	type ExtensionAPI,
	type ExtensionContext,
	formatSkillsForPrompt,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import { fauxModelRegistry } from "@nredd/pi-test-lib/faux-models";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, expect, it, vi } from "vitest";
import { setRememberAgents } from "../src/agent-runner.ts";
import { registerAgents } from "../src/agent-types.ts";
import { sortRenderedSkills } from "../src/skill-order.ts";
import type { AgentConfig } from "../src/types.ts";
import { bootPi } from "./fixtures/boot-extension.ts";
import subagentsExtension from "./fixtures/home-extension.ts";
import { registerFauxProvider } from "./fixtures/pi-ai.ts";
import { runAgent } from "./fixtures/run-selected-agent.ts";

// Code-unit order puts "Mid" first, a locale's order would not.
const LOAD_ORDER = ["zeta", "alpha", "Mid"];
const NAME_ORDER = ["Mid", "alpha", "zeta"];

let session: AgentSession | undefined;
let faux: ReturnType<typeof registerFauxProvider> | undefined;
afterEach(() => {
	session?.dispose();
	session = undefined;
	faux?.unregister();
	faux = undefined;
	registerAgents(new Map());
	setRememberAgents(true);
	vi.unstubAllEnvs();
});

it("sorts the root's skills by name, in this run's options only", () => {
	const booted = bootPi();
	subagentsExtension(booted.pi);
	const skills = LOAD_ORDER.map((name) => ({ name }));

	booted.lifecycle.get("before_agent_start")?.({ systemPromptOptions: { skills } } as never, {} as never);
	expect(skills.map((skill) => skill.name)).toEqual(NAME_ORDER);
	expect(() =>
		booted.lifecycle.get("before_agent_start")?.({ systemPromptOptions: {} } as never, {} as never),
	).not.toThrow();
});

it("sorts only Pi's own list in a rendered prompt, by the names as loaded", () => {
	const section = (names: string[]) => {
		const skills = names.map((name) => ({ name, description: name, filePath: `/${name}` }) as Skill);
		return `\n\n<skills>\n${formatSkillsForPrompt(skills).trim()}\n</skills>\n\n<cwd>\n/work\n</cwd>`;
	};
	// Project context that quotes entries, one left open, and a whole list.
	const quoted =
		"  <skill>\n    <name>x</name>\n" +
		"  <skill>\n    <name>z</name>\n  </skill>\n  <skill>\n    <name>a</name>\n  </skill>\n" +
		"<available_skills>\n";
	const head = `<project_context>\n${quoted}</project_context>`;

	expect(sortRenderedSkills(head + section(LOAD_ORDER))).toBe(head + section(NAME_ORDER));
	// Escaped, "a<b" would sort before "a-b".
	expect(sortRenderedSkills(section(["a<b", "a-b"]))).toBe(section(["a-b", "a<b"]));
	expect(sortRenderedSkills(head)).toBe(head);
	// Where Pi has no list, a quoted one that isn't in Pi's whole entry shape stays as it is.
	const abbreviated = section(["zeta", "alpha"]).replace(
		"</skill>\n</available_skills>",
		"</skill>\n  ...\n</available_skills>",
	);
	expect(sortRenderedSkills(abbreviated)).toBe(abbreviated);
	const noIntro = section(["zeta", "alpha"]).replace("The following skills", "These skills");
	expect(sortRenderedSkills(noIntro)).toBe(noIntro);
});

it("sends a child that loads no extensions its skills by name, the same on every turn", async ({ onTestFinished }) => {
	const root = makeTestTempDir("skill-order-", onTestFinished);
	const agentDir = join(root, "agent");
	const paths = LOAD_ORDER.map((name) => {
		const dir = join(root, "library", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill\n---\n${name}\n`);
		return dir;
	});
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ skills: paths }));
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	setRememberAgents(false);
	faux = registerFauxProvider({ provider: "skill-order-faux", models: [{ id: "model" }], tokensPerSecond: 1000000 });
	const registry = await fauxModelRegistry([faux], agentDir);
	const prompts: string[] = [];
	const reply = (context: TranscriptContext) => {
		prompts.push(getCurrentSystemPrompt(context.messages) ?? "");
		return fauxAssistantMessage("done");
	};
	faux.setResponses([reply, reply]);
	const config: AgentConfig = {
		name: "restricted",
		description: "child",
		builtinToolNames: ["read"],
		extensions: false,
		skills: true,
		systemPrompt: "Child instructions",
		promptMode: "replace",
	};
	registerAgents(new Map([[config.name, config]]));

	await runAgent(
		{
			cwd: root,
			model: faux.getModel(),
			getSystemPrompt: () => "Parent system",
			isProjectTrusted: () => false,
			sessionManager: { getBranch: () => [], getSessionFile: () => undefined },
			modelRegistry: registry,
		} as unknown as ExtensionContext,
		config.name,
		"work",
		{
			pi: {
				exec: async () => ({ code: 1, stdout: "", stderr: "" }),
				events: { emit: () => {} },
			} as unknown as ExtensionAPI,
			onSessionCreated: (child) => {
				session = child;
			},
		},
	);
	await session?.prompt("more work");

	const listed = prompts.map((prompt) => [...prompt.matchAll(/<name>(.*)<\/name>/g)].map((match) => match[1]));
	expect(listed).toEqual([NAME_ORDER, NAME_ORDER]);
	// Idle, Pi renders the list in load order again. That is the text the mention clone copies.
	const idle = session?.systemPrompt ?? "";
	expect(idle).not.toBe(prompts[1]);
	expect(sortRenderedSkills(idle)).toBe(prompts[1]);
});
