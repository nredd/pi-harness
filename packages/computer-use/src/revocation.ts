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
import {
	applyProtectionToLedgerSnapshot,
	commitLedgerProtection,
	copyRootIdentity,
	createEmptyLedgerSnapshot,
	type DeliveryProvenance,
	type DesktopRootIdentity,
	ensureLedger,
	isBrowserScopeKey,
	isDesktopPidScopeKey,
	isNonEmptyCleanString,
	isNonNegativeSafeInt,
	isValidRootIdentity,
	type LedgerReadResult,
	ledgerWatermarkFor,
	markLedgerTainted,
	parseCanonicalHwndId,
	type RevocationLedgerSnapshot,
	type RevocationScopeKey,
	readLedgerInternal,
	storeRootDir,
	validScopeForKind,
} from "./revocation-ledger.ts";

export type { DeliveryProvenance, DesktopRootIdentity, RevocationScopeKey } from "./revocation-ledger.ts";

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
	/**
	 * Optional prior provenances evaluated against the same ledger snapshot that `recordLook` reads.
	 * When any entry is disallowed, narrowing is disabled, protection is still recorded first if
	 * present, and `recordLook` throws `StateRevokedError` without returning a newer generation.
	 */
	readonly priorProvenances?: readonly (DeliveryProvenance | undefined)[];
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
	/** Durable revocation ledger identifier stamped when backed by a persistent ledger. */
	readonly ledgerId?: string;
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
	/** Durable revocation ledger identifier stamped when backed by a persistent ledger. */
	readonly ledgerId?: string;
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

const WINDOWS_REF_RE = /^@w([1-9]\d*)$/;
const WITHHELD_VISUAL_REASONS = new Set<string>(["protected_ax_identity_changed", "protected_ax_unconfirmed"]);

/** Whether `reason` marks a visual capture withheld for AX protection. */
export function isWithheldVisualReason(reason: unknown): reason is WithheldVisualReason {
	return typeof reason === "string" && WITHHELD_VISUAL_REASONS.has(reason);
}

function positiveSafeInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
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

/** Parse the lifetime domain (`windows:<nonce-hex>`) encoded in a Windows `@w<id>` ref. */
function parseWindowsRootDomain(ref: string | undefined): string | undefined {
	if (typeof ref !== "string") return undefined;
	const match = WINDOWS_REF_RE.exec(ref);
	if (!match?.[1]) return undefined;
	const rawId = BigInt(match[1]);
	const nonce = rawId >> 32n;
	const seq = rawId & 0xffff_ffffn;
	if (nonce < 1n || nonce > 0xffff_ffffn || seq < 1n) return undefined;
	return `windows:${nonce.toString(16)}`;
}

/** Whether a persisted {@link DesktopRootIdentity} matches the target recorded in a session branch entry. */
export function matchesDesktopTargetRootIdentity(
	rootIdentity: DesktopRootIdentity | undefined,
	target: Pick<DesktopRootTargetEvidence, "windowId" | "nativeWindowRef">,
): boolean {
	if (rootIdentity === undefined) return true;
	if (!rootIdentity.domain.startsWith("windows:")) return false;
	const expectedWindowId = parseCanonicalHwndId(rootIdentity.id);
	if (expectedWindowId === undefined || positiveSafeInt(target.windowId) !== expectedWindowId) {
		return false;
	}
	return parseWindowsRootDomain(target.nativeWindowRef) === rootIdentity.domain;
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
	const domain = parseWindowsRootDomain(targetRef);
	if (!domain) return undefined;
	return { domain, id: `hwnd:${targetWindowId}` };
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
	if (snapshot.outlineIncomplete !== undefined && typeof snapshot.outlineIncomplete !== "boolean") return true;
	if (snapshot.outlineIncomplete === true) return true;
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
 * Fails closed (`undefined`) when empty or when entries span different `kind`, `scopeKey`, `rootIdentity`, or `ledgerId` values.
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
			entry.ledgerId !== first.ledgerId ||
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
		...(first.ledgerId === undefined ? {} : { ledgerId: first.ledgerId }),
	};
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

/** Options configuring a {@link RevocationRegistry}. */
export interface RevocationRegistryOptions {
	/** When `true`, persist and hydrate revocation watermarks from the shared durable ledger. */
	readonly persistent?: boolean;
}

