/**
 * Retry recovery through the real retry machinery, and the fail-closed terminal contract (#1720): the
 * router registers no `agent_before_settle` handler, so a terminal quota error is never confirmed,
 * edited or continued and only a fresh user request dispatches again. The pre-#1720 terminal cases
 * live at the baseline in README "Legacy routing receipts".
 */
import { fauxAssistantMessage, fauxToolCall, getAssistantTexts } from "@nredd/pi-test-lib/harness";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { CachedUsage, Clock, prompt, type RouterScenario, startRouter } from "../fixtures/router.ts";

const TERMINAL = "insufficient_quota: You exceeded your current quota";
const RETRY = "429 Too Many Requests: rate_limit_error";

describe("router recovery through a real session", () => {
	let scenario: RouterScenario | undefined;
	afterEach(() => scenario?.cleanup());

	/** A's tool turn succeeds, its follow-up fails; a fresh read may confirm A exhausted. */
	async function exercise(errorMessage: string, confirm: boolean) {
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		usage.set("spike-a", 0);
		usage.set("spike-b", 0);
		usage.onRefresh = (provider) => {
			if (provider === "spike-a" && confirm) usage.set(provider, 100);
		};
		scenario = await startRouter(usage, "ordered", [
			(pi) => {
				pi.registerTool({
					name: "probe",
					label: "Probe",
					description: "Record the tool turn before failure",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "tool-ran" }], details: undefined }),
				});
			},
		]);
		const [a, b] = scenario.providers;
		const roles: string[][] = [];
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("probe", {}), { stopReason: "toolUse" }),
			...Array.from({ length: 8 }, () =>
				fauxAssistantMessage("", { stopReason: "error", errorMessage, timestamp: clock.now() }),
			),
		]);
		b.setResponses(
			Array.from({ length: 4 }, () => (context) => {
				roles.push(context.messages.map((message) => message.role));
				return fauxAssistantMessage("RECOVERED on spike-b/terra-b");
			}),
		);
		const messages = await prompt(scenario);
		const { harness, tracker, notifications } = scenario;
		expect(harness.eventsOfType("tool_execution_end")).toMatchObject([
			{ toolName: "probe", isError: false, result: { content: [{ type: "text", text: "tool-ran" }] } },
		]);
		expect(a.state.callCount).toBe(2);
		expect(usage.reads).toHaveLength(1);
		expect(usage.reads[0]).toMatchObject({ provider: "spike-a", options: { fresh: true, notBefore: clock.now() } });
		expect(harness.session.model).toMatchObject({ provider: "router", id: "spike" });
		return { harness, tracker, notifications, b, roles, messages, clock };
	}

	it.each([TERMINAL, RETRY])("does not replay emitted text or tool calls after %s", async (errorMessage) => {
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		usage.set("spike-a", 0);
		usage.set("spike-b", 0);
		usage.onRefresh = (provider) => usage.set(provider, 100);
		let effects = 0;
		scenario = await startRouter(usage, "ordered", [
			(pi) => {
				pi.registerTool({
					name: "probe",
					label: "Probe",
					description: "Count effects",
					parameters: Type.Object({}),
					execute: async () => {
						effects++;
						return { content: [{ type: "text", text: "done" }], details: undefined };
					},
				});
			},
		]);
		const [a, b] = scenario.providers;
		a.setResponses([
			fauxAssistantMessage(fauxToolCall("probe", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage([{ type: "text", text: "already visible" }, fauxToolCall("probe", {})], {
				stopReason: "error",
				errorMessage,
				timestamp: clock.now(),
			}),
		]);
		b.setResponses([fauxAssistantMessage("already visible")]);
		await prompt(scenario);
		const deltas = scenario.harness
			.eventsOfType("message_update")
			.flatMap((event) =>
				event.assistantMessageEvent.type === "text_delta" ? [event.assistantMessageEvent.delta] : [],
			);
		expect(deltas.join("")).toBe("already visible");
		expect(effects).toBe(1);
		expect(a.state.callCount).toBe(2);
		expect(b.state.callCount).toBe(0);
		// A terminal error is never confirmed at settle (approved fail-closed contract): nothing is read or marked.
		// The retry row asserts no read or mark count: on a requester-carrying host the retry route may confirm, which
		// is that path's behavior and not part of this case.
		if (errorMessage === TERMINAL) {
			expect(usage.reads).toEqual([]);
			expect(scenario.tracker.active()).toEqual([]);
		}
	});

	it.each(["overloaded", "length", "overflow", "unconfirmed quota"] as const)(
		"preserves core same-model recovery after partial %s",
		async (kind) => {
			const clock = new Clock();
			const usage = new CachedUsage(clock);
			usage.set("spike-a", 0);
			scenario = await startRouter(
				usage,
				"ordered",
				[
					(pi) => {
						pi.on("session_before_compact", (event) => ({
							compaction: {
								summary: "recovered input",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
							},
						}));
					},
				],
				{ compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			);
			const [a, b] = scenario.providers;
			a.setResponses([
				fauxAssistantMessage("partial", {
					stopReason: kind === "length" ? "length" : "error",
					errorMessage:
						kind === "overloaded"
							? "overloaded_error"
							: kind === "overflow"
								? "prompt is too long"
								: kind === "unconfirmed quota"
									? RETRY
									: undefined,
					timestamp: clock.now(),
				}),
				fauxAssistantMessage("recovered"),
			]);
			await scenario.harness.session.prompt("x".repeat(5000));
			expect(a.state.callCount).toBe(2);
			expect(b.state.callCount).toBe(0);
			expect(getAssistantTexts(scenario.harness)).toContain("recovered");
			expect(usage.reads).toHaveLength(kind === "unconfirmed quota" ? 1 : 0);
		},
	);

	it("a terminal error stays inert, with or without an abort, and only a fresh request dispatches again", async () => {
		for (const abort of [false, true]) {
			const clock = new Clock();
			const usage = new CachedUsage(clock);
			usage.set("spike-a", 0);
			usage.set("spike-b", 0);
			// If anything still confirmed at settle, this would read, mark and move on to B.
			usage.onRefresh = (provider) => usage.set(provider, 100);
			scenario = await startRouter(usage);
			const [a, b] = scenario.providers;
			const terminal = fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: TERMINAL,
				timestamp: clock.now(),
			});
			a.setResponses([
				// With `abort`, cancel from inside the first dispatch so the abort cannot precede it.
				abort
					? () => {
							void scenario?.harness.session.abort();
							return terminal;
						}
					: terminal,
				fauxAssistantMessage("fresh request"),
			]);
			b.setResponses([fauxAssistantMessage("must not run")]);
			await scenario.harness.session.prompt("one");
			expect(scenario.providers.map((provider) => provider.state.callCount)).toEqual([1, 0, 0]);
			expect(usage.reads).toEqual([]);
			expect(scenario.tracker.active()).toEqual([]);
			expect(scenario.notifications).toEqual([]);
			expect(scenario.harness.session.sessionManager.getBranch().filter((e) => e.type === "context_edit")).toEqual([]);
			// The transcript keeps the failed response from A: the original error, or `aborted` when the abort landed
			// first. It never holds a response from another model.
			const assistants = scenario.harness.session.messages.filter((m) => m.role === "assistant");
			expect(assistants).toHaveLength(1);
			const [last] = assistants;
			expect(["error", "aborted"]).toContain(last?.stopReason);
			if (last?.stopReason === "error") expect(last.errorMessage).toBe(TERMINAL);
			if (!abort) expect(last).toMatchObject({ stopReason: "error", errorMessage: TERMINAL });
			await prompt(scenario);
			expect(a.state.callCount).toBe(2);
			expect(b.state.callCount).toBe(0);
			scenario.cleanup();
			scenario = undefined;
		}
	});

	it("unconfirmed transient failures exhaust the core retry budget on the same model", async () => {
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		usage.set("spike-a", 0);
		usage.set("spike-b", 0);
		scenario = await startRouter(usage);
		scenario.providers[0].setResponses(
			Array.from({ length: 8 }, () =>
				fauxAssistantMessage("", { stopReason: "error", errorMessage: RETRY, timestamp: clock.now() }),
			),
		);
		await prompt(scenario);
		expect(scenario.providers.map((provider) => provider.state.callCount)).toEqual([4, 0, 0]);
		expect(scenario.harness.eventsOfType("auto_retry_start")).toHaveLength(3);
		expect(scenario.tracker.active()).toEqual([]);
	});

	it("retry quota error recovers to B", async () => {
		const { harness, tracker, b, roles, messages } = await exercise(RETRY, true);
		expect(messages.map((message) => message.provider)).toEqual(["spike-a", "spike-a", "spike-b"]);
		expect(harness.eventsOfType("auto_retry_start")).toMatchObject([{ attempt: 1, delayMs: 0, errorMessage: RETRY }]);
		expect(getAssistantTexts(harness)).toContain("RECOVERED on spike-b/terra-b");
		expect(b.state.callCount).toBe(1);
		expect(roles).toEqual([["system", "user", "assistant", "toolResult"]]);
		expect(tracker.active()).toMatchObject([{ provider: "spike-a" }]);
	});
});
