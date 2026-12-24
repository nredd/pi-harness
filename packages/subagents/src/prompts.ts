/**
 * prompts.ts — System prompt builder for agents.
 */

import { PLAN_MODE_CHILD_PROMPT } from "./plan-mode-children.ts";
import type { AgentConfig, EnvInfo } from "./types.ts";

/** Extra sections to inject into the system prompt (memory, skills, etc.). */
export interface PromptExtras {
	/** Persistent memory content to inject (first 200 lines of MEMORY.md + instructions). */
	memoryBlock?: string;
	/** Preloaded skill contents to inject. */
	skillBlocks?: { name: string; content: string }[];
	/**
	 * Parent directory the worktree copy was created from. Set only for
	 * `isolation: "worktree"` spawns — triggers the block that tells the agent
	 * to stay in the copy.
	 */
	worktreeBase?: string;
	/** What `worktreeBase` is itself a copy of, and so on: named as off limits too (#1987). */
	outerWorktreeBases?: string[];
	/**
	 * The parent session's directory, from its context. It tells which `<cwd>` in the inherited prompt is Pi's,
	 * so that one is left out along with `<model>`. Without it they and the deferred tools note stay.
	 */
	parentCwd?: string;
	/** Set when the parent was planning at spawn: the child is told it plans too (#437). */
	planMode?: boolean;
	/** For a nested agent: what its parent was sent, and what of it to inherit (#1987). */
	parentPrompt?: ParentPrompt;
	/**
	 * Leave out what places this agent: its name, directory, worktree and memory. Set only to build what its own
	 * nested agents inherit.
	 */
	unplaced?: boolean;
	/**
	 * Set only for a workflow's own children, and only when they have no
	 * `StructuredOutput` tool to answer through.
	 *
	 * A workflow child's final text is not read by a human — it is the value
	 * `agent()` resolves to, and the script interpolates it straight into the
	 * next stage's prompt. Without this, children answer the way every other
	 * subagent does (a report addressed to a reader), and the padding becomes
	 * input tokens for the stage downstream. Claude Code's `Workflow` tool
	 * documents this contract to the script-writing model; this is the end of it
	 * that makes the documentation true.
	 *
	 * Deliberately NOT applied to every subagent. In pi an ordinary agent's
	 * output IS read by a human — through FleetView, the conversation viewer and
	 * `get_subagent_result` — so terse raw data would be the wrong answer there.
	 */
	workflowChild?: boolean;
	/**
	 * Set when the agent lists `allowed_subagents` but got no `Agent` tool (depth
	 * cap, isolation, `disallowed_tools`). Without the line it reads the missing tool as a fault and
	 * emulates one, e.g. by shelling out to `claude -p`, which escapes the depth
	 * cap, quota admission and usage reporting.
	 */
	nestingDisabled?: boolean;
}

/**
 * A prompt as its agent was sent it, and the same prompt built without the lines that place that agent. Both come
 * from {@link buildAgentPrompt}, so nothing has to be recognised: {@link sent} is swapped for {@link inherit} only
 * where it appears whole. Anywhere else the parent's prompt is inherited as it is.
 */
export interface ParentPrompt {
	sent: string;
	inherit: string;
	/**
	 * The parent's `worktreeBase` and `outerWorktreeBases`. A child without a worktree of its own runs in the parent's,
	 * and a child with one still has to stay out of these.
	 */
	worktreeBases?: string[];
}

/**
 * Stock Pi's `<skills>` section. Pi appends the child's own after this prompt, so an inherited one is a second
 * copy, or lists skills the child doesn't have. Pi's is told from text that quotes one by what follows it,
 * `<model>` or `<cwd>`, and project context, which comes before it, loses to the later match. Descriptions are
 * XML-escaped, so none can hold these tags.
 * It is still a text match: if a later section quotes the closing tags with the `<model>` or `<cwd>` line after
 * them, Pi's list stays. A whole quoted section followed by that line is dropped instead, even when the parent
 * has no list.
 */
