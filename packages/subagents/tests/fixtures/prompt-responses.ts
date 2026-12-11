/** Route one synthetic response per exact child prompt, independent of startup order. */
import type { FauxResponseFactory, FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";

/** Create a FIFO-compatible dispatcher that refuses ambiguous, unknown and duplicate prompts. */
export function promptResponses(responses: Readonly<Record<string, FauxResponseStep>>): FauxResponseFactory[] {
	const pending = new Set(Object.keys(responses));
	const dispatch: FauxResponseFactory = (context, options, state, model) => {
		const messages = JSON.stringify(context.messages);
		const matches = Object.keys(responses).filter((prompt) => messages.includes(JSON.stringify(prompt)));
		if (matches.length !== 1) throw new Error("Synthetic child prompt was missing or ambiguous");
		const prompt = matches[0]!;
		if (!pending.delete(prompt)) throw new Error(`Synthetic child prompt '${prompt}' was already handled`);
		const response = responses[prompt]!;
		return typeof response === "function" ? response(context, options, state, model) : response;
	};
	return Array.from({ length: pending.size }, () => dispatch);
}
