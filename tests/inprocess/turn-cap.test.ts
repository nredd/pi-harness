/** The real child loop reaches its cap without issuing an unauthorized report turn. */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { nextEvent, toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, fauxToolCall, getMessageText, type Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agentStack, ask, closeAgentStack, jsonFile, type Step } from "./agents-support.ts";
import { isolateStackHome, loadThirdParty } from "./support.ts";

let home: Awaited<ReturnType<typeof isolateStackHome>>;
let h: Harness;
beforeAll(async () => {
	home = await isolateStackHome();
	jsonFile(join(home.root, "agent/deferred-tools.json"), {
		alwaysActive: ["Agent", "bash", "get_subagent_result"],
		neverDefer: ["Agent", "bash", "get_subagent_result"],
	});
	h = await agentStack(home.root, {
		subagents: { defaultMaxTurns: 9 },
		// Tiny retention makes even a short child history compactable, so recovery would send a summary request.
		settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 } },
		factories: [await loadThirdParty("deferred")],
		packages: [fileURLToPath(new URL("./", import.meta.resolve("pi-deferred-context-engine")))],
	});
});
afterAll(async () => {
	if (h) await closeAgentStack(h);
	await home.cleanup();
});

it.each([
	...[undefined, 40, 99].map((maxTurns) => ({ type: "Explore", maxTurns, cap: 12 })),
	{ type: "Explore", maxTurns: 1, cap: 1 },
	{ type: "Explore", maxTurns: 3, cap: 3 },
	{ type: "general-purpose", maxTurns: undefined, cap: 9 },
])(
	"Agent gives $type a $cap-turn cap with project default 9 and caller max_turns=$maxTurns",
	async ({ type, maxTurns, cap }) => {
		const tool = type === "Explore" ? "ls" : "bash";
		const args: Record<string, string> = tool === "ls" ? { path: home.root } : { command: "echo loop" };
		const schemas: string[][] = [];
		const steeringSeen: number[] = [];
		const steps: Step[] = Array.from({ length: cap + 5 }, (_, index) => (ctx) => {
			if (ctx.messages.some((message) => getMessageText(message).includes("You have reached your turn limit"))) {
				steeringSeen.push(index + 1);
			}
			schemas.push(getCurrentTools(ctx.messages).map((t) => t.name));
			return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
		});
		await ask(h, type, steps, { max_turns: maxTurns }, "incomplete");
		expect(schemas).toHaveLength(cap + 5);
		expect(steeringSeen[0]).toBe(cap + 1);
		for (const allowed of schemas) expect(allowed).toContain(tool);
	},
);

/** The capped foreground `Agent` call every provider-error case exercises. */
function cappedAgentArgs() {
	return {
		subagent_type: "Explore",
		description: "bounded search",
		prompt: "work",
		model: `${h.getModel().provider}/${h.getModel().id}`,
		max_turns: 1,
		run_in_background: false,
	};
}

/** The newest completed `Agent` tool event. */
function lastAgentResult() {
	return h
		.eventsOfType("tool_execution_end")
		.filter((event) => event.toolName === "Agent")
		.at(-1);
}

/** Run one finished child and return its id, so a later call can resume it. */
async function seedResumableAgent(): Promise<string> {
	await ask(h, "Explore", [fauxAssistantMessage("first answer")], { max_turns: 1 });
	const id = (lastAgentResult()?.result.details as { agentId?: string } | undefined)?.agentId;
	if (!id) throw new Error("Missing resumable agent id");
	return id;
}

