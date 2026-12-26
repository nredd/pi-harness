/**
 * `/btw <question>`: ephemeral side question answered in a dismissible overlay without appending
 * anything to the session transcript or history. Works while streaming and in Plan Mode.
 */

import {
	buildSessionContext,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isChildSession } from "../child.ts";
import { notify } from "../report.ts";
import { emitRouterOutcome } from "../router-admit.ts";
import { contentText } from "../titles/logic.ts";
import { TextOverlayComponent } from "./overlay.ts";

/** System prompt for `/btw` tool-free side questions. */
export const BTW_SYSTEM_PROMPT =
	"You are answering a quick, ephemeral side question (`/btw`) about the ongoing conversation. " +
	"You have NO tools available. Answer concisely and directly based on the conversation context provided. " +
	"Do not claim to have edited files or executed commands.";

const BTW_MAX_TOKENS = 1_024;
const BTW_TIMEOUT_MS = 30_000;
const MAX_CONTEXT_MESSAGES = 40;

/** Execute a single tool-free side-question model call against the current session context. */
export async function askSideQuestion(
	ctx: ExtensionContext,
	question: string,
	pi?: Pick<ExtensionAPI, "events"> & Partial<Pick<ExtensionAPI, "appendUsage">>,
): Promise<string> {
	const model = ctx.model;
	if (!model) throw new Error("No active model configured for /btw.");
	if (model.api !== "pi-virtual" && !ctx.modelRegistry.hasConfiguredAuth(model)) {
		throw new Error(`No configured credentials for ${model.provider}/${model.id}.`);
	}
	const branch = ctx.sessionManager.getBranch();
	const projected = buildSessionContext(branch);
	const llmMessages = convertToLlm(projected.messages).slice(-MAX_CONTEXT_MESSAGES);
	const messages = [
		...llmMessages,
		{
			role: "user" as const,
			content: [{ type: "text" as const, text: `[Side question /btw]: ${question}` }],
			timestamp: Date.now(),
		},
	];
	const stream = ctx.modelRegistry.streamSimple(
		model,
		{ systemPrompt: BTW_SYSTEM_PROMPT, messages },
		{ maxTokens: BTW_MAX_TOKENS, signal: AbortSignal.timeout(BTW_TIMEOUT_MS) },
	);
	const response = await stream.result();
	emitRouterOutcome(pi?.events, response);
	if (response.usage && typeof pi?.appendUsage === "function") {
		pi.appendUsage({
			kind: "btw",
			provider: response.provider || model.provider,
			model: response.model || model.id,
			usage: response.usage,
		});
	}
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		throw new Error(response.errorMessage || `Model returned ${response.stopReason}.`);
	}
	const answer = contentText(response.content).trim();
	return answer || "(empty response)";
}

/** Register the `/btw <question>` slash command. */
export function registerBtw(pi: ExtensionAPI): void {
	pi.registerCommand("btw", {
		description: "Ask an ephemeral side question in an overlay without adding it to the session",
		handler: async (args, ctx) => {
			if (isChildSession(pi)) return;
			const question = args.trim();
			if (!question) {
				notify(ctx, "usage: /btw <question>", "warning");
				return;
			}
			let answer: string;
			try {
				answer = await askSideQuestion(ctx, question, pi);
			} catch (error) {
				notify(ctx, `/btw failed: ${(error as Error).message}`, "error");
				return;
			}
			if (!ctx.hasUI) {
				notify(ctx, answer, "info");
				return;
			}
			let mounted = false;
			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) => {
					mounted = true;
					return new TextOverlayComponent({
						title: `/btw: ${question}`,
						body: answer,
						mode: "dismiss",
						theme,
						requestRender: () => tui.requestRender(),
						onDone: () => done(undefined),
					});
				},
				{ overlay: true },
			);
			if (!mounted) ctx.ui.notify(answer, "info");
		},
	});
}
