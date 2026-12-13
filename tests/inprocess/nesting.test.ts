/** Nested calls meet both the independently owned workflow tool and subagents' scoped gate. */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolCall } from "@nredd/pi-test-lib/faux";
import type { Harness } from "@nredd/pi-test-lib/harness";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agentStack, ask, closeAgentStack, jsonFile, report } from "./agents-support.ts";
import { isolateStackHome, loadOwned, loadThirdParty, ownedPackageDir } from "./support.ts";

let home: Awaited<ReturnType<typeof isolateStackHome>>;
let h: Harness;
beforeAll(async () => {
	home = await isolateStackHome();
	jsonFile(join(home.root, ".pi/workflows/settings.json"), { keywordTriggerEnabled: false });
	jsonFile(join(home.root, "agent/deferred-tools.json"), {
		alwaysActive: ["Agent", "read", "bash"],
		neverDefer: ["Agent"],
	});
	h = await agentStack(home.root, {
		factories: [await loadThirdParty("workflow"), await loadOwned("@nredd/pi-deferred-context-engine")],
		packages: [
			fileURLToPath(new URL("../", import.meta.resolve("@quintinshaw/pi-dynamic-workflows"))),
			ownedPackageDir("@nredd/pi-deferred-context-engine"),
		],
	});
});
afterAll(async () => {
	if (h) await closeAgentStack(h);
	await home.cleanup();
});

it("child refuses promoted workflow and enforces the background Agent allowlist", async () => {
	const answer = await ask(h, "general-purpose", [
		toolCall("search_tools", { query: "workflow", kind: "tool" }),
		toolCall("workflow", { script: "export const meta = { name: 'x', description: 'x' }" }),
		toolCall("Agent", { subagent_type: "general-purpose", description: "inner", prompt: "x", run_in_background: true }),
		report,
	]);
	expect(answer).toContain("Workflows are not available inside a subagent");
	expect(answer).toContain(
		'Nested agent type "general-purpose" is not allowed for this parent. Allowed: code-reviewer, critic.',
	);
});
