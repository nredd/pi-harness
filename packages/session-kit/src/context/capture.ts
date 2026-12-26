/** The running session as the last request had it, and the reports made from it. */

import type { Tool } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getLatestCompactionEntry,
	type SourceInfo,
} from "@earendil-works/pi-coding-agent";
import { isChildSession } from "../child.ts";
import { compactionPoint } from "../compaction/index.ts";
import type { KitConfig } from "../config.ts";
import { analyzeContext, type ModelFacts, type Transcript } from "./analysis.ts";
import type { ContextReport } from "./report.ts";

/** Reports on the running session. */
export interface LiveContext {
	/** What fills the context now. */
	report(ctx: ExtensionContext): ContextReport;
	/** Call `listener` after each reply, when there is a new report. Returns the function that stops that. */
	onReply(listener: (ctx: ExtensionContext) => void): () => void;
}

/** The name of the package or file a tool comes from, without the rest of its path or its version. */
export function sourceName({ source, path, origin }: Pick<SourceInfo, "source" | "path" | "origin">): string {
	const names = (location: string) => location.split(/[\\/]/).filter(Boolean);
	if (origin === "package")
		return (
			names(source.replace(/(?<=.)@[^/@]*$/, ""))
				.at(-1)
				?.replace(/^npm:|\.git$/g, "") ?? source
		);
	// A path like `builtin:read` or `<inline:name>` names no file.
	if (/^(?:builtin:|<)/.test(path)) return source === "builtin" ? "built-in" : source;
	const [folder, file] = names(path).slice(-2) as [string, string?];
	const name = (file ?? folder).replace(/\.\w+$/, "");
	return name === "index" ? folder : name;
}

/** A top-level section of a rendered system prompt: a tag alone on its line, up to where it closes. */
const SECTION = /^<([a-z][a-z0-9_-]*)>\n[\s\S]*?\n<\/\1>$/gm;

/** The system message of the next request in a session that has none yet: the prompt and tools as they are now. */
function upcomingHead(pi: ExtensionAPI, ctx: ExtensionContext): Transcript[number] {
	const sections: Record<string, string> = {};
	const preamble = ctx
		.getSystemPrompt()
		.replace(SECTION, (section: string, name: string) => {
			sections[name] = section;
			return "";
		})
		.trim();
	const active = new Set(pi.getActiveTools());
	const toolsAdded: Tool[] = pi.getAllTools().filter(({ name }) => active.has(name));
	return { role: "system", content: "", sections: { preamble, ...sections }, toolsAdded, timestamp: 0 };
}

/**
 * Keep the messages of the last request, which only the last `context_with_system` handler sees as they are sent.
 * The session has prompt sections that aren't sent any more and lacks what hooks add, so it only stands in where no
 * request was sent yet: at the start, after a compaction and after `/tree`. Nothing is kept in subagents.
 */
export function captureContext(pi: ExtensionAPI, config: KitConfig): LiveContext {
	const modelLimits = config.features.compaction && config.compaction.modelLimits;
	const listeners = new Set<(ctx: ExtensionContext) => void>();
	let captured: { messages: Transcript; compaction?: string } | undefined;
	// An extension can put in a compaction that Pi doesn't announce, so only the branch tells.
	const compaction = (ctx: ExtensionContext) => getLatestCompactionEntry(ctx.sessionManager.getBranch())?.id;
	const forget = () => {
		captured = undefined;
	};
	pi.on("session_start", forget);
	pi.on("session_tree", forget);
	pi.on("session_shutdown", forget);
	pi.on("context_with_system", ({ messages }, ctx) => {
		if (!isChildSession(pi)) captured = { messages: [...messages], compaction: compaction(ctx) };
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant" || !captured) return;
		captured.messages.push(message);
		for (const listener of listeners) listener(ctx);
	});

	const current = (ctx: ExtensionContext): Transcript => {
		if (captured && captured.compaction === compaction(ctx)) return captured.messages;
		const { messages } = ctx.sessionManager.buildSessionProjection();
		return messages[0]?.role === "system" ? messages : [upcomingHead(pi, ctx), ...messages];
	};
	return {
		report(ctx) {
			const { model } = ctx;
			const owners = new Map(pi.getAllTools().map(({ name, sourceInfo }) => [name, sourceName(sourceInfo)]));
			return analyzeContext({
				source: "live",
				messages: current(ctx),
				selected: model && model.api !== "pi-virtual" ? `${model.provider}/${model.id}` : undefined,
				owner: (tool) => owners.get(tool) ?? "not loaded",
				facts: (name): ModelFacts | undefined => {
					const slash = name.indexOf("/");
					const found = ctx.modelRegistry.find(name.slice(0, slash), name.slice(slash + 1));
					if (!found) return undefined;
					// Each API has flags of its own, so the type of a model with any API has none of them.
					const compat: Record<string, unknown> = { ...found.compat };
					const keepsSystem = compat.supportsMidConvoSystemMessages === true;
					return {
						window: found.contextWindow,
						compaction: compactionPoint(pi, ctx, found, modelLimits),
						keepsSystem,
						keepsTools: keepsSystem && (compat.supportsMidConvoToolChanges ?? compat.supportsAdditionalTools) === true,
					};
				},
			});
		},
		onReply(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
