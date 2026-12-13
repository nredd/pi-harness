import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

vi.mock("../src/credential-source.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/credential-source.ts")>()),
	resolveCredential: async () => null,
}));

test("xAI reports no auth when a configured credential source resolves to nothing", async () => {
	withConfig({ xaiApiKey: "configured" });
	const { resolveXaiAuth } = await freshImport<typeof import("../src/xai-search.ts")>("xai-search.ts");
	assert.equal(await resolveXaiAuth(), undefined);
});
