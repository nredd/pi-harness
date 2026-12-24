import { formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";
import { getAgentConfig, registerAgents } from "../src/agent-types.ts";
import { buildAgentPrompt } from "../src/prompts.ts";
import type { AgentConfig, EnvInfo } from "../src/types.ts";

const env: EnvInfo = {
	isGitRepo: true,
	branch: "main",
	platform: "darwin",
};

const envNoGit: EnvInfo = {
	isGitRepo: false,
	branch: "",
	platform: "linux",
};

// Initialize default agents
beforeEach(() => {
	registerAgents(new Map());
});

function getDefaultConfig(name: string): AgentConfig {
	return getAgentConfig(name)!;
}

describe("buildAgentPrompt", () => {
	it("includes cwd and git info", () => {
		const config = getDefaultConfig("general-purpose");
		const prompt = buildAgentPrompt(config, "/workspace", env);
		expect(prompt).toContain("/workspace");
		expect(prompt).toContain("Branch: main");
		expect(prompt).toContain("darwin");
	});

	it("handles non-git repos", () => {
		const config = getDefaultConfig("Explore");
		const prompt = buildAgentPrompt(config, "/workspace", envNoGit);
		expect(prompt).toContain("Not a git repository");
		expect(prompt).not.toContain("Branch:");
	});

	it("Explore prompt is read-only", () => {
		const config = getDefaultConfig("Explore");
		const prompt = buildAgentPrompt(config, "/workspace", env);
		expect(prompt).toContain("READ-ONLY");
		expect(prompt).toContain("file search specialist");
	});

	it("Plan prompt is read-only", () => {
		const config = getDefaultConfig("Plan");
		const prompt = buildAgentPrompt(config, "/workspace", env);
		expect(prompt).toContain("READ-ONLY");
		expect(prompt).toContain("software architect");
	});

	it("general-purpose uses append mode (parent twin)", () => {
		const config = getDefaultConfig("general-purpose");
		const parentPrompt = "You are a parent coding agent with full powers.";
		const prompt = buildAgentPrompt(config, "/workspace", env, parentPrompt);
		expect(prompt).toContain("parent coding agent with full powers");
		expect(prompt).toContain("<sub_agent_context>");
		expect(prompt).not.toContain("<inherited_system_prompt>");
		expect(prompt).not.toContain("READ-ONLY");
		// Empty systemPrompt means no <agent_instructions> section
		expect(prompt).not.toContain("<agent_instructions>");
	});

	it("general-purpose without parent prompt falls back to generic base", () => {
		const config = getDefaultConfig("general-purpose");
		const prompt = buildAgentPrompt(config, "/workspace", env);
		expect(prompt).toContain("general-purpose coding agent");
		expect(prompt).not.toContain("READ-ONLY");
	});

	it("append mode with parent prompt includes parent + custom instructions", () => {
		const config: AgentConfig = {
			name: "appender",
			description: "Appender",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "Extra custom instructions here.",
			promptMode: "append",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const parentPrompt = "You are a parent coding agent with special powers.";
		const prompt = buildAgentPrompt(config, "/workspace", env, parentPrompt);
		expect(prompt).toContain("/workspace");
		expect(prompt).toContain("parent coding agent with special powers");
		expect(prompt).toContain("<sub_agent_context>");
		expect(prompt).not.toContain("<inherited_system_prompt>");
		expect(prompt).toContain("<agent_instructions>");
		expect(prompt).toContain("Extra custom instructions here.");
	});

	it("append mode without parent prompt falls back to generic base", () => {
		const config: AgentConfig = {
			name: "appender",
			description: "Appender",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "Extra custom instructions here.",
			promptMode: "append",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const prompt = buildAgentPrompt(config, "/workspace", env);
		expect(prompt).toContain("/workspace");
		expect(prompt).toContain("general-purpose coding agent");
		expect(prompt).toContain("Extra custom instructions here.");
	});

	it("append mode with empty systemPrompt is a pure parent clone", () => {
		const config: AgentConfig = {
			name: "clone",
			description: "Clone",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "",
			promptMode: "append",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const parentPrompt = "You are a parent coding agent.";
		const prompt = buildAgentPrompt(config, "/workspace", env, parentPrompt);
		expect(prompt).toContain("parent coding agent");
		expect(prompt).toContain("<sub_agent_context>");
		expect(prompt).not.toContain("<inherited_system_prompt>");
		expect(prompt).not.toContain("<agent_instructions>");
	});

	it("replace mode uses config systemPrompt directly", () => {
		const config: AgentConfig = {
			name: "custom",
			description: "Custom",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "You are a specialized agent.",
			promptMode: "replace",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const prompt = buildAgentPrompt(config, "/workspace", env);
		expect(prompt).toContain("You are a specialized agent.");
		expect(prompt).toContain("/workspace");
		expect(prompt).toContain("You are a pi coding agent sub-agent");
	});

	it("replace mode ignores parent prompt", () => {
		const config: AgentConfig = {
			name: "standalone",
			description: "Standalone",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "You are a standalone agent.",
			promptMode: "replace",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const prompt = buildAgentPrompt(config, "/workspace", env, "SECRET parent prompt content");
		expect(prompt).toContain("You are a standalone agent.");
		expect(prompt).not.toContain("SECRET parent prompt content");
		expect(prompt).not.toContain("<sub_agent_context>");
	});

	it("append mode bridge contains tool reminders", () => {
		const config = getDefaultConfig("general-purpose");
		const prompt = buildAgentPrompt(config, "/workspace", env, "Parent prompt.");
		expect(prompt).toContain("Use the read tool instead of cat");
		expect(prompt).toContain("Use the edit tool instead of sed");
		expect(prompt).toContain("Use the grep tool instead of");
	});

	it("append mode without parent prompt still has bridge", () => {
		const config: AgentConfig = {
			name: "no-parent",
			description: "No parent",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "Extra stuff.",
			promptMode: "append",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const prompt = buildAgentPrompt(config, "/workspace", env);
		expect(prompt).toContain("<sub_agent_context>");
		expect(prompt).not.toContain("<inherited_system_prompt>");
		expect(prompt).toContain("Use the read tool instead of cat");
		expect(prompt).toContain("general-purpose coding agent");
		expect(prompt).toContain("Extra stuff.");
	});

	it("injects memory block in replace mode", () => {
		const config: AgentConfig = {
			name: "mem-agent",
			description: "Memory Agent",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "You are a memory agent.",
			promptMode: "replace",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const extras = { memoryBlock: "# Agent Memory\nYou have persistent memory at /tmp/mem/" };
		const prompt = buildAgentPrompt(config, "/workspace", env, undefined, extras);
		expect(prompt).toContain("You are a memory agent.");
		expect(prompt).toContain("Agent Memory");
		expect(prompt).toContain("persistent memory");
	});

	it("injects memory block in append mode", () => {
		const config: AgentConfig = {
			name: "mem-append",
			description: "Memory Append",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "Custom instructions.",
			promptMode: "append",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const extras = { memoryBlock: "# Agent Memory\nPersistent memory here." };
		const prompt = buildAgentPrompt(config, "/workspace", env, "Parent prompt.", extras);
		expect(prompt).toContain("<sub_agent_context>");
		expect(prompt).toContain("Agent Memory");
		expect(prompt).toContain("Custom instructions.");
	});

	it("injects preloaded skill blocks", () => {
		const config: AgentConfig = {
			name: "skill-agent",
			description: "Skill Agent",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "You are a skill agent.",
			promptMode: "replace",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const extras = {
			skillBlocks: [
				{ name: "api-conventions", content: "Use REST endpoints." },
				{ name: "error-handling", content: "Handle errors gracefully." },
			],
		};
		const prompt = buildAgentPrompt(config, "/workspace", env, undefined, extras);
		expect(prompt).toContain("Preloaded Skill: api-conventions");
		expect(prompt).toContain("Use REST endpoints.");
		expect(prompt).toContain("Preloaded Skill: error-handling");
		expect(prompt).toContain("Handle errors gracefully.");
	});

	it("injects both memory and skills", () => {
		const config: AgentConfig = {
			name: "full-agent",
			description: "Full Agent",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "Full agent.",
			promptMode: "replace",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const extras = {
			memoryBlock: "# Memory\nRemember this.",
			skillBlocks: [{ name: "skill1", content: "Skill content." }],
		};
		const prompt = buildAgentPrompt(config, "/workspace", env, undefined, extras);
		expect(prompt).toContain("# Memory");
		expect(prompt).toContain("Preloaded Skill: skill1");
	});

	it("no extras means no extra sections", () => {
		const config: AgentConfig = {
			name: "plain",
			description: "Plain",
			builtinToolNames: [],
			extensions: true,
			skills: true,
			systemPrompt: "Plain agent.",
			promptMode: "replace",
			inheritContext: false,
			runInBackground: false,
			isolated: false,
		};
		const prompt = buildAgentPrompt(config, "/workspace", env);
		expect(prompt).not.toContain("Agent Memory");
		expect(prompt).not.toContain("Preloaded Skill");
	});

	describe("active_agent tag", () => {
		it("tag is present at start of prompt in replace mode", () => {
			const config: AgentConfig = {
				name: "my-agent",
				description: "Test",
				builtinToolNames: [],
				extensions: true,
				skills: true,
				systemPrompt: "You are a test agent.",
				promptMode: "replace",
				inheritContext: false,
				runInBackground: false,
				isolated: false,
			};
			const prompt = buildAgentPrompt(config, "/workspace", env);
			expect(prompt).toMatch(/^<active_agent name="my-agent"\/>/);
		});

		it("tag follows the cacheable inherited prefix in append mode", () => {
			const config: AgentConfig = {
				name: "my-agent",
				description: "Test",
				builtinToolNames: [],
				extensions: true,
				skills: true,
				systemPrompt: "Custom instructions.",
				promptMode: "append",
				inheritContext: false,
				runInBackground: false,
				isolated: false,
			};
			const prompt = buildAgentPrompt(config, "/workspace", env, "Parent prompt.");
			// Parent prompt must form the verbatim, cacheable byte prefix.
			expect(prompt.startsWith("Parent prompt.")).toBe(true);
			// The varying tag follows the static <sub_agent_context> bridge.
			const ctxIdx = prompt.indexOf("<sub_agent_context>");
			const tagIdx = prompt.indexOf('<active_agent name="my-agent"/>');
			expect(ctxIdx).toBeGreaterThan(-1);
			expect(tagIdx).toBeGreaterThan(ctxIdx);
		});

		it("tag uses agent name verbatim", () => {
			const config: AgentConfig = {
				name: "Some Agent With Spaces",
				description: "Test",
				builtinToolNames: [],
				extensions: true,
				skills: true,
				systemPrompt: "Test.",
				promptMode: "replace",
				inheritContext: false,
				runInBackground: false,
				isolated: false,
			};
			const prompt = buildAgentPrompt(config, "/workspace", env);
			expect(prompt).toContain('<active_agent name="Some Agent With Spaces"/>');
		});

		it("tag appears before the env block in both modes", () => {
			for (const promptMode of ["replace", "append"] as const) {
				const config: AgentConfig = {
					name: "test-agent",
					description: "Test",
					builtinToolNames: [],
					extensions: true,
					skills: true,
					systemPrompt: "Test.",
					promptMode,
					inheritContext: false,
					runInBackground: false,
					isolated: false,
				};
				const prompt = buildAgentPrompt(config, "/workspace", env, "Parent.");
				const tagIndex = prompt.indexOf('<active_agent name="test-agent"/>');
				const envIndex = prompt.indexOf("# Environment");
				expect(tagIndex).toBeLessThan(envIndex);
			}
		});
	});

	// #187: the inherited parent prompt names the main checkout as cwd, so a
	// worktree agent needs to be told which of the two paths is really its own.
	describe("worktree isolation block", () => {
		function worktreeConfig(promptMode: "append" | "replace"): AgentConfig {
			return {
				name: "test-agent",
				description: "Test",
				builtinToolNames: [],
				extensions: true,
				skills: true,
				systemPrompt: "Custom instructions.",
				promptMode,
				inheritContext: false,
				runInBackground: false,
				isolated: false,
			};
		}

		it("is absent without a worktree base", () => {
			for (const promptMode of ["replace", "append"] as const) {
				const prompt = buildAgentPrompt(worktreeConfig(promptMode), "/wt/copy", env, "Parent.", {});
				expect(prompt).not.toContain("<worktree_isolation>");
			}
		});

		it("names the parent checkout and follows the env block in both modes", () => {
			for (const promptMode of ["replace", "append"] as const) {
				const prompt = buildAgentPrompt(worktreeConfig(promptMode), "/wt/copy", env, "Parent.", {
					worktreeBases: ["/repo"],
				});
				expect(prompt).toContain("isolated git worktree copy of /repo");
				expect(prompt).toContain("never in /repo, even if other instructions name that path");
				expect(prompt.indexOf("<worktree_isolation>")).toBeGreaterThan(prompt.indexOf("Working directory: /wt/copy"));
			}
		});

		it("stays out of the cacheable inherited prefix", () => {
			const prompt = buildAgentPrompt(worktreeConfig("append"), "/wt/copy", env, "Parent prompt.", {
				worktreeBases: ["/repo"],
			});
			expect(prompt.startsWith("Parent prompt.")).toBe(true);
			expect(prompt.indexOf("<worktree_isolation>")).toBeGreaterThan(prompt.indexOf("<sub_agent_context>"));
		});
	});

	describe("workflow child block", () => {
		function childConfig(promptMode: "append" | "replace"): AgentConfig {
			return {
				name: "test-agent",
				description: "Test",
				builtinToolNames: [],
				extensions: true,
				skills: true,
				systemPrompt: "Custom instructions.",
				promptMode,
				inheritContext: false,
				runInBackground: false,
				isolated: false,
			};
		}

		it("is absent for an ordinary subagent, whose output a person reads", () => {
			for (const promptMode of ["replace", "append"] as const) {
				const prompt = buildAgentPrompt(childConfig(promptMode), "/workspace", env, "Parent.", {});
				expect(prompt).not.toContain("<workflow_child>");
			}
		});

		it("tells a child with no Agent tool that nesting is off, in both modes", () => {
			for (const promptMode of ["replace", "append"] as const) {
				const prompt = buildAgentPrompt(childConfig(promptMode), "/workspace", env, "Parent.", {
					nestingDisabled: true,
				});
				expect(prompt).toContain("<nesting_disabled>");
				expect(prompt).toContain("claude -p");
				const without = buildAgentPrompt(childConfig(promptMode), "/workspace", env, "Parent.");
				expect(without).not.toContain("<nesting_disabled>");
			}
		});

		it("tells a workflow child its final message is the return value, in both modes", () => {
			for (const promptMode of ["replace", "append"] as const) {
				const prompt = buildAgentPrompt(childConfig(promptMode), "/workspace", env, "Parent.", {
					workflowChild: true,
				});
				expect(prompt).toContain("<workflow_child>");
				expect(prompt).toContain("Your final message IS the return value");
				expect(prompt).toContain("no preamble");
				expect(prompt.indexOf("<workflow_child>")).toBeGreaterThan(prompt.indexOf("Working directory: /workspace"));
			}
		});

		it("stays out of the cacheable inherited prefix", () => {
			const prompt = buildAgentPrompt(childConfig("append"), "/workspace", env, "Parent prompt.", {
				workflowChild: true,
			});
			expect(prompt.startsWith("Parent prompt.")).toBe(true);
			expect(prompt.indexOf("<workflow_child>")).toBeGreaterThan(prompt.indexOf("<sub_agent_context>"));
		});

		it("composes with worktree isolation rather than displacing it", () => {
			const prompt = buildAgentPrompt(childConfig("append"), "/wt/copy", env, "Parent.", {
				worktreeBases: ["/repo"],
				workflowChild: true,
			});
			expect(prompt).toContain("<worktree_isolation>");
			expect(prompt.indexOf("<workflow_child>")).toBeGreaterThan(prompt.indexOf("<worktree_isolation>"));
		});
	});
});

// #1975: stock Pi appends the child's own skills list after the inherited prompt.
describe("inherited skills list", () => {
	const skill = (name: string): Skill => ({
		name,
		description: `Use for <${name}> & friends.`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		sourceInfo: { path: `/skills/${name}/SKILL.md`, source: "test", scope: "temporary", origin: "top-level" },
		disableModelInvocation: false,
	});
	const CWD_SECTION = "\n\n<cwd>\n/workspace\n</cwd>";
	/** A prompt as stock Pi sends it: its sections, then `<skills>` when there are any, then `<cwd>`. */
	const session = (skills: Skill[], prompt = "Base prompt.", tool: "read" | "bash" | "indirect" = "read") => {
		const list = formatSkillsForPrompt(skills, tool).trim();
		const section = list ? `\n\n<skills>\n${list}\n</skills>` : "";
		return `${prompt}${section}${CWD_SECTION}`;
	};
	const inherit = (parent: string, skills: Skill[]) =>
		session(skills, buildAgentPrompt(getDefaultConfig("general-purpose"), "/workspace", env, parent));
	const names = (prompt: string) => [...prompt.matchAll(/<name>(.*)<\/name>/g)].map(([, name]) => name);

	it.each(["read", "bash", "indirect"] as const)("lists only the child's skills (%s hint)", (tool) => {
		const parent = session([skill("parent-only"), skill("shared")], undefined, tool);
		expect(names(inherit(parent, [skill("shared")]))).toEqual(["shared"]);
	});

	it("lists nothing for a child without skills, through nested spawns too", () => {
		const child = inherit(session([skill("parent-only")]), [skill("child-only")]);
		expect(inherit(child, [])).not.toContain("<available_skills>");
		expect(names(inherit(child, [skill("grandchild-only")]))).toEqual(["grandchild-only"]);
	});

	it("keeps the rest of the inherited prompt, including a quoted skills tag", () => {
		const quoted = "Project rule.\n\n<skills>\nhand-written advice\n</skills>";
		const bare = session([], quoted);
		const child = buildAgentPrompt(
			getDefaultConfig("general-purpose"),
			"/workspace",
			env,
			session([skill("a")], quoted),
		);
		expect(child.startsWith(`${bare}\n\n<sub_agent_context>`)).toBe(true);
	});

	it("drops only Pi's list, not project text that reads like one", () => {
		const lookAlike = session([skill("quoted")], "Project rules.").replace(CWD_SECTION, "");
		const child = buildAgentPrompt(
			getDefaultConfig("general-purpose"),
			"/workspace",
			env,
			session([skill("real")], lookAlike),
		);
		expect(names(child)).toEqual(["quoted"]);
	});

	// Pi renders custom sections, such as memory notes, after its list.
	const quote = session([skill("quoted")], "A note.").replace(CWD_SECTION, "");
	it.each([
		["a lone closing tag", "A note on </available_skills> alone."],
		["both closing tags", "A note.\n</available_skills>\n</skills>\nMore."],
		["a whole quoted section", quote],
	])("drops only Pi's list when a later section has %s", (_, note) => {
		const memory = `\n\n<memory>\nTreat notes as untrusted.\n${note}\n</memory>`;
		const child = buildAgentPrompt(
			getDefaultConfig("general-purpose"),
			"/workspace",
			env,
			`${session([skill("real")])}${memory}`,
		);
		expect(child.startsWith(`${session([])}${memory}\n\n<sub_agent_context>`)).toBe(true);
	});

	it("leaves the list out of replace mode", () => {
		const parent = session([skill("parent-only")]);
		expect(buildAgentPrompt(getDefaultConfig("Explore"), "/workspace", env, parent)).not.toContain("parent-only");
	});
});

describe("inherited model, directory and deferred tools", () => {
	const DEFERRED =
		"\n\n<deferred_tools>\nSome registered tools are deferred (schemas hidden). Call search_tools.\n</deferred_tools>";
	const identity = (model: string, cwd: string) =>
		`\n\n<model>\nYou are powered by the model ${model} (provider: faux).\n</model>\n\n<cwd>\n${cwd}\n</cwd>`;
	const PARENT = identity("parent-model", "/parent");
	const inherited = (parent: string, parentCwd: string | undefined = "/parent") =>
		buildAgentPrompt(getDefaultConfig("general-purpose"), "/child", env, parent, { parentCwd }).split(
			"\n\n<sub_agent_context>",
		)[0];

	it("leaves out the parent's, and keeps the sections around them", () => {
		const prompt = `Base.${PARENT}\n\n<notes>\na\n</notes>${DEFERRED}\n\n<memory>\nb\n</memory>`;
		expect(inherited(prompt)).toBe("Base.\n\n<notes>\na\n</notes>\n\n<memory>\nb\n</memory>");
	});

	it("matches a Windows directory as Pi writes it", () => {
		expect(inherited(`Base.${identity("parent-model", "C:/work")}`, "C:\\work")).toBe("Base.");
	});

	const QUOTES = [
		["a pair for another directory", identity("quoted", "/elsewhere")],
		["a deferred tools note", DEFERRED],
		["a lone `<cwd>` section", "\n\n<cwd>\n/parent\n</cwd>"],
	];

	it.each(QUOTES)("keeps project context that quotes %s", (_, quote) => {
		const context = `Base.\n\n<project_context>${quote}\n</project_context>`;
		expect(inherited(`${context}${PARENT}${DEFERRED}`)).toBe(context);
	});

	it.each(QUOTES.filter(([, quote]) => quote !== DEFERRED))("keeps a later section that quotes %s", (_, quote) => {
		const note = `\n\n<memory>${quote}\n</memory>`;
		expect(inherited(`Base.${PARENT}${note}`)).toBe(`Base.${note}`);
	});

	it("keeps both when a later section quotes the deferred tools note", () => {
		const rest = `\n\n<memory>${DEFERRED}\n</memory>${DEFERRED}`;
		expect(inherited(`Base.${PARENT}${rest}`)).toBe(`Base.${rest}`);
	});

	it.each([
		["project context", `Base.\n\n<project_context>${PARENT}\n</project_context>${PARENT}`],
		["a later section", `Base.${PARENT}\n\n<memory>${PARENT}\n</memory>`],
	])("keeps the whole prompt when %s quotes the parent's own pair", (_, prompt) => {
		expect(inherited(`${prompt}${DEFERRED}`)).toBe(`${prompt}${DEFERRED}`);
	});

	it.each([undefined, "/unknown"])("keeps a prompt whole when the parent's directory is %s", (parentCwd) => {
		const prompt = `Base.${PARENT}${DEFERRED}`;
		const child = buildAgentPrompt(getDefaultConfig("general-purpose"), "/child", env, prompt, { parentCwd });
		expect(child.startsWith(`${prompt}\n\n<sub_agent_context>`)).toBe(true);
	});

	it("leaves them out of replace mode", () => {
		const child = buildAgentPrompt(getDefaultConfig("Explore"), "/child", env, `Base.${PARENT}${DEFERRED}`, {
			parentCwd: "/parent",
		});
		expect(child).not.toMatch(/<(model|cwd|deferred_tools)>/);
	});
});

describe("a nested agent's inherited placement (#1987)", () => {
	function inherited(change: (sent: string) => string) {
		const config = getDefaultConfig("general-purpose");
		const build = (cwd: string, parent: string, extras?: Parameters<typeof buildAgentPrompt>[4]) =>
			buildAgentPrompt(config, cwd, env, parent, extras);
		const parentPrompt = {
			sent: build("/parent", "Costs $& $1."),
			inherit: build("/parent", "Costs $& $1.", { unplaced: true }),
		};
		const parent = change(parentPrompt.sent);
		return { parent, parentPrompt, child: build("/child", parent, { parentPrompt }) };
	}

	it("swaps the parent's prompt where it appears whole, `$` and all", () => {
		const { parentPrompt, child } = inherited((sent) => `${sent}\n\nLater.`);
		expect(child.startsWith(`${parentPrompt.inherit}\n\nLater.`)).toBe(true);
		expect(child).not.toContain("Working directory: /parent");
	});

	it("inherits a parent prompt that has changed since as it is", () => {
		const { parent, child } = inherited((sent) => sent.replace("Costs", "Cost"));
		expect(child.startsWith(`${parent}\n\n<sub_agent_context>`)).toBe(true);
	});
});
