/** Requesterless retry target (#1720): plain modules and plain objects only, no Pi host, fork or stock runtime. */
import { describe, expect, it, vi } from "vitest";
import type { Profile } from "../src/config.ts";
import { ExhaustionTracker, PROVIDER_DENIED } from "../src/exhaustion.ts";
import { PROVIDER_BLOCKED } from "../src/failure.ts";
import { Router } from "../src/router.ts";

const T0 = 1_700_000_000_000;
const profile: Profile = {
	id: "owned",
	name: "Owned",
	policy: { version: 1, kind: "strict-priority" } as never,
	chain: [
		{ provider: "anthropic", id: "sonnet", thinking: "high" },
		{ provider: "openai-codex", id: "terra" },
	],
};
const DENIAL = '{"error":{"code":403,"message":"Access to the service has been denied for your credential."}}';

/** A router whose usage and decision hooks fail the test if anything touches them. */
function setup() {
	const untouched = new Proxy(
		{},
		{
			get(_target, key) {
				// `denyProvider` stops reads for the denied provider; that is the only call a denial may make.
				if (key === "stopReads") return undefined;
				throw new Error(`usage touched: ${String(key)}`);
			},
		},
	);
	const tracker = new ExhaustionTracker(() => T0);
	const onDecision = vi.fn();
	return { router: new Router(untouched as never, tracker, () => T0, onDecision), tracker, onDecision };
}
const failedOn = (provider: string, id: string, errorMessage = "insufficient_quota") => ({
	model: { provider, id, api: "test" },
	message: { role: "assistant", content: [], stopReason: "error", errorMessage, timestamp: T0 },
});
const request = (failed: unknown, extra: object = {}) => ({ failed, thinkingLevel: "low", ...extra }) as never;

describe("Router.retain", () => {
	it("keeps the failed model of the profile, with its own thinking level, and touches no usage or decision hook", () => {
		const { router, onDecision } = setup();
		const kept = router.retain(profile, request(failedOn("anthropic", "sonnet")));
		expect(kept.model).toMatchObject({ provider: "anthropic", id: "sonnet" });
		expect(kept.thinkingLevel).toBe("high");
		expect(router.retain(profile, request(failedOn("openai-codex", "terra"))).thinkingLevel).toBe("low");
		expect(onDecision).not.toHaveBeenCalled();
	});

	it("refuses a retry with no failed model, naming the profile", () => {
		expect(() => setup().router.retain(profile, request(undefined))).toThrow(
			"retry refused, no failed model to keep for profile 'owned'",
		);
	});

	it("refuses a failed model outside the profile, naming the rejected model, even when it shares a provider", () => {
		const { router } = setup();
		expect(() => router.retain(profile, request(failedOn("synthetic", "other")))).toThrow(
			"failed model synthetic/other is not in profile 'owned'",
		);
		expect(() => router.retain(profile, request(failedOn("anthropic", "opus")))).toThrow(
			"failed model anthropic/opus is not in profile 'owned'",
		);
	});

	it("latches and refuses a provider denial, then refuses the latched provider, without any dispatch", () => {
		const { router, tracker } = setup();
		expect(() => router.retain(profile, request(failedOn("anthropic", "sonnet", DENIAL)))).toThrow(PROVIDER_DENIED);
		expect(tracker.isDenied("anthropic")).toBe(true);
		expect(() => router.retain(profile, request(failedOn("anthropic", "sonnet")))).toThrow(PROVIDER_BLOCKED);
	});

	it("refuses an aborted request", () => {
		const controller = new AbortController();
		controller.abort(new Error("synthetic cancel"));
		expect(() =>
			setup().router.retain(profile, request(failedOn("anthropic", "sonnet"), { signal: controller.signal })),
		).toThrow("synthetic cancel");
	});
});
