/**
 * Requester-owned host contract (#1720), synthetic and in process. The historical receipt in
 * `policy-compatibility-edges.test.ts` stays the executable definition of `legacy`; these tests only
 * define what `ownership: "requester-owned"` adds. Nothing here is stock evidence: no stock runtime,
 * fork fixture or session scenario runs.
 */
import type { ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { expect, it, vi } from "vitest";
import type { Profile } from "../src/config.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const profile: Profile = {
	id: "owned",
	name: "Owned",
	chain: [
		{ provider: "a", id: "sonnet" },
		{ provider: "b", id: "terra" },
	],
};
const modelRegistry = {
	find: (provider: string, id: string) => ({ provider, id, api: "test" }),
	hasConfiguredAuth: () => true,
};

async function load(ownership?: "legacy" | "requester-owned") {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set("a", 10);
	usage.set("b", 50);
	const recording = createRecordingPi({ overrides: { registerVirtualModel: vi.fn(), appendEntry: vi.fn() } });
	await createSubscriptionRouter({
		config: { ok: true, profiles: [profile] },
		usage,
		tracker: new ExhaustionTracker(clock.now),
		now: clock.now,
		...(ownership ? { ownership } : {}),
	})(recording.pi);
	const registration = vi.mocked(recording.pi.registerVirtualModel).mock.calls[0]?.[0];
	if (!registration) throw new Error("router did not register");
	const request = { reason: "user", thinkingLevel: "off", messages: [] } as never;
	return { recording, usage, registration, request };
}

const requesterless = { modelRegistry } as never;
const requester = () => {
	const appendEntry = vi.fn();
	return {
		appendEntry,
		ctx: { modelRegistry, session: { sessionManager: { getBranch: () => [] } }, appendEntry } as never,
	};
};

it("legacy (default) still logs a requesterless route through the registrant", async () => {
	for (const ownership of [undefined, "legacy" as const]) {
		const { recording, registration, request } = await load(ownership);
		await registration.route(request, requesterless);
		expect(recording.pi.appendEntry).toHaveBeenCalledTimes(1);
	}
});

it("requester-owned never writes a requesterless route to any session, but still routes and keeps it for status", async () => {
	const { recording, registration, request } = await load("requester-owned");
	const route = await registration.route(request, requesterless);
	expect(route.model).toMatchObject({ provider: "a", id: "sonnet" });
	expect(recording.pi.appendEntry).not.toHaveBeenCalled();
	const notify = vi.fn();
	await recording.commands.get("router")?.handler("status", {
		scopedModels: [],
		sessionManager: {},
		ui: { notify },
		modelRegistry,
	} as unknown as ExtensionCommandContext);
	expect(String(notify.mock.calls[0]?.[0])).toContain("router/owned user -> a/sonnet");
});

it("requester-owned writes only through the requester that made the request", async () => {
	const { recording, registration, request } = await load("requester-owned");
	const first = requester();
	const second = requester();
	await registration.route(request, first.ctx);
	await registration.route(request, first.ctx);
	expect(first.appendEntry).toHaveBeenCalledTimes(1);
	expect(first.appendEntry).toHaveBeenCalledWith("router:decision", expect.objectContaining({ chosen: "a/sonnet" }));
	expect(second.appendEntry).not.toHaveBeenCalled();
	expect(recording.pi.appendEntry).not.toHaveBeenCalled();
});

it.each(["legacy", "requester-owned"] as const)("settle on a confirmed quota error (%s)", async (ownership) => {
	const { recording, usage } = await load(ownership);
	const notify = vi.fn();
	const ctx = {
		model: { provider: "router", id: "owned" },
		signal: new AbortController().signal,
		sessionManager: { getBranch: () => [] },
		scopedModels: [],
		ui: { notify },
		modelRegistry,
	} as unknown as ExtensionContext;
	const failed = {
		sourceEntry: { id: "failed" },
		messages: [
			{
				role: "assistant",
				content: [],
				provider: "a",
				model: "sonnet",
				stopReason: "error",
				errorMessage: "insufficient_quota",
				timestamp: new Clock().now(),
			},
		],
	};
	const settle = recording.handlers.get("agent_before_settle")?.[0] as (
		e: unknown,
		c: ExtensionContext,
	) => Promise<unknown>;
	const outcome = await settle({ entries: [], context: { contextEntries: [failed] } }, ctx);
	if (ownership === "requester-owned") {
		// Fail closed even with a live, unaborted signal: its presence does not prove cancellation safety.
		expect(outcome).toBeUndefined();
		expect(usage.reads).toEqual([]);
		expect(notify).not.toHaveBeenCalled();
	} else {
		// Control: legacy reaches confirmation (the read happens), so the guard above is what stops it.
		expect(usage.reads.length).toBeGreaterThan(0);
	}
});
