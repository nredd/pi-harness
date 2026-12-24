import { isProtectedNode, type LookResponse } from "./outline.ts";
import type { PlatformName } from "./platform/types.ts";

/**
 * Scope under which a protection event invalidates older retained states and derived `@o` pages.
 * Desktop states use `desktop-pid:<pid>` (or `"global"` when no valid positive PID is available).
 * Same-PID narrowing is tracked separately through a proven {@link DesktopRootIdentity}.
 */
export type RevocationScopeKey = `desktop-pid:${number}` | `cdp:${string}` | "global";

/**
 * Comparable platform root/window-instance identity for narrowing same-PID desktop revocation.
 * Two identities are comparable only when their `domain` strings match; mismatches fail closed.
 */
export interface DesktopRootIdentity {
	/** Helper-lifetime comparability domain (e.g. `macos:<epoch>` or `windows:<nonce-hex>`). */
	readonly domain: string;
	/** Stable root identifier within `domain` (e.g. `ref:w<epoch>-<n>` or `hwnd:<hwnd>`). */
	readonly id: string;
}

/** Root target fields inspected to prove comparable desktop root identity. */
export interface DesktopRootTargetEvidence {
	readonly pid?: number;
	readonly windowId?: number;
	readonly nativeWindowRef?: string;
	readonly rootKind?: string;
	readonly instanceUnavailable?: boolean;
}

/**
 * Provenance bound to every retained state, derived `@o` output page, and tool delivery.
 * Missing, malformed, future, or stale provenance fails closed.
 *
 * Extension seams:
 * - `#1922`: hydrate and advance a durable cross-process generation ledger behind `RevocationRegistry`.
 * - `#1923`: record browser/CDP revocation events under `kind: "browser"` and `cdp:<targetId>`.
 * - `#1924`: attach proven cross-look node identity evidence without weakening whole-state revocation.
 */
export interface DeliveryProvenance {
	/** Origin class checked against its corresponding watermark. */
	readonly kind: "desktop" | "browser" | "unscoped";
	/** Scope key governing invalidation for this artifact. */
	readonly scopeKey: RevocationScopeKey;
	/** Monotone generation observed when the source artifact was captured. */
	readonly generation: number;
	/** Optional owning state id for audit and future durable binding. */
	readonly stateId?: string;
	/** Optional proven comparable root identity; omitted values remain PID-wide. */
	readonly rootIdentity?: DesktopRootIdentity;
}

/** Result returned after inspecting a live native look for protected content. */
export interface RecordedLook {
	/** Scope key under which the look was classified and (if protected) revoked. */
	readonly scopeKey: RevocationScopeKey;
	/** Generation stamped onto this look (`>=` the scope watermark immediately after recording). */
	readonly generation: number;
	/** Whether the look triggered conservative revocation of older unsafe states and derived pages. */
	readonly protected: boolean;
	/** Proven root identity applied to this look, or omitted when revocation remained PID-wide/global. */
	readonly rootIdentity?: DesktopRootIdentity;
}

/** Error raised when retained state or output provenance is missing, invalid, or revoked. */
export class StateRevokedError extends Error {
	/** Stable error code matching other computer-use policy refusals. */
	readonly code = "state_revoked";

	constructor(message = "State was revoked after protected content was observed. Call observe_ui for a fresh look.") {
		super(message);
		this.name = "StateRevokedError";
	}
}

/** Fixed refusal returned when a scoped `expand_ui` graft encounters protected content. */
export const PROTECTED_GRAFT_REFUSED_MESSAGE =
	"Scoped expansion encountered protected content; unsafe older states and derived output pages were revoked. Call observe_ui for a fresh look.";

/** Reason codes marking a visual capture withheld for AX protection. */
export type WithheldVisualReason = "protected_ax_identity_changed" | "protected_ax_unconfirmed";

type DesktopPidScopeKey = `desktop-pid:${number}`;

const DESKTOP_SCOPE_RE = /^desktop-pid:([1-9]\d*)$/;
const MACOS_REF_RE = /^w([0-9a-f]+)-([1-9]\d*)$/;
const WINDOWS_REF_RE = /^@w([1-9]\d*)$/;
const MAX_ROOT_DOMAINS_PER_PID = 4;
const WITHHELD_VISUAL_REASONS = new Set<string>(["protected_ax_identity_changed", "protected_ax_unconfirmed"]);

/** Whether `reason` marks a visual capture withheld for AX protection. */
export function isWithheldVisualReason(reason: unknown): reason is WithheldVisualReason {
	return typeof reason === "string" && WITHHELD_VISUAL_REASONS.has(reason);
}

