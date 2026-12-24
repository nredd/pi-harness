import type { CdpPageSnapshot } from "./cdp.ts";
import { parseVerifiedNodeIdentity, verifiedNodeIdentityKey, verifiedRootInstanceKey } from "./node-identity.ts";
import {
	isProtectedNode,
	type LookResponse,
	type Outline,
	type OutlineNode,
	type OutlineRect,
	restoreOutline,
} from "./outline.ts";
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
	/** Owning process ID reported for the target root. */
	readonly pid?: number;
	/** Native window identifier (`HWND` on Windows, CG window id on macOS, X11 window id on Linux). */
	readonly windowId?: number;
	/** Helper-issued native root reference (`windowRef` / `rootRef`). */
	readonly nativeWindowRef?: string;
	/** Root presentation kind recorded when the target was resolved. */
	readonly rootKind?: string;
	/** Windows: discovery could not bind this root to a verifiable window instance. */
	readonly instanceUnavailable?: boolean;
}

/**
 * Provenance bound to every retained state, derived `@o` output page, and tool delivery.
 * Missing, malformed, future, or stale provenance fails closed.
 *
 * Extension seams:
 * - `#1922`: hydrate and advance a durable cross-process generation ledger behind `RevocationRegistry`.
 * - `#1923`: browser/CDP revocation events are recorded under `kind: "browser"` and `cdp:<targetId>`.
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

/** Options controlling how `recordLook` evaluates root-identity and node-identity narrowing. */
export interface RecordLookOptions {
	/** Optional proven comparable root identity for `#1925` same-PID narrowing. */
	readonly rootIdentity?: DesktopRootIdentity;
	/**
	 * Allow skipping whole-state revocation only for a full, non-scoped, non-stale look where every
	 * protected node carries verified cross-look identity matching prior protection history on this
	 * scope with unchanged classification, ancestor identity chain, and geometry.
	 * Defaults to `false` (always conservative).
	 */
	readonly allowNarrowing?: boolean;
}

/** Result returned after inspecting a live native look for protected content. */
export interface RecordedLook {
	/** Scope key under which the look was classified and (if protected) revoked. */
	readonly scopeKey: RevocationScopeKey;
	/** Generation stamped onto this look (`>=` the scope watermark immediately after recording). */
	readonly generation: number;
	/** Whether the look carried protection (protected node, withheld visual, or missing outline). */
	readonly protected: boolean;
	/** Whether this look advanced the revocation watermark for `scopeKey`. */
	readonly revoked: boolean;
	/** Whether whole-state revocation was skipped because every protected node matched proven prior history. */
	readonly narrowed: boolean;
	/** Proven root identity applied to this look, or omitted when revocation remained PID-wide/global. */
	readonly rootIdentity?: DesktopRootIdentity;
}

/** Result returned after inspecting a live browser/CDP snapshot for protected content. */
export interface RecordedBrowserSnapshot {
	/** Browser scope key (`cdp:<targetId>`) under which the snapshot was classified and (if protected) revoked. */
	readonly scopeKey: `cdp:${string}`;
	/** Generation stamped onto this snapshot (`>=` the scope watermark immediately after recording). */
	readonly generation: number;
	/** Whether the snapshot carried password/sensitive content, incomplete inspection, or a protected outline node. */
	readonly protected: boolean;
	/** Whether this snapshot advanced the revocation watermark for `scopeKey`. */
	readonly revoked: boolean;
}

/** Maximum distinct verified protected nodes tracked per scope before falling back to conservative mode. */
export const MAX_TRACKED_PROTECTED_NODES_PER_SCOPE = 4096;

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
const WINDOWS_REF_RE = /^@w([1-9]\d*)$/;
const MAX_ROOT_DOMAINS_PER_PID = 4;
const WITHHELD_VISUAL_REASONS = new Set<string>(["protected_ax_identity_changed", "protected_ax_unconfirmed"]);

interface RootDomainWatermark {
	max: number;
	roots: Map<string, number>;
}