/**
 * Monotone revocation watermark registry, optionally backed by the durable cross-process ledger.
 * Preserved across same-process session resets (`shutdownComputerUseSession` and `reconstructStateFromBranch`).
 */
export class RevocationRegistry {
	private readonly persistent: boolean;
	private inMemorySnapshot = createEmptyLedgerSnapshot("memory");
	private readonly inMemoryHistory = new Map<RevocationScopeKey, ScopeProtectionHistory>();
	private readonly historyByDir = new Map<string, Map<RevocationScopeKey, ScopeProtectionHistory>>();
	private readonly listeners = new Set<() => void>();
	private sweepView?: { readonly dir: string; readonly snapshot: RevocationLedgerSnapshot | undefined };

	/** Create a revocation registry; pass `{ persistent: true }` to back watermarks with the shared ledger. */
	constructor(options: RevocationRegistryOptions = {}) {
		this.persistent = options.persistent === true;
	}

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
	 * When backed by the durable ledger, a failed commit still purges listeners against an invalid
	 * sweep view, taints the store directory, and throws `StateRevokedError`.
	 */
	recordProtection(scopeKey: RevocationScopeKey, rootIdentity?: DesktopRootIdentity): number {
		return this.commitProtection(scopeKey, rootIdentity).generation;
	}

	private commitProtection(
		scopeKey: RevocationScopeKey,
		rootIdentity: DesktopRootIdentity | undefined,
		isPriorRevoked?: (preSnapshot: RevocationLedgerSnapshot, preStatus: "ok" | "absent") => boolean,
	): { readonly generation: number; readonly priorRevoked: boolean; readonly ledgerId?: string } {
		if (typeof scopeKey !== "string" || !(validScopeForKind("desktop", scopeKey) || isBrowserScopeKey(scopeKey))) {
			throw new TypeError(`Invalid revocation scope key: '${scopeKey}'.`);
		}
		const validatedRoot = validateOptionalRootIdentity(scopeKey, rootIdentity);
		if (this.persistent) {
			const dir = storeRootDir();
			const committed = commitLedgerProtection(scopeKey, validatedRoot, dir, isPriorRevoked);
			if (committed.status !== "ok") {
				markLedgerTainted(committed.reason, dir);
				this.notifyListeners(dir, undefined);
				throw new StateRevokedError(`Revocation ledger unavailable: ${committed.reason}.`);
			}
			this.notifyListeners(dir, committed.snapshot);
			return {
				generation: committed.snapshot.nextGeneration,
				priorRevoked: committed.priorRevoked,
				ledgerId: committed.snapshot.ledgerId,
			};
		}
		const priorRevoked = isPriorRevoked ? isPriorRevoked(this.inMemorySnapshot, "absent") : false;
		const updated = applyProtectionToLedgerSnapshot(this.inMemorySnapshot, scopeKey, validatedRoot);
		this.inMemorySnapshot = updated.snapshot;
		this.notifyListeners("", updated.snapshot);
		return { generation: updated.generation, priorRevoked };
	}