function isDesktopPidScopeKey(scopeKey: string): scopeKey is DesktopPidScopeKey {
	const match = DESKTOP_SCOPE_RE.exec(scopeKey);
	return match !== null && Number.isSafeInteger(Number(match[1]));
}

function isBrowserScopeKey(scopeKey: string): scopeKey is `cdp:${string}` {
	return scopeKey.startsWith("cdp:") && scopeKey.slice(4).trim().length > 0;
}

function positiveSafeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function macosComparableWindowId(value: unknown): number | undefined {
	if (value === undefined || value === 0) return 0;
	return positiveSafeInt(value);
}

function isValidRootIdentity(value: unknown): value is DesktopRootIdentity {
	if (!value || typeof value !== "object") return false;
	const { domain, id } = value as { domain?: unknown; id?: unknown };
	return (
		typeof domain === "string" &&
		domain.length > 0 &&
		domain.trim() === domain &&
		!domain.includes("\0") &&
		typeof id === "string" &&
		id.length > 0 &&
		id.trim() === id &&
		!id.includes("\0")
	);
}

function copyRootIdentity(rootIdentity: DesktopRootIdentity | undefined): DesktopRootIdentity | undefined {
	return rootIdentity === undefined ? undefined : { domain: rootIdentity.domain, id: rootIdentity.id };
}

function validateOptionalRootIdentity(
	scopeKey: RevocationScopeKey,
	rootIdentity: DesktopRootIdentity | undefined,
): DesktopRootIdentity | undefined {
	if (rootIdentity === undefined) return undefined;
	if (!isDesktopPidScopeKey(scopeKey) || !isValidRootIdentity(rootIdentity)) {
		throw new TypeError(`Invalid revocation root identity for scope '${scopeKey}'.`);
	}
	return copyRootIdentity(rootIdentity);
}

function rootMapKey(scopeKey: DesktopPidScopeKey, rootIdentity: DesktopRootIdentity): string {
	return `${scopeKey}\0${rootIdentity.domain}\0${rootIdentity.id}`;
}

/** Whether two optional root identities are both absent or carry the exact same `domain` and `id`. */
export function sameRootIdentityKey(a: DesktopRootIdentity | undefined, b: DesktopRootIdentity | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	return a.domain === b.domain && a.id === b.id;
}

/**
 * Derive the conservative desktop revocation scope from a target's PID alone.
 * Titles, `@e` refs, transient Linux `@w` handles, and heuristic X11 pairing are never identity proof.
 */
export function desktopScopeKey(target: { pid?: number } | undefined): RevocationScopeKey {
	if (target && typeof target.pid === "number" && Number.isSafeInteger(target.pid) && target.pid > 0) {
		return `desktop-pid:${target.pid}`;
	}
	return "global";
}

/**
 * Derive a proven comparable root identity for narrowing same-PID desktop revocation, or
 * `undefined` to retain conservative PID-wide (`desktop-pid:<pid>`) or `"global"` revocation.
 *
 * Platform contracts:
 * - `macos`: requires matching helper-epoch `w<epoch>-<n>` refs (`CFEqual`-deduplicated within
 *   one helper lifetime), non-contradictory `windowId`, `kind: "window"` on both target and look,
 *   `role: "AXWindow"`, explicit `metadata.sheetCount === 0`, and no `AXSheet` node in the
 *   outline. Sheets (no `parentWindowRef`), windows with sheets, CG window IDs alone, and
 *   unreadable roles fail conservatively to PID-wide revocation.
 * - `windows`: requires matching lifetime-nonced `@w<id>` refs (`id >> 32n >= 1n` from
 *   `RefStore::default()`), matching positive safe integer `windowId` (HWND), `kind: "window"` on
 *   both target and look, `role: "Window"`, and no `instanceUnavailable` flag. Narrowing keys on
 *   `hwnd:<windowId>` within domain `windows:<nonce-hex>`, so same-HWND reuse within a lifetime
 *   and cross-lifetime helper restarts both revoke older states.
 * - `linux`: always returns `undefined`. Inventory `@w` handles churn and reset, `windowId` comes
 *   from heuristic X11 pairing, `look` omits `busName`/`objectPath`, and AT-SPI object paths are
 *   app-controlled without kernel non-reuse proof.
 *
 * Titles, `@e` refs, transient `@w` handles, heuristic pairing confidence, withheld visuals, and
 * missing or contradictory evidence never narrow revocation.
 */