/** Whether `reason` marks a visual capture withheld for AX protection. */
export function isWithheldVisualReason(reason: unknown): reason is WithheldVisualReason {
	return typeof reason === "string" && WITHHELD_VISUAL_REASONS.has(reason);
}

function isDesktopPidScopeKey(scopeKey: string): scopeKey is DesktopPidScopeKey {
	const match = DESKTOP_SCOPE_RE.exec(scopeKey);
	return match !== null && Number.isSafeInteger(Number(match[1]));
}

function isBrowserScopeKey(scopeKey: string): scopeKey is `cdp:${string}` {
	if (!scopeKey.startsWith("cdp:")) return false;
	const targetId = scopeKey.slice(4);
	return targetId.length > 0 && targetId.trim() === targetId && !targetId.includes("\0");
}

function positiveSafeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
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
 * - `windows`: requires matching lifetime-nonced `@w<id>` refs from `RefStore::default()`
 *   (`1n <= (id >> 32n) <= 0xffff_ffffn`, `(id & 0xffff_ffffn) >= 1n`, parsed with `BigInt`;
 *   random 32-bit nonce collisions are `~2^-32`), matching positive safe integer `windowId` (HWND),
 *   `kind: "window"` on both target and look, `role: "Window"`, and `target.instanceUnavailable !== true`.
 *   Narrowing keys on `hwnd:<windowId>` within domain `windows:<nonce-hex>`, so same-HWND reuse within
 *   a lifetime and cross-lifetime helper restarts both revoke older states.
 * - `macos`: always returns `undefined`. The current macOS helper's `windowElement` can fall back
 *   to heuristic CG window pairing and echo the caller's `windowRef`/`windowId`, `sheetElements`
 *   drops `sheetInventory(of:).complete` (emitting `sheetCount: 0` on failed reads), and sheets carry
 *   no `parentWindowRef`. Narrowing stays disabled until the helper attests all three invariants.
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
	if (platform !== "windows") return undefined;
	if (!target || !look?.parsedOutline || desktopScopeKey(target) === "global") return undefined;
	if (isWithheldVisualReason(look.window.metadata?.visualWithheldReason)) return undefined;
	if (target.rootKind !== "window" || look.window.kind !== "window") return undefined;
	if (target.instanceUnavailable === true || look.window.role !== "Window") return undefined;
	const targetRef = target.nativeWindowRef;
	const lookRef = look.window.rootRef;
	if (typeof targetRef !== "string" || typeof lookRef !== "string" || targetRef !== lookRef) return undefined;
	const targetWindowId = positiveSafeInt(target.windowId);
	const lookWindowId = positiveSafeInt(look.window.windowId);
	if (targetWindowId === undefined || lookWindowId === undefined || targetWindowId !== lookWindowId) return undefined;
	const match = WINDOWS_REF_RE.exec(targetRef);
	if (!match) return undefined;
	const rawId = BigInt(match[1]);
	const nonce = rawId >> 32n;
	const seq = rawId & 0xffff_ffffn;
	if (nonce < 1n || nonce > 0xffff_ffffn || seq < 1n) return undefined;
	return { domain: `windows:${nonce.toString(16)}`, id: `hwnd:${targetWindowId}` };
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
 * Whether a browser/CDP snapshot carries password/sensitive protection, incomplete inspection,
 * a protected target, or a protected outline node. Reuses `restoreOutline` and `isProtectedNode`.
 */
