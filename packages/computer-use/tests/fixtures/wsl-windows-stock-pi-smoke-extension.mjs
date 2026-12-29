// Stock-Pi extension for opt-in WSL2 -> Windows smoke: credential-free synthetic provider
// driving discovery, visual capture, unread label read_text, UIA setText/press, HID coordinate
// fallback click, minimized capture restore, and blocked_apps refusal.
import fs from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { foregroundRefusal } from "./wsl-windows-smoke-host.mjs";

/** @typedef {import("@earendil-works/pi-ai").AssistantMessage} AssistantMessage */
/**
 * @typedef {{ capture?: { stateId?: string } }} SmokeDetails
 * @typedef {{ role?: string; toolName?: string; content?: { type: string; text?: string }[]; details?: unknown }} ScriptMessage
 */

const PHASE = process.env.PI_CU_WSL_WIN_PHASE ?? "main";
const MAX_DISCOVERY_ATTEMPTS = 40;
const log = (/** @type {Record<string, unknown>} */ record) =>
	fs.appendFileSync(/** @type {string} */ (process.env.PI_CU_SMOKE_LOG), `${JSON.stringify(record)}\n`);
const textOf = (/** @type {ScriptMessage | undefined} */ message) =>
	(message?.content ?? []).map((part) => part.text ?? "").join("\n");
const refFor = (/** @type {string} */ text, /** @type {string} */ rolePrefix, /** @type {string} */ label) =>
	new RegExp(`(@e\\d+)\\s+${rolePrefix}[^\\n]*${label}`).exec(text)?.[1];
const call = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ args) => ({
	name,
	// Scripted arguments are plain JSON; a missing ref surfaces as a failed tool call, not a type hole.
	args: /** @type {import("@earendil-works/pi-ai").ToolCall["arguments"]} */ (args),
});
const detailsOf = (/** @type {ScriptMessage | undefined} */ result) =>
	result?.details && typeof result.details === "object" ? /** @type {SmokeDetails} */ (result.details) : undefined;
const rootAt = (/** @type {ScriptMessage[]} */ results, /** @type {number} */ index) =>
	/@r\d+/.exec(textOf(results[index]))?.[0];
const rootOf = (/** @type {ScriptMessage[]} */ results) => rootAt(results, 0);
const stateOf = (/** @type {ScriptMessage | undefined} */ result) => detailsOf(result)?.capture?.stateId;

