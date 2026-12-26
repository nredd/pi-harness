/** What `pi-subagents` records in a session about each run of an agent, once at its start and once at its end. */

export interface SubagentRecord {
	id: string;
	type?: string;
	description?: string;
	handle?: string;
	alias?: string;
	sessionFile?: string;
}

/** The record in a custom `entry` of a session, or `undefined` for any other entry. A file can hold anything as data. */
export function subagentRecord(entry: { customType?: unknown; data?: unknown }): SubagentRecord | undefined {
	if (entry.customType !== "subagents:record") return undefined;
	const data: Record<string, unknown> = { ...(typeof entry.data === "object" ? entry.data : undefined) };
	const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);
	const id = text(data.id);
	if (id === undefined) return undefined;
	return {
		id,
		type: text(data.type),
		description: text(data.description),
		handle: text(data.handle),
		alias: text(data.alias),
		sessionFile: text(data.sessionFile),
	};
}