export function browserSnapshotHasProtection(snapshot: CdpPageSnapshot | undefined): boolean {
	if (!snapshot || !Array.isArray(snapshot.targets) || !snapshot.outline?.root) return true;
	if (snapshot.protected !== undefined && typeof snapshot.protected !== "boolean") return true;
	if (snapshot.protected === true) return true;
	for (let index = 0; index < snapshot.targets.length; index += 1) {
		const target = snapshot.targets[index];
		if (!target || typeof target !== "object" || target.isPassword === true) return true;
	}
	try {
		return restoreOutline(snapshot.outline).nodes.some(isProtectedNode);
	} catch {
		return true;
	}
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

interface ProtectedClassification {
	readonly role: string;
	readonly subrole: string;
	readonly isPassword: boolean;
}

interface EstablishedProtectedNode extends ProtectedClassification {
	readonly ancestorKeys: readonly string[];
	readonly rect: OutlineRect;
	readonly establishedGeneration: number;
	readonly rootIdentity?: DesktopRootIdentity;
}

type TrackedProtectedNode =
	| { readonly state: "established"; readonly record: EstablishedProtectedNode }
	| { readonly state: "tainted" };

interface ScopeProtectionHistory {
	readonly nodes: Map<string, TrackedProtectedNode>;
	disabled: boolean;
}

interface ProtectedCandidate extends ProtectedClassification {
	readonly node: OutlineNode;
	readonly key: string | undefined;
}

interface ProtectedSnapshot extends ProtectedClassification {
	readonly key: string;
	readonly ancestorKeys: readonly string[];
	readonly rect: OutlineRect;
}

interface LookIdentityAnalysis {
	readonly rootKey: string | undefined;
	readonly rootConflict: boolean;
	readonly hasIncompleteOrUnconfirmed: boolean;
	readonly duplicateConflict: boolean;
	readonly nonProtectedKeys: Set<string>;
	readonly protectedNodes: ProtectedCandidate[];
}

function hasPositiveRect(rect: OutlineRect | undefined): rect is OutlineRect {
	return (
		rect !== undefined &&
		Number.isFinite(rect.x) &&
		Number.isFinite(rect.y) &&
		Number.isFinite(rect.w) &&
		Number.isFinite(rect.h) &&
		rect.w > 0 &&
		rect.h > 0
	);
}

function sameRect(a: OutlineRect, b: OutlineRect): boolean {
	return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

function normalizedRole(node: OutlineNode): string {
	return node.role.trim().toLowerCase();
}

function normalizedSubrole(node: OutlineNode): string {
	return node.subrole.trim().toLowerCase();
}

function ancestorKeysForNode(outline: Outline, node: OutlineNode, lookRootKey: string): string[] | undefined {
	if (node === outline.root) return [];
	const keys: string[] = [];
	const visited = new Set<OutlineNode>([node]);
	let current = node.parent;
	while (current) {
		if (visited.has(current)) return undefined;
		visited.add(current);
		const identity = parseVerifiedNodeIdentity(current.nodeIdentity);
		if (!identity || verifiedRootInstanceKey(identity) !== lookRootKey) return undefined;
		keys.unshift(verifiedNodeIdentityKey(identity));
		if (current === outline.root) return keys;
		current = current.parent;
	}
	return undefined;
}

function analyzeLookIdentities(outline: Outline): LookIdentityAnalysis {
	let rootKey: string | undefined;
	let rootConflict = false;
	let duplicateConflict = false;
	let hasIncompleteOrUnconfirmed = false;
	const seenKeys = new Set<string>();
	const nonProtectedKeys = new Set<string>();
	const protectedNodes: ProtectedCandidate[] = [];
	for (const node of outline.nodes) {
		if (node.truncated || node.unconfirmed) hasIncompleteOrUnconfirmed = true;
		const identity = parseVerifiedNodeIdentity(node.nodeIdentity);
		let key: string | undefined;
		if (identity) {
			key = verifiedNodeIdentityKey(identity);
			const nodeRootKey = verifiedRootInstanceKey(identity);
			if (rootKey === undefined) rootKey = nodeRootKey;
			else if (rootKey !== nodeRootKey) rootConflict = true;
			if (seenKeys.has(key)) duplicateConflict = true;
			seenKeys.add(key);
		}
		if (isProtectedNode(node)) {
			protectedNodes.push({
				node,
				key,
				role: normalizedRole(node),
				subrole: normalizedSubrole(node),
				isPassword: node.isPassword === true,
			});
		} else if (key) {
			nonProtectedKeys.add(key);
		}
	}
	return {
		rootKey,
		rootConflict,
		duplicateConflict,
		hasIncompleteOrUnconfirmed,
		nonProtectedKeys,
		protectedNodes,
	};
}

function sameClassification(a: ProtectedClassification, b: ProtectedClassification): boolean {
	return a.role === b.role && a.subrole === b.subrole && a.isPassword === b.isPassword;
}

function hasBrokenUniqueness(analysis: LookIdentityAnalysis): boolean {
	return analysis.rootConflict || analysis.duplicateConflict;
}

function taintEntry(history: ScopeProtectionHistory, key: string): boolean {
	const entry = history.nodes.get(key);
	if (entry?.state !== "established") return false;
	history.nodes.set(key, { state: "tainted" });
	return true;
}

function taintLookConflicts(
	history: ScopeProtectionHistory,
	analysis: LookIdentityAnalysis,
	rootIdentity: DesktopRootIdentity | undefined,
): boolean {
	let tainted = false;
	for (const key of analysis.nonProtectedKeys) {
		if (taintEntry(history, key)) tainted = true;
	}
	for (const candidate of analysis.protectedNodes) {
		if (!candidate.key) continue;
		const entry = history.nodes.get(candidate.key);
		if (
			entry?.state === "established" &&
			(!sameClassification(entry.record, candidate) || !sameRootIdentityKey(entry.record.rootIdentity, rootIdentity))
		) {
			taintEntry(history, candidate.key);
			tainted = true;
		}
	}
	return tainted;
}

function buildEstablishableSnapshots(
	outline: Outline,
	history: ScopeProtectionHistory | undefined,
	analysis: LookIdentityAnalysis,
): ProtectedSnapshot[] | undefined {
	if (analysis.hasIncompleteOrUnconfirmed || !analysis.rootKey) {
		return undefined;
	}
	const snapshots: ProtectedSnapshot[] = [];
	for (const candidate of analysis.protectedNodes) {
		if (!candidate.key) return undefined;
		if (history?.nodes.get(candidate.key)?.state === "tainted") return undefined;
		if (!hasPositiveRect(candidate.node.rect)) return undefined;
		const ancestorKeys = ancestorKeysForNode(outline, candidate.node, analysis.rootKey);
		if (!ancestorKeys) return undefined;
		snapshots.push({
			key: candidate.key,
			role: candidate.role,
			subrole: candidate.subrole,
			isPassword: candidate.isPassword,
			ancestorKeys,
			rect: { ...candidate.node.rect },
		});
	}
	return snapshots;
}

function matchesEstablished(
	history: ScopeProtectionHistory,
	snapshot: ProtectedSnapshot,
	currentWatermark: number,
): boolean {
	// `taintLookConflicts` already verified `sameRootIdentityKey` for every established entry.
	const entry = history.nodes.get(snapshot.key);
	return (
		entry?.state === "established" &&
		entry.record.establishedGeneration >= currentWatermark &&
		sameClassification(entry.record, snapshot) &&
		sameStringArray(entry.record.ancestorKeys, snapshot.ancestorKeys) &&
		sameRect(entry.record.rect, snapshot.rect)
	);
}

function storeSnapshots(
	history: ScopeProtectionHistory,
	snapshots: ProtectedSnapshot[],
	generation: number,
	rootIdentity: DesktopRootIdentity | undefined,
): void {
	let additions = 0;
	for (const snapshot of snapshots) {
		if (!history.nodes.has(snapshot.key)) additions += 1;
	}
	if (history.nodes.size + additions > MAX_TRACKED_PROTECTED_NODES_PER_SCOPE) {
		history.disabled = true;
		history.nodes.clear();
		return;
	}
	for (const snapshot of snapshots) {
		const copiedRoot = copyRootIdentity(rootIdentity);
		history.nodes.set(snapshot.key, {
			state: "established",
			record: {
				role: snapshot.role,
				subrole: snapshot.subrole,
				isPassword: snapshot.isPassword,
				ancestorKeys: snapshot.ancestorKeys,
				rect: snapshot.rect,
				establishedGeneration: generation,
				...(copiedRoot === undefined ? {} : { rootIdentity: copiedRoot }),
			},
		});
	}
}

/**
 * In-process monotone revocation watermark registry.
 * Preserved across same-process session resets (`shutdownComputerUseSession` and `reconstructStateFromBranch`).
 */
export class RevocationRegistry {
	private nextGeneration = 0;
	private readonly revokedBefore = new Map<RevocationScopeKey, number>();
	private readonly maxDesktopPidRevoked = new Map<DesktopPidScopeKey, number>();
	private readonly rootDomainsByPid = new Map<DesktopPidScopeKey, Map<string, RootDomainWatermark>>();
	private readonly protectionHistory = new Map<RevocationScopeKey, ScopeProtectionHistory>();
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
				let domains = this.rootDomainsByPid.get(scopeKey);
				if (!domains) {
					domains = new Map();
					this.rootDomainsByPid.set(scopeKey, domains);
				} else if (!domains.has(validatedRoot.domain) && domains.size >= MAX_ROOT_DOMAINS_PER_PID) {
					// Fold superseded helper/lifetime domains and their root maps into the PID-wide watermark.
					const folded = Math.max(
						this.revokedBefore.get(scopeKey) ?? 0,
						...[...domains.values()].map((entry) => entry.max),
					);
					this.revokedBefore.set(scopeKey, folded);
					domains.clear();
				}
				let domainEntry = domains.get(validatedRoot.domain);
				if (!domainEntry) {
					domainEntry = { max: next, roots: new Map() };
					domains.set(validatedRoot.domain, domainEntry);
				} else {
					domainEntry.max = next;
				}
				domainEntry.roots.set(validatedRoot.id, next);
			} else {
				this.revokedBefore.set(scopeKey, next);
				this.rootDomainsByPid.delete(scopeKey);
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
	 * Protected looks revoke older states and derived pages before any later staleness or graft refusal runs,
	 * except when `options.allowNarrowing` is `true` and every protected node matches a previously established
	 * `VerifiedNodeIdentity` on the same desktop scope with unchanged classification, ancestor chain, and rect.
	 * Uniqueness breaks (duplicate keys or mixed `(source, epoch, rootInstance)`) permanently disable narrowing
	 * for the scope and revoke PID-wide on any non-`"global"`, non-disabled scope. Clean looks and protected looks
	 * also taint tracked identities whose classification flipped or turned readable, revoking PID-wide.
	 */
	recordLook(
		scopeKey: RevocationScopeKey,
		look: LookResponse | undefined,
		options: RecordLookOptions = {},
	): RecordedLook {
		if (typeof scopeKey !== "string" || !validScopeForKind("desktop", scopeKey)) {
			throw new TypeError(`Invalid desktop revocation scope key: '${scopeKey}'.`);
		}
		const validatedRoot = validateOptionalRootIdentity(scopeKey, options.rootIdentity);
		const makeRecorded = (
			generation: number,
			isProtected: boolean,
			revoked: boolean,
			narrowed: boolean,
			appliedRoot: DesktopRootIdentity | undefined,
		): RecordedLook => ({
			scopeKey,
			generation,
			protected: isProtected,
			revoked,
			narrowed,
			...(appliedRoot === undefined ? {} : { rootIdentity: appliedRoot }),
		});
		if (!look?.parsedOutline) {
			return makeRecorded(this.recordProtection(scopeKey, validatedRoot), true, true, false, validatedRoot);
		}
		const withheld = isWithheldVisualReason(look.window.metadata?.visualWithheldReason);
		const hasProtection = withheld || look.parsedOutline.nodes.some(isProtectedNode);
		const existingHistory = this.protectionHistory.get(scopeKey);
		const analysis =
			scopeKey !== "global" && !existingHistory?.disabled ? analyzeLookIdentities(look.parsedOutline) : undefined;
		if (analysis && hasBrokenUniqueness(analysis)) {
			this.disableHistory(scopeKey);
			return makeRecorded(this.recordProtection(scopeKey), hasProtection, true, false, undefined);
		}
		if (!hasProtection) {
			if (analysis && existingHistory && taintLookConflicts(existingHistory, analysis, validatedRoot)) {
				return makeRecorded(this.recordProtection(scopeKey), false, true, false, undefined);
			}
			return makeRecorded(this.watermarkFor("desktop", scopeKey, validatedRoot), false, false, false, validatedRoot);
		}
		if (!analysis) {
			return makeRecorded(this.recordProtection(scopeKey, validatedRoot), true, true, false, validatedRoot);
		}
		if (existingHistory && taintLookConflicts(existingHistory, analysis, validatedRoot)) {
			return makeRecorded(this.recordProtection(scopeKey), true, true, false, undefined);
		}
		const snapshots =
			options.allowNarrowing === true && !withheld
				? buildEstablishableSnapshots(look.parsedOutline, existingHistory, analysis)
				: undefined;
		const currentWatermark = this.watermarkFor("desktop", scopeKey, validatedRoot);
		if (
			existingHistory &&
			snapshots?.every((snapshot) => matchesEstablished(existingHistory, snapshot, currentWatermark))
		) {
			return makeRecorded(currentWatermark, true, false, true, validatedRoot);
		}
		const generation = this.recordProtection(scopeKey, validatedRoot);
		if (snapshots)
			storeSnapshots(existingHistory ?? this.createHistory(scopeKey), snapshots, generation, validatedRoot);
		return makeRecorded(generation, true, true, false, validatedRoot);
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

	/**
	 * Classify a live browser/CDP snapshot immediately on receipt.
	 * Protected snapshots (sensitive inputs, incomplete DOM/AX inspection, protected targets, or
	 * protected outline nodes) advance `scopeKey` (`cdp:<targetId>`) via `recordProtection` and
	 * synchronously purge older browser states and derived `@o` pages before any later staleness refusal.
	 */
	recordBrowserSnapshot(scopeKey: string, snapshot: CdpPageSnapshot | undefined): RecordedBrowserSnapshot {
		if (typeof scopeKey !== "string" || !isBrowserScopeKey(scopeKey)) {
			throw new TypeError(`Invalid browser revocation scope key: '${scopeKey}'.`);
		}
		if (browserSnapshotHasProtection(snapshot)) {
			const generation = this.recordProtection(scopeKey);
			return { scopeKey, generation, protected: true, revoked: true };
		}
		return {
			scopeKey,
			generation: this.watermarkFor("browser", scopeKey),
			protected: false,
			revoked: false,
		};
	}

	/** Build browser provenance bound to `resourceKey` (`cdp:<targetId>`) at `generation` (or current watermark). */
	browserProvenance(resourceKey: string, stateId?: string, generation?: number): DeliveryProvenance {
		if (typeof resourceKey !== "string" || !isBrowserScopeKey(resourceKey)) {
			throw new TypeError(`Invalid browser revocation scope key: '${resourceKey}'.`);
		}
		const resolvedGeneration = generation ?? this.watermarkFor("browser", resourceKey);
		return stateId === undefined
			? { kind: "browser", scopeKey: resourceKey, generation: resolvedGeneration }
			: { kind: "browser", scopeKey: resourceKey, generation: resolvedGeneration, stateId };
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

	private createHistory(scopeKey: RevocationScopeKey): ScopeProtectionHistory {
		const history: ScopeProtectionHistory = { nodes: new Map(), disabled: false };
		this.protectionHistory.set(scopeKey, history);
		return history;
	}

	private disableHistory(scopeKey: RevocationScopeKey): void {
		const history = this.protectionHistory.get(scopeKey) ?? this.createHistory(scopeKey);
		history.disabled = true;
		history.nodes.clear();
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
			let watermark = Math.max(globalWatermark, this.revokedBefore.get(pidScope) ?? 0);
			const domains = this.rootDomainsByPid.get(pidScope);
			if (domains) {
				for (const [domain, entry] of domains) {
					if (domain === rootIdentity.domain) {
						watermark = Math.max(watermark, entry.roots.get(rootIdentity.id) ?? 0);
					} else {
						watermark = Math.max(watermark, entry.max);
					}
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
