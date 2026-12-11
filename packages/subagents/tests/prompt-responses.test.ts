/** Prompt-keyed fixture routing is independent of arrival order and fails closed. */
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { promptResponses } from "./fixtures/prompt-responses.ts";

const response = (text: string) => fauxAssistantMessage(text);
const context = (text: string) => ({ messages: [{ role: "user", content: [{ type: "text", text }] }] }) as never;

describe("prompt-keyed child fixtures", () => {
	it.each([
		["alpha", "beta"],
		["beta", "alpha"],
	])("routes arrival order %s then %s", async (first, second) => {
		const steps = promptResponses({ alpha: response("A"), beta: response("B") });
		const outputs = { alpha: "A", beta: "B" };
		for (const [index, key] of [first!, second!].entries()) {
			const result = await steps[index]!(context(key), undefined, {} as never, {} as never);
			expect(result.content).toEqual([{ type: "text", text: outputs[key as keyof typeof outputs] }]);
		}
	});

	it("rejects unknown, ambiguous and repeated prompts without using another response", async () => {
		const [step] = promptResponses({ alpha: response("A"), beta: response("B") });
		expect(() => step!(context("unknown"), undefined, {} as never, {} as never)).toThrow("missing or ambiguous");
		expect(() =>
			step!({ messages: [{ text: "alpha" }, { text: "beta" }] } as never, undefined, {} as never, {} as never),
		).toThrow("missing or ambiguous");
		await step!(context("alpha"), undefined, {} as never, {} as never);
		expect(() => step!(context("alpha"), undefined, {} as never, {} as never)).toThrow("already handled");
		const result = await step!(context("beta"), undefined, {} as never, {} as never);
		expect(result.content).toEqual([{ type: "text", text: "B" }]);
	});
});