it.each([
	{ mode: "spawn", graceTurn: 1 },
	{ mode: "resume", graceTurn: 1 },
	{ mode: "spawn", graceTurn: 5 },
	{ mode: "resume", graceTurn: 5 },
])("surfaces the provider error on grace turn $graceTurn of $mode", async ({ mode, graceTurn }) => {
	const args = cappedAgentArgs();
	const lastResult = lastAgentResult;
	const resume = mode === "resume" ? await seedResumableAgent() : undefined;
	const diagnostic = "Fixture provider disconnected";
	h.setResponses([
		toolCall("Agent", { ...args, ...(resume ? { resume } : {}) }),
		...Array.from({ length: graceTurn }, () =>
			fauxAssistantMessage([fauxToolCall("ls", { path: home.root })], { stopReason: "toolUse" }),
		),
		(ctx) => {
			expect(ctx.messages.some((message) => getMessageText(message).includes("You have reached your turn limit"))).toBe(
				true,
			);
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: diagnostic });
		},
		fauxAssistantMessage("PARENT DONE"),
	]);
	await h.session.prompt(`check ${mode} diagnostic`);
	const result = lastResult()?.result;
	if (!result) throw new Error("Missing Agent completion");
	expect(result.details).toMatchObject({ status: "error" });
	expect(getMessageText(result)).toContain(diagnostic);
	expect(h.session.getLastAssistantText()).toBe("PARENT DONE");
});

it.each(["spawn", "resume"] as const)(
	"keeps a retryable provider error on the last grace turn of %s and sends no extra request",
	async (mode) => {
		const args = cappedAgentArgs();
		const lastResult = lastAgentResult;
		const resume = mode === "resume" ? await seedResumableAgent() : undefined;
		let extraRequests = 0;
		h.setResponses([
			toolCall("Agent", { ...args, ...(resume ? { resume } : {}) }),
			...Array.from({ length: 5 }, () =>
				fauxAssistantMessage([fauxToolCall("ls", { path: home.root })], { stopReason: "toolUse" }),
			),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded" }),
			(ctx) => {
				// Only the child lacks the `Agent` tool; the parent's own turn follows the tool result.
				const parent = getCurrentTools(ctx.messages).some((tool) => tool.name === "Agent");
				if (!parent) extraRequests++;
				return fauxAssistantMessage(parent ? "PARENT DONE" : "RETRY ANSWER");
			},
			fauxAssistantMessage("PARENT DONE"),
		]);
		await h.session.prompt(`check retryable ${mode}`);
		const result = lastResult()?.result;
		if (!result) throw new Error("Missing Agent completion");
		expect(result.details).toMatchObject({ status: "error" });
		expect(getMessageText(result)).toContain("529 overloaded");
		expect(extraRequests).toBe(0);
	},
);

it.each(["spawn", "resume"] as const)(
	"sends no recovery request after a recoverable length stop on the hard-limit turn of %s",
	async (mode) => {
		const args = cappedAgentArgs();
		const lastResult = lastAgentResult;
		const resume = mode === "resume" ? await seedResumableAgent() : undefined;
		let childRequestsAfterLimit = 0;
		h.setResponses([
			toolCall("Agent", { ...args, ...(resume ? { resume } : {}) }),
			...Array.from({ length: 5 }, () =>
				fauxAssistantMessage([fauxToolCall("ls", { path: home.root })], { stopReason: "toolUse" }),
			),
			// Output 0 is below the model's output limit, so core treats this length stop as recoverable.
			fauxAssistantMessage("", { stopReason: "length" }),
			...Array.from({ length: 3 }, () => (ctx: { messages: Parameters<typeof getCurrentTools>[0] }) => {
				const parent = getCurrentTools(ctx.messages).some((tool) => tool.name === "Agent");
				if (!parent) childRequestsAfterLimit++;
				return fauxAssistantMessage(parent ? "PARENT DONE" : "RECOVERY");
			}),
		]);
		await h.session.prompt(`check length ${mode}`);
		const result = lastResult()?.result;
		if (!result) throw new Error("Missing Agent completion");
		expect(result.details).toMatchObject({ status: "error" });
		expect(getMessageText(result)).toContain("output token limit");
		expect(childRequestsAfterLimit).toBe(0);
	},
);

