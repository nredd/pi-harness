/**
 * `/context`: what fills the context window of this session, of one of its subagents or of a saved session. Nothing of
 * it reaches the session or the model.
 */

import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KitConfig } from "../config.ts";
import { report } from "../report.ts";
import { agentReport, agentsOf, onAgentChange } from "./agents.ts";
import { captureContext } from "./capture.ts";
import { readSession } from "./session.ts";
import { formatContext } from "./text.ts";
import { type ContextViewSource, openContextView } from "./view.ts";

const USAGE = "usage: /context [agent | file.jsonl] [--json]";
const JSON_FLAG = "--json";
const JSON_WORD = /(?:^|\s)--json(?=\s|$)/;
/** How many agents an answer to an unknown name lists. */
const SUGGESTED = 5;

/** Register the capture of each request and the command that reports on the last one. */
export function register(pi: ExtensionAPI, config: KitConfig): void {
	const live = captureContext(pi, config);
	/** For the completion, which gets no context. */
	let current: ExtensionContext | undefined;
	pi.on("session_start", (_event, ctx) => {
		current = ctx;
	});

	const read = async (ctx: ExtensionContext, file: string) => {
		try {
			return await readSession(pi, ctx, config, file);
		} catch (error) {
			throw new Error(`Can't read ${file}: ${(error as Error).message}`, { cause: error });
		}
	};
	/** What `target` names. Nothing stands for the session itself. */
	const find = async (ctx: ExtensionContext, target: string): Promise<ContextViewSource> => {
		if (target === "")
			return {
				getReport: () => live.report(ctx),
				subscribe: (listener) => live.onChange((now) => listener(live.report(now))),
			};
		if (target.endsWith(".jsonl")) {
			const file = resolve(ctx.cwd, target.replace(/^~(?=\/)/, homedir()));
			const saved = await read(ctx, file);
			return { name: basename(file), getReport: () => saved, subscribe: () => () => {} };
		}
		const agents = agentsOf(ctx.sessionManager.getEntries());
		const agent = agents.find(({ names }) => names.has(target));
		if (!agent) {
			const some = agents.slice(0, SUGGESTED).map(({ name }) => name);
			const hint = some.length > 0 ? `. Try ${some.join(", ")}` : ", which has none with a saved transcript";
			throw new Error(`No agent "${target}" in this session${hint}`);
		}
		const { name, file } = agent;
		const saved = agentReport(file) ?? (await read(ctx, file));
		const getReport = () => agentReport(file) ?? saved;
		return { name, getReport, subscribe: (listener) => onAgentChange(file, () => listener(getReport())) };
	};

	pi.registerCommand("context", {
		description: `Show what fills the context window: /context [agent | file.jsonl] [${JSON_FLAG}]`,
		getArgumentCompletions: (prefix) => {
			const word = prefix.slice(prefix.lastIndexOf(" ") + 1);
			const before = prefix.slice(0, prefix.length - word.length);
			const flagged = before.includes(JSON_FLAG);
			const agents = agentsOf(current?.sessionManager.getEntries() ?? []).map(({ name, about }) => ({
				label: name,
				description: about,
			}));
			const items = [...(before === "" || flagged ? agents : []), ...(flagged ? [] : [{ label: JSON_FLAG }])].filter(
				({ label }) => label.startsWith(word.replace(/^@/, "")),
			);
			return items.length > 0 ? items.map((item) => ({ value: `${before}${item.label}`, ...item })) : null;
		},
		handler: async (args, ctx) => {
			const target = args.replace(JSON_WORD, "").trim().replace(/^@/, "");
			if (target.startsWith("-")) return void report(pi, ctx, "Context", USAGE, "warning");
			let source: ContextViewSource;
			try {
				source = await find(ctx, target);
			} catch (error) {
				return void report(pi, ctx, "Context", (error as Error).message, "warning");
			}
			if (JSON_WORD.test(args)) report(pi, ctx, "Context", JSON.stringify(source.getReport()));
			else if (!(await openContextView(pi, ctx, source)))
				report(pi, ctx, "Context", formatContext(source.getReport(), source.name));
		},
	});
}
