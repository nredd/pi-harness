/**
 * What one routing decision knows about its chain: a narrow projection of the cached `UsageSnapshot`s plus the
 * safety verdicts captured beside them. Everything here is pure; `Router.observe` is the impure read that fills it.
 * `UsageSnapshot` stays the collector and `view.json` contract.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { DEFAULTS } from "./defaults.ts";
import type { ModelRef } from "./model-ref.ts";
import type { UsageSnapshot, UsageStatus } from "./usage.ts";

/**
 * `DEFAULTS.staleGraceMs`: how long past `retrievedAt` a snapshot that has outlived its cache TTL still counts as
 * measured data. Usage only drifts slowly, and routing never reads the network, so a just-expired read is a far
 * better signal than "unknown". Without this a new child whose first route races the background refresh always saw
 * its peers as fallback and picked chain[0]. Reduced trust means: marked `stale` in the score and decision log. It
 * is not discounted numerically, which would re-bias the ranking.
 */
export const STALE_GRACE_MS = DEFAULTS.staleGraceMs;

/**
 * True when `family` appears in `modelId` as a whole token: bounded on each side
 * by the string edge or one of `-./:`, case-insensitive. `opus` matches
 * `claude-opus-4-1` and `us.anthropic.claude-opus-4-1-v1:0`, not `claude-magnopus`.
 */
export function modelMatchesFamily(modelId: string, family: string): boolean {
	const escaped = family.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?:^|[-./:])${escaped}(?:$|[-./:])`, "i").test(modelId);
}

/** Unknown is explicit, never coerced to eligibility by truthiness. */
export type FilterResult =
	| { outcome: "pass" }
	| { outcome: "reject"; reason: string; recheckAt?: number }
	| { outcome: "unknown"; reason: string; rule: "pass" | "reject" };

/** One captured safety verdict of a chain member. */
export interface SafetyFilter {
	name: "registered-authenticated" | "provider-denied" | "confirmed-quota" | "cached-exhaustion";
	result: FilterResult;
}

/**
 * Where a window's usage figure came from, by the snapshot's `basis`: `reported` by the provider (also an absent
 * basis), `declared` in config and counted locally (`observed`), or `estimated` from indirect evidence (`inferred`).
 */
export type Measurement = "reported" | "declared" | "estimated";

/**
 * Set on a snapshot the local ledger synthesized, by whoever asked the ledger for it. Such a reading lives for the
 * ledger's TTL, not the collector cache's. Non-enumerable, so snapshot equality and serialization are unchanged.
 */
export const LOCAL_READING = Symbol.for("pi-subscription-router.local-reading");

/** Mark `snapshot` as synthesized by the local ledger. */
export function markLocalReading<T extends object>(snapshot: T): T {
	return Object.defineProperty(snapshot, LOCAL_READING, { value: true });
}

/** One usage window that applies to the observed model, valid or not, with no sensitive snapshot field. */
export interface WindowObservation {
	name: string;
	scope: "provider" | "model";
	/** Position in the snapshot's `windows`, for a reader that keeps per-window state (`UsageService.decisionFor`). */
	index: number;
	/** Percent of the allowance used, unclamped; null when the reading is not a finite nonnegative number. */
	used: number | null;
	/** Null when unknown or not finite. */
	resetAt: number | null;
	/** Null when unknown or not finite. */
	durationMs: number | null;
	/** True for a `kind: "rolling"` window: `resetAt` is when its oldest usage ages out, not when it refills. */
	rolling?: true;
	measurement: Measurement;
	/** False once a known reset has passed: the reading describes a window that is over. */
	active: boolean;
	/**
	 * The window's usage is at or past its limit and the window is one that blocks (`UsageWindow.blocks` is not
	 * `false`). Whether that still blocks a dispatch is `decisionFor`'s call. `used` says how full it is either way.
	 */
	blocks: boolean;
}

/** What cached usage says about one model at one instant. */
export interface Knowledge {
	/** The reading the windows came from; absent when nothing is cached. `local` marks one the ledger synthesized. */
	reading?: { status: UsageStatus; retrievedAt: number; expiresAt: number; local?: true };
	/** Why the windows cannot rank the model; absent when they can. */
	unknown?: string;
	/** Age of an expired reading still ranked within `STALE_GRACE_MS`; absent on a fresh one. */
	staleMs?: number;
	/** A fresh reading reports unlimited credits. Ranks only when no window does. */
	unlimited: boolean;
	/** Every applicable window, in snapshot order, whether or not the reading can rank. */
	windows: WindowObservation[];
}

/** One chain member as one decision sees it. */
export interface MemberObservation {
	ref: ModelRef;
	/** Position in the profile's chain. */
	index: number;
	filters: SafetyFilter[];
	/** Canonical quota group for diversity weighting; defaults to `ref.provider`. */
	quotaGroup?: string;
	/** The resolved physical model; absent when denied or unresolved. */
	model?: Model<Api>;
	knowledge: Knowledge;
}

/** Everything one routing decision reads, captured at one instant. */
export interface Observation {
	at: number;
	members: MemberObservation[];
}

function finite(value: number | undefined): number | null {
	return value !== undefined && Number.isFinite(value) ? value : null;
}

/**
 * The windows of `snapshot` that apply to `modelId`: every provider window, and a model window whose families
 * match. The one implementation of window applicability and of the blocking rule: `usedPercent >= 100` on a
 * window that does not say `blocks: false`.
 */
export function observeWindows(snapshot: UsageSnapshot, modelId: string, at: number): WindowObservation[] {
	return snapshot.windows.flatMap((window, index) => {
		if (window.scope === "model" && !window.families?.some((family) => modelMatchesFamily(modelId, family))) return [];
		const resetAt = finite(window.resetAt);
		return [
			{
				name: window.name,
				scope: window.scope,
				index,
				used: Number.isFinite(window.usedPercent) && window.usedPercent >= 0 ? window.usedPercent : null,
				resetAt,
				durationMs: finite(window.durationMs),
				...(window.kind === "rolling" ? { rolling: true as const } : {}),
				measurement: window.basis === "observed" ? "declared" : window.basis === "inferred" ? "estimated" : "reported",
				active: resetAt === null || resetAt > at,
				blocks: window.usedPercent >= 100 && window.blocks !== false,
			},
		];
	});
}

/**
 * Project one cached snapshot onto one model at `at`. `fresh` is the caller's freshness verdict
 * (`isFreshReading`), captured once at its boundary. A missing, failed or long-expired reading is `unknown`; an
 * expired one within `STALE_GRACE_MS` still ranks, marked `staleMs`. The one implementation of that gate.
 */
export function toKnowledge(
	snapshot: UsageSnapshot | undefined,
	modelId: string,
	at: number,
	fresh: boolean,
): Knowledge {
	if (!snapshot) return { unknown: "usage missing", unlimited: false, windows: [] };
	const { status, retrievedAt, expiresAt } = snapshot;
	const local = (snapshot as { [LOCAL_READING]?: true })[LOCAL_READING];
	const known = {
		reading: { status, retrievedAt, expiresAt, ...(local ? { local } : {}) },
		windows: observeWindows(snapshot, modelId, at),
	};
	if (status !== "available" && status !== "stale") return { ...known, unknown: `usage ${status}`, unlimited: false };
	const age = Math.max(0, at - retrievedAt);
	if (fresh) return { ...known, unlimited: Boolean(snapshot.credits?.unlimited) };
	if (age > STALE_GRACE_MS) return { ...known, unknown: "usage stale", unlimited: false };
	return { ...known, staleMs: age, unlimited: false };
}