	private priorRevokedChecker(
		priors: readonly (DeliveryProvenance | undefined)[] | undefined,
	): (candidate: RevocationLedgerSnapshot, status: "ok" | "absent") => boolean {
		return (candidate, status) =>
			priors !== undefined && !priors.every((entry) => this.isAllowedAgainstSnapshot(entry, candidate, status));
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
		const dir = this.persistent ? storeRootDir() : "";
		const snapshot = this.persistent ? this.ensureLedgerSnapshot(dir) : this.inMemorySnapshot;
		const activeLedgerId = this.persistent ? snapshot.ledgerId : undefined;
		const historyMap = this.historyMapFor(dir);
		const checkPriorsRevoked = this.priorRevokedChecker(options.priorProvenances);
		const priorRevoked = checkPriorsRevoked(snapshot, this.persistent ? "ok" : "absent");
		const allowNarrowing = options.allowNarrowing === true && !priorRevoked;
		const finalize = (
			generation: number,
			isProtected: boolean,
			revoked: boolean,
			narrowed: boolean,
			appliedRoot: DesktopRootIdentity | undefined,
			revokedBeforeCommit = priorRevoked,
		): RecordedLook => {
			if (revokedBeforeCommit) throw new StateRevokedError();
			return {
				scopeKey,
				generation,
				protected: isProtected,
				revoked,
				narrowed,
				...(appliedRoot === undefined ? {} : { rootIdentity: appliedRoot }),
				...(activeLedgerId === undefined ? {} : { ledgerId: activeLedgerId }),
			};
		};
		if (!look?.parsedOutline) {
			const committed = this.commitProtection(scopeKey, validatedRoot, checkPriorsRevoked);
			return finalize(committed.generation, true, true, false, validatedRoot, committed.priorRevoked);
		}
		const withheld = isWithheldVisualReason(look.window.metadata?.visualWithheldReason);
		const hasProtection = withheld || look.parsedOutline.nodes.some(isProtectedNode);
		const existingHistory = historyMap.get(scopeKey);
		const analysis =
			scopeKey !== "global" && !existingHistory?.disabled ? analyzeLookIdentities(look.parsedOutline) : undefined;
		if (analysis && hasBrokenUniqueness(analysis)) {
			this.disableHistory(historyMap, scopeKey);
			const committed = this.commitProtection(scopeKey, undefined, checkPriorsRevoked);
			return finalize(committed.generation, hasProtection, true, false, undefined, committed.priorRevoked);
		}
		if (!hasProtection) {
			if (analysis && existingHistory && taintLookConflicts(existingHistory, analysis, validatedRoot)) {
				const committed = this.commitProtection(scopeKey, undefined, checkPriorsRevoked);
				return finalize(committed.generation, false, true, false, undefined, committed.priorRevoked);
			}
			return finalize(
				ledgerWatermarkFor(snapshot, "desktop", scopeKey, validatedRoot),
				false,
				false,
				false,
				validatedRoot,
			);
		}
		if (!analysis) {
			const committed = this.commitProtection(scopeKey, validatedRoot, checkPriorsRevoked);
			return finalize(committed.generation, true, true, false, validatedRoot, committed.priorRevoked);
		}
		if (existingHistory && taintLookConflicts(existingHistory, analysis, validatedRoot)) {
			const committed = this.commitProtection(scopeKey, undefined, checkPriorsRevoked);
			return finalize(committed.generation, true, true, false, undefined, committed.priorRevoked);
		}
		const snapshots =
			allowNarrowing && !withheld
				? buildEstablishableSnapshots(look.parsedOutline, existingHistory, analysis)
				: undefined;
		const currentWatermark = ledgerWatermarkFor(snapshot, "desktop", scopeKey, validatedRoot);
		if (existingHistory && snapshots?.every((entry) => matchesEstablished(existingHistory, entry, currentWatermark))) {
			return finalize(currentWatermark, true, false, true, validatedRoot);
		}
		const committed = this.commitProtection(scopeKey, validatedRoot, checkPriorsRevoked);
		if (snapshots && !committed.priorRevoked) {
			storeSnapshots(
				existingHistory ?? this.createHistory(historyMap, scopeKey),
				snapshots,
				committed.generation,
				validatedRoot,
			);
		}
		return finalize(committed.generation, true, true, false, validatedRoot, committed.priorRevoked);
	}

	/** Build desktop provenance stamped with `scopeKey`, `generation`, optional `rootIdentity`, and optional `ledgerId`. */
	desktopProvenance(
		scopeKey: RevocationScopeKey,
		generation: number,
		stateId?: string,
		rootIdentity?: DesktopRootIdentity,
		ledgerId?: string,
	): DeliveryProvenance {
		if (typeof scopeKey !== "string" || !validScopeForKind("desktop", scopeKey)) {
			throw new TypeError(`Invalid desktop revocation scope key: '${scopeKey}'.`);
		}
		const validatedRoot = validateOptionalRootIdentity(scopeKey, rootIdentity);
		if (ledgerId !== undefined && !isNonEmptyCleanString(ledgerId)) {
			throw new TypeError(`Invalid revocation ledger id for scope '${scopeKey}'.`);
		}
		const resolvedLedgerId =
			ledgerId ?? (this.persistent ? this.readSnapshotForBuild(storeRootDir())?.ledgerId : undefined);
		return {
			kind: "desktop",
			scopeKey,
			generation,
			...(stateId === undefined ? {} : { stateId }),
			...(validatedRoot === undefined ? {} : { rootIdentity: validatedRoot }),
			...(resolvedLedgerId === undefined ? {} : { ledgerId: resolvedLedgerId }),
		};
	}

