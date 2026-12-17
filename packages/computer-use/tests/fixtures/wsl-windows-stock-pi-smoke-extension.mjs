// Stock-Pi extension for opt-in WSL2 -> Windows smoke: credential-free synthetic provider
// driving discovery, visual capture, unread label read_text, UIA setText/press, HID coordinate
// fallback click, minimized capture restore, and blocked_apps refusal.
import fs from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const PHASE = process.env.PI_CU_WSL_WIN_PHASE ?? "main";
const MAX_DISCOVERY_ATTEMPTS = 40;
const log = (record) => fs.appendFileSync(process.env.PI_CU_SMOKE_LOG, `${JSON.stringify(record)}\n`);
const textOf = (message) => (message.content ?? []).map((part) => part.text ?? "").join("\n");
const refFor = (text, rolePrefix, label) => new RegExp(`(@e\\d+)\\s+${rolePrefix}[^\\n]*${label}`).exec(text)?.[1];
const call = (name, args) => ({ name, args });
const rootOf = (results) => /@r\d+/.exec(textOf(results[0]))?.[0];
const stateOf = (result) => result.details?.capture?.stateId;

function nextCall(results) {
	const last = results.at(-1);
	const text = last ? textOf(last) : "";
	if (PHASE === "blocked") {
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
			case 1:
				return call("observe_ui", { root: rootOf(results), mode: "semantic" });
			default:
				return undefined;
		}
	}
	if (PHASE === "restore") {
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
			case 1:
				return call("observe_ui", { root: rootOf(results), mode: "visual" });
			default:
				return undefined;
		}
	}
	if (PHASE === "concurrent") {
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
			case 1:
				return call("observe_ui", { root: rootOf(results), mode: "semantic", detail: "outline" });
			case 2:
				return call("read_text", {
					ref: refFor(text, "", "(?:Unread message complete synthetic label|Clicked: \\d+)"),
					stateId: stateOf(last),
				});
			default:
				return undefined;
		}
	}
	if (PHASE === "retained-lease") {
		return results.length === 0 ? call("find_roots", { text: "Pi WSL Windows Synthetic App" }) : undefined;
	}
	switch (results.length) {
		case 0:
			return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
		case 1:
			return call("observe_ui", { root: rootOf(results), mode: "visual", detail: "outline" });
		case 2:
			return call("read_text", {
				ref: refFor(text, "", "Unread message complete synthetic label"),
				stateId: stateOf(last),
			});
		case 3:
			return call("act_ui", {
				stateId: stateOf(results[1]),
				actions: [
					{
						action: "setText",
						ref: refFor(textOf(results[1]), "edit\\b", "Synthetic entry"),
						text: "wsl windows text",
					},
					{ action: "press", ref: refFor(textOf(results[1]), "button\\b", "Apply") },
				],
			});
		case 4:
			return call("observe_ui", { root: rootOf(results), mode: "semantic", detail: "outline" });
		case 5:
			return call("act_ui", {
				stateId: stateOf(last),
				actions: [
					{
						action: "click",
						ref: refFor(text, "", "Unread message complete synthetic label"),
					},
				],
			});
		case 6:
			return call("observe_ui", { root: rootOf(results), mode: "semantic", detail: "outline" });
		default:
			return undefined;
	}
}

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
		(message) => message.toolName === "find_roots" && /Pi WSL Windows Synthetic App/.test(textOf(message)),
	);
	const results = found < 0 ? [] : all.slice(found);
	const step =
		PHASE === "retained-lease"
			? all.length === 0
				? call("find_roots", { text: "Pi WSL Windows Synthetic App" })
				: undefined
			: found < 0 && all.length >= MAX_DISCOVERY_ATTEMPTS
				? undefined
				: nextCall(results);
	const content = step
		? [{ type: "toolCall", id: `wsl-win-smoke-${all.length}`, name: step.name, arguments: step.args }]
		: [{ type: "text", text: "WSL WINDOWS SMOKE SCRIPT COMPLETE" }];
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
		found < 0 ? 300 : 0,
	);
	return stream;
}
