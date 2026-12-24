// Stock-Pi extension for the smoke: a credential-free synthetic provider that scripts the tool calls, and
// listener-guard hooks around every `act_ui` batch. It records each tool result to `PI_CU_SMOKE_LOG` (JSONL)
// for the session script to assert on. Loaded only by that session, which copies it beside the guard module.
import fs from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { assertDisplayServer } from "./linux-display-guard.mjs";
import { createSmokeHooks } from "./stock-pi-smoke-hooks.mjs";

/** @typedef {import("@earendil-works/pi-ai").AssistantMessage} AssistantMessage */
/**
 * @typedef {{ capture?: { stateId?: string }; target?: { rect?: { x: number; y: number; w: number; h: number } }; renderedOutline?: string }} SmokeDetails
 * @typedef {{ role?: string; toolName?: string; content?: { type: string; text?: string }[]; details?: unknown }} ScriptMessage
 */

const PHYSICAL = process.env.PI_CU_SMOKE_PHASE === "physical";
const TEXT = PHYSICAL ? "physical text" : "smoke text";
const MAX_DISCOVERY_ATTEMPTS = 40;
const MAX_APPLIED_OBSERVATIONS = 10;
const log = (/** @type {Record<string, unknown>} */ record) =>
	fs.appendFileSync(/** @type {string} */ (process.env.PI_CU_SMOKE_LOG), `${JSON.stringify(record)}\n`);
const owned = /** @type {import("node:child_process").ChildProcess} */ (
	/** @type {unknown} */ ({ pid: Number(process.env.PI_CU_SMOKE_XVFB_PID), exitCode: null, signalCode: null })
);
const guard = () =>
	assertDisplayServer(
		owned,
		/** @type {string} */ (process.env.DISPLAY),
		/** @type {string} */ (process.env.PI_CU_SMOKE_DISPLAY),
		process.env.PI_CU_SMOKE_INHERITED,
	);

const textOf = (/** @type {ScriptMessage | undefined} */ message) =>
	(message?.content ?? []).map((part) => part.text ?? "").join("\n");
const refFor = (/** @type {string} */ text, /** @type {string} */ label) =>
	new RegExp(`(@e\\d+)[^\\n]*${label}`).exec(text)?.[1];
const call = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ args) => ({
	name,
	// Scripted arguments are plain JSON; a missing ref surfaces as a failed tool call, not a type hole.
	args: /** @type {import("@earendil-works/pi-ai").ToolCall["arguments"]} */ (args),
});

const detailsOf = (/** @type {ScriptMessage | undefined} */ result) =>
	result?.details && typeof result.details === "object" ? /** @type {SmokeDetails} */ (result.details) : undefined;
const rootOf = (/** @type {ScriptMessage[]} */ results) => /@r\d+/.exec(textOf(results[0]))?.[0];
const stateOf = (/** @type {ScriptMessage | undefined} */ result) => detailsOf(result)?.capture?.stateId;

const center = (/** @type {ScriptMessage | undefined} */ result) => {
	const rect = detailsOf(result)?.target?.rect;
	return rect ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } : undefined;
};

/**
 * The physical script: coordinate clicks and unscoped typing, so every step is XTEST delivery. The entry value
 * and the status label are then observed through separate semantic reads.
 */
function nextPhysicalCall(/** @type {ScriptMessage[]} */ results) {
	const last = results.at(-1);
	const text = last ? textOf(last) : "";
	switch (results.length) {
		case 0:
			return call("find_roots", { text: "PI CU SYNTHETIC FIXTURE" });
		case 1:
			// Coordinates need an image-bearing state, so the physical script observes visually.
			return call("observe_ui", { root: rootOf(results), mode: "visual" });
		case 2:
			return call("inspect_ui", { stateId: stateOf(last), ref: refFor(text, "Synthetic entry") });
		case 3:
			return call("act_ui", {
				stateId: stateOf(results[1]),
				actions: [
					{ action: "click", ...center(results[2]) },
					{ action: "typeText", text: TEXT },
				],
			});
		case 4:
			return call("observe_ui", { root: rootOf(results), mode: "visual" });
		case 5:
			return call("read_text", { ref: refFor(text, "Synthetic entry"), stateId: stateOf(last) });
		case 6:
			// Ground the Apply click in the very capture the click is issued against.
			return call("inspect_ui", { stateId: stateOf(results[4]), ref: refFor(textOf(results[4]), "Apply") });
		case 7:
			return call("act_ui", {
				stateId: stateOf(results[4]),
				actions: [{ action: "click", ...center(results[6]) }],
			});
		default: {
			const applied = /label "Applied: /.test(detailsOf(last)?.renderedOutline ?? "");
			const observe = results.length === 8 || (!applied && results.length < 8 + MAX_APPLIED_OBSERVATIONS);
			return observe ? call("observe_ui", { root: rootOf(results), mode: "semantic" }) : undefined;
		}
	}
}

