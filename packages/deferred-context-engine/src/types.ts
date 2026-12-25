/**
 * Shared types for the deferred context engine.
 *
 * Host values (tool registries, prompt options, provider payloads, user config files) cross a trust edge
 * and are validated at runtime, so the host-facing shapes here are deliberately loose.
 */

/** Loosely typed JSON-like record, for host payloads the engine inspects defensively. */
// biome-ignore lint/suspicious/noExplicitAny: host payloads are validated structurally at runtime.
export type Dict = Record<string, any>;

/** Result of parsing an untrusted value. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Schema-compaction settings (`compactSchemas` in the config file). */
export interface CompactSchemas {
	enabled?: boolean;
	maxParamDescriptionChars?: number;
	keepFull?: string[];
}

/** Promotion lifetime: cleared after each run, kept for the session (confirm to pin), or pinned without a prompt until unused. */
export type PromotionLifetime = "run" | "session" | "persist";

/** Runtime configuration after merging package defaults with the user file. */
export interface Config {
	enabled: boolean;
	deferByDefault: boolean;
	deferSkills: boolean;
	deduplicateContext: boolean;
	replaceAlwaysActive: boolean;
	replaceNeverDefer: boolean;
	replaceBlockedTools: boolean;
	promotionLifetime: PromotionLifetime;
	maxSearchResults: number;
	maxSkillBytes: number;
	alwaysActive: string[];
	neverDefer: string[];
	deferredNames: string[];
	deferredPrefixes: string[];
	blockedTools: string[];
	blockedPrefixes: string[];
	activeSkills: string[];
	activeSkillDirs: string[];
	compactSchemas: CompactSchemas;
	toolPriority: string[];
}

/** The closed user partial: any subset of the config keys. */
export type UserConfig = Partial<Config>;

/** A registered tool as the engine sees it (a subset of the host's `ToolInfo`). */
export interface ToolLike {
	name: string;
	description?: string;
	label?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	parameters?: unknown;
	exposure?: string;
}

/** The host surface the controller needs; both sync and Promise-returning `setActiveTools` are supported. */
export interface HostTools {
	appendEntry?(customType: string, data: unknown): void;
	getAllTools(): ToolLike[];
	getActiveTools(): string[];
	setActiveTools(names: string[]): unknown;
}

/** A skill as the host lists it in the system prompt options. */
export interface SkillLike {
	name: string;
	description: string;
	filePath: string;
	disableModelInvocation?: boolean;
	hide?: boolean;
}

/** An instruction file the host injects into the prompt. */
export interface ContextFileLike {
	path: string;
	content: string;
}

/** Catalog row for a tool or a skill. */
export interface CatalogRow {
	kind: "tool" | "skill";
	name: string;
	state: string;
	description: string;
	exposure?: string;
	callable?: boolean;
}

/** Outcome of an activation write: the names that landed and any host failure. */
export interface PromotionResult {
	added: string[];
	already: string[];
	unknown: string[];
	blocked: string[];
	hidden?: string[];
	rejected?: string[];
	setActiveError?: string;
}

/** The prompt options a host passes with `before_agent_start` (stock Pi) or `getSystemPromptOptions`. */
export interface PromptOptions {
	skills?: SkillLike[];
	contextFiles?: ContextFileLike[];
	sections?: Dict;
	forceSystemPrompt?: unknown;
	[key: string]: unknown;
}

/** A system prompt as text (stock Pi) or blocks (OMP). */
export type SystemPrompt = string | string[];

/** Notification levels the host UI accepts. */
export type NotifyLevel = "info" | "warning" | "error";

/** The slice of a host context the engine uses: UI notifications, confirmation and prompt inspection. */
export interface HostContext {
	hasUI?: boolean;
	ui?: {
		notify(message: string, type?: NotifyLevel): void;
		confirm?(title: string, message: string): Promise<boolean>;
	};
	isIdle?(): boolean;
	getSystemPromptOptions?(): unknown;
	getSystemPrompt?(): unknown;
	sessionManager?: { getEntries(): ReadonlyArray<{ type: string; customType?: string; data?: unknown }> };
}
