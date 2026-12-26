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
/** Before or after the name, but not inside a path. */
const JSON_WORD = /^--json(?:\s+|$)|\s+--json$/;
/** How many agents an answer to an unknown name lists. */
const SUGGESTED = 5;

/** Register the capture of each request and the command that shows what fills a context. */
export function register(pi: ExtensionAPI, config: KitConfig): void {
	const live = captureContext(pi, config);
	/** For the completion, which gets no context. */
	let current: ExtensionContext | undefined;
	pi.on("session_start", (_event, ctx) => {
		current = ctx;
	});
	pi.on("session_shutdown", () => {
		current = undefined;
	});

	const read = async (ctx: ExtensionContext, file: string) => {
		try {
			return await readSession(pi, ctx, config, file);
		} catch (error) {
			throw new Error(`Can't read ${file}: ${(error as Error).message}`, { cause: error });
		}
	};
	/** What `target` names. Nothing stands for the session itself. */
	const find = async (ctx: ExtensionContext, target: string): Promise<ContextViewSource & { json?(): object }> => {
		if (target === "")
			return {
				getReport: () => live.report(ctx),
				subscribe: (listener) => live.onChange((now) => listener(live.report(now))),
			};
		if (target.endsWith(".jsonl")) {
			const file = resolve(ctx.cwd, target.replace(/^~(?=\/)/, homedir()));
			const { report: saved, compactions } = await read(ctx, file);
			return {
				name: basename(file),
				getReport: () => saved,
				subscribe: () => () => {},
				json: () => ({ ...saved, compactions: compactions() }),
			};
		}
		const agents = agentsOf(ctx.sessionManager.getEntries());
		const agent = agents.find(({ names }) => names.has(target));
		if (!agent) {
			const some = agents.slice(0, SUGGESTED).map(({ name }) => name);
			const hint = some.length > 0 ? `. Try ${some.join(", ")}` : "";
			throw new Error(`No agent "${target}" with a saved session${hint}`);
		}
		const { name, file } = agent;
		const opening = agentReport(file) ?? (await read(ctx, file)).report;
		return {
			name,
			getReport: () => opening,
			// An open view keeps what it shows while the agent can't be read.
			subscribe: (listener) =>
				onAgentChange(file, () => {
					const now = agentReport(file);
					if (now) listener(now);
				}),
		};
	};

	pi.registerCommand("context", {
		description: `Show what fills the context window: /context [agent | file.jsonl] [${JSON_FLAG}]`,
		getArgumentCompletions: (prefix) => {
			const word = prefix.slice(prefix.lastIndexOf(" ") + 1);
			const before = prefix.slice(0, prefix.length - word.length);
			const flagged = before.includes(JSON_FLAG);
			const agents = before === "" || flagged ? agentsOf(current?.sessionManager.getEntries() ?? []) : [];
			const typed = word.replace(/^@/, "");
			// Enter takes an offer instead of running the command, so there's none once a name is complete.
			if (typed === JSON_FLAG || agents.some(({ names }) => names.has(typed))) return null;
			const items = [
				...agents.map(({ name, about }) => ({ label: name, description: about })),
				...(flagged ? [] : [{ label: JSON_FLAG }]),
			].filter(({ label }) => label.startsWith(typed));
			return items.length > 0 ? items.map((item) => ({ value: `${before}${item.label}`, ...item })) : null;
		},
		handler: async (args, ctx) => {
			const asked = args.trim();
			const target = asked.replace(JSON_WORD, "").replace(/^@/, "");
			if (target.startsWith("-")) return void report(pi, ctx, "Context", USAGE, "warning");
			let source: Awaited<ReturnType<typeof find>>;
			try {
				source = await find(ctx, target);
			} catch (error) {
				return void report(pi, ctx, "Context", (error as Error).message, "warning");
			}
			if (JSON_WORD.test(asked)) report(pi, ctx, "Context", JSON.stringify(source.json?.() ?? source.getReport()));
			else if (!(await openContextView(pi, ctx, source)))
				report(pi, ctx, "Context", formatContext(source.getReport(), source.name));
		},
	});
}
