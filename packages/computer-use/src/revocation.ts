import { parseVerifiedNodeIdentity, verifiedNodeIdentityKey, verifiedRootInstanceKey } from "./node-identity.ts";
import { isProtectedNode, type LookResponse, type Outline, type OutlineNode, type OutlineRect } from "./outline.ts";

/**
 * Scope under which a protection event invalidates older retained states and derived `@o` pages.
 * In `#1921`, desktop states use conservative process-wide scopes (`desktop-pid:<pid>`), or `"global"`
 * when no valid positive PID is available. `#1925` can narrow same-PID scopes only after proving
 * platform root identity distinctness.
 */
export type RevocationScopeKey = `desktop-pid:${number}` | `cdp:${string}` | "global";

/**
 * Provenance bound to every retained state, derived `@o` output page, and tool delivery.
 * Missing, malformed, future, or stale provenance fails closed.
 *
 * Extension seams:
 * - `#1922`: hydrate and advance a durable cross-process generation ledger behind `RevocationRegistry`.
 * - `#1923`: record browser/CDP revocation events under `kind: "browser"` and `cdp:<targetId>`.
 * - `#1924`: attach proven cross-look node identity evidence without weakening whole-state revocation.
 * - `#1925`: refine `desktopScopeKey` only when distinct roots within one PID are platform-proven.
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
}

/** Options controlling whether `recordLook` may narrow revocation for already-protected nodes. */
export interface RecordLookOptions {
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

const DESKTOP_SCOPE_RE = /^desktop-pid:([1-9]\d*)$/;
const WITHHELD_VISUAL_REASONS = new Set<string>(["protected_ax_identity_changed", "protected_ax_unconfirmed"]);

/** Whether `reason` marks a visual capture withheld for AX protection. */
export function isWithheldVisualReason(reason: unknown): reason is WithheldVisualReason {
	return typeof reason === "string" && WITHHELD_VISUAL_REASONS.has(reason);
}

function isDesktopScopeKey(scopeKey: string): boolean {
	const match = DESKTOP_SCOPE_RE.exec(scopeKey);
	return match !== null && Number.isSafeInteger(Number(match[1]));
}

function isBrowserScopeKey(scopeKey: string): scopeKey is `cdp:${string}` {
	return scopeKey.startsWith("cdp:") && scopeKey.slice(4).trim().length > 0;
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
 * Fails closed (`undefined`) when empty or when entries span different `kind` or `scopeKey` values.
 */
export function deriveOutputProvenance(
	provenances: readonly (DeliveryProvenance | undefined)[],
): DeliveryProvenance | undefined {
	const first = provenances[0];
	if (!first) return undefined;
	let generation = first.generation;
	let stateId = first.stateId;
	for (const entry of provenances.slice(1)) {
		if (!entry || entry.kind !== first.kind || entry.scopeKey !== first.scopeKey) return undefined;
		generation = Math.min(generation, entry.generation);
		if (entry.stateId !== stateId) stateId = undefined;
	}
	return stateId === undefined
		? { kind: first.kind, scopeKey: first.scopeKey, generation }
		: { kind: first.kind, scopeKey: first.scopeKey, generation, stateId };
}

function validScopeForKind(kind: DeliveryProvenance["kind"], scopeKey: string): boolean {
	if (kind === "desktop") return scopeKey === "global" || isDesktopScopeKey(scopeKey);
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
	readonly seenKeys: Set<string>;
	readonly duplicateKeys: Set<string>;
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
	let hasIncompleteOrUnconfirmed = false;
	const seenKeys = new Set<string>();
	const duplicateKeys = new Set<string>();
	const nonProtectedKeys = new Set<string>();
	const protectedNodes: ProtectedCandidate[] = [];
	for (const node of outline.nodes) {
		if (node.truncated || node.unconfirmed) hasIncompleteOrUnconfirmed = true;
		const identity = parseVerifiedNodeIdentity(node.nodeIdentity);
		const key = identity ? verifiedNodeIdentityKey(identity) : undefined;
		if (identity && key) {
			const nodeRootKey = verifiedRootInstanceKey(identity);
			if (rootKey === undefined) rootKey = nodeRootKey;
			else if (rootKey !== nodeRootKey) rootConflict = true;
			if (seenKeys.has(key)) duplicateKeys.add(key);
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
		hasIncompleteOrUnconfirmed,
		seenKeys,
		duplicateKeys,
		nonProtectedKeys,
		protectedNodes,
	};
}

function sameClassification(a: ProtectedClassification, b: ProtectedClassification): boolean {
	return a.role === b.role && a.subrole === b.subrole && a.isPassword === b.isPassword;
}

function hasBrokenUniqueness(analysis: LookIdentityAnalysis): boolean {
	return analysis.rootConflict || analysis.duplicateKeys.size > 0;
}

function taintEntry(history: ScopeProtectionHistory, key: string): boolean {
	const entry = history.nodes.get(key);
	if (entry?.state !== "established") return false;
	history.nodes.set(key, { state: "tainted" });
	return true;
}

function taintLookConflicts(history: ScopeProtectionHistory, analysis: LookIdentityAnalysis): boolean {
	let tainted = false;
	for (const key of analysis.nonProtectedKeys) {
		if (taintEntry(history, key)) tainted = true;
	}
	for (const candidate of analysis.protectedNodes) {
		if (!candidate.key) continue;
		const entry = history.nodes.get(candidate.key);
		if (entry?.state === "established" && !sameClassification(entry.record, candidate)) {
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
	const entry = history.nodes.get(snapshot.key);
	return (
		entry?.state === "established" &&
		entry.record.establishedGeneration >= currentWatermark &&
		sameClassification(entry.record, snapshot) &&
		sameStringArray(entry.record.ancestorKeys, snapshot.ancestorKeys) &&
		sameRect(entry.record.rect, snapshot.rect)
	);
}

function storeSnapshots(history: ScopeProtectionHistory, snapshots: ProtectedSnapshot[], generation: number): void {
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
		history.nodes.set(snapshot.key, {
			state: "established",
			record: {
				role: snapshot.role,
				subrole: snapshot.subrole,
				isPassword: snapshot.isPassword,
				ancestorKeys: snapshot.ancestorKeys,
				rect: snapshot.rect,
				establishedGeneration: generation,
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
	 * Advance the monotone generation for `scopeKey` and notify purge listeners synchronously.
	 * Desktop revocations also advance `maxDesktopRevoked` so unknown-PID `"global"` desktop states fail closed.
	 */
	recordProtection(scopeKey: RevocationScopeKey): number {
		if (
			typeof scopeKey !== "string" ||
			!(scopeKey === "global" || isDesktopScopeKey(scopeKey) || isBrowserScopeKey(scopeKey))
		) {
			throw new TypeError(`Invalid revocation scope key: '${scopeKey}'.`);
		}
		const next = ++this.nextGeneration;
		this.revokedBefore.set(scopeKey, next);
		if (scopeKey === "global" || isDesktopScopeKey(scopeKey)) {
			this.maxDesktopRevoked = next;
		}
		for (const listener of this.listeners) listener();
		return next;
	}

	/**
	 * Classify a live native look immediately on receipt.
	 * Protected looks revoke older states and derived pages before any later staleness or graft refusal runs,
	 * except when `options.allowNarrowing` is `true` and every protected node matches a previously established
	 * `VerifiedNodeIdentity` on the same desktop scope with unchanged classification, ancestor chain, and rect.
	 * Clean looks still check tracked identities so a previously protected token turning readable taints and revokes.
	 */
	recordLook(
		scopeKey: RevocationScopeKey,
		look: LookResponse | undefined,
		options: RecordLookOptions = {},
	): RecordedLook {
		if (typeof scopeKey !== "string" || !validScopeForKind("desktop", scopeKey)) {
			throw new TypeError(`Invalid desktop revocation scope key: '${scopeKey}'.`);
		}
		if (!look?.parsedOutline) {
			return { scopeKey, generation: this.recordProtection(scopeKey), protected: true, revoked: true, narrowed: false };
		}
		const withheld = isWithheldVisualReason(look.window.metadata?.visualWithheldReason);
		const hasProtection = withheld || look.parsedOutline.nodes.some(isProtectedNode);
		const existingHistory = this.protectionHistory.get(scopeKey);
		if (!hasProtection) {
			if (scopeKey !== "global" && !existingHistory?.disabled && (options.allowNarrowing === true || existingHistory)) {
				const analysis = analyzeLookIdentities(look.parsedOutline);
				if (hasBrokenUniqueness(analysis)) {
					this.disableHistory(scopeKey);
					return {
						scopeKey,
						generation: this.recordProtection(scopeKey),
						protected: false,
						revoked: true,
						narrowed: false,
					};
				}
				if (existingHistory && taintLookConflicts(existingHistory, analysis)) {
					return {
						scopeKey,
						generation: this.recordProtection(scopeKey),
						protected: false,
						revoked: true,
						narrowed: false,
					};
				}
			}
			return {
				scopeKey,
				generation: this.watermarkFor("desktop", scopeKey),
				protected: false,
				revoked: false,
				narrowed: false,
			};
		}
		if (scopeKey === "global" || existingHistory?.disabled || (options.allowNarrowing !== true && !existingHistory)) {
			return { scopeKey, generation: this.recordProtection(scopeKey), protected: true, revoked: true, narrowed: false };
		}
		const analysis = analyzeLookIdentities(look.parsedOutline);
		if (hasBrokenUniqueness(analysis)) {
			this.disableHistory(scopeKey);
			return { scopeKey, generation: this.recordProtection(scopeKey), protected: true, revoked: true, narrowed: false };
		}
		if (existingHistory) taintLookConflicts(existingHistory, analysis);
		const snapshots =
			options.allowNarrowing === true && !withheld
				? buildEstablishableSnapshots(look.parsedOutline, existingHistory, analysis)
				: undefined;
		const currentWatermark = this.watermarkFor("desktop", scopeKey);
		if (
			existingHistory &&
			snapshots?.every((snapshot) => matchesEstablished(existingHistory, snapshot, currentWatermark))
		) {
			return { scopeKey, generation: currentWatermark, protected: true, revoked: false, narrowed: true };
		}
		const generation = this.recordProtection(scopeKey);
		if (snapshots) storeSnapshots(existingHistory ?? this.createHistory(scopeKey), snapshots, generation);
		return { scopeKey, generation, protected: true, revoked: true, narrowed: false };
	}

	/** Build desktop provenance stamped with `scopeKey` and `generation`. */
	desktopProvenance(scopeKey: RevocationScopeKey, generation: number, stateId?: string): DeliveryProvenance {
		if (!validScopeForKind("desktop", scopeKey)) {
			throw new TypeError(`Invalid desktop revocation scope key: '${scopeKey}'.`);
		}
		return stateId === undefined
			? { kind: "desktop", scopeKey, generation }
			: { kind: "desktop", scopeKey, generation, stateId };
	}

	/** Build desktop provenance stamped with the current watermark for `target`. */
	currentDesktopProvenance(target: { pid?: number } | undefined, stateId?: string): DeliveryProvenance {
		const scopeKey = desktopScopeKey(target);
		return this.desktopProvenance(scopeKey, this.watermarkFor("desktop", scopeKey), stateId);
	}

	/** Build browser provenance bound to `resourceKey` (`cdp:<targetId>`) at its current watermark. */
	browserProvenance(resourceKey: string, stateId?: string): DeliveryProvenance {
		if (!isBrowserScopeKey(resourceKey)) {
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
		if (!Number.isSafeInteger(provenance.generation) || provenance.generation < 0) return false;
		if (provenance.generation > this.nextGeneration) return false;
		return provenance.generation >= this.watermarkFor(provenance.kind, provenance.scopeKey);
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

	private watermarkFor(kind: DeliveryProvenance["kind"], scopeKey: RevocationScopeKey): number {
		if (kind === "desktop") {
			if (scopeKey === "global") return this.maxDesktopRevoked;
			return Math.max(this.revokedBefore.get("global") ?? 0, this.revokedBefore.get(scopeKey) ?? 0);
		}
		if (kind === "browser") return this.revokedBefore.get(scopeKey) ?? 0;
		return this.revokedBefore.get("global") ?? 0;
	}
}

/** Process-local monotone revocation registry shared by state, output, and delivery seams. */
export const revocation = new RevocationRegistry();
