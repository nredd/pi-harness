import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

vi.mock("../src/credential-source.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/credential-source.ts")>()),
	resolveCredential: async () => null,
}));

test("OpenAI reports no auth when a configured credential source resolves to nothing", async () => {
	withConfig({ openaiApiKey: "configured" }, { OPENAI_API_KEY: undefined });
	const { resolveOpenAIAuth } = await freshImport<typeof import("../src/openai-search.ts")>("openai-search.ts");
	assert.equal(await resolveOpenAIAuth(), undefined);
});
