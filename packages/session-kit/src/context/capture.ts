/** The running session as the last request had it, and the reports made from its messages or from another session's. */

import type { Tool } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	getLatestCompactionEntry,
	type SessionEntry,
	type SourceInfo,
} from "@earendil-works/pi-coding-agent";
import { isChildSession } from "../child.ts";
import { compactionPoint } from "../compaction/index.ts";
import type { KitConfig } from "../config.ts";
import { agentChanged, endAgent, shareAgent } from "./agents.ts";
import { analyzeContext, type ContextInput, type ModelFacts, type Transcript } from "./analysis.ts";
import type { ContextReport } from "./report.ts";

/** Reports on the running session. */
export interface LiveContext {
	/** What fills the context now. */
	report(ctx: ExtensionContext): ContextReport;
	/**
	 * Call `listener` when there may be a new report: as a request starts, after its reply, after a compaction,
	 * `/tree` or another picked model, and when a run ends. Returns the function that stops that.
	 */
	onChange(listener: (ctx: ExtensionContext) => void): () => void;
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

/** Report on the messages of a session with this `branch`, for which `model` is picked. */
export function reportOn(
	pi: ExtensionAPI,
	{ modelRegistry }: ExtensionContext,
	{ features, compaction }: KitConfig,
	session: Pick<ContextInput, "source" | "messages" | "sent"> & {
		branch: readonly SessionEntry[];
		model: ExtensionContext["model"];
	},
): ContextReport {
	const { branch, model, ...input } = session;
	const modelLimits = features.compaction && compaction.modelLimits;
	const owners = new Map(pi.getAllTools().map(({ name, sourceInfo }) => [name, sourceName(sourceInfo)]));
	return analyzeContext({
		...input,
		breaks: branch
			.filter((entry) => entry.type === "compaction" || (entry.type === "message" && entry.message.role === "system"))
			.map(({ timestamp }) => Date.parse(timestamp)),
		selected: model && model.api !== "pi-virtual" ? `${model.provider}/${model.id}` : undefined,
		owner: (tool) => owners.get(tool) ?? "not loaded",
		facts: (name): ModelFacts | undefined => {
			const slash = name.indexOf("/");
			const found = modelRegistry.find(name.slice(0, slash), name.slice(slash + 1));
			if (!found) return undefined;
			// Each API has flags of its own, so the type of a model with any API has none of them.
			const compat: Record<string, unknown> = { ...found.compat };
			const keepsSystem = compat.supportsMidConvoSystemMessages === true;
			return {
				window: found.contextWindow,
				compaction: compactionPoint(pi, { model }, found, modelLimits),
				keepsSystem,
				keepsTools: keepsSystem && (compat.supportsMidConvoToolChanges ?? compat.supportsAdditionalTools) === true,
			};
		},
	});
}

/**
 * Keep the messages of the last request, which only the last `context_with_system` handler sees as they are sent.
 * That is this one only while `session-kit` is the last package that changes them.
 * The session has prompt sections that aren't sent any more and lacks what hooks add, so it only stands in where no
 * request was sent yet: at the start, after a compaction and after `/tree`. A subagent shows its reports to the
 * session that started it.
 */
export function captureContext(pi: ExtensionAPI, config: KitConfig): LiveContext {
	const listeners = new Set<(ctx: ExtensionContext) => void>();
	let captured: { messages: Transcript; compaction?: string } | undefined;
	/** This session as `agents.ts` knows it, when it is a subagent's. */
	let agent: { file: string; read: () => ContextReport } | undefined;
	// An extension can put in a compaction that Pi doesn't announce, so only the branch tells.
	const compaction = (ctx: ExtensionContext) => getLatestCompactionEntry(ctx.sessionManager.getBranch())?.id;
	const upcoming = (ctx: ExtensionContext): Transcript => {
		const { messages } = ctx.sessionManager.buildSessionProjection();
		return messages[0]?.role === "system" ? messages : [upcomingHead(pi, ctx), ...messages];
	};
	const report = (ctx: ExtensionContext): ContextReport => {
		const sent = captured?.compaction === compaction(ctx) ? captured?.messages : undefined;
		return reportOn(pi, ctx, config, {
			source: "live",
			messages: sent ?? upcoming(ctx),
			sent: sent !== undefined,
			branch: ctx.sessionManager.getBranch(),
			model: ctx.model,
		});
	};
	const forget = () => {
		captured = undefined;
	};
	const changed = (ctx: ExtensionContext) => {
		for (const listener of listeners) listener(ctx);
		const file = isChildSession(pi) ? ctx.sessionManager.getSessionFile() : undefined;
		if (!file) return;
		// Once only, so that an older session of the same file can't take it back.
		if (!agent) {
			agent = { file, read: () => report(ctx) };
			shareAgent(agent.file, agent.read);
		}
		agentChanged(agent.file);
	};
	const follow = (_event: unknown, ctx: ExtensionContext) => changed(ctx);
	pi.on("session_start", forget);
	pi.on("session_shutdown", () => {
		if (agent) endAgent(agent.file, agent.read);
		agent = undefined;
		forget();
	});
	pi.on("session_tree", (_event, ctx) => {
		forget();
		changed(ctx);
	});
	pi.on("session_compact", follow);
	pi.on("model_select", follow);
	// Pi doesn't announce every compaction. The next request shows one, and so does the end of the run.
	pi.on("agent_settled", follow);
	pi.on("context_with_system", ({ messages }, ctx) => {
		captured = { messages: [...messages], compaction: compaction(ctx) };
		changed(ctx);
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant" || !captured) return;
		captured.messages.push(message);
		changed(ctx);
	});

	return {
		report,
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