/**
 * @param {ScriptMessage[]} results Tool results so far.
 * @returns {{ name: string; args: import("@earendil-works/pi-ai").ToolCall["arguments"] } | undefined} The next scripted call.
 */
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
	if (PHASE === "keyboard") {
		// The outline root ref of the first semantic observation.
		const root = refFor(textOf(results[2]), "window\\b", "Pi WSL Windows Synthetic App");
		// A visual look raises the window and gives the later click image coordinates.
		const observe = (/** @type {string} */ mode = "semantic") =>
			call("observe_ui", { root: rootOf(results), mode, detail: "outline" });
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
			case 1:
				return observe("visual");
			case 2:
				return observe();
			case 3:
				return call("act_ui", {
					stateId: stateOf(last),
					actions: [
						{ action: "keypress", ref: root, keys: ["a"] },
						{ action: "typeText", ref: root, text: "bc" },
						{ action: "typeText", text: "de" },
						{ action: "keypress", keys: ["h"] },
					],
				});
			case 4:
				return observe();
			case 5:
				return call("act_ui", {
					stateId: stateOf(last),
					actions: [{ action: "typeText", ref: refFor(text, "button\\b", "Apply"), text: "zz" }],
				});
			case 6:
				return observe("visual");
			case 7:
				return call("act_ui", {
					stateId: stateOf(last),
					actions: [
						{ action: "click", ref: refFor(text, "edit\\b", "Synthetic entry") },
						{ action: "typeText", text: "fg" },
					],
				});
			case 8:
				return observe();
			default:
				return undefined;
		}
	}
	if (PHASE === "menu") {
		const observe = (/** @type {string} */ mode = "semantic") =>
			call("observe_ui", { root: rootOf(results), mode, detail: "outline" });
		const act = (/** @type {Record<string, unknown>[]} */ ...actions) =>
			call("act_ui", { stateId: stateOf(last), actions });
		const press = (/** @type {string[]} */ ...keys) => ({ action: "keypress", keys });
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
			case 1:
				return observe("visual");
			// `Alt+F` opens the `File` drop-down; every later step runs with it open.
			case 2:
				return act(press("alt", "f"));
			case 4:
				return act({ action: "typeText", text: "zz" });
			case 6:
				return act(press("down"));
			case 8:
				return act(press("escape"), press("escape"));
			case 3:
			case 5:
			case 7:
			case 9:
				return observe();
			default:
				return undefined;
		}
	}
	// A context menu (`TrackPopupMenu`): read it on its own root, choose by keyboard and by ref, dismiss it.
	if (PHASE === "context") {
		const observe = (/** @type {number} */ index = 0, /** @type {string} */ mode = "semantic") =>
			call("observe_ui", { root: rootAt(results, index), mode, detail: "outline" });
		const act = (/** @type {Record<string, unknown>[]} */ ...actions) =>
			call("act_ui", { stateId: stateOf(last), actions });
		const rightClick = () =>
			act({
				action: "click",
				button: "right",
				ref: refFor(text, "pane\\b", "(?:Unread message complete synthetic label|Awaiting assistive)"),
			});
		const findMenu = () => {
			const [pid] = JSON.parse(/** @type {string} */ (process.env.PI_CU_SMOKE_OWN_PIDS));
			return call("find_roots", { pid, kind: "menu" });
		};
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
			case 1:
			case 9:
			case 14:
				return observe(0, "visual");
			case 2:
			case 10:
			case 15:
				return rightClick();
			case 3:
			case 11:
				return findMenu();
			// The menu root the right click named in its own result.
			case 4:
				return call("observe_ui", {
					root: /^New root: menu\b[^\n]*\((@r\d+)\)$/m.exec(textOf(results[2]))?.[1],
					mode: "semantic",
					detail: "outline",
				});
			case 12:
				return observe(11);
			case 6:
				return act({ action: "typeText", text: "zz" });
			case 8:
				return act({ action: "keypress", keys: ["down"] }, { action: "keypress", keys: ["enter"] });
			case 13:
				return act({ action: "press", ref: refFor(text, "menuItem\\b", "Beta") });
			case 17:
				return act({ action: "keypress", keys: ["escape"] });
			case 5:
			case 7:
			case 16:
			case 18:
				return observe();
			default:
				return undefined;
		}
	}
	// A button that closes its own window and opens another one of the same process.
	if (PHASE === "replaced") {
		// The successor the act's result text named.
		const successor = () => /It was replaced by [^\n]*\((@r\d+)\)\./.exec(textOf(results[3]))?.[1];
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
			case 1:
				return call("find_roots", { text: "Pi CU Replaceable" });
			case 2:
				return call("observe_ui", { root: rootAt(results, 1), mode: "semantic", detail: "outline" });
			case 3:
				return call("act_ui", {
					stateId: stateOf(last),
					actions: [{ action: "press", ref: refFor(text, "button\\b", "Replace") }],
				});
			case 4:
				return call("observe_ui", { root: successor(), mode: "semantic", detail: "outline" });
			default:
				return undefined;
		}
	}
	// A coordinate click on an owned popup drawn over the window, where the popup is.
	if (PHASE === "popup") {
		switch (results.length) {
			case 0:
				return call("find_roots", { text: "Pi WSL Windows Synthetic App" });
			case 1:
				return call("observe_ui", { root: rootOf(results), mode: "visual", detail: "outline" });
			case 2:
				return call("act_ui", { stateId: stateOf(last), actions: [{ action: "click", x: 140, y: 270 }] });
			default:
				return undefined;
		}
	}
	if (PHASE === "outside") {
		// Look at the entry window, raise another window, then type without a ref into the first window.
		// Each act consumes its state, and looking raises a window: look at the first again, then the other.
		const titles = ["Pi WSL Windows Synthetic App", "Pi CU Other Window"];
		const look = (/** @type {number} */ index) =>
			call("observe_ui", { root: rootAt(results, index), mode: "visual", detail: "outline" });
		const typed = (/** @type {number} */ index, /** @type {Record<string, unknown>} */ action) =>
			call("act_ui", { stateId: stateOf(results[index]), actions: [action] });
		switch (results.length) {
			case 0:
				return call("find_roots", { text: titles[0] });
			case 1:
				return look(0);
			case 2:
				return call("find_roots", { text: titles[1] });
			case 3:
				return look(2);
			case 4:
				return typed(1, { action: "typeText", text: "qq" });
			case 5:
				return look(0);
			case 6:
				return look(2);
			case 7:
				return typed(5, { action: "keypress", keys: ["q"] });
			case 8:
				return look(0);
			case 9:
				return call("read_text", {
					stateId: stateOf(results[8]),
					ref: refFor(textOf(results[8]), "edit\\b", "Synthetic entry"),
				});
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
		// A visual look raises the fixture before the physical click.
		case 4:
			return call("observe_ui", { root: rootOf(results), mode: "visual", detail: "outline" });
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

export default function (/** @type {import("@earendil-works/pi-coding-agent").ExtensionAPI} */ pi) {
	// Every act follows a look that raised a fixture: refuse it once another process holds the
	// foreground. The reason goes to stderr, which the session forwards, never into the tool log.
	pi.on("tool_call", async (event) => {
		if (event.toolName !== "act_ui") return undefined;
		const reason = await foregroundRefusal(
			/** @type {string} */ (process.env.PI_COMPUTER_USE_WSL_HOST_HELPER),
			process.env.PI_CU_SMOKE_OWN_PIDS,
			process.env,
		);
		if (reason === undefined) return undefined;
		process.stderr.write(`${reason}\n`);
		return { block: true, reason };
	});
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

/**
 * @param {import("@earendil-works/pi-ai").Model<import("@earendil-works/pi-ai").Api>} model Model.
 * @param {import("@earendil-works/pi-ai").Context} context Conversation.
 * @returns {ReturnType<typeof createAssistantMessageEventStream>} The scripted stream.
 */
function streamScript(model, context) {
	const stream = createAssistantMessageEventStream();
	const all = /** @type {ScriptMessage[]} */ (context.messages.filter((message) => message.role === "toolResult"));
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
	/** @type {AssistantMessage["content"]} */
	const content = [
		step
			? { type: "toolCall", id: `wsl-win-smoke-${all.length}`, name: step.name, arguments: step.args }
			: { type: "text", text: "WSL WINDOWS SMOKE SCRIPT COMPLETE" },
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
		found < 0 ? 300 : 0,
	);
	return stream;
}
