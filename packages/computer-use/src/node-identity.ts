/**
 * Platform-backed mechanisms capable of supplying non-reused cross-look element identity.
 *
 * Current native wire status:
 * - macOS (`native/macos/bridge.swift`): not emitted today (`e<epoch>-<nextId>` refs are monotonic per `storeElement` call).
 * - Windows (`native/windows/bridge-rs/src/main.rs`): not emitted today (`runtimeId` stays helper-internal; wire `ref` is `win:<lookId>:@eN`).
 * - Linux (`native/linux/bridge-rs/src/atspi.rs`): not emitted today (`linux:<lookId>:@eN` and D-Bus object paths can be reused).
 */
export type NodeIdentitySource = "macos-ax-element" | "windows-uia-runtime-id" | "linux-atspi-element";

/**
 * Verifiable cross-look native identity attached to an `OutlineNode` by a backend that attests
 * non-reused element continuity within one helper epoch and root instance.
 *
 * `@e` refs, per-look `wireRef` values, titles, identifiers, descriptions, rects, and raw D-Bus
 * object paths are never accepted as `VerifiedNodeIdentity`.
 */
export interface VerifiedNodeIdentity {
	/** Platform-backed native identity mechanism that produced `token`. */
	readonly source: NodeIdentitySource;
	/** Helper process/session epoch; tokens from different epochs are never comparable. */
	readonly epoch: string;
	/** Platform-verified root instance token (distinct from titles and transient `@w` handles). */
	readonly rootInstance: string;
	/** Opaque, non-reused native element token scoped to `(source, epoch, rootInstance)`. */
	readonly token: string;
	/** Explicit provider attestation that the token is unique and non-reused. */
	readonly verified: true;
}

const NODE_IDENTITY_SOURCES = new Set<string>(["macos-ax-element", "windows-uia-runtime-id", "linux-atspi-element"]);

function isCanonicalToken(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.trim() === value;
}

/**
 * Validate and clone an untrusted `nodeIdentity` payload, returning `undefined` when missing,
 * malformed, unverified, or produced by an unsupported source.
 */
export function parseVerifiedNodeIdentity(raw: unknown): VerifiedNodeIdentity | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const record = raw as Record<string, unknown>;
	const verified = record.verified;
	const source = record.source;
	const epoch = record.epoch;
	const rootInstance = record.rootInstance;
	const token = record.token;
	if (verified !== true) return undefined;
	if (typeof source !== "string" || !NODE_IDENTITY_SOURCES.has(source)) return undefined;
	if (!isCanonicalToken(epoch) || !isCanonicalToken(rootInstance) || !isCanonicalToken(token)) return undefined;
	return {
		source: source as NodeIdentitySource,
		epoch,
		rootInstance,
		token,
		verified: true,
	};
}

/** Collision-free scope key binding `(source, epoch, rootInstance, token)`. */
export function verifiedNodeIdentityKey(identity: VerifiedNodeIdentity): string {
	return JSON.stringify([identity.source, identity.epoch, identity.rootInstance, identity.token]);
}

/** Collision-free root scope key binding `(source, epoch, rootInstance)`. */
export function verifiedRootInstanceKey(identity: VerifiedNodeIdentity): string {
	return JSON.stringify([identity.source, identity.epoch, identity.rootInstance]);
}

/**
 * Shared `#1906` / `#1924` continuity predicate: `true` only when both inputs validate as
 * `VerifiedNodeIdentity` values with identical `source`, `epoch`, `rootInstance`, and `token`.
 * Does not substitute for retained-state revocation.
 */
export function sameVerifiedNodeIdentity(
	before: VerifiedNodeIdentity | undefined,
	after: VerifiedNodeIdentity | undefined,
): boolean {
	const left = parseVerifiedNodeIdentity(before);
	const right = parseVerifiedNodeIdentity(after);
	if (!left || !right) return false;
	return verifiedNodeIdentityKey(left) === verifiedNodeIdentityKey(right);
}

/**
 * Shared `#1906` / `#1924` ancestor-chain continuity check: `true` only when both chains are
 * non-empty, equal length, share one `(source, epoch, rootInstance)`, and match element-for-element.
 * Does not substitute for retained-state revocation.
 */
export function hasVerifiedAncestorContinuity(
	before: readonly { nodeIdentity?: VerifiedNodeIdentity }[],
	after: readonly { nodeIdentity?: VerifiedNodeIdentity }[],
): boolean {
	if (before.length === 0 || before.length !== after.length) return false;
	let rootKey: string | undefined;
	for (let index = 0; index < before.length; index += 1) {
		const left = parseVerifiedNodeIdentity(before[index]?.nodeIdentity);
		const right = parseVerifiedNodeIdentity(after[index]?.nodeIdentity);
		if (!left || !right) return false;
		const currentRoot = verifiedRootInstanceKey(left);
		if (rootKey === undefined) rootKey = currentRoot;
		else if (currentRoot !== rootKey) return false;
		if (verifiedNodeIdentityKey(left) !== verifiedNodeIdentityKey(right)) return false;
	}
	return true;
}
