/** Nested background Agent calls meet subagents' scoped allowlist. */
import { join } from "node:path";
import { toolCall } from "@nredd/pi-test-lib/faux";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agentStack, ask, closeAgentStack, jsonFile, report } from "../../../preset/tests/host/agents-support.ts";
import { isolateStackHome, loadOwned, ownedPackageDir } from "./support.ts";

let home: Awaited<ReturnType<typeof isolateStackHome>>;
let h: Harness;
beforeAll(async () => {
	home = await isolateStackHome();
	jsonFile(join(home.root, "agent/deferred-tools.json"), {
		alwaysActive: ["Agent", "read", "bash"],
		neverDefer: ["Agent"],
	});
	h = await agentStack(home.root, {
		factories: [await loadOwned("@nredd/pi-deferred-context-engine")],
		packages: [ownedPackageDir("@nredd/pi-deferred-context-engine")],
	});
});
afterAll(async () => {
	if (h) await closeAgentStack(h);
	await home.cleanup();
});

it("child enforces the background Agent allowlist", async () => {
	const answer = await ask(h, "general-purpose", [
		toolCall("Agent", { subagent_type: "general-purpose", description: "inner", prompt: "x", run_in_background: true }),
		report,
	]);
	expect(answer).toContain(
		'Nested agent type "general-purpose" is not allowed for this parent. Allowed: code-reviewer, critic.',
	);
});
