/** What a session file says about the context of its session, where no request can be seen. */

import { readFile } from "node:fs/promises";
import {
	buildSessionProjection,
	type ExtensionAPI,
	type ExtensionContext,
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { KitConfig } from "../config.ts";
import { reportOn } from "./capture.ts";
import type { ContextReport } from "./report.ts";

/** A session as its file has it. */
export interface SavedSession {
	/** The newest state. */
	report: ContextReport;
	/** For each compaction of the branch, oldest first, its time and the reports of right before and right after it. */
	compactions(): { at: string; before: ContextReport; after: ContextReport }[];
}

/** The branch a session goes on from when it is opened again: the one of its last entry. */
function branchOf(entries: readonly SessionEntry[]): SessionEntry[] {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const branch: SessionEntry[] = [];
	for (let entry = entries.at(-1); entry; entry = byId.get(entry.parentId ?? "")) {
		// Pi doesn't check this, and would follow such a branch forever.
		if (branch.length === entries.length) throw new Error("its entries go round in a circle");
		branch.push(entry);
	}
	return branch.reverse();
}

/**
 * Read the session saved in `file`. Nothing is written to it.
 *
 * It lacks what hooks add to a request and doesn't say which definitions were left out of one, so no total is exact.
 *
 * @throws when it can't be read or isn't a session.
 */
export async function readSession(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	config: KitConfig,
	file: string,
): Promise<SavedSession> {
	const all = parseSessionEntries(await readFile(file, "utf8"));
	if (all[0]?.type !== "session") throw new Error("it isn't a Pi session");
	migrateSessionEntries(all);
	const entries = branchOf(all.filter((entry) => entry.type !== "session"));
	/** The report after the first `length` entries of the branch. */
	const reportAt = (length: number): ContextReport => {
		const branch = entries.slice(0, length);
		const find = (model?: { provider: string; modelId: string } | null) =>
			model ? ctx.modelRegistry.find(model.provider, model.modelId) : undefined;
		const picked = find(branch.filter((entry) => entry.type === "model_change").at(-1));
		// `model` is the last one that was picked or that answered.
		const { messages, model } = buildSessionProjection(branch);
		return reportOn(pi, ctx, config, {
			source: "session",
			messages,
			sent: false,
			branch,
			// Pi goes on with a virtual pick, whichever model has answered for it.
			model: picked?.api === "pi-virtual" ? picked : find(model),
		});
	};
	return {
		report: reportAt(entries.length),
		compactions: () =>
			entries.flatMap(({ type, timestamp }, i) =>
				type === "compaction" ? [{ at: timestamp, before: reportAt(i), after: reportAt(i + 1) }] : [],
			),
	};
}
