/** Snapshot handoff (#1720): plain modules and a fake event bus only; no Pi host, fork or stock runtime. */
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { Profile, ProviderConfig } from "../src/config.ts";
import {
	answerProfileRequests,
	buildRouteSnapshot,
	REPLY_WINDOW_MS,
	type RouteBus,
	type RouteSnapshot,
	RPC_PROFILE,
	requestRouteSnapshot,
	verifyRouteSnapshot,
} from "../src/route-snapshot.ts";

const profile = (extra: Partial<Profile> = {}): Profile => ({
	id: "owned",
	name: "Owned",
	chain: [
		{ provider: "a", id: "one" },
		{ provider: "b", id: "two" },
	],
	...extra,
});
const declarations = { a: { collector: "x" }, c: { collector: "unrelated" } } as unknown as Record<
	string,
	ProviderConfig
>;

/** A synchronous bus whose `on` returns an unsubscribe, like the extension bus. */
function bus(): RouteBus & { listeners: number } {
	const events = new EventEmitter();
	const value = {
		listeners: 0,
		on(channel: string, handler: (data: unknown) => unknown) {
			events.on(channel, handler);
			value.listeners++;
			return () => {
				events.off(channel, handler);
				value.listeners--;
			};
		},
		emit: (channel: string, data: unknown) => void events.emit(channel, data),
	};
	return value;
}

const snapshotFor = (loaded: Profile) => (id: string) =>
	id === loaded.id ? buildRouteSnapshot(loaded, declarations) : undefined;

describe("buildRouteSnapshot", () => {
	it("copies the exact profile and only the chain providers' declarations, with a content digest", () => {
		const loaded = profile({ policy: { version: 1, kind: "strict-priority" } as never });
		const snapshot = buildRouteSnapshot(loaded, declarations);
		expect(snapshot.profile).toEqual(loaded);
		expect(snapshot.profile).not.toBe(loaded);
		expect(snapshot.providers).toEqual({ a: { collector: "x" } });
		expect(snapshot.digest).toMatch(/^[0-9a-f]{64}$/);
		// Later changes to the loaded profile do not reach the snapshot.
		loaded.name = "Changed";
		expect(snapshot.profile.name).toBe("Owned");
	});

	it("separates same-target profiles that differ in policy, strategy, reorder and declarations", () => {
		const digests = new Set([
			buildRouteSnapshot(profile(), declarations).digest,
			buildRouteSnapshot(profile({ strategy: "balanced" }), declarations).digest,
			buildRouteSnapshot(profile({ policy: { version: 1, kind: "strict-priority" } as never }), declarations).digest,
			buildRouteSnapshot(profile({ chain: [...profile().chain].reverse() }), declarations).digest,
			buildRouteSnapshot(profile(), { a: { collector: "y" } } as never).digest,
		]);
		expect(digests.size).toBe(5);
		// Key order and undefined fields never change the digest.
		const reordered = { chain: profile().chain, name: "Owned", id: "owned", strategy: undefined } as Profile;
		expect(buildRouteSnapshot(reordered, declarations).digest).toBe(buildRouteSnapshot(profile(), declarations).digest);
	});
});

describe("verifyRouteSnapshot", () => {
	it("accepts an intact snapshot, including after a JSON round trip", () => {
		const snapshot = buildRouteSnapshot(profile(), declarations);
		expect(verifyRouteSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
	});

	it.each([
		["nothing", undefined],
		["a wrong version", { v: 2 }],
		["a missing chain", { v: 1, profile: { id: "x" }, providers: {}, digest: "d" }],
		["an empty chain", { v: 1, profile: { id: "x", chain: [] }, providers: {}, digest: "d" }],
		["no providers", { v: 1, profile: { id: "x", chain: [{}] }, digest: "d" }],
		["no digest", { v: 1, profile: { id: "x", chain: [{}] }, providers: {} }],
	])("refuses %s", (_name, raw) => {
		expect(() => verifyRouteSnapshot(raw)).toThrow(/not a snapshot/);
	});

	it("refuses changed content under the old digest", () => {
		const snapshot = JSON.parse(JSON.stringify(buildRouteSnapshot(profile(), declarations))) as RouteSnapshot;
		snapshot.providers = {};
		expect(() => verifyRouteSnapshot(snapshot)).toThrow(/digest does not match/);
	});
});

describe("profile handoff over the event bus", () => {
	it("hands over the profile as loaded, even if the source changes afterwards, and unsubscribes", async () => {
		const events = bus();
		const loaded = profile();
		answerProfileRequests(events, snapshotFor(loaded));
		const before = events.listeners;
		const received = await requestRouteSnapshot(events, "owned", 1);
		loaded.strategy = "balanced"; // a later config reload must not reach what was handed over
		expect(received.profile).toEqual(profile());
		expect(received.digest).toBe(buildRouteSnapshot(profile(), declarations).digest);
		expect(events.listeners).toBe(before);
	});

	it("rejects missing authority: nobody answers, or the profile is unknown", async () => {
		await expect(requestRouteSnapshot(bus(), "owned", 1)).rejects.toThrow(/no router answered/);
		const events = bus();
		answerProfileRequests(events, snapshotFor(profile()));
		await expect(requestRouteSnapshot(events, "other", 1)).rejects.toThrow(/no router answered/);
	});

	it("accepts several routers that agree and rejects ones that conflict", async () => {
		const agree = bus();
		answerProfileRequests(agree, snapshotFor(profile()));
		answerProfileRequests(agree, snapshotFor(profile()));
		expect((await requestRouteSnapshot(agree, "owned", 1)).profile.id).toBe("owned");
		const conflict = bus();
		answerProfileRequests(conflict, snapshotFor(profile()));
		answerProfileRequests(conflict, snapshotFor(profile({ strategy: "balanced" })));
		await expect(requestRouteSnapshot(conflict, "owned", 1)).rejects.toThrow(/conflicting routers/);
	});

	it("rejects a reply that is corrupt or for another profile", async () => {
		const corrupt = bus();
		corrupt.on(RPC_PROFILE, (raw) => {
			const { requestId } = raw as { requestId: string };
			const bad = JSON.parse(JSON.stringify(buildRouteSnapshot(profile(), declarations)));
			bad.profile.name = "tampered";
			corrupt.emit(`${RPC_PROFILE}:reply:${requestId}`, { success: true, data: bad });
		});
		await expect(requestRouteSnapshot(corrupt, "owned", 1)).rejects.toThrow(/digest does not match/);
		const wrong = bus();
		answerProfileRequests(wrong, () => buildRouteSnapshot(profile({ id: "different" }), declarations));
		await expect(requestRouteSnapshot(wrong, "owned", 1)).rejects.toThrow(/different profile/);
	});

	it("ignores requests that are not requests", async () => {
		const events = bus();
		answerProfileRequests(events, snapshotFor(profile()));
		events.emit(RPC_PROFILE, null);
		events.emit(RPC_PROFILE, { requestId: 7, profile: "owned" });
		events.emit(RPC_PROFILE, { requestId: "r", profile: 7 });
		expect(REPLY_WINDOW_MS).toBeGreaterThan(0);
	});

	it("tolerates a bus whose `on` returns no unsubscribe", async () => {
		const events = new EventEmitter();
		const plain: RouteBus = {
			on: (channel, handler) => void events.on(channel, handler),
			emit: (c, d) => void events.emit(c, d),
		};
		answerProfileRequests(plain, snapshotFor(profile()));
		expect((await requestRouteSnapshot(plain, "owned", 1)).profile.id).toBe("owned");
	});
});