	/** Build conservative PID-wide (or `"global"`) desktop provenance stamped with the current watermark for `target`. */
	currentDesktopProvenance(target: { pid?: number } | undefined, stateId?: string): DeliveryProvenance {
		const scopeKey = desktopScopeKey(target);
		if (this.persistent) {
			const snapshot = this.ensureLedgerSnapshot(storeRootDir());
			return this.desktopProvenance(
				scopeKey,
				ledgerWatermarkFor(snapshot, "desktop", scopeKey),
				stateId,
				undefined,
				snapshot.ledgerId,
			);
		}
		return this.desktopProvenance(scopeKey, ledgerWatermarkFor(this.inMemorySnapshot, "desktop", scopeKey), stateId);
	}

	/**
	 * Classify a live browser/CDP snapshot immediately on receipt.
	 * Protected snapshots (sensitive inputs, incomplete DOM/AX inspection, protected targets, or
	 * protected outline nodes) advance `scopeKey` (`cdp:<targetId>`) via `commitProtection` and
	 * synchronously purge older browser states and derived `@o` pages before any later staleness refusal.
	 * Optional `priorProvenances` are checked against the same ledger snapshot (and inside `store.lock`
	 * on protected commits) so concurrent cross-process revocations still fail closed with `StateRevokedError`.
	 */
	recordBrowserSnapshot(
		scopeKey: string,
		snapshot: CdpPageSnapshot | undefined,
		priorProvenances?: readonly (DeliveryProvenance | undefined)[],
	): RecordedBrowserSnapshot {
		if (typeof scopeKey !== "string" || !isBrowserScopeKey(scopeKey)) {
			throw new TypeError(`Invalid browser revocation scope key: '${scopeKey}'.`);
		}
		const checkPriorsRevoked = this.priorRevokedChecker(priorProvenances);
		if (browserSnapshotHasProtection(snapshot)) {
			const committed = this.commitProtection(scopeKey, undefined, checkPriorsRevoked);
			if (committed.priorRevoked) throw new StateRevokedError();
			return {
				scopeKey,
				generation: committed.generation,
				protected: true,
				revoked: true,
				...(committed.ledgerId === undefined ? {} : { ledgerId: committed.ledgerId }),
			};
		}
		const ledgerSnapshot = this.persistent ? this.ensureLedgerSnapshot(storeRootDir()) : this.inMemorySnapshot;
		if (checkPriorsRevoked(ledgerSnapshot, this.persistent ? "ok" : "absent")) {
			throw new StateRevokedError();
		}
		return {
			scopeKey,
			generation: ledgerWatermarkFor(ledgerSnapshot, "browser", scopeKey),
			protected: false,
			revoked: false,
			...(this.persistent ? { ledgerId: ledgerSnapshot.ledgerId } : {}),
		};
	}

	/** Build browser provenance bound to `resourceKey` (`cdp:<targetId>`) at `generation` (or current watermark). */
	browserProvenance(resourceKey: string, stateId?: string, generation?: number, ledgerId?: string): DeliveryProvenance {
		if (typeof resourceKey !== "string" || !isBrowserScopeKey(resourceKey)) {
			throw new TypeError(`Invalid browser revocation scope key: '${resourceKey}'.`);
		}
		if (ledgerId !== undefined && !isNonEmptyCleanString(ledgerId)) {
			throw new TypeError(`Invalid revocation ledger id for scope '${resourceKey}'.`);
		}
		if (!this.persistent) {
			return {
				kind: "browser",
				scopeKey: resourceKey,
				generation: generation ?? ledgerWatermarkFor(this.inMemorySnapshot, "browser", resourceKey),
				...(stateId === undefined ? {} : { stateId }),
				...(ledgerId === undefined ? {} : { ledgerId }),
			};
		}
		let resolvedGeneration = generation;
		let resolvedLedgerId = ledgerId;
		if (resolvedGeneration === undefined || resolvedLedgerId === undefined) {
			const snapshot = this.ensureLedgerSnapshot(storeRootDir());
			resolvedGeneration ??= ledgerWatermarkFor(snapshot, "browser", resourceKey);
			resolvedLedgerId ??= snapshot.ledgerId;
		}
		return {
			kind: "browser",
			scopeKey: resourceKey,
			generation: resolvedGeneration,
			...(stateId === undefined ? {} : { stateId }),
			ledgerId: resolvedLedgerId,
		};
	}

