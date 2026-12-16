// Stock-Pi extension for the opt-in WSLg smoke: a credential-free synthetic provider that scripts
// semantic, blocked-app, unfocused-preserve, and physical XTEST phases on WSLg `:0`, logging every tool
// result to `PI_CU_SMOKE_LOG`.
import fs from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const PHASE = process.env.PI_CU_WSLG_PHASE ?? "semantic";
const MAX_DISCOVERY_ATTEMPTS = 40;
const MAX_APPLIED_OBSERVATIONS = 10;
const log = (record) => fs.appendFileSync(process.env.PI_CU_SMOKE_LOG, `${JSON.stringify(record)}\n`);
const textOf = (message) => (message.content ?? []).map((part) => part.text ?? "").join("\n");
const refFor = (text, label) => new RegExp(`(@e\\d+)[^\\n]*${label}`).exec(text)?.[1];
const call = (name, args) => ({ name, args });
const rootOf = (results) => /@r\d+/.exec(textOf(results[0]))?.[0];
const stateOf = (result) => result.details?.capture?.stateId;
const center = (result) => {
	const rect = result.details?.target?.rect;
	return rect ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } : undefined;
};

function nextCall(results) {
	const last = results.at(-1);
	const text = last ? textOf(last) : "";
	if (PHASE === "blocked") {
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "PI CU WSLG FIXTURE" });
			case 1:
				return call("observe_ui", { root: rootOf(results), mode: "semantic" });
			default:
				return undefined;
		}
	}
	if (PHASE === "unfocused-preserve") {
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "PI CU WSLG FIXTURE" });
			case 1:
				return call("observe_ui", { root: rootOf(results), mode: "visual" });
			case 2:
				return call("inspect_ui", { stateId: stateOf(last), ref: refFor(text, "Synthetic entry") });
			case 3:
				return call("act_ui", {
					stateId: stateOf(results[1]),
					focus: "preserve",
					actions: [{ action: "click", ...center(results[2]) }],
				});
			case 4:
				return call("find_roots", { text: "PI CU WSLG SENTINEL" });
			default:
				return undefined;
		}
	}
	if (PHASE === "physical") {
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "PI CU WSLG FIXTURE" });
			case 1:
				return call("observe_ui", { root: rootOf(results), mode: "visual" });
			case 2:
				return call("inspect_ui", { stateId: stateOf(last), ref: refFor(text, "Synthetic entry") });
			case 3:
				return call("act_ui", {
					stateId: stateOf(results[1]),
					actions: [{ action: "typeText", ...center(results[2]), text: "wslg physical" }],
				});
			case 4:
				return call("observe_ui", { root: rootOf(results), mode: "visual" });
			case 5:
				return call("read_text", { ref: refFor(text, "Synthetic entry"), stateId: stateOf(last) });
			case 6:
				return call("inspect_ui", { stateId: stateOf(results[4]), ref: refFor(textOf(results[4]), "Apply") });
			case 7:
				return call("act_ui", {
					stateId: stateOf(results[4]),
					actions: [{ action: "click", ...center(results[6]) }],
				});
			default: {
				const applied = /label "Applied: /.test(last.details?.renderedOutline ?? "");
				const observe = results.length === 8 || (!applied && results.length < 8 + MAX_APPLIED_OBSERVATIONS);
				return observe ? call("observe_ui", { root: rootOf(results), mode: "semantic" }) : undefined;
			}
		}
	}
	switch (results.length) {
		case 0:
			return call("find_roots", { text: "PI CU WSLG FIXTURE" });
		case 1:
			return call("observe_ui", { root: rootOf(results), mode: "visual" });
		case 2:
			return call("inspect_ui", { stateId: stateOf(last), ref: refFor(text, "Synthetic entry") });
		case 3:
			// Headless mode must refuse coordinate physical clicks fail-closed with foreground_required.
			return call("act_ui", {
				stateId: stateOf(results[1]),
				actions: [{ action: "click", ...center(results[2]) }],
			});
		case 4:
			return call("observe_ui", { root: rootOf(results), mode: "semantic" });
		case 5:
			return call("act_ui", {
				stateId: stateOf(last),
				actions: [{ action: "typeText", ref: refFor(text, "Synthetic entry"), text: "wslg smoke text" }],
			});
		case 6:
			return call("observe_ui", { root: rootOf(results), mode: "semantic" });
		case 7:
			return call("read_text", { ref: refFor(text, "Synthetic entry"), stateId: stateOf(last) });
		case 8:
			return call("act_ui", {
				stateId: stateOf(results[6]),
				actions: [{ action: "press", ref: refFor(textOf(results[6]), "Apply") }],
			});
		default: {
			const applied = /label "Applied: /.test(last.details?.renderedOutline ?? "");
			const observe = results.length === 9 || (!applied && results.length < 9 + MAX_APPLIED_OBSERVATIONS);
			return observe ? call("observe_ui", { root: rootOf(results), mode: "semantic" }) : undefined;
		}
	}
}

/** Register tool result logging and the scripted synthetic provider on the stock Pi extension API. */
export default function (pi) {
	pi.on("tool_result", async (event) => {
		log({
			tool: event.toolName,
			isError: event.isError,
			text: textOf(event),
			images: event.content.filter((part) => part.type === "image").length,
			details: event.details,
		});
	});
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

function streamScript(model, context) {
	const stream = createAssistantMessageEventStream();
	const all = context.messages.filter((message) => message.role === "toolResult");
	const found = all.findIndex(
		(message) => message.toolName === "find_roots" && /PI CU WSLG FIXTURE/.test(textOf(message)),
	);
	const results = found < 0 ? [] : all.slice(found);
	const step = found < 0 && all.length >= MAX_DISCOVERY_ATTEMPTS ? undefined : nextCall(results);
	const content = step
		? [{ type: "toolCall", id: `wslg-smoke-${all.length}`, name: step.name, arguments: step.args }]
		: [{ type: "text", text: "WSLG SMOKE SCRIPT COMPLETE" }];
	const message = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content,
		stopReason: step ? "toolUse" : "stop",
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
			stream.push({ type: "done", reason: message.stopReason, message });
			stream.end();
		},
		found < 0 || results.length > 8 ? 300 : 0,
	);
	return stream;
}