export function desktopRootIdentity(
	platform: PlatformName,
	target: DesktopRootTargetEvidence | undefined,
	look: LookResponse | undefined,
): DesktopRootIdentity | undefined {
	if (!target || !look?.parsedOutline || desktopScopeKey(target) === "global") return undefined;
	if (isWithheldVisualReason(look.window.metadata?.visualWithheldReason)) return undefined;
	if (target.rootKind !== "window" || look.window.kind !== "window") return undefined;
	const targetRef = target.nativeWindowRef;
	const lookRef = look.window.rootRef;
	if (typeof targetRef !== "string" || typeof lookRef !== "string" || targetRef !== lookRef) return undefined;

	if (platform === "macos") {
		if (look.window.role !== "AXWindow") return undefined;
		const targetWindowId = macosComparableWindowId(target.windowId);
		const lookWindowId = macosComparableWindowId(look.window.windowId);
		if (targetWindowId === undefined || lookWindowId === undefined || targetWindowId !== lookWindowId) {
			return undefined;
		}
		if (look.window.metadata?.sheetCount !== 0) return undefined;
		if (look.parsedOutline.nodes.some((node) => node.role === "AXSheet")) return undefined;
		const match = MACOS_REF_RE.exec(targetRef);
		if (!match) return undefined;
		return { domain: `macos:${match[1]}`, id: `ref:${targetRef}` };
	}

	if (platform === "windows") {
		if (target.instanceUnavailable === true || look.window.metadata?.instanceUnavailable === true) return undefined;
		if (look.window.role !== "Window") return undefined;
		const targetWindowId = positiveSafeInt(target.windowId);
		const lookWindowId = positiveSafeInt(look.window.windowId);
		if (targetWindowId === undefined || lookWindowId === undefined || targetWindowId !== lookWindowId) {
			return undefined;
		}
		const match = WINDOWS_REF_RE.exec(targetRef);
		if (!match) return undefined;
		const rawId = BigInt(match[1]);
		const nonce = rawId >> 32n;
		const seq = rawId & 0xffff_ffffn;
		if (nonce < 1n || nonce > 0xffff_ffffn || seq < 1n) return undefined;
		return { domain: `windows:${nonce.toString(16)}`, id: `hwnd:${targetWindowId}` };
	}

	return undefined;
}

/**
 * Whether a native look carries protected content, withheld visual protection, or a missing outline.
 * Reuses `isProtectedNode`, which covers macOS secure fields, Linux password/unclassified roles,
 * Windows `isPassword` (`#1911`), and missing/blank roles.
 */
export function lookHasProtection(look: LookResponse | undefined): boolean {
	if (!look?.parsedOutline) return true;
	if (isWithheldVisualReason(look.window.metadata?.visualWithheldReason)) return true;
	return look.parsedOutline.nodes.some(isProtectedNode);
}

/**
 * Collapse one or more already-validated provenance entries into one output provenance.
 * Fails closed (`undefined`) when empty or when entries span different `kind`, `scopeKey`, or `rootIdentity` values.
 */
export function deriveOutputProvenance(
	provenances: readonly (DeliveryProvenance | undefined)[],
): DeliveryProvenance | undefined {
	const first = provenances[0];
	if (!first) return undefined;
	let generation = first.generation;
	let stateId = first.stateId;
	for (const entry of provenances.slice(1)) {
		if (
			!entry ||
			entry.kind !== first.kind ||
			entry.scopeKey !== first.scopeKey ||
			!sameRootIdentityKey(entry.rootIdentity, first.rootIdentity)
		) {
			return undefined;
		}
		generation = Math.min(generation, entry.generation);
		if (entry.stateId !== stateId) stateId = undefined;
	}
	const rootIdentity = copyRootIdentity(first.rootIdentity);
	return {
		kind: first.kind,
		scopeKey: first.scopeKey,
		generation,
		...(stateId === undefined ? {} : { stateId }),
		...(rootIdentity === undefined ? {} : { rootIdentity }),
	};
}

function validScopeForKind(kind: DeliveryProvenance["kind"], scopeKey: string): boolean {
	if (kind === "desktop") return scopeKey === "global" || isDesktopPidScopeKey(scopeKey);
	if (kind === "browser") return isBrowserScopeKey(scopeKey);
	if (kind === "unscoped") return scopeKey === "global";
	return false;
}

/**
 * In-process monotone revocation watermark registry.
 * Preserved across same-process session resets (`shutdownComputerUseSession` and `reconstructStateFromBranch`).
 */
