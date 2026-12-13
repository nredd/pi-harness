/** Concurrent real children share quota evidence, never selection epochs or recovery commitments. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCalls } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { expect } from "vitest";
import { answer, ScenarioSession, spawn } from "../../../packages/subagents/tests/fixtures/scenario-session.ts";
import { ExhaustionTracker } from "../../../packages/subscription-router/src/exhaustion.ts";
import {
	createSubscriptionRouter,
	type SubscriptionRouterOptions,
} from "../../../packages/subscription-router/src/index.ts";
import { CachedUsage, Clock } from "../../../packages/subscription-router/tests/fixtures/router.ts";

/** Invalidate one real child's pending confirmation without disturbing its sibling. */
export async function verifyConcurrentChildren(change: "pin" | "abort"): Promise<void> {
	const fixture = new ScenarioSession();
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("concurrent-a", 0);
	usage.set("concurrent-b", 0);
	const entered = deferred();
	const release = deferred();
	let waiting = 0;
	usage.onRefresh = async (provider) => {
		if (++waiting === 2) entered.resolve();
		await release.promise;
		usage.set(provider, 100);
	};
	const tracker = new ExhaustionTracker(clock.now);
	const options: SubscriptionRouterOptions = {
		config: {
			ok: true,
			profiles: [
				{
					id: "deep",
					name: "Deep",
					chain: [
						{ provider: "concurrent-a", id: "first" },
						{ provider: "concurrent-b", id: "second" },
					],
				},
			],
		},
		usage,
		tracker,
		now: clock.now,
	};
	Reflect.set(globalThis, Symbol.for("pi-harness:tier-router"), options);
	writeFileSync(
		join(fixture.agentDir, "settings.json"),
		JSON.stringify({
			extensions: [fileURLToPath(new URL("./tier-router.ts", import.meta.url))],
			// Retryable errors below: retry confirmation is what a pin or abort invalidates (terminal errors are no longer
			// confirmed at settle, cut R1, #1720). A zero delay keeps native timers out of the run.
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
		}),
	);
	const a = fixture.physical(
		"concurrent-a",
		"first",
		Array.from({ length: 2 }, () =>
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "429 Too Many Requests: rate_limit_error",
				timestamp: clock.now(),
			}),
		),
	);
	const b = fixture.physical("concurrent-b", "second", [answer("SIBLING RECOVERED")]);
	const h = await fixture.start({ noRouter: true, factories: [createSubscriptionRouter(options)] });
	h.setResponses([
		toolCalls(spawn("pin this child", { model: "router/deep" }), spawn("recover this child", { model: "router/deep" })),
		answer("SPAWNED"),
		answer("NOTED"),
		answer("NOTED"),
	]);
	await h.session.prompt("start two children");
	await entered.promise;
	const ids = h.session.messages.flatMap((message) =>
		message.role === "toolResult" && message.toolName === "Agent"
			? message.content.flatMap((part) => (part.type === "text" ? [part.text.match(/Agent ID: (\S+)/)?.[1]] : []))
			: [],
	);
	const [first, second] = ids;
	if (!first || !second) throw new Error("Missing concurrent children");
	const pinned = fixture.record(first);
	const sibling = fixture.record(second);
	const pinSession = pinned.session;
	const siblingSession = sibling.session;
	if (!pinSession || !siblingSession) throw new Error("Missing live child session");
	// Core omits a retryable failure itself before it asks for the retry route; the router must add no edit of its own.
	// Compare the edit entries themselves, not just their number: the same count with different targets is a change too.
	const edits = (session: typeof pinSession) =>
		session.sessionManager
			.getBranch()
			.flatMap((entry) =>
				entry.type === "context_edit"
					? [{ id: entry.id, targetId: entry.targetId, replacement: entry.replacement }]
					: [],
			);
	const [pinnedBefore, siblingBefore] = [edits(pinSession), edits(siblingSession)];
	try {
		const cancellation = change === "abort" ? pinSession.abort() : pinSession.setModel(b.getModel());
		if (change === "pin") await cancellation;
		release.resolve();
		await Promise.all([pinned.promise, sibling.promise, cancellation]);
		expect([a.state.callCount, b.state.callCount]).toEqual([2, 1]);
		expect(pinned.session).toBe(pinSession);
		expect(sibling.session).toBe(siblingSession);
		expect(["error", "stopped"]).toContain(pinned.status);
		expect(sibling).toMatchObject({ status: "completed", result: "SIBLING RECOVERED" });
		expect(edits(pinSession)).toEqual(pinnedBefore);
		expect(edits(siblingSession)).toEqual(siblingBefore);
		expect(tracker.active()).toMatchObject([{ provider: "concurrent-a" }]);
	} finally {
		release.resolve();
		await fixture.dispose();
		Reflect.deleteProperty(globalThis, Symbol.for("pi-harness:tier-router"));
		Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:manager"));
	}
}
