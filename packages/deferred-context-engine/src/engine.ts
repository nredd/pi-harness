import { filterRows, formatCatalog } from "./catalog.ts";
import { createSchemaCompactor } from "./compact.ts";
import { isBlocked, SPINE_NAMES, shouldDefer } from "./config.ts";
import { settleTransition, uniqueNames } from "./decode.ts";
import { createToolTransitions } from "./transitions.ts";
import type { Config, HostTools, PromotionResult, ToolLike } from "./types.ts";

/** Synchronize/restore result; also the shape `status()` extends. */
export interface StateResult {
	active: string[];
	deferred: string[];
	blocked: string[];
	promoted: string[];
	sessionUnblocked?: string[];
	missingPins?: string[];
	setActiveError?: string;
}

/** `status()` snapshot: counts rather than name lists. */
export interface StatusResult {
	enabled: boolean;
	compaction: { compactedTools: number; savedBytes: number };
	all: number;
	active: number;
	deferred: number;
	blocked: number;
	blockedNames: string[];
	promoted: number;
	hidden?: number;
	sessionUnblocked?: string[];
	missingPins?: string[];
	/** Configured pins whose own extension is keeping them inactive right now. */
	withheldPins?: string[];
	setActiveError?: string;
}

/** Outcome of a session unblock request. */
export interface SessionUnblockResult {
	unblocked: string[];
	already: string[];
	unknown: string[];
	notBlocked: string[];
	promotion: PromotionResult;
}

/** Outcome of a demote request. */
export interface DemotionResult {
	removed: string[];
	alreadyInactive: string[];
	protected: string[];
	unknown: string[];
	rejected?: string[];
	setActiveError?: string;
}

/** Options shared by `synchronize` and `setConfig`. */
export interface SyncOptions {
	resetPromotions?: boolean;
	clearSessionUnblocks?: boolean;
}

const emptyPromotion = (): PromotionResult => ({ added: [], already: [], unknown: [], blocked: [] });

/**
 * Configured routing order: named tools come first; unlisted tools retain
 * registration order. The extension also states precedence in the prompt and
 * repairs request declarations; order alone is not an instruction override.
 */
export function orderByPriority(names: string[], priority: unknown): string[] {
	if (!Array.isArray(priority) || priority.length === 0) return names;
	const remaining = new Set(names);
	const ordered = [];

	for (const name of priority) {
		// Set.delete makes duplicate priority entries free and prevents duplicate
		// active tools without another normalization pass.
		if (remaining.delete(name)) ordered.push(name);
	}

	if (ordered.length === 0) return names;

	for (const name of names) {
		if (remaining.has(name)) ordered.push(name);
	}

	return ordered;
}

/** Session entry type listing the pins a conversation holds. */
export const SESSION_PINS_ENTRY = "dce-session-pins";

/**
 * Build the deferral controller for one host. `withheld` names the tools whose own extension is
 * keeping them inactive right now; it is read on every synchronize.
 */
