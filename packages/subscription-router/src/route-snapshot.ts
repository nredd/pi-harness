/**
 * The parent router's ACTUALLY loaded profile, handed to a route-only host (#1720). The full extension
 * answers `router:rpc:profile` on the extension event bus (the supported channel its other RPCs use) with
 * a snapshot of the exact profile (complete policy included) and the provider declarations that apply to
 * its chain. The host persists it with its own session and passes it to `createRouteOnly`, which never
 * reloads config. Authority is rejected, never guessed: no reply, an unknown profile, conflicting replies
 * and a snapshot whose digest does not match its content all throw.
 *
 * The bus is shared by every extension in the process, so this is integrity and ambiguity detection for
 * trusted extensions, NOT authentication against a hostile one.
 *
 * Plain module with no runtime import from the Pi host.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Profile, ProviderConfig } from "./config.ts";

/** Event bus channel answered by the full router extension. */
export const RPC_PROFILE = "router:rpc:profile";
/** How long a host collects replies before judging them. */
export const REPLY_WINDOW_MS = 50;

/** One profile as the parent router loaded it, and how to tell it changed. */
export interface RouteSnapshot {
	v: 1;
	profile: Profile;
	/** Declarations of the providers in the profile's chain only. */
	providers: Record<string, ProviderConfig>;
	/** SHA-256 over the canonical JSON of `profile` and `providers`. */
	digest: string;
}

/** The part of the extension event bus these helpers use. */
export interface RouteBus {
	on(channel: string, handler: (data: unknown) => unknown): unknown;
	emit(channel: string, data: unknown): void;
}

/** JSON with sorted keys and no `undefined`, so equal content always has one digest. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, item) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
			: item,
	);
}

const digestOf = (profile: Profile, providers: Record<string, ProviderConfig>): string =>
	createHash("sha256").update(canonical({ profile, providers })).digest("hex");

/** Snapshot `profile` and the `declarations` of its chain providers, as deep JSON copies. */
export function buildRouteSnapshot(
	profile: Profile,
	declarations: Readonly<Record<string, ProviderConfig>>,
): RouteSnapshot {
	const copy = JSON.parse(JSON.stringify(profile)) as Profile;
	const providers: Record<string, ProviderConfig> = {};
	for (const { provider } of copy.chain)
		if (Object.hasOwn(declarations, provider)) providers[provider] = JSON.parse(JSON.stringify(declarations[provider]));
	return { v: 1, profile: copy, providers, digest: digestOf(copy, providers) };
}

/** Accept a snapshot (received or persisted) only if it is intact; otherwise throw. */
export function verifyRouteSnapshot(raw: unknown): RouteSnapshot {
	const snapshot = raw as Partial<RouteSnapshot> | undefined;
	if (
		snapshot?.v !== 1 ||
		typeof snapshot.profile?.id !== "string" ||
		!Array.isArray(snapshot.profile.chain) ||
		snapshot.profile.chain.length === 0 ||
		!snapshot.providers ||
		typeof snapshot.providers !== "object" ||
		typeof snapshot.digest !== "string"
	)
		throw new Error("subscription-router: route snapshot refused, not a snapshot");
	if (digestOf(snapshot.profile, snapshot.providers) !== snapshot.digest)
		throw new Error("subscription-router: route snapshot refused, digest does not match its content");
	return snapshot as RouteSnapshot;
}

/** Answer `RPC_PROFILE` with `snapshotFor(profile id)`; an unknown profile is an error reply, never a guess. */
export function answerProfileRequests(bus: RouteBus, snapshotFor: (id: string) => RouteSnapshot | undefined): void {
	bus.on(RPC_PROFILE, (raw) => {
		const params = (raw && typeof raw === "object" ? raw : {}) as { requestId?: unknown; profile?: unknown };
		if (typeof params.requestId !== "string") return;
		const snapshot = typeof params.profile === "string" ? snapshotFor(params.profile) : undefined;
		bus.emit(
			`${RPC_PROFILE}:reply:${params.requestId}`,
			snapshot ? { success: true, data: snapshot } : { success: false, error: "no such profile loaded" },
		);
	});
}

/**
 * Ask the parent's router for `profile`. Collects replies for `windowMs`, then requires at least one success
 * and all successful snapshots to be identical (disk-loaded copies of one config agree); anything else throws.
 */
export async function requestRouteSnapshot(
	bus: RouteBus,
	profile: string,
	windowMs = REPLY_WINDOW_MS,
): Promise<RouteSnapshot> {
	const requestId = randomUUID();
	const replies: unknown[] = [];
	const stop = bus.on(`${RPC_PROFILE}:reply:${requestId}`, (reply) => {
		replies.push(reply);
	});
	try {
		bus.emit(RPC_PROFILE, { requestId, profile });
		await new Promise((resolve) => setTimeout(resolve, windowMs));
	} finally {
		if (typeof stop === "function") stop();
	}
	const good = replies.flatMap((reply) => {
		const envelope = reply as { success?: unknown; data?: unknown };
		return envelope?.success === true ? [verifyRouteSnapshot(envelope.data)] : [];
	});
	if (good.length === 0) throw new Error(`subscription-router: no router answered for profile '${profile}'`);
	if (good.some((snapshot) => snapshot.digest !== good[0]?.digest))
		throw new Error(`subscription-router: conflicting routers answered for profile '${profile}'`);
	if (good[0]?.profile.id !== profile)
		throw new Error(`subscription-router: a router answered with a different profile than '${profile}'`);
	return good[0] as RouteSnapshot;
}