const SKILLS_SECTION =
	/\n\n<skills>\nThe following skills provide specialized instructions(?:(?!<skills>|<\/available_skills>)[\s\S])*?<\/available_skills>\n<\/skills>(?=\n\n<(?:model|cwd)>\n)(?![\s\S]*<\/skills>\n\n<(?:model|cwd)>\n)/;

/**
 * Stock Pi's `<model>` and `<cwd>` sections, in that order. Pi appends the child's own after this prompt, so an
 * inherited pair names a second model and directory. It is still a text match, so it only drops a pair naming the
 * parent's directory, and only when there is exactly one. A quote of such a pair then keeps both.
 */
const MODEL_AND_CWD_SECTIONS =
	/\n\n<model>\nYou are powered by the model [^\n]*\n<\/model>\n\n<cwd>\n([^\n]*)\n<\/cwd>/g;

/**
 * `@nredd/pi-deferred-context-engine`'s section. A child that defers tools gets its own, and one without the
 * extension has none to search for. It is only looked for after Pi's pair, and only dropped when there is
 * exactly one. A later section quoting it then keeps both, but if the parent has none of its own, the quote is
 * what goes.
 */
const DEFERRED_TOOLS_SECTION = /\n\n<deferred_tools>\nSome registered tools are deferred [^\n]*\n<\/deferred_tools>/g;

/** Leave out of a parent's prompt the model, directory, skills and deferred tools that the child's says itself. */
export function inheritedPrompt(parentSystemPrompt: string, parentCwd: string | undefined): string {
	// The skills list is found by the `<model>` or `<cwd>` after it, so it goes first.
	const prompt = parentSystemPrompt.replace(SKILLS_SECTION, "");
	const cwd = parentCwd?.replaceAll("\\", "/");
	const [pair, ...quotes] = [...prompt.matchAll(MODEL_AND_CWD_SECTIONS)].filter((match) => match[1] === cwd);
	if (!pair || quotes.length > 0) return prompt;
	const after = prompt.slice(pair.index + pair[0].length);
	const notes = after.match(DEFERRED_TOOLS_SECTION);
	return prompt.slice(0, pair.index) + (notes?.length === 1 ? after.replace(notes[0], "") : after);
}

/**
 * Build the system prompt for an agent from its config.
 *
 * - "replace" mode: env header + config.systemPrompt (full control, no parent identity)
 * - "append" mode: parent system prompt + sub-agent context + env header + config.systemPrompt
 * - "append" with empty systemPrompt: pure parent clone
 *
 * Both modes include an `<active_agent name="${config.name}"/>` tag so downstream
 * extensions (e.g. permission/policy systems) can resolve per-agent policy
 * inside the child session by parsing the system prompt. In replace mode the tag
 * is prepended; in append mode it follows the shared inherited content, which
 * sibling spawns can then reuse from the provider cache.
 *
 * @param parentSystemPrompt  The parent agent's effective system prompt (for append mode; without its skills list, model, directory
 * and deferred tools note).
 * @param extras  Optional extra sections to inject (memory, preloaded skills).
 */
