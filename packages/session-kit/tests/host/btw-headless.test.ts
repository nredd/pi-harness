import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { expect, test } from "vitest";
import { registerBtw } from "../../src/ergonomics/btw.ts";

for (const mode of ["text", "json"] as const) {
	test(`/btw <question> writes its answer to stderr in ${mode} mode`, async ({ onTestFinished }) => {
		const harness = await createHarness({ extensionFactories: [registerBtw] });
		onTestFinished(() => harness.cleanup());
		harness.setResponses([fauxAssistantMessage("synthetic-side-answer")]);

		const { exitCode, stdout, stderr } = await runStockPrint(harness, {
			mode,
			initialMessage: "/btw synthetic-side-question",
		});

		expect(exitCode).toBe(0);
		expect(stderr).toBe("synthetic-side-answer\n");
		expect(stdout).not.toContain("synthetic-side-answer");
		expect(harness.session.messages).toEqual([]);
	});
}