	/** Build provenance for outputs with no single root (invalidated only by `"global"` revocations). */
	unscopedProvenance(): DeliveryProvenance {
		const snapshot = this.persistent ? this.readSnapshotForBuild(storeRootDir()) : this.inMemorySnapshot;
		const ledgerId = this.persistent ? snapshot?.ledgerId : undefined;
		return {
			kind: "unscoped",
			scopeKey: "global",
			generation: snapshot?.revokedBefore.global ?? 0,
			...(ledgerId === undefined ? {} : { ledgerId }),
		};
	}

	/** Return `true` only when `provenance` is well-formed, ledger-bound when active, not in the future, and unrevoked. */
	isAllowed(provenance: DeliveryProvenance | undefined): provenance is DeliveryProvenance {
		if (!this.persistent) {
			return this.isAllowedAgainstSnapshot(provenance, this.inMemorySnapshot, "absent");
		}
		const dir = storeRootDir();
		if (this.sweepView?.dir === dir) {
			if (!this.sweepView.snapshot) return false;
			return this.isAllowedAgainstSnapshot(provenance, this.sweepView.snapshot, "ok");
		}
		const loaded: LedgerReadResult = readLedgerInternal(dir);
		if (loaded.status === "invalid") return false;
		if (loaded.status === "absent") {
			return this.isAllowedAgainstSnapshot(provenance, this.inMemorySnapshot, "absent");
		}
		return this.isAllowedAgainstSnapshot(provenance, loaded.snapshot, "ok");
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

	private isAllowedAgainstSnapshot(
		provenance: DeliveryProvenance | undefined,
		snapshot: RevocationLedgerSnapshot,
		ledgerStatus: "ok" | "absent",
	): provenance is DeliveryProvenance {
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
		if (provenance.ledgerId !== undefined && !isNonEmptyCleanString(provenance.ledgerId)) return false;
		if (!isNonNegativeSafeInt(provenance.generation)) return false;
		if (this.persistent) {
			if (ledgerStatus === "ok") {
				if (provenance.ledgerId !== snapshot.ledgerId) return false;
			} else if (provenance.ledgerId !== undefined) {
				return false;
			}
		}
		if (provenance.generation > snapshot.nextGeneration) return false;
		return (
			provenance.generation >=
			ledgerWatermarkFor(snapshot, provenance.kind, provenance.scopeKey, provenance.rootIdentity)
		);
	}

	private notifyListeners(dir: string, snapshot: RevocationLedgerSnapshot | undefined): void {
		const previous = this.sweepView;
		this.sweepView = this.persistent ? { dir, snapshot } : undefined;
		try {
			for (const listener of this.listeners) listener();
		} finally {
			this.sweepView = previous;
		}
	}

	private historyMapFor(dir: string): Map<RevocationScopeKey, ScopeProtectionHistory> {
		if (!this.persistent) return this.inMemoryHistory;
		let history = this.historyByDir.get(dir);
		if (!history) {
			history = new Map();
			this.historyByDir.set(dir, history);
		}
		return history;
	}

	private ensureLedgerSnapshot(dir: string): RevocationLedgerSnapshot {
		const loaded = ensureLedger(dir);
		if (loaded.status !== "ok") {
			throw new StateRevokedError(`Revocation ledger unavailable: ${loaded.reason}.`);
		}
		return loaded.snapshot;
	}

	private readSnapshotForBuild(dir: string): RevocationLedgerSnapshot | undefined {
		const loaded = readLedgerInternal(dir);
		if (loaded.status === "invalid") {
			throw new StateRevokedError(`Revocation ledger unavailable: ${loaded.reason}.`);
		}
		return loaded.status === "ok" ? loaded.snapshot : undefined;
	}

	private createHistory(
		historyMap: Map<RevocationScopeKey, ScopeProtectionHistory>,
		scopeKey: RevocationScopeKey,
	): ScopeProtectionHistory {
		const history: ScopeProtectionHistory = { nodes: new Map(), disabled: false };
		historyMap.set(scopeKey, history);
		return history;
	}

	private disableHistory(
		historyMap: Map<RevocationScopeKey, ScopeProtectionHistory>,
		scopeKey: RevocationScopeKey,
	): void {
		const history = historyMap.get(scopeKey) ?? this.createHistory(historyMap, scopeKey);
		history.disabled = true;
		history.nodes.clear();
	}
}

/** Monotone revocation registry backed by the shared durable ledger and preserved across session resets. */
export const revocation = new RevocationRegistry({ persistent: true });