export function createDeferredController(
	pi: HostTools,
	initialConfig: Config,
	withheld: () => ReadonlySet<string> = () => new Set(),
) {
	let config = initialConfig;
	const deferred = new Set<string>();
	const manuallyDeferred = new Set<string>();
	const promoted = new Set<string>();
	/** Human break-glass: names exempt from isBlocked until reload clears the set. */
	const sessionUnblocked = new Set<string>();
	/** Pins this conversation holds besides `alwaysActive`; they stay until the next one. */
	let sessionPins: ReadonlySet<string> = new Set();
	/** The list last saved with the conversation. */
	let savedKey = "";
	const schemaCompactor = createSchemaCompactor(() => allTools(), SPINE_NAMES);
	const applyCompaction = () => schemaCompactor.apply(config, promoted);
	const compactionStats = () => schemaCompactor.stats();
	/** Rebuilt on config change; policy checks run per declaration. */
	let pinCache: Set<string> | null = null;
	let guardCache: Set<string> | null = null;

	function nameIsBlocked(name: unknown): boolean {
		return isBlocked(name, config, { sessionUnblocked });
	}

	function blockedNameSet(registeredNames?: string[]): Set<string> {
		const names = registeredNames ?? allNames();

		return new Set(names.filter((name) => nameIsBlocked(name)));
	}

	const allTools = () => pi.getAllTools();
	const allNames = () => allTools().map((tool) => tool.name);
	const activeNames = () => pi.getActiveTools();

	/** Tools forced into the active set on synchronize (pin). */
	function pinNames() {
		if (!pinCache) pinCache = new Set([...SPINE_NAMES, ...(config.alwaysActive || []), ...sessionPins]);
		return pinCache;
	}

	/** Tools that cannot be demoted and are never auto-deferred (demote-guard). */
	function demoteGuardNames() {
		if (!guardCache) guardCache = new Set([...SPINE_NAMES, ...(config.neverDefer || []), ...sessionPins]);
		return guardCache;
	}

	const transitions = createToolTransitions(pi, normalizeActiveNames);

	function normalizeActiveNames(next: unknown[]): string[] {
		const names = uniqueNames(next);

		// Disabled means no DCE policy, including no priority-induced reordering.
		return config.enabled ? orderByPriority(names, config.toolPriority) : names;
	}

	/** Pins cannot be satisfied by absent or host-hidden registrations. */
	function missingPinNames(registered?: string[]): string[] {
		const known = new Set(registered ?? allNames());
		const hidden = new Set(
			allTools()
				.filter((tool) => tool.exposure === "hidden")
				.map((tool) => tool.name),
		);

		return [...pinNames()].filter((name) => !known.has(name) || hidden.has(name)).sort();
	}

	function reconcileSets(actual: Set<string>, registered: Set<string>, blocked: Set<string>): void {
		for (const name of deferred) {
			if (actual.has(name) || blocked.has(name) || !registered.has(name)) deferred.delete(name);
		}

		for (const name of promoted) {
			if (!actual.has(name) || blocked.has(name) || !registered.has(name)) promoted.delete(name);
		}

		// Manual demote is rebuilt into `deferred` each sync. Drop ghosts so a
		// later registration of the same name is not auto-deferred.
		for (const name of manuallyDeferred) {
			if (blocked.has(name) || !registered.has(name)) manuallyDeferred.delete(name);
		}
	}

	function result(
		active: string[],
		{
			deferred: deferredList = [],
			blocked = [],
			missingPins = [],
		}: { deferred?: string[]; blocked?: string[]; missingPins?: string[] } = {},
	): StateResult {
		const out: StateResult = { active, deferred: deferredList, blocked, promoted: [...promoted].sort() };

		if (sessionUnblocked.size > 0) out.sessionUnblocked = [...sessionUnblocked].sort();

		if (missingPins.length > 0) out.missingPins = missingPins;

		if (transitions.error) out.setActiveError = transitions.error;

		return out;
	}

	function finishSynchronize(active: string[], names: string[], blocked: Set<string>): StateResult {
		reconcileSets(new Set(active), new Set(names), blocked);

		applyCompaction();

		return result(active, {
			deferred: [...deferred].sort(),
			blocked: [...blocked].sort(),
			missingPins: missingPinNames(names),
		});
	}

	function restoreDeclarations(tools: ToolLike[], hidden: Set<string>) {
		// Restore direct declarations without overriding host-owned hidden/codemode exposure.
		manuallyDeferred.clear();
		const current = new Set(activeNames());

		const restored = transitions.write(
			tools
				.filter(
					(tool) =>
						!hidden.has(tool.name) &&
						((tool.exposure !== "codemode" && tool.exposure !== "deferred") || current.has(tool.name)),
				)
				.map((tool) => tool.name),
		);

		const done = (active: string[]) => {
			applyCompaction();

			return result(active);
		};

		return settleTransition(restored, done);
	}

	function refreshDeferred(
		names: string[],
		hidden: Set<string>,
		pins: Set<string>,
		guards: Set<string>,
		blocked: Set<string>,
	): void {
		for (const name of names) {
			if (blocked.has(name) || hidden.has(name)) {
				// Hidden tools are not deferred: clear promotion / manual-defer residue.
				promoted.delete(name);
				manuallyDeferred.delete(name);
				continue;
			}

			// Pins are re-forced active below; never auto-defer them even if only alwaysActive.
			// Guards (neverDefer) never auto-defer. Promoted stay active until lifetime ends.
			const configuredForDeferral = shouldDefer(name, config) || manuallyDeferred.has(name);

			if (configuredForDeferral && !guards.has(name) && !pins.has(name) && !promoted.has(name)) {
				deferred.add(name);
			}
		}
	}

	function deferredByPolicy(name: string): boolean {
		if (!config.enabled || pinNames().has(name) || demoteGuardNames().has(name) || promoted.has(name)) return false;

		if (!allNames().includes(name)) return false;

		return shouldDefer(name, config) || manuallyDeferred.has(name);
	}

	/** Registered names the policy would defer; one registry pass for request filters. */
	function deferredNames(): Set<string> {
		const names = new Set<string>();

		if (!config.enabled) return names;

		const pins = pinNames();
		const guards = demoteGuardNames();

		for (const tool of allTools()) {
			const name = tool.name;

			if (promoted.has(name) || pins.has(name) || guards.has(name)) continue;
			if (shouldDefer(name, config) || manuallyDeferred.has(name)) names.add(name);
		}

		return names;
	}

	function synchronize({ resetPromotions = false }: SyncOptions = {}) {
		if (resetPromotions) promoted.clear();
		deferred.clear();

		const tools = allTools();
		const names = tools.map((tool) => tool.name);
		const hidden = new Set(tools.filter((tool) => tool.exposure === "hidden").map((tool) => tool.name));

		if (!config.enabled) return restoreDeclarations(tools, hidden);

		const pins = pinNames();
		const guards = demoteGuardNames();
		const blocked = blockedNameSet(names);
		const current = activeNames();
		const known = new Set(names);

		// Reconcile lost host activation before promotions can suppress deferral.
		reconcileSets(new Set(current), known, blocked);
		refreshDeferred(names, hidden, pins, guards, blocked);

		// Keep currently active non-deferred, non-blocked tools; force pins into the set.
		const next = current.filter((name) => !deferred.has(name) && !blocked.has(name) && !hidden.has(name));

		// A tool its own extension keeps inactive stays that way: forcing the pin back would
		// flip the tool list on every request, since the owner removes it again before each run.
		const held = withheld();

		for (const name of pins) {
			if (held.has(name)) continue;
			if (known.has(name) && !blocked.has(name) && !hidden.has(name)) next.push(name);
		}
		// neverDefer alone does not force inactive tools active -- that is alwaysActive's job.

		const active = transitions.write(next);

		return settleTransition(active, (resolved) => finishSynchronize(resolved, names, blocked));
	}

	function setSessionPins(names: Iterable<string>): void {
		sessionPins = new Set(names);
		pinCache = null;
		guardCache = null;
	}

	/** Every pin in force besides the built-in ones. */
	const heldNames = () => [...pinNames()].filter((name) => !SPINE_NAMES.has(name)).sort();

	/** Keep the pins in force with the conversation, so a reload or resume finds the same ones. */
	function savePins({ again = false }: { again?: boolean } = {}): void {
		const names = heldNames();
		const key = JSON.stringify(names);

		if (!again && key === savedKey) return;
		savedKey = key;
		pi.appendEntry?.(SESSION_PINS_ENTRY, { names });
	}

	function keepPinned(names: string[]): void {
		setSessionPins([...sessionPins, ...names]);
		savePins();
	}

	function setConfig(nextConfig: Config, { resetPromotions = true, clearSessionUnblocks = true }: SyncOptions = {}) {
		config = nextConfig;
		pinCache = null;
		guardCache = null;

		if (clearSessionUnblocks) sessionUnblocked.clear();

		return synchronize({ resetPromotions });
	}

	function transitionResult<T extends object>(
		base: T,
		rejected: string[],
	): T & { rejected?: string[]; setActiveError?: string } {
		const result: T & { rejected?: string[]; setActiveError?: string } = base;

		if (rejected.length > 0) {
			result.rejected = rejected;
			transitions.error ??= "Host did not apply the requested active-tool state";
		}

		if (transitions.error) result.setActiveError = transitions.error;

		return result;
	}

	function promote(requestedNames: unknown[]) {
		const requested = uniqueNames(requestedNames);
		const active = activeNames();
		const activeSet = new Set(active);
		const tools = allTools();
		const registered = new Set(tools.map((tool) => tool.name));
		const hostHidden = new Set(tools.filter((tool) => tool.exposure === "hidden").map((tool) => tool.name));
		const added: string[] = [];
		const already: string[] = [];
		const unknown: string[] = [];
		const blocked: string[] = [];
		const hidden: string[] = [];

		for (const name of requested) {
			if (!registered.has(name)) unknown.push(name);
			else if (hostHidden.has(name)) hidden.push(name);
			else if (nameIsBlocked(name)) blocked.push(name);
			else if (activeSet.has(name)) already.push(name);
			else added.push(name);
		}

		const finish = (actualNames: string[]): PromotionResult => {
			const actual = new Set(actualNames);
			const landed = added.filter((name) => actual.has(name));
			const confirmed = already.filter((name) => actual.has(name));
			const rejected = [...added, ...already].filter((name) => !actual.has(name));

			for (const name of [...landed, ...confirmed]) {
				promoted.add(name);
				manuallyDeferred.delete(name);
				deferred.delete(name);
			}

			applyCompaction();

			const result: PromotionResult = { added: landed, already: confirmed, unknown, blocked };

			if (hidden.length) result.hidden = hidden;

			return transitionResult(result, rejected);
		};

		const maybe = transitions.write([...active, ...added]);

		return settleTransition(maybe, finish);
	}

	function demote(requestedNames: unknown[]) {
		const requested = uniqueNames(requestedNames);
		const tools = allTools();
		const registered = new Set(tools.map((tool) => tool.name));
		const hidden = new Set(tools.filter((tool) => tool.exposure === "hidden").map((tool) => tool.name));
		const active = activeNames();
		const activeSet = new Set(active);
		const guards = demoteGuardNames();
		const removed: string[] = [];
		const alreadyInactive: string[] = [];
		const protectedTools: string[] = [];
		const unknown: string[] = [];

		for (const name of requested) {
			if (!registered.has(name)) unknown.push(name);
			else if (guards.has(name)) protectedTools.push(name);
			else if (!activeSet.has(name)) alreadyInactive.push(name);
			else removed.push(name);
		}

		const finish = (actualNames: string[]): DemotionResult => {
			const actual = new Set(actualNames);
			const landed = removed.filter((name) => !actual.has(name));
			const confirmed = alreadyInactive.filter((name) => !actual.has(name));
			const rejected = [...removed, ...alreadyInactive].filter((name) => actual.has(name));

			for (const name of [...landed, ...confirmed]) {
				promoted.delete(name);
				manuallyDeferred.add(name);

				if (!nameIsBlocked(name) && !hidden.has(name)) deferred.add(name);
			}

			applyCompaction();

			return transitionResult(
				{ removed: landed, alreadyInactive: confirmed, protected: protectedTools, unknown },
				rejected,
			);
		};

		const removeSet = new Set(removed);
		const maybe = transitions.write(active.filter((name) => !removeSet.has(name)));

		return settleTransition(maybe, finish);
	}

	/**
	 * True when any registered tool resolves to deferred catalog state -- the
	 * per-turn blurb gate, without building rows. Same precedence as
	 * formatCatalog (active > blocked > deferred): stale deferred names and
	 * host-failure overlaps never count. Short-circuits on the first hit.
	 */
	function hasDeferred() {
		if (deferred.size === 0) return false;
		const active = new Set(activeNames());

		for (const tool of allTools()) {
			const name = tool.name;

			if (tool.exposure === "hidden" || active.has(name) || !deferred.has(name) || nameIsBlocked(name)) continue;

			return true;
		}

		return false;
	}

	function catalog({ filter, state }: { filter?: string; state?: string } = {}) {
		const active = new Set(activeNames());
		const blocked = blockedNameSet();

		return filterRows(formatCatalog(allTools(), deferred, active, blocked), { filter, state });
	}

	function deferredCount() {
		const active = new Set(activeNames());
		const blocked = blockedNameSet();
		let count = 0;

		for (const tool of allTools()) {
			const name = tool.name;

			if (tool.exposure === "hidden" || active.has(name) || blocked.has(name) || !deferred.has(name)) continue;

			count++;
		}

		return count;
	}

	/** Configured pins whose own extension is withholding them right now (sorted). */
	function withheldPins(): string[] {
		if (!config.enabled) return [];
		const held = withheld();

		return [...pinNames()].filter((name) => held.has(name)).sort();
	}

	function status() {
		const missingPins = missingPinNames();
		const withheldNow = withheldPins();
		const blocked = [...blockedNameSet()].sort();
		const hidden = allTools().filter((tool) => tool.exposure === "hidden");

		const out: StatusResult = {
			enabled: Boolean(config.enabled),
			compaction: compactionStats(),
			all: allNames().length,
			active: activeNames().length,
			deferred: deferredCount(),
			blocked: blocked.length,
			blockedNames: blocked,
			promoted: promoted.size,
		};

		if (hidden.length) out.hidden = hidden.length;

		if (sessionUnblocked.size > 0) out.sessionUnblocked = [...sessionUnblocked].sort();

		if (missingPins.length > 0) out.missingPins = missingPins;

		if (withheldNow.length > 0) out.withheldPins = withheldNow;

		if (transitions.error) out.setActiveError = transitions.error;

		return out;
	}

	/** Names currently promoted (sorted); the keep-pinned prompt consumes this. */
	function promotedNames() {
		return [...promoted].sort();
	}

	/** Config+prefix blocked names among registered tools (ignores session unblock). */
	function configuredBlockedNames() {
		return allNames()
			.filter((name) => isBlocked(name, config))
			.sort();
	}

	/**
	 * Human break-glass: exempt names from isBlocked for this process.
	 * Optionally activate them immediately (same as a successful promote).
	 * @returns {{ unblocked: string[], already: string[], unknown: string[], notBlocked: string[] }}
	 */
	function activateUnblocked(requested: string[], registered: Set<string>) {
		// Only live session exemptions. A name that was never blocked stays deferred;
		// persist-unblock activates names it actually removed from blockedTools.
		const names = requested.filter(
			(name) => registered.has(name) && sessionUnblocked.has(name) && !nameIsBlocked(name),
		);

		return names.length > 0 ? promote(names) : emptyPromotion();
	}

	function sessionUnblock(requestedNames: unknown[], { activate = true }: { activate?: boolean } = {}) {
		const requested = uniqueNames(requestedNames);
		const registered = new Set(allNames());
		const unblocked: string[] = [];
		const already: string[] = [];
		const unknown: string[] = [];
		const notBlocked: string[] = [];

		for (const name of requested) {
			if (!registered.has(name)) {
				unknown.push(name);
				continue;
			}

			if (SPINE_NAMES.has(name)) {
				already.push(name);
				continue;
			}

			// Configured block (ignore current session exemption) -- else nothing to unblock.
			if (!isBlocked(name, config)) {
				notBlocked.push(name);
				continue;
			}

			if (sessionUnblocked.has(name)) already.push(name);
			else {
				sessionUnblocked.add(name);
				unblocked.push(name);
			}
		}

		const promotion = activate ? activateUnblocked(requested, registered) : emptyPromotion();

		const finish = (settled: PromotionResult): SessionUnblockResult => ({
			unblocked,
			already,
			unknown,
			notBlocked,
			promotion: settled,
		});

		return settleTransition(promotion, finish);
	}

	function clearSessionUnblocks() {
		sessionUnblocked.clear();
	}

	return {
		applyCompaction: () => transitions.serialize(applyCompaction),
		restoreCompaction: () => transitions.serialize(schemaCompactor.restore),
		catalog,
		clearSessionUnblocks: () => transitions.serialize(clearSessionUnblocks),
		compactionStats,
		configuredBlockedNames,
		demote: (names: unknown[]) => transitions.serialize(() => demote(names)),
		deferredNames,
		hasDeferred,
		isNameBlocked: nameIsBlocked,
		isNameDeferred: deferredByPolicy,
		isSessionPin: (name: string) => sessionPins.has(name),
		savePins,
		heldNames,
		keepPinned,
		promote: (names: unknown[]) => transitions.serialize(() => promote(names)),
		promotedNames,
		/** Start a conversation on `names`; nothing is saved for it yet. */
		startPins: (names: string[]) => {
			savedKey = "";
			setSessionPins(names);
		},
		sessionUnblock: (names: unknown[], options?: { activate?: boolean }) =>
			transitions.serialize(() => sessionUnblock(names, options)),
		setConfig: (next: Config, options?: SyncOptions) => transitions.serialize(() => setConfig(next, options)),
		status,
		synchronize: (options?: SyncOptions) => transitions.serialize(() => synchronize(options)),
		withheldPins,
	};
}
