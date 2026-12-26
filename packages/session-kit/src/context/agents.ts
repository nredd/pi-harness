/**
 * The subagents of a session: who they are, from its `subagents:record` entries, and what fills their context.
 *
 * They run in this process, but each has an event bus of its own and may load its own copy of this package. So their
 * reports meet in one object of the process, by session file.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ContextReport } from "./report.ts";

interface AgentContexts {
	/** Reads the running ones. */
	running: Map<string, () => ContextReport>;
	/** The last report of those whose session ended, oldest first. */
	ended: Map<string, ContextReport>;
	/** Told the file of an agent that may have a new report. */
	listeners: Set<(file: string) => void>;
}

const KEY: unique symbol = Symbol.for("pi-session-kit:agent-contexts");
/** How many last reports are kept, a few KB each. */
export const MAX_ENDED = 100;

function contexts(): AgentContexts {
	const host = globalThis as { [KEY]?: AgentContexts };
	host[KEY] ??= { running: new Map(), ended: new Map(), listeners: new Set() };
	return host[KEY];
}

/** Let other sessions `read` the context of the agent with this session file, which may have changed. */
export function publishAgent(file: string, read: () => ContextReport): void {
	const { running, listeners } = contexts();
	running.set(file, read);
	for (const listener of listeners) listener(file);
}

/** Keep only the last report of an agent, unless another session has the file open by now. */
export function endAgent(file: string, read: () => ContextReport): void {
	const { running, ended } = contexts();
	if (running.get(file) !== read) return;
	running.delete(file);
	ended.delete(file);
	ended.set(file, read());
	for (const [oldest] of ended) if (ended.size > MAX_ENDED) ended.delete(oldest);
}

/** What fills the context of the agent with this session file, if it ran in this process. */
export function agentReport(file: string): ContextReport | undefined {
	const { running, ended } = contexts();
	return running.get(file)?.() ?? ended.get(file);
}

/** Call `listener` when the agent with this session file may have a new report. Returns the function that stops that. */
export function onAgentChange(file: string, listener: () => void): () => void {
	const { listeners } = contexts();
	const follow = (changed: string) => {
		if (changed === file) listener();
	};
	listeners.add(follow);
	return () => void listeners.delete(follow);
}

/** A subagent of a session, over all of its runs. */
export interface Agent {
	file: string;
	/** The name to show. */
	name: string;
	/** What it can be asked for by: its alias, its handle and the ID of each run. */
	names: Set<string>;
	/** Its type and how its last run went. */
	about: string;
}

/** The agents that `entries` have on record with a session file, the last one started first. */
export function agentsOf(entries: readonly SessionEntry[]): Agent[] {
	const agents = new Map<string, Agent>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== "subagents:record") continue;
		const { id, type, handle, alias, status, sessionFile: file } = entry.data as Record<string, string | undefined>;
		if (!id || !file) continue;
		const names = agents.get(file)?.names ?? new Set();
		// A run has an entry at its start and at its end. Only the first one makes it the newest.
		if (!names.has(id)) agents.delete(file);
		for (const name of [alias, handle, id]) if (name) names.add(name);
		agents.set(file, { file, name: alias ?? handle ?? id, names, about: [type, status].filter(Boolean).join(" · ") });
	}
	return [...agents.values()].reverse();
}
