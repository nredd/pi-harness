import assert from "node:assert/strict";
import type { MarkdownTransformContext } from "@earendil-works/pi-coding-agent";
import { beforeEach, test } from "vitest";
import { createDefaultConfig, setConfig, setThinkingMode, setVerbosity } from "../src/config.ts";
import { createRuntime, withRuntime } from "../src/runtime.ts";
import {
	compactThinkingMarkdown,
	extractThinkingHeadline,
	registerThinkingEvents,
	syncThinkingUi,
	type ThinkingEventContext,
	type ThinkingHost,
} from "../src/thinking.ts";

const mdCtx: MarkdownTransformContext = {
	messageType: "assistant-thinking",
	isStreaming: false,
	availableWidth: 80,
};

beforeEach(() => {
	setConfig(createDefaultConfig());
});

test("syncThinkingUi sets empty label in compact mode and resets in native or high verbosity", () => {
	const labels: (string | undefined)[] = [];
	const ui = {
		setHiddenThinkingLabel(label?: string) {
			labels.push(label);
		},
	};

	syncThinkingUi(ui);
	assert.deepEqual(labels, [""]);

	setThinkingMode("native");
	syncThinkingUi(ui);
	assert.deepEqual(labels, ["", undefined]);

	setThinkingMode("compact");
	setVerbosity("high");
	syncThinkingUi(ui);
	assert.deepEqual(labels, ["", undefined, undefined]);

	setVerbosity("low");
	syncThinkingUi(ui);
	assert.deepEqual(labels, ["", undefined, undefined, ""]);

	// Safe when the host UI omits setHiddenThinkingLabel.
	syncThinkingUi({});
});

test("extractThinkingHeadline prefers latest **Heading**, strips markdown, skips redacted, and truncates", () => {
	assert.equal(extractThinkingHeadline(""), undefined);
	assert.equal(extractThinkingHeadline("   \n\n  "), undefined);
	assert.equal(extractThinkingHeadline("[Reasoning redacted]"), undefined);
	assert.equal(extractThinkingHeadline("**[Reasoning redacted]**"), undefined);
	assert.equal(extractThinkingHeadline("**   **"), undefined);
	assert.equal(extractThinkingHeadline("***"), undefined);

	assert.equal(extractThinkingHeadline("**Inspecting `src/config.ts`**\n\n**Updating tests**"), "Updating tests");
	assert.equal(extractThinkingHeadline("**Planning the fix**\n\n[Reasoning redacted]"), "Planning the fix");
	assert.equal(
		extractThinkingHeadline("## Checking [docs](https://example.com) in `src/config.ts`. Next sentence."),
		"Checking docs in src/config.ts.",
	);
	assert.equal(
		extractThinkingHeadline("Check `get_subagent_result` in test_doctor.py with _italic_ and __bold__."),
		"Check get_subagent_result in test_doctor.py with italic and bold.",
	);
	assert.equal(
		extractThinkingHeadline("- First bullet without punctuation\nsecond line"),
		"First bullet without punctuation",
	);
	assert.equal(extractThinkingHeadline("**Heading**\r\n\r\nPlain body"), "Plain body");
	assert.equal(
		extractThinkingHeadline("A very long thinking headline that must truncate cleanly", 16),
		"A very long thi…",
	);
});

