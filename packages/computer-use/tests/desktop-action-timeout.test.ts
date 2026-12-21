import { expect, test } from "vitest";
import type { HelperActResult } from "../src/platform/types.ts";
import { installFakeDesktop, wireButton, wireNode } from "./support/fake-desktop.mjs";
import { desktopDetails } from "./support/tool-details.ts";

const ref = "@e2";

test.for([
	{ action: { action: "press", ref }, timeoutMs: 15_000 },
	{ action: { action: "setText", ref, text: "x" }, timeoutMs: 15_000 },
	{ action: { action: "setText", ref, text: "x".repeat(400) }, timeoutMs: 26_000 },
] as const)("single desktop action sends a $timeoutMs ms transport budget", async ({ action, timeoutMs }, ctx) => {
	const fake = await installFakeDesktop(ctx.onTestFinished);
	fake.tree = [
		action.action === "press"
			? wireButton("control", "Save")
			: wireNode("control", "AXTextField", "Draft", { canSetValue: true }),
	];
	const { stateId } = await fake.observe();
	const budgets: number[] = [];
	fake.actHook = (_request, options): HelperActResult => {
		budgets.push((options as { timeoutMs: number }).timeoutMs);
		return { outcome: "unknown", error: { code: "timeout", message: "fixture timeout" } };
	};
	const result = await fake.call(fake.bridge.executeAct, { stateId, actions: [action] });
	expect(desktopDetails(result).execution.outcome).toBe("unknown");
	expect(budgets).toEqual([timeoutMs]);
});
