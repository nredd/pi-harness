import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type GroupMember, layoutTurn, type ToolGroup } from "../grouping.ts";
import { resolvePolicy } from "../policy.ts";
import { type CompactRuntime, currentRuntime, withRuntime } from "../runtime.ts";
import { isSettled } from "../state.ts";
import { activityLine } from "./line.ts";
import { type ActivityVerb, activityVerb, byWeight } from "./verbs.ts";

/**
 * A row inside a fold that still draws itself: a call in flight is never hidden,
 * and a lone `preview` or `diff` call keeps its block. A failure is never part of a row.
 */
function staysVisible(group: ToolGroup): boolean {
	const [head] = group.members;
	if (group.members.length === 1 && head && resolvePolicy(head.toolName).density !== "compact") return true;
	return group.members.some((member) => !member.restored && !isSettled(member.state));
}

/**
 * The summary of hidden calls, as wide as `width` allows: `… 18 more actions (10 commands, 6 reads) …`
 * drops whole kinds from the end, then the brackets, then the noun, down to a bare `+18`.
 */
export function foldSummary(toolNames: readonly string[], width: number): string {
	const total = toolNames.length;
	const tallies = new Map<string, { verb: ActivityVerb; count: number }>();
	for (const toolName of toolNames) {
		const verb = activityVerb(toolName);
		// Tools outside the verb table share one `other` count.
		const tally = tallies.get(verb.tally[1]) ?? { verb, count: 0 };
		tally.count++;
		tallies.set(verb.tally[1], tally);
	}
	const kinds = [...tallies.values()]
		.sort(byWeight)
		.map(({ verb, count }) => `${count} ${verb.tally[count === 1 ? 0 : 1]}`);
	const head = `… ${total} more ${total === 1 ? "action" : "actions"}`;
	const texts = kinds.map((_, dropped) => `${head} (${kinds.slice(0, kinds.length - dropped).join(", ")}) …`);
	return [...texts, `${head} …`, `… ${total} more …`].find((text) => visibleWidth(text) <= width) ?? `+${total}`;
}

/**
 * Wraps the collapsed row of a run. A long turn folds its middle rows: a hidden row
 * draws nothing, and the row above the latest draws one summary of what is hidden.
 * A click on the summary opens the fold for the turn.
 */
export class FoldRow implements Component {
	private readonly member: GroupMember;
	private readonly inner: Component;
	private readonly theme: Theme;
	private readonly pad: number;
	private readonly onInvalidate: () => void;
	private readonly runtime: CompactRuntime;
	private summarized = false;

	constructor(member: GroupMember, inner: Component, theme: Theme, pad: number, onInvalidate: () => void) {
		this.member = member;
		this.inner = inner;
		this.theme = theme;
		this.pad = pad;
		this.onInvalidate = onInvalidate;
		this.runtime = currentRuntime();
	}

	render(width: number): readonly string[] {
		return withRuntime(this.runtime, () => {
			// The row still renders while hidden: it marks its result as painted and
			// keeps its run in step with the transcript, exactly as a visible row does.
			const lines = this.inner.render(width);
			const group = this.member.group;
			this.summarized = false;
			if (!group?.fold) return lines;
			const own = staysVisible(group) ? lines : [];
			if (group.fold === "hidden") return own;
			const hidden = group.turn.rows
				.filter((row) => row.fold && !staysVisible(row))
				.flatMap((row) => row.members.map((member) => member.toolName));
			if (hidden.length === 0) return own;
			this.summarized = true;
			const summary = activityLine(Math.max(1, width - this.pad * 2), (available) =>
				this.theme.fg("muted", foldSummary(hidden, available)),
			);
			return [truncateToWidth(`${" ".repeat(this.pad)}${summary}`, width, "…", true), ...own];
		});
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		const turn = this.member.group?.turn;
		if (!this.summarized || !turn || event.y !== 0 || event.type !== "click" || event.button !== "left") {
			return undefined;
		}
		turn.open = true;
		layoutTurn(turn);
		this.onInvalidate();
		return { handled: true };
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}
}