it("settles a clean answer on the last grace turn without a hard abort", async () => {
	const status = "steered";
	const text = "LAST GRACE ANSWER";
	const final = () => fauxAssistantMessage(text);
	const steps: Step[] = [
		...Array.from({ length: 5 }, () =>
			fauxAssistantMessage([fauxToolCall("ls", { path: home.root })], { stopReason: "toolUse" }),
		),
		final,
	];
	h.setResponses([
		toolCall("Agent", {
			subagent_type: "Explore",
			description: "bounded search",
			prompt: "work",
			model: `${h.getModel().provider}/${h.getModel().id}`,
			max_turns: 1,
			run_in_background: false,
		}),
		...steps,
		fauxAssistantMessage("PARENT DONE"),
	]);
	await h.session.prompt("check terminal last grace");
	const result = h
		.eventsOfType("tool_execution_end")
		.filter((event) => event.toolName === "Agent")
		.at(-1)?.result;
	if (!result) throw new Error("Missing Agent completion");
	expect(result.details).toMatchObject({ status });
	expect(getMessageText(result)).toContain(text);
	expect(getMessageText(result)).not.toContain("aborted at the turn limit");
});

it("clips an Explore notice but keeps its head, tail and full-result pointer", async () => {
	const body = `src/first.ts:1 ${"x".repeat(6_000)} src/last.ts:9`;
	const response: Step = (ctx) =>
		fauxAssistantMessage(getCurrentTools(ctx.messages).some((tool) => tool.name === "Agent") ? "PARENT DONE" : body);
	let notice = "";
	const settled = nextEvent(h, (event) => {
		if (
			event.type === "message_end" &&
			event.message.role === "custom" &&
			event.message.customType === "subagent-notification"
		) {
			notice = getMessageText(event.message);
		}
		return notice !== "" && event.type === "agent_settled";
	});
	h.setResponses([
		toolCall("Agent", {
			subagent_type: "Explore",
			description: "bounded search",
			prompt: "quick search",
			model: `${h.getModel().provider}/${h.getModel().id}`,
			run_in_background: true,
		}),
		response,
		response,
		response,
	]);
	await h.session.prompt("search in background");
	await settled;
	expect(notice).toContain("src/first.ts:1");
	expect(notice).toContain("src/last.ts:9");
	expect(notice).toContain("truncated:");
	expect(notice).toContain("use get_subagent_result for full output");
	const carried = notice.slice(notice.indexOf("<result>") + 8, notice.indexOf("</result>"));
	expect(carried.replace(/\n\.\.\.\(truncated[^\n]*\n/, "")).toHaveLength(4_000);
	const spawned = h
		.eventsOfType("tool_execution_end")
		.filter((event) => event.toolName === "Agent")
		.at(-1);
	const details = spawned?.result.details as { agentId: string };
	h.setResponses([
		toolCall("get_subagent_result", { agent_id: details.agentId }),
		fauxAssistantMessage("FULL RESULT READ"),
	]);
	await h.session.prompt("read the unclipped result");
	const read = h
		.eventsOfType("tool_execution_end")
		.filter((event) => event.toolName === "get_subagent_result")
		.at(-1);
	if (!read) throw new Error("Missing get_subagent_result completion");
	expect(read.isError).toBe(false);
	expect(getMessageText(read.result)).toContain(body);
});

it("does not issue a final report request that could regain deferred tools", async () => {
	const schemas: string[][] = [];
	const steps: Step[] = Array.from({ length: 7 }, (_, index) => (ctx) => {
		schemas.push(getCurrentTools(ctx.messages).map((t) => t.name));
		const tool =
			index === 0
				? fauxToolCall("search_tools", { query: "git status", kind: "tool" })
				: fauxToolCall("bash", { command: "echo loop" });
		return fauxAssistantMessage([{ type: "text", text: "Now let me check one more thing" }, tool], {
			stopReason: "toolUse",
		});
	});
	await ask(h, "general-purpose", steps, { max_turns: 2 }, "incomplete");
	expect(schemas).toHaveLength(7);
	for (const allowed of schemas) expect(allowed).toContain("bash");
	// The next scripted response belongs to the parent, not an eighth child request.
	expect(h.session.getLastAssistantText()).toBe("PARENT DONE");
});
