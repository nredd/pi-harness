import { deferred } from "@nredd/pi-test-lib/deferred";
import { settled, toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, getMessageText } from "@nredd/pi-test-lib/harness";
import { expect, test } from "vitest";
import { complete, GATE_ERROR, QUESTION, SessionFixture, state } from "./fixtures/session-support.ts";

test("ready-plan reply blocks completion with actionable headless guidance", async () => {
	const fixture = new SessionFixture();
	try {
		const harness = await fixture.create();
		// Supplying a UI, even in print mode, deliberately makes core's hasUI true.
		await harness.session.bindExtensions({ mode: "print" });
		harness.setResponses([
			complete("First"),
			complete("First"),
			fauxAssistantMessage("Restating the open threads."),
			toolCall("plan_mode_question", { questions: [QUESTION] }),
			complete("Second"),
			fauxAssistantMessage("OK"),
		]);
		await harness.session.prompt("/plan start");
		await harness.session.prompt("plan it");
		await harness.session.prompt("no, change the scope");
		await harness.session.prompt("ask me first");
		const completions = settled(harness, "plan_mode_complete");
		expect(completions.map((outcome) => outcome.isError)).toEqual([false, true, true]);
		expect(getMessageText(completions[0]?.result)).toContain("**Proposed Plan**");
		const blocked = getMessageText(completions[1]?.result);
		for (const needle of [
			GATE_ERROR,
			"reproposal_confirmation mode",
			"canonical Re-propose now choice",
			"plain-text replies do not unblock",
			"/plan finalize",
			"ui_unavailable",
		]) {
			expect(blocked).toContain(needle);
		}
		const questions = settled(harness, "plan_mode_question");
		expect(questions).toHaveLength(1);
		expect(getMessageText(questions[0]?.result)).toContain('"reason": "ui_unavailable"');
		expect(getMessageText(completions[2]?.result)).toContain(GATE_ERROR);
		expect(harness.getPendingResponseCount()).toBe(0);
	} finally {
		fixture.cleanup();
	}
});

test("finalize awaits its headless completion turn", async () => {
	const fixture = new SessionFixture();
	const release = deferred<void>();
	try {
		const harness = await fixture.create();
		const unsupported = async (): Promise<never> => {
			throw new Error("Unused host action");
		};
		await harness.session.bindExtensions({
			mode: "print",
			commandContextActions: {
				waitForIdle: () => harness.session.waitForIdle(),
				newSession: unsupported,
				fork: unsupported,
				navigateTree: unsupported,
				switchSession: unsupported,
				reload: () => harness.session.reload(),
			},
		});
		harness.setResponses([complete("First"), complete("First"), fauxAssistantMessage("Restating the open threads.")]);
		await harness.session.prompt("/plan start");
		await harness.session.prompt("plan it");
		await harness.session.prompt("no, change the scope");
		expect(getMessageText(settled(harness, "plan_mode_complete")[1]?.result)).toContain(GATE_ERROR);
		const entered = deferred<void>();
		harness.setResponses([
			async () => {
				entered.resolve();
				await release.promise;
				return complete("Final");
			},
		]);
		let returned = false;
		const finalize = harness.session.prompt("/plan finalize").then(() => {
			returned = true;
		});
		await entered.promise;
		expect(returned).toBe(false);
		release.resolve();
		await finalize;
		const completions = settled(harness, "plan_mode_complete");
		expect(completions).toHaveLength(3);
		expect(completions[2]?.isError).toBe(false);
		expect(getMessageText(completions[2]?.result)).toContain("# Final");
		expect(state(harness).latestPlan).toContain("# Final");
		expect(harness.getPendingResponseCount()).toBe(0);
	} finally {
		release.resolve();
		fixture.cleanup();
	}
});

for (const mode of ["print", "json"] as const) {
	test(`${mode} mode: /plan implement executes a ready plan and awaits its implementation turn`, async () => {
		const fixture = new SessionFixture();
		const release = deferred<void>();
		try {
			const harness = await fixture.create();
			const unsupported = async (): Promise<never> => {
				throw new Error("Unused host action");
			};
			const errors: string[] = [];
			await harness.session.bindExtensions({
				mode,
				onError: (error) => {
					errors.push(error.error);
				},
				commandContextActions: {
					waitForIdle: () => harness.session.waitForIdle(),
					newSession: unsupported,
					fork: unsupported,
					navigateTree: unsupported,
					switchSession: unsupported,
					reload: () => harness.session.reload(),
				},
			});
			harness.setResponses([complete("First")]);
			await harness.session.prompt("/plan start");
			await harness.session.prompt("plan it");
			expect(state(harness).enabled).toBe(true);
			expect(state(harness).awaitingAction).toBe(true);
			expect(harness.session.getActiveToolNames()).not.toContain("edit");

			await harness.session.prompt("/plan");
			expect(errors).toHaveLength(1);
			expect(errors[0]).toMatch(/\/plan implement, \/plan save, \/plan export, or \/plan exit/);
			expect(state(harness).enabled).toBe(true);
			expect(state(harness).awaitingAction).toBe(true);

			const entered = deferred<void>();
			harness.setResponses([
				async () => {
					entered.resolve();
					await release.promise;
					return fauxAssistantMessage("Implemented First.");
				},
			]);
			let returned = false;
			const implement = harness.session.prompt("/plan implement").then(() => {
				returned = true;
			});
			await entered.promise;
			expect(returned).toBe(false);
			release.resolve();
			await implement;

			expect(state(harness).enabled).toBe(false);
			expect(state(harness).awaitingAction).toBe(false);
			expect(harness.session.getActiveToolNames()).toContain("edit");
			expect(harness.getPendingResponseCount()).toBe(0);
			const lastAssistant = harness.session.agent.state.messages
				.slice()
				.reverse()
				.find((message) => message.role === "assistant");
			expect(getMessageText(lastAssistant)).toContain("Implemented First.");
		} finally {
			release.resolve();
			fixture.cleanup();
		}
	});
}
