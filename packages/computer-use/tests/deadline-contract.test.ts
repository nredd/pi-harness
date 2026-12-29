// What `act_ui` says for the replies of a Windows helper past its request deadline (nredd/pi-harness#2094).
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import type { HelperActResult } from "../src/platform/types.ts";
import replies from "./fixtures/windows-deadline-replies.json" with { type: "json" };
import { installFakeDesktop, wireButton } from "./support/fake-desktop.mjs";

test.for([false, true])("typing cut short by the deadline says what was posted (batch %s)", async (batch, context) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", batch ? "1" : "0");
	context.onTestFinished(() => void vi.unstubAllEnvs());
	const fake = await installFakeDesktop(context.onTestFinished);
	// A Mac host refuses to type in strict headless mode before the helper is asked.
	const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
	context.onTestFinished(() => platform.mockRestore());
	fake.tree = [wireButton("b1", "Go")];
	const { stateId } = await fake.observe();
	const step = replies.typeTextPartial.reply as unknown as HelperActResult;
	fake.actResult = step;
	fake.actBatchResult = { outcome: "unknown", performed: { transaction: true }, steps: [step], stoppedAt: 0 };
	const actions = [{ action: "typeText" as const, ref: "@e2", text: replies.typeTextPartial.request.text }];
	const text = fake.text(await fake.call(fake.bridge.executeAct, { stateId, actions }));
	assert.match(text, /^Stopped at action 1 \(input_deadline_expired\)\. 4 input events posted\. Do not replay /);
});

test("a batch refused at a later action keeps the actions that ran", async ({ onTestFinished }) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	onTestFinished(() => void vi.unstubAllEnvs());
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("b1", "Go")];
	const { stateId } = await fake.observe();
	fake.actBatchResult = replies.batchLate.reply as unknown as HelperActResult;
	const press = { action: "press" as const, ref: "@e2" };
	const text = fake.text(await fake.call(fake.bridge.executeAct, { stateId, actions: [press, press] }));
	assert.match(
		text,
		/^Stopped at action 2 \(input_deadline_expired\)[^\n]+Action 1 ran before it and may have delivered input\./,
	);
});