export class RevocationRegistry {
	private nextGeneration = 0;
	private readonly revokedBefore = new Map<RevocationScopeKey, number>();
	private readonly maxDesktopPidRevoked = new Map<DesktopPidScopeKey, number>();
	private readonly revokedRootBefore = new Map<string, number>();
	private readonly revokedDomainBefore = new Map<DesktopPidScopeKey, Map<string, number>>();
	private maxDesktopRevoked = 0;
	private readonly listeners = new Set<() => void>();

	/** Subscribe to synchronous purge notifications fired whenever protection advances a watermark. */
	onRevoke(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * Advance the monotone generation for `scopeKey` (optionally narrowed to a proven `rootIdentity`)
	 * and notify purge listeners synchronously. Desktop revocations also advance `maxDesktopRevoked`
	 * and `maxDesktopPidRevoked` so unknown-PID `"global"` and unproven same-PID states fail closed.
	 */
	recordProtection(scopeKey: RevocationScopeKey, rootIdentity?: DesktopRootIdentity): number {
		if (typeof scopeKey !== "string" || !(validScopeForKind("desktop", scopeKey) || isBrowserScopeKey(scopeKey))) {
			throw new TypeError(`Invalid revocation scope key: '${scopeKey}'.`);
		}
		const validatedRoot = validateOptionalRootIdentity(scopeKey, rootIdentity);
		const next = ++this.nextGeneration;
		if (isDesktopPidScopeKey(scopeKey)) {
			this.maxDesktopPidRevoked.set(scopeKey, next);
			this.maxDesktopRevoked = next;
			if (validatedRoot) {
				this.revokedRootBefore.set(rootMapKey(scopeKey, validatedRoot), next);
				let domains = this.revokedDomainBefore.get(scopeKey);
				if (!domains) {
					domains = new Map();
					this.revokedDomainBefore.set(scopeKey, domains);
				} else if (!domains.has(validatedRoot.domain) && domains.size >= MAX_ROOT_DOMAINS_PER_PID) {
					// Fold superseded helper/lifetime domains into the PID-wide watermark to bound memory.
					const folded = Math.max(this.revokedBefore.get(scopeKey) ?? 0, ...domains.values());
					this.revokedBefore.set(scopeKey, folded);
					domains.clear();
				}
				domains.set(validatedRoot.domain, next);
			} else {
				this.revokedBefore.set(scopeKey, next);
			}
		} else {
			this.revokedBefore.set(scopeKey, next);
			if (scopeKey === "global") this.maxDesktopRevoked = next;
		}
		for (const listener of this.listeners) listener();
		return next;
	}

	/**
	 * Classify a live native look immediately on receipt.
	 * Protected looks revoke older states and derived pages before any later staleness or graft refusal runs.
	 */
	recordLook(
		scopeKey: RevocationScopeKey,
		look: LookResponse | undefined,
		rootIdentity?: DesktopRootIdentity,
	): RecordedLook {
		if (typeof scopeKey !== "string" || !validScopeForKind("desktop", scopeKey)) {
			throw new TypeError(`Invalid desktop revocation scope key: '${scopeKey}'.`);
		}
		const validatedRoot = validateOptionalRootIdentity(scopeKey, rootIdentity);
		if (lookHasProtection(look)) {
			const generation = this.recordProtection(scopeKey, validatedRoot);
			return validatedRoot === undefined
				? { scopeKey, generation, protected: true }
				: { scopeKey, generation, protected: true, rootIdentity: validatedRoot };
		}
		const generation = this.watermarkFor("desktop", scopeKey, validatedRoot);
		return validatedRoot === undefined
			? { scopeKey, generation, protected: false }
			: { scopeKey, generation, protected: false, rootIdentity: validatedRoot };
	}

	/** Build desktop provenance stamped with `scopeKey`, `generation`, and optional proven `rootIdentity`. */
	desktopProvenance(
		scopeKey: RevocationScopeKey,
		generation: number,
		stateId?: string,
		rootIdentity?: DesktopRootIdentity,
	): DeliveryProvenance {
		if (typeof scopeKey !== "string" || !validScopeForKind("desktop", scopeKey)) {
			throw new TypeError(`Invalid desktop revocation scope key: '${scopeKey}'.`);
		}
		const validatedRoot = validateOptionalRootIdentity(scopeKey, rootIdentity);
		return {
			kind: "desktop",
			scopeKey,
			generation,
			...(stateId === undefined ? {} : { stateId }),
			...(validatedRoot === undefined ? {} : { rootIdentity: validatedRoot }),
		};
	}

	/** Build conservative PID-wide (or `"global"`) desktop provenance stamped with the current watermark for `target`. */
	currentDesktopProvenance(target: { pid?: number } | undefined, stateId?: string): DeliveryProvenance {
		const scopeKey = desktopScopeKey(target);
		return this.desktopProvenance(scopeKey, this.watermarkFor("desktop", scopeKey), stateId);
	}

	/** Build browser provenance bound to `resourceKey` (`cdp:<targetId>`) at its current watermark. */
	browserProvenance(resourceKey: string, stateId?: string): DeliveryProvenance {
		if (typeof resourceKey !== "string" || !isBrowserScopeKey(resourceKey)) {
			throw new TypeError(`Invalid browser revocation scope key: '${resourceKey}'.`);
		}
		const generation = this.watermarkFor("browser", resourceKey);
		return stateId === undefined
			? { kind: "browser", scopeKey: resourceKey, generation }
			: { kind: "browser", scopeKey: resourceKey, generation, stateId };
	}

	/** Build provenance for outputs with no single root (invalidated only by `"global"` revocations). */
	unscopedProvenance(): DeliveryProvenance {
		return { kind: "unscoped", scopeKey: "global", generation: this.revokedBefore.get("global") ?? 0 };
	}

	/** Return `true` only when `provenance` is well-formed, not in the future, and at or above its watermark. */
	isAllowed(provenance: DeliveryProvenance | undefined): provenance is DeliveryProvenance {
		if (!provenance || typeof provenance !== "object") return false;
		if (typeof provenance.scopeKey !== "string" || !validScopeForKind(provenance.kind, provenance.scopeKey)) {
			return false;
		}
		if (provenance.rootIdentity !== undefined) {
			if (
				provenance.kind !== "desktop" ||
				!isDesktopPidScopeKey(provenance.scopeKey) ||
				!isValidRootIdentity(provenance.rootIdentity)
			) {
				return false;
			}
		}
		if (!Number.isSafeInteger(provenance.generation) || provenance.generation < 0) return false;
		if (provenance.generation > this.nextGeneration) return false;
		return provenance.generation >= this.watermarkFor(provenance.kind, provenance.scopeKey, provenance.rootIdentity);
	}

	/** Return `true` when `provenances` is non-empty and every entry is allowed. */
	allAllowed(provenances: readonly (DeliveryProvenance | undefined)[]): boolean {
		return provenances.length > 0 && provenances.every((entry) => this.isAllowed(entry));
	}

	/** Throw `StateRevokedError` unless `provenance` is valid and unrevoked. */
	assertAllowed(provenance: DeliveryProvenance | undefined): DeliveryProvenance {
		if (!this.isAllowed(provenance)) throw new StateRevokedError();
		return provenance;
	}

	/** Throw `StateRevokedError` unless every entry is allowed and combines to one valid output provenance. */
	assertAllAllowed(provenances: readonly (DeliveryProvenance | undefined)[]): DeliveryProvenance {
		if (!this.allAllowed(provenances)) throw new StateRevokedError();
		const combined = deriveOutputProvenance(provenances);
		if (!combined) throw new StateRevokedError();
		return combined;
	}

	private watermarkFor(
		kind: DeliveryProvenance["kind"],
		scopeKey: RevocationScopeKey,
		rootIdentity?: DesktopRootIdentity,
	): number {
		if (kind === "desktop") {
			if (scopeKey === "global") return this.maxDesktopRevoked;
			const pidScope = scopeKey as DesktopPidScopeKey;
			const globalWatermark = this.revokedBefore.get("global") ?? 0;
			if (!rootIdentity) {
				return Math.max(globalWatermark, this.maxDesktopPidRevoked.get(pidScope) ?? 0);
			}
			let watermark = Math.max(
				globalWatermark,
				this.revokedBefore.get(pidScope) ?? 0,
				this.revokedRootBefore.get(rootMapKey(pidScope, rootIdentity)) ?? 0,
			);
			const domains = this.revokedDomainBefore.get(pidScope);
			if (domains) {
				for (const [domain, gen] of domains) {
					if (domain !== rootIdentity.domain) watermark = Math.max(watermark, gen);
				}
			}
			return watermark;
		}
		if (kind === "browser") return this.revokedBefore.get(scopeKey) ?? 0;
		return this.revokedBefore.get("global") ?? 0;
	}
}

/** Process-local monotone revocation registry shared by state, output, and delivery seams. */
export const revocation = new RevocationRegistry();
