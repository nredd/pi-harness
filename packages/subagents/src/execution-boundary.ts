/**
 * Owned execution boundary for child sessions (#1719).
 *
 * `tool_call` hooks cannot be the authority: stock hands every hook the same mutable,
 * never re-validated `input` object, and a parallel batch retains each prepared call's
 * object until every hook has run. A later call's hook can therefore edit an earlier,
 * already admitted call. The only point that sees the arguments which actually execute
 * is `execute` itself, so policy runs there, against a private snapshot, and the body
 * receives that same snapshot.
 *
 * Tools are guarded where they enter an `Extension` (`extensionsOverride`), never by
 * re-registering them or mutating session-owned definitions: `sourceInfo`, registration
 * order and so stock's collision precedence are untouched, and Plan keeps classifying
 * by the winning tool's real source.
 *
 * Not a sandbox: trusted selected extensions share the process and its credentials.
 */

import type { Extension, ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Immutable provenance of a tool, copied when its definition is guarded. */
export type ToolIdentity = Readonly<{ name: string; sourcePath: string; source: string }>;

/** A call as the boundary judges it: the executable's identity and its private snapshot. */
export type BoundaryCall = Readonly<{ identity: ToolIdentity; input: unknown; cwd: string | undefined }>;

/** Return a refusal reason, or `undefined` to admit. Throwing refuses too. */
export type BoundaryDecision = (call: BoundaryCall) => string | undefined;

type SourceInfoLike = { path: string; source: string };
type DefinitionLike = {
	name: string;
	execute: (...args: never[]) => unknown;
};
type RegisteredToolLike = { definition: DefinitionLike; sourceInfo: SourceInfoLike };
type ExtensionLike = { path: string; sourceInfo: SourceInfoLike; tools: Map<string, RegisteredToolLike> };

/** Definitions produced by `guardDefinition`; the audit's notion of "owned". */
const guardedDefinitions = new WeakSet<object>();
/** Runner-created built-ins and the exact guarded derivatives of those definitions. */
const ownedBuiltinDefinitions = new WeakSet<object>();

/** Whether `definition` was produced by this module. */
export function isGuarded(definition: unknown): boolean {
	return typeof definition === "object" && definition !== null && guardedDefinitions.has(definition);
}

/**
 * Read `args` exactly once into a private copy. Getters run once, and anything that
 * cannot be cloned (Proxy, function) throws, which refuses the call.
 */
export function snapshotArgs(args: unknown): unknown {
	const copy: unknown = structuredClone(args);
	const seen = new Set<object>();
	function check(value: unknown): void {
		if (typeof value !== "object" || value === null || seen.has(value)) return;
		// Tool inputs are data records. Structured cloning alone shares SharedArrayBuffer storage.
		if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
			throw new Error("Unsupported child tool input");
		seen.add(value);
		for (const item of Object.values(value)) check(item);
	}
	check(copy);
	return copy;
}

/**
 * Derive an owned definition whose `execute` snapshots, judges and then runs on the
 * snapshot. `sourceInfo` is read per call, so provenance is whatever the registry
 * (and so Plan) currently holds for the entry: stock rewrites it after load. The prototype chain keeps class methods, getters and prompt metadata of the
 * original; the original object is never modified, so a definition shared with the
 * parent session is unaffected.
 */
export function guardDefinition<T extends DefinitionLike>(
	definition: T,
	sourceInfo: () => SourceInfoLike,
	decide: BoundaryDecision,
): T {
	if (isGuarded(definition)) return definition;
	if (typeof definition.execute !== "function") throw new Error(`Tool "${definition.name}" has no execute function.`);
	const guarded = Object.create(definition) as T;
	const { name, execute } = definition;
	Object.defineProperty(guarded, "name", { value: name, enumerable: true });
	Object.defineProperty(guarded, "execute", {
		enumerable: true,
		async value(this: unknown, toolCallId: unknown, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) {
			const snapshot = snapshotArgs(params);
			const { path, source } = sourceInfo();
			const identity: ToolIdentity = Object.freeze({ name, sourcePath: path, source });
			const cwd = (ctx as { cwd?: string } | undefined)?.cwd;
			const reason = decide({ identity, input: snapshot, cwd });
			if (reason !== undefined) throw new Error(reason);
			return await Reflect.apply(execute, definition, [toolCallId, snapshot, signal, onUpdate, ctx]);
		},
	});
	guardedDefinitions.add(guarded);
	return guarded;
}

/**
 * A `Map` that guards every definition on `set`, so tools an extension registers after
 * load (`session_start`, a hook, a refresh) are owned too. Seeded after construction:
 * the `Map` constructor would call `set` before this class's fields exist.
 */
class GuardedToolMap extends Map<string, RegisteredToolLike> {
	readonly #decide: BoundaryDecision;

	constructor(decide: BoundaryDecision) {
		super();
		this.#decide = decide;
	}

	override set(name: string, tool: RegisteredToolLike): this {
		const entry: RegisteredToolLike = { ...tool };
		entry.definition = guardDefinition(tool.definition, () => entry.sourceInfo, this.#decide);
		if (ownedBuiltinDefinitions.has(tool.definition)) ownedBuiltinDefinitions.add(entry.definition);
		return super.set(name, entry);
	}
}

/**
 * Guard every tool of every loaded extension, present and future. For
 * `extensionsOverride`: operates on the loader's own result, before a session owns it.
 */
export function guardExtensionTools<R extends { extensions: ExtensionLike[] }>(loaded: R, decide: BoundaryDecision): R {
	for (const extension of loaded.extensions) {
		if (extension.tools instanceof GuardedToolMap) continue;
		const guarded = new GuardedToolMap(decide);
		for (const [name, tool] of extension.tools) guarded.set(name, tool);
		extension.tools = guarded;
	}
	return loaded;
}

/** Extensions made by `builtinToolExtensions`, so scope can tell them from `builtin:<name>` resources. */
const ownedBuiltinExtensions = new WeakSet<object>();

/** Whether `extension` carries one of our owned stock built-ins. */
export function isOwnedBuiltin(extension: object): boolean {
	return ownedBuiltinExtensions.has(extension);
}

/**
 * One extension per stock built-in, at path `builtin:<name>`. Stock derives a tool's
 * `sourceInfo` from its extension path, and a `builtin:` path yields exactly the
 * provenance its own built-ins carry (`source: "builtin"`), so Plan classifies these
 * as the stock built-ins they are. They are loaded last: stock keeps the first
 * registration of a name among extensions, so any selected extension that overrides
 * `bash` still wins, as it does against stock's own built-ins.
 */
export function builtinToolExtensions(definitions: readonly ToolDefinition[]): Extension[] {
	return definitions.map((definition) => {
		ownedBuiltinDefinitions.add(definition);
		const path = `builtin:${definition.name}`;
		const sourceInfo = { path, source: "builtin", scope: "temporary", origin: "top-level" } as const;
		const extension: Extension = {
			path,
			resolvedPath: path,
			hidden: true,
			sourceInfo,
			handlers: new Map(),
			tools: new Map([[definition.name, { definition, sourceInfo }]]),
			messageRenderers: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
		ownedBuiltinExtensions.add(extension);
		return extension;
	});
}

/** Verify the live first winner is the exact guarded definition owned by the runner. */
export function isOwnedBuiltinWinner(
	extensions: ReadonlyArray<{ tools: Map<string, { definition: unknown }> }>,
	name: string,
	definition: unknown,
	source: string | undefined,
): boolean {
	const winner = extensions.find((extension) => extension.tools.has(name));
	return (
		source === "builtin" &&
		isGuarded(definition) &&
		ownedBuiltinDefinitions.has(definition as object) &&
		winner !== undefined &&
		isOwnedBuiltin(winner) &&
		winner.tools.get(name)?.definition === definition
	);
}

/** The live session surface the ownership predicate reads. */
type OwnershipSession = {
	getAllTools(): ReadonlyArray<{ name: string; sourceInfo?: { source?: string } }>;
	getToolDefinition(name: string): unknown;
};

/**
 * The runner's ownership predicate: whether `name` currently resolves, in the live session
 * and loader, to the exact guarded definition of the runner-owned built-in. Resolved per call.
 */
export function ownedBuiltinProbe(
	session: OwnershipSession,
	extensions: () => ReadonlyArray<{ tools: Map<string, { definition: unknown }> }>,
): (name: string) => boolean {
	return (name) =>
		isOwnedBuiltinWinner(
			extensions(),
			name,
			session.getToolDefinition(name),
			session.getAllTools().find((tool) => tool.name === name)?.sourceInfo?.source,
		);
}

/** Narrow `owned` to the executing identity, so a shadow cannot borrow the winner's provenance. */
export function ownedByIdentity(identity: ToolIdentity, owned: (name: string) => boolean): (name: string) => boolean {
	return (name) => identity.source === "builtin" && identity.sourcePath === `builtin:${name}` && owned(name);
}

/**
 * The `extensionsOverride` step: `first` extensions (the early veto) go first, owned
 * built-ins last, and every tool of every extension is guarded. Safe to re-run on a
 * reload's fresh result; anything left over from an earlier run is dropped.
 */
export function applyChildBoundary<R extends { extensions: Extension[] }>(
	loaded: R,
	options: { decide: BoundaryDecision; isFirst: (extension: Extension) => boolean; builtins: () => Extension[] },
): R {
	const others = loaded.extensions.filter((extension) => !isOwnedBuiltin(extension));
	const extensions = [
		...others.filter(options.isFirst),
		...others.filter((extension) => !options.isFirst(extension)),
		...options.builtins(),
	];
	return guardExtensionTools({ ...loaded, extensions }, options.decide) as R;
}

/**
 * Fail-closed registry audit: the names whose winning definition is not owned. Built-ins
 * and SDK tools never pass through an extension, so a caller must either supply them
 * guarded or refuse the child when this is non-empty.
 */
export function unguardedTools(session: {
	getAllTools(): ReadonlyArray<{ name: string }>;
	getToolDefinition(name: string): unknown;
}): string[] {
	return session
		.getAllTools()
		.map((tool) => tool.name)
		.filter((name) => !isGuarded(session.getToolDefinition(name)));
}

/**
 * What the child's execution boundary asks. Fail closed: until `ready` (tool scope and,
 * while planning, the Plan check are installed) every call is refused.
 */
export type ChildCallGate = {
	ready?: boolean;
	admits?: (identity: ToolIdentity) => boolean;
	monitorReason?: (identity: ToolIdentity, input: unknown, cwd: string) => string | undefined;
	planReason?: (identity: ToolIdentity, input: unknown, cwd: string) => string | undefined;
	workflowError?: string;
	/** The winning, owned tool for a name, once the session exists. */
	identityOf?: (toolName: string) => ToolIdentity | undefined;
};

/**
 * The single decision for a call: workflow refusal first (so a foreign `workflow` tool
 * gets the reason, not "not available"), then scope by identity, then Plan.
 */
export function childBoundaryDecision(
	gate: ChildCallGate,
	fallbackCwd: string,
	blocked: ReadonlySet<string>,
): BoundaryDecision {
	return ({ identity, input, cwd }) => {
		if (gate.ready !== true || gate.admits === undefined) return "The subagent's tool boundary is not ready.";
		if (blocked.has(identity.name) && gate.workflowError) return gate.workflowError;
		const winner = gate.identityOf?.(identity.name);
		if (
			!winner ||
			winner.sourcePath !== identity.sourcePath ||
			winner.source !== identity.source ||
			!gate.admits(identity)
		)
			return `Tool "${identity.name}" is not available to this subagent.`;
		const callCwd = cwd ?? fallbackCwd;
		return gate.monitorReason?.(identity, input, callCwd) ?? gate.planReason?.(identity, input, callCwd);
	};
}

/**
 * Early veto, registered first. It only keeps a refused call away from later hooks (and
 * their side effects); it is not the authority, so a later rewrite of `toolName` or
 * `input` cannot widen what `execute` admits. `identityOf` resolves the winning tool.
 */
export function earlyVetoHandler(
	decide: BoundaryDecision,
	identityOf: (toolName: string) => ToolIdentity | undefined,
): (event: { toolName: string; input: unknown }, ctx: { cwd?: string }) => { block: true; reason: string } | undefined {
	return (event, ctx) => {
		const identity = identityOf(event.toolName);
		if (identity === undefined)
			return { block: true, reason: `Tool "${event.toolName}" is not available to this subagent.` };
		let reason: string | undefined;
		try {
			reason = decide({ identity, input: snapshotArgs(event.input), cwd: ctx.cwd });
		} catch (error) {
			reason = error instanceof Error ? error.message : String(error);
		}
		return reason === undefined ? undefined : { block: true, reason };
	};
}