test("registerThinkingEvents updates, dedupes, isolates, and resets working headlines", () => {
	const handlers = new Map<string, ((payload: unknown, ctx: ThinkingEventContext) => void)[]>();
	const host: ThinkingHost = {
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	};
	const runtime = createRuntime(createDefaultConfig());
	const emit = (event: string, payload: unknown, ctx: ThinkingEventContext) => {
		withRuntime(runtime, () => {
			for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
		});
	};

	registerThinkingEvents(host);

	const working: (string | undefined)[] = [];
	const ui = {
		setWorkingMessage(message?: string) {
			working.push(message);
		},
	};
	const ctx: ThinkingEventContext = { hasUI: true, ui };

	// Headless sessions are ignored completely.
	emit(
		"message_update",
		{
			assistantMessageEvent: { type: "thinking_delta" },
			message: { role: "assistant", content: [{ type: "thinking", thinking: "**Hidden**" }] },
		},
		{ hasUI: false, ui },
	);
	emit("message_end", {}, { hasUI: false, ui });
	assert.deepEqual(working, []);

	// Non-thinking / malformed events without prior headline are no-ops.
	emit("message_update", null, ctx);
	emit("message_update", { assistantMessageEvent: { type: "start" } }, ctx);
	emit("message_update", { assistantMessageEvent: { type: "thinking_start" }, message: { role: "assistant" } }, ctx);
	emit("message_end", {}, ctx);
	assert.deepEqual(working, []);

	// Streaming thinking sets headline and deduplicates identical updates.
	const thinkingPayload = {
		assistantMessageEvent: { type: "thinking_delta" },
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "   " },
				{ type: "thinking", thinking: "   " },
				{ type: "thinking", thinking: "**Checking config**" },
			],
		},
	};
	emit("message_update", thinkingPayload, ctx);
	emit("message_update", thinkingPayload, ctx);
	assert.deepEqual(working, ["Checking config"]);

	// Redacted-only update does not overwrite or crash.
	emit(
		"message_update",
		{
			assistantMessageEvent: { type: "thinking_delta" },
			message: { role: "assistant", content: [{ type: "thinking", thinking: "[Reasoning redacted]" }] },
		},
		ctx,
	);
	assert.deepEqual(working, ["Checking config"]);

	// Partial message on assistantMessageEvent also works when payload.message is absent.
	emit(
		"message_update",
		{
			assistantMessageEvent: {
				type: "thinking_start",
				partial: { role: "assistant", content: [{ type: "thinking", thinking: "**Running tests**" }] },
			},
		},
		ctx,
	);
	assert.deepEqual(working, ["Checking config", "Running tests"]);

	// text_start resets only once when set by us.
	emit("message_update", { assistantMessageEvent: { type: "text_start" } }, ctx);
	emit("message_update", { assistantMessageEvent: { type: "text_delta" } }, ctx);
	assert.deepEqual(working, ["Checking config", "Running tests", undefined]);

	// Visible text already present in message clears headline instead of updating.
	emit("message_update", thinkingPayload, ctx);
	emit(
		"message_update",
		{
			assistantMessageEvent: { type: "thinking_delta" },
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "**Later**" },
					{ type: "text", text: "Visible answer" },
				],
			},
		},
		ctx,
	);
	assert.deepEqual(working, ["Checking config", "Running tests", undefined, "Checking config", undefined]);

	// toolcall_start, message_end, agent_end, and session_shutdown each reset when active.
	for (const reset of [
		() => emit("message_update", { assistantMessageEvent: { type: "toolcall_start" } }, ctx),
		() => emit("message_end", {}, ctx),
		() => emit("agent_end", {}, ctx),
		() => emit("session_shutdown", {}, ctx),
	]) {
		emit("message_update", thinkingPayload, ctx);
		reset();
	}
	assert.equal(working.filter((item) => item === undefined).length, 6);

	// Disabling liveStatus or setting verbosity high clears any active headline.
	emit("message_update", thinkingPayload, ctx);
	withRuntime(runtime, () => {
		const cfg = createDefaultConfig();
		cfg.thinking.liveStatus = false;
		setConfig(cfg);
	});
	emit("message_update", thinkingPayload, ctx);
	assert.equal(working.at(-1), undefined);

	withRuntime(runtime, () => {
		const cfg = createDefaultConfig();
		cfg.verbosity = "high";
		setConfig(cfg);
	});
	emit("message_update", thinkingPayload, ctx);
	assert.equal(runtime.lastWorkingHeadline, undefined);

	// Safe when UI omits setWorkingMessage.
	withRuntime(runtime, () => setConfig(createDefaultConfig()));
	emit("message_update", thinkingPayload, { hasUI: true, ui: {} });
	emit("message_end", {}, { hasUI: true, ui: {} });

	// A later thinking block starts empty. Neither the old headline nor its replacement
	// belongs above the prompt while a tool from this message is on screen.
	working.length = 0;
	emit("message_update", thinkingPayload, ctx);
	const content = [...thinkingPayload.message.content, { type: "toolCall", id: "call", name: "read", arguments: {} }];
	emit(
		"message_update",
		{ assistantMessageEvent: { type: "toolcall_start" }, message: { role: "assistant", content } },
		ctx,
	);
	for (const [type, thinking] of [
		["thinking_start", ""],
		["thinking_delta", "**Reviewing changes**"],
	]) {
		emit(
			"message_update",
			{
				assistantMessageEvent: { type },
				message: { role: "assistant", content: [...content, { type: "thinking", thinking }] },
			},
			ctx,
		);
		assert.deepEqual(working, ["Checking config", undefined]);
	}
	emit("message_end", {}, ctx);
	emit("message_update", thinkingPayload, ctx);
	assert.deepEqual(working, ["Checking config", undefined, "Checking config"]);
});