/** Choose the next scripted tool call from the tool results so far; `undefined` ends the run. */
/**
 * @param {ScriptMessage[]} results Tool results so far.
 * @returns {{ name: string; args: import("@earendil-works/pi-ai").ToolCall["arguments"] } | undefined} The next scripted call.
 */
function nextCall(results) {
	if (PHYSICAL) return nextPhysicalCall(results);
	const last = results.at(-1);
	const text = last ? textOf(last) : "";
	switch (results.length) {
		case 0:
			return call("find_roots", { text: "PI CU SYNTHETIC FIXTURE" });
		case 1:
			return call("observe_ui", { root: rootOf(results), mode: "visual" });
		case 2:
			return call("observe_ui", { root: rootOf(results), mode: "semantic" });
		case 3:
			return call("act_ui", {
				stateId: stateOf(last),
				actions: [{ action: "typeText", ref: refFor(text, "Synthetic entry"), text: TEXT }],
			});
		case 4:
			return call("read_text", { ref: refFor(textOf(results[2]), "Synthetic entry"), stateId: stateOf(last) });
		case 5:
			return call("observe_ui", { root: rootOf(results), mode: "semantic" });
		case 6:
			return call("act_ui", {
				stateId: stateOf(last),
				actions: [{ action: "press", ref: refFor(text, "Apply") }],
			});
		default: {
			// The press runs in the fixture's own loop: observe until its label shows, within a bound.
			const applied = /label "Applied: /.test(detailsOf(last)?.renderedOutline ?? "");
			const observe = results.length === 7 || (!applied && results.length < 7 + MAX_APPLIED_OBSERVATIONS);
			return observe ? call("observe_ui", { root: rootOf(results), mode: "semantic" }) : undefined;
		}
	}
}

/** Register the guard hooks and the scripted synthetic provider on the stock Pi extension API. */
export default function (/** @type {import("@earendil-works/pi-coding-agent").ExtensionAPI} */ pi) {
	const hooks = createSmokeHooks(guard, log, textOf);
	pi.on("tool_call", (event) => hooks.onToolCall(event));
	pi.on("tool_result", (event) => hooks.onToolResult(event));
	pi.registerProvider("synthetic", {
		name: "Synthetic",
		baseUrl: "http://127.0.0.1:9",
		apiKey: "synthetic-no-credential",
		api: "synthetic-script",
		models: [
			{
				id: "script",
				name: "Scripted",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 100_000,
				maxTokens: 4096,
			},
		],
		streamSimple: (model, context) => streamScript(model, context),
	});
}

/** Emit one scripted assistant turn in the shape Pi's stream contract requires. */
/**
 * @param {import("@earendil-works/pi-ai").Model<import("@earendil-works/pi-ai").Api>} model Model.
 * @param {import("@earendil-works/pi-ai").Context} context Conversation.
 * @returns {ReturnType<typeof createAssistantMessageEventStream>} The scripted stream.
 */
function streamScript(model, context) {
	const stream = createAssistantMessageEventStream();
	const all = /** @type {ScriptMessage[]} */ (context.messages.filter((message) => message.role === "toolResult"));
	// The fixture may not have registered with AT-SPI yet: repeat discovery until it is listed.
	const found = all.findIndex(
		(message) => message.toolName === "find_roots" && /PI CU SYNTHETIC/.test(textOf(message)),
	);
	const results = found < 0 ? [] : all.slice(found);
	const step = found < 0 && all.length >= MAX_DISCOVERY_ATTEMPTS ? undefined : nextCall(results);
	/** @type {AssistantMessage["content"]} */
	const content = [
		step
			? { type: "toolCall", id: `smoke-${all.length}`, name: step.name, arguments: step.args }
			: { type: "text", text: "SMOKE SCRIPT COMPLETE" },
	];
	/** @type {"toolUse" | "stop"} */
	const stopReason = step ? "toolUse" : "stop";
	/** @type {AssistantMessage} */
	const message = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content,
		stopReason,
		timestamp: Date.now(),
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	setTimeout(
		() => {
			stream.push({ type: "start", partial: { ...message, content: [] } });
			stream.push({ type: "done", reason: stopReason, message });
			stream.end();
		},
		found < 0 || results.length > 7 ? 500 : 0,
	);
	return stream;
}
