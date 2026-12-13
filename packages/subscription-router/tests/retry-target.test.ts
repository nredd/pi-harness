/** Requesterless retry target (#1720): plain modules and plain objects only, no Pi host, fork or stock runtime. */
import { describe, expect, it, vi } from "vitest";
import type { Profile } from "../src/config.ts";
import { PROVIDER_DENIED, ProviderDenialLatch } from "../src/exhaustion.ts";
import { PROVIDER_BLOCKED } from "../src/failure.ts";
import { PARTIAL_REPLAY_REFUSED, Router } from "../src/router.ts";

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
	const tracker = new ProviderDenialLatch();
	const onDecision = vi.fn();
	return { router: new Router(untouched as never, tracker, () => T0, onDecision), tracker, onDecision };
}
const failedOn = (provider: string, id: string, errorMessage = "insufficient_quota", content: unknown[] = []) => ({
	model: { provider, id, api: "test" },
	message: { role: "assistant", content, stopReason: "error", errorMessage, timestamp: T0 },
});
const PARTIAL = [{ type: "text", text: "already visible" }];
const retain = (router: Router, failed: unknown, extra: object = {}) =>
	router.retain(profile, failed as never, { thinkingLevel: "low", ...extra } as never);

describe("Router.route retry", () => {
	it("retains the failed model and refuses an unidentified retry without selecting", async () => {
		const { router, onDecision } = setup();
		const request = { reason: "retry", thinkingLevel: "low", failed: failedOn("anthropic", "sonnet") } as never;
		expect((await router.route(profile, request, {} as never)).model.id).toBe("sonnet");
		await expect(
			router.route(profile, { reason: "retry", thinkingLevel: "low" } as never, {} as never),
		).rejects.toThrow("no identified failed model");
		expect(onDecision).not.toHaveBeenCalled();
	});
});

describe("Router.retain", () => {
	it("keeps the failed model of the profile, with its own thinking level, and touches no usage or decision hook", () => {
		const { router, onDecision } = setup();
		const kept = retain(router, failedOn("anthropic", "sonnet"));
		expect(kept.model).toMatchObject({ provider: "anthropic", id: "sonnet" });
		expect(kept.thinkingLevel).toBe("high");
		expect(retain(router, failedOn("openai-codex", "terra")).thinkingLevel).toBe("low");
		expect(onDecision).not.toHaveBeenCalled();
	});

	it("refuses a failed model outside the profile, naming the rejected model, even when it shares a provider", () => {
		const { router } = setup();
		expect(() => retain(router, failedOn("synthetic", "other"))).toThrow(
			"failed model synthetic/other is not in profile 'owned'",
		);
		expect(() => retain(router, failedOn("anthropic", "opus"))).toThrow(
			"failed model anthropic/opus is not in profile 'owned'",
		);
	});

	it("latches and refuses a provider denial, then refuses the latched provider, without any dispatch", () => {
		const { router, tracker } = setup();
		expect(() => retain(router, failedOn("anthropic", "sonnet", DENIAL))).toThrow(PROVIDER_DENIED);
		expect(tracker.isDenied("anthropic")).toBe(true);
		expect(() => retain(router, failedOn("anthropic", "sonnet"))).toThrow(PROVIDER_BLOCKED);
		// A repeated denial on the latched provider is refused as blocked, not announced again.
		expect(() => retain(router, failedOn("anthropic", "sonnet", DENIAL))).toThrow(PROVIDER_BLOCKED);
	});

	it("refuses output after a quota failure; a non-quota failure replays on the same model", () => {
		const { router } = setup();
		for (const errorMessage of ["402: prepayment credits depleted", "429 Too Many Requests"]) {
			expect(() => retain(router, failedOn("anthropic", "sonnet", errorMessage, PARTIAL))).toThrow(
				PARTIAL_REPLAY_REFUSED,
			);
			// Without output the same failure is kept on the model like any retry.
			expect(retain(router, failedOn("anthropic", "sonnet", errorMessage)).model).toMatchObject({ id: "sonnet" });
		}
		const kept = retain(router, failedOn("anthropic", "sonnet", "overloaded_error", PARTIAL));
		expect(kept.model).toMatchObject({ provider: "anthropic", id: "sonnet" });
	});

	it("refuses an aborted request", () => {
		const controller = new AbortController();
		controller.abort(new Error("synthetic cancel"));
		expect(() => retain(setup().router, failedOn("anthropic", "sonnet"), { signal: controller.signal })).toThrow(
			"synthetic cancel",
		);
	});
});