test("compactThinkingMarkdown respects mode and verbosity while preserving medium reasoning text", () => {
	const bareMulti = "**Inspecting files**\n\n**Running checks**";
	const headingWithBody =
		"**Inspecting config**\n\nCheck `src/config.ts` for defaults. Then check tests.\n\n**Updating docs**\n\nDocument thinking mode.";
	const singleNewline = "**Step 1**\nFirst line of detail.\n\nPlain trailing note.";

	// Native mode and high verbosity leave markdown untouched.
	const nativeCfg = createDefaultConfig();
	nativeCfg.thinking.mode = "native";
	assert.equal(compactThinkingMarkdown(bareMulti, mdCtx, nativeCfg), bareMulti);

	const highCfg = createDefaultConfig();
	highCfg.verbosity = "high";
	assert.equal(compactThinkingMarkdown(headingWithBody, mdCtx, highCfg), headingWithBody);

	// Blank input returns unchanged.
	assert.equal(compactThinkingMarkdown("   ", mdCtx), "   ");

	// Medium verbosity collapses bare heading summaries and tightens heading+body padding.
	assert.equal(compactThinkingMarkdown(bareMulti, mdCtx), "**Inspecting files** · **Running checks**");
	assert.equal(
		compactThinkingMarkdown(headingWithBody, mdCtx),
		"**Inspecting config**\nCheck `src/config.ts` for defaults. Then check tests.\n\n**Updating docs**\nDocument thinking mode.",
	);
	assert.equal(
		compactThinkingMarkdown("**Step 1**\n\n**Step 2**\n\nBody text", mdCtx),
		"**Step 1**\n\n**Step 2**\nBody text",
	);
	assert.equal(
		compactThinkingMarkdown("**Step 1**\n\n**Step 2**\nBody text", mdCtx),
		"**Step 1**\n\n**Step 2**\nBody text",
	);
	const fenced =
		"**Example**\n\n\n````md\n```ts\nfunction f() {\n  const x = 1;\n\n  return x;\n}\n```\n\n**bold inside outer fence**\n~~~\n````\n\n~~~md\n**inside**\n~~~";
	assert.equal(
		compactThinkingMarkdown(fenced, mdCtx),
		"**Example**\n````md\n```ts\nfunction f() {\n  const x = 1;\n\n  return x;\n}\n```\n\n**bold inside outer fence**\n~~~\n````\n\n~~~md\n**inside**\n~~~",
	);

	// Low verbosity collapses parts into one compact line while preserving snake_case identifiers.
	const lowCfg = createDefaultConfig();
	lowCfg.verbosity = "low";
	assert.equal(
		compactThinkingMarkdown(
			"**Inspecting `get_subagent_result`**\n\nVerify `test_doctor.py` with _italic_ and __bold__ text.",
			mdCtx,
			lowCfg,
		),
		"**Inspecting `get_subagent_result`** — Verify test_doctor.py with italic and bold text.",
	);
	assert.equal(
		compactThinkingMarkdown(headingWithBody, mdCtx, lowCfg),
		"**Inspecting config** — Check src/config.ts for defaults. · **Updating docs** — Document thinking mode.",
	);
	assert.equal(compactThinkingMarkdown(bareMulti, mdCtx, lowCfg), "**Inspecting files** · **Running checks**");
	assert.equal(
		compactThinkingMarkdown(singleNewline, mdCtx, lowCfg),
		"**Step 1** — First line of detail. · Plain trailing note.",
	);
	assert.equal(compactThinkingMarkdown("[Reasoning redacted]", mdCtx, lowCfg), "[Reasoning redacted]");
});
