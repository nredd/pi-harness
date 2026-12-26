/**
 * The subagents of a session: who they are, from its `subagents:record` entries, and what fills their context.
 *
 * They run in this process, but each has an event bus of its own and may load its own copy of this package. So their
 * reports meet in one object of the process, by session file.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { sanitize } from "../diff/view.ts";
import { subagentRecord } from "../subagent-record.ts";
import type { ContextReport } from "./report.ts";

interface AgentContexts {
	/** Reads the running ones. Held weakly, so a session that goes away without a word isn't kept with all its messages. */
	running: Map<string, WeakRef<() => ContextReport>>;
	/** The last report of those whose session ended, oldest first. */
	ended: Map<string, ContextReport>;
	/** Told the file of an agent that may have a new report. */
	listeners: Set<(file: string) => void>;
}

/** Agents that run on after `/reload` still have the old code. So another shape of the object needs another version. */
const KEY: unique symbol = Symbol.for("pi-session-kit:agent-contexts:v1");
/** How many last reports are kept, a few KB each. */
export const MAX_ENDED = 100;

function contexts(): AgentContexts {
	const host = globalThis as { [KEY]?: AgentContexts };
	host[KEY] ??= { running: new Map(), ended: new Map(), listeners: new Set() };
	return host[KEY];
}

/**
 * Let other sessions `read` the context of the agent with this session file, until {@link endAgent}. The session has to
 * keep `read` itself, since it's only held weakly here.
 */
export function shareAgent(file: string, read: () => ContextReport): void {
	const { running, ended } = contexts();
	running.set(file, new WeakRef(read));
	ended.delete(file);
}

/** Tell the other sessions that the agent with this session file may have a new report. */
export function agentChanged(file: string): void {
	for (const listener of contexts().listeners) listener(file);
}

/** What a running agent reports. One whose session went away without {@link endAgent} can't be read, but its file can. */
function readRunning(file: string): ContextReport | undefined {
	try {
		return contexts().running.get(file)?.deref()?.();
	} catch {
		return undefined;
	}
}

/** Keep only the last report of an agent, unless another session has the file open by now. */
export function endAgent(file: string, read: () => ContextReport): void {
	const { running, ended } = contexts();
	if (running.get(file)?.deref() !== read) return;
	const last = readRunning(file);
	running.delete(file);
	if (!last) return;
	ended.set(file, last);
	for (const [oldest] of ended) if (ended.size > MAX_ENDED) ended.delete(oldest);
}

/** What fills the context of the agent with this session file, if it ran in this process. */
export function agentReport(file: string): ContextReport | undefined {
	return readRunning(file) ?? contexts().ended.get(file);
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
	/** Its type and what it was started for. */
	about: string;
}

/** The agents that `entries` have on record with a session file, the last one started first. */
export function agentsOf(entries: readonly SessionEntry[]): Agent[] {
	const agents = new Map<string, Agent>();
	for (const entry of entries) {
		const record = entry.type === "custom" ? subagentRecord(entry) : undefined;
		if (!record?.sessionFile) continue;
		const { id, type, description, handle, alias, sessionFile: file } = record;
		const names = agents.get(file)?.names ?? new Set();
		// A run has an entry at its start and at its end. Only the first one makes it the newest.
		if (!names.has(id)) agents.delete(file);
		for (const name of [alias, handle, id]) if (name) names.add(name);
		const about = sanitize([type, description].filter(Boolean).join(" · "));
		agents.set(file, { file, name: alias ?? handle ?? id, names, about });
	}
	return [...agents.values()].reverse();
}