export function buildAgentPrompt(
	config: AgentConfig,
	cwd: string,
	env: EnvInfo,
	parentSystemPrompt?: string,
	extras?: PromptExtras,
): string {
	const activeAgentTag = `<active_agent name="${config.name}"/>\n\n`;

	const envBlock = `# Environment
Working directory: ${cwd}
${env.isGitRepo ? `Git repository: yes\nBranch: ${env.branch}` : "Not a git repository"}
Platform: ${env.platform}`;

	// A worktree agent is told its cwd twice: by the env block above (the copy)
	// and by whatever names the main checkout — the inherited parent prompt in
	// append mode, or the task prompt in either mode. It follows the latter and
	// works in the shared tree (#187), so resolve the contradiction explicitly.
	const offLimits = [extras?.worktreeBase, ...(extras?.outerWorktreeBases ?? [])].join(" or ");
	const worktreeBlock = extras?.worktreeBase
		? `\n\n<worktree_isolation>
Your working directory is an isolated git worktree copy of ${extras.worktreeBase}.
Work only inside it — never in ${offLimits}, even if other instructions name that path as your working directory.
</worktree_isolation>`
		: "";

	// The script, not a person, reads what this child returns — see
	// `PromptExtras.workflowChild` for why only workflow children get this.
	const workflowBlock = extras?.workflowChild
		? `\n\n<workflow_child>
Your final message IS the return value of this task. A workflow script captures it and passes it to the next stage; no person reads it.
Return only the answer, in exactly the shape the prompt asks for — no preamble, no summary of what you did, no offer to continue.
</workflow_child>`
		: "";

	const planModeBlock = extras?.planMode ? `\n\n${PLAN_MODE_CHILD_PROMPT}` : "";

	const nestingBlock = extras?.nestingDisabled
		? `\n\n<nesting_disabled>
Nested subagents are disabled for this session, so you have no Agent tool. Do the work yourself, inline.
Do not emulate subagents by running another agent CLI (e.g. \`claude -p\`) from bash.
</nesting_disabled>`
		: "";

	// Build optional extras suffix
	const extraSections: string[] = [];
	if (extras?.memoryBlock && !extras.unplaced) {
		extraSections.push(extras.memoryBlock);
	}
	if (extras?.skillBlocks?.length) {
		for (const skill of extras.skillBlocks) {
			extraSections.push(`\n# Preloaded Skill: ${skill.name}\n${skill.content}`);
		}
	}
	const extrasSuffix = extraSections.length > 0 ? `\n\n${extraSections.join("\n")}` : "";

	if (config.promptMode === "append") {
		const parent = extras?.parentPrompt;
		const raw = parentSystemPrompt ?? "";
		// A function, so `$` in the prompt is not read as a replacement pattern.
		const unplacedParent = parent ? raw.replace(parent.sent, () => parent.inherit) : raw;
		const identity = inheritedPrompt(unplacedParent, extras?.parentCwd) || genericBase;

		const bridge = `<sub_agent_context>
You are operating as a sub-agent invoked to handle a specific task.
- Use the read tool instead of cat/head/tail
- Use the edit tool instead of sed/awk
- Use the write tool instead of echo/heredoc
- Use the find tool instead of bash find/ls for file search
- Use the grep tool instead of bash grep/rg for content search
- Make independent tool calls in parallel
- Use absolute file paths
- Do not use emojis
- Be concise but complete
</sub_agent_context>`;

		const customSection = config.systemPrompt?.trim()
			? `\n\n<agent_instructions>\n${config.systemPrompt}\n</agent_instructions>`
			: "";

		// Place shared/stable content first so the LLM's KV cache can reuse the
		// inherited prefix across all subagent invocations. The parent prompt has
		// no wrapper tag, and the <active_agent> tag and env block vary per call,
		// so they follow it.
		return (
			identity +
			"\n\n" +
			bridge +
			(extras?.unplaced ? "" : `\n\n${activeAgentTag}${envBlock}${worktreeBlock}`) +
			planModeBlock +
			workflowBlock +
			nestingBlock +
			customSection +
			extrasSuffix
		);
	}

	// "replace" mode — env header + the config's full system prompt
	const replaceHeader = `You are a pi coding agent sub-agent.
You have been invoked to handle a specific task autonomously.`;

	return (
		(extras?.unplaced ? "" : activeAgentTag) +
		replaceHeader +
		(extras?.unplaced ? "" : `\n\n${envBlock}${worktreeBlock}`) +
		planModeBlock +
		workflowBlock +
		nestingBlock +
		"\n\n" +
		config.systemPrompt +
		extrasSuffix
	);
}

/** Fallback base prompt when parent system prompt is unavailable in append mode. */
const genericBase = `# Role
You are a general-purpose coding agent for complex, multi-step tasks.
You have full access to read, write, edit files, and execute commands.
Do what has been asked; nothing more, nothing less.`;
