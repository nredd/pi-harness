import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { NotificationViewDetails } from "../../src/types.ts";
import { groupSummary, renderNotification } from "../../src/ui/notification-view.ts";

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

function details(over: Partial<NotificationViewDetails> = {}): NotificationViewDetails {
	return {
		id: "a1",
		description: "audit the RPC path",
		status: "completed",
		toolUses: 12,
		turnCount: 5,
		totalTokens: 33_800,
		totalCost: 0.0042,
		durationMs: 41_200,
		resultPreview: "line one\nline two",
		...over,
	};
}

const render = (d: NotificationViewDetails, expanded: boolean, showCost = true, width = 120) =>
	renderNotification(d, expanded, theme, showCost).render(width);

describe("collapsed notice", () => {
	it("is one line: ✓ desc · tools · tokens · cost · duration", () => {
		const lines = render(details(), false);
		expect(lines).toEqual(["✓ audit the RPC path · 12 tools · 33.8k tokens · ~$0.0042 · 41.2s"]);
	});

	it("counts tokens in the plural, as FleetView does", () => {
		expect(render(details({ totalTokens: 228, toolUses: 0 }), false, false)).toEqual([
			"✓ audit the RPC path · 228 tokens · 41.2s",
		]);
		expect(render(details({ totalTokens: 1, toolUses: 0 }), false, false)).toEqual([
			"✓ audit the RPC path · 1 token · 41.2s",
		]);
	});

	it("uses ✗ for failure and abort", () => {
		for (const status of ["error", "aborted"]) {
			expect(render(details({ status }), false)[0]).toMatch(/^✗ /);
		}
	});

	it("marks a turn-limited agent with the warning ◐ of its row, never a tick", () => {
		const colored = { fg: (color: string, text: string) => `${color}:${text}`, bold: (text: string) => text };
		const steered = details({ status: "steered" });
		expect(render(steered, false)[0]).toMatch(/^◐ /);
		expect(render(steered, true)[0]).toMatch(/^◐ /);
		expect(renderNotification(steered, false, colored, false).render(120)[0]).toMatch(/^warning:◐ /);
		const group = details({ description: "a", others: [details({ status: "steered", description: "b" })] });
		expect(render(group, false)[0]).toBe("2 agents finished · ✓ a, ◐ b");
	});

	it("marks a stopped agent with the dim ■ of its row, never the failure mark", () => {
		const colored = { fg: (color: string, text: string) => `${color}:${text}`, bold: (text: string) => text };
		const stopped = details({ status: "stopped" });
		expect(render(stopped, false)[0]).toMatch(/^■ /);
		expect(render(stopped, true)[0]).toMatch(/^■ /);
		expect(renderNotification(stopped, false, colored, false).render(120)[0]).toMatch(/^dim:■ /);
		expect(renderNotification(details({ status: "error" }), false, colored, false).render(120)[0]).toMatch(/^error:✗ /);
		const members = [details({ description: "a" }), { ...stopped, description: "b" }];
		expect(groupSummary(members, theme)).toBe("2 agents finished · ✓ a, ■ b");
		expect(groupSummary(members, colored)).toContain("dim:■ b");
	});

	it("names who stopped the agent (user vs parent via stop_subagent) and drops the stopper before the name at narrow widths", () => {
		const userStop = details({ status: "stopped", description: "scan repo" });
		const parentStop = details({ status: "stopped", stoppedBy: "parent", description: "scan repo" });

		expect(render(userStop, false)[0]).toBe(
			"■ scan repo · stopped by user · 12 tools · 33.8k tokens · ~$0.0042 · 41.2s",
		);
		expect(render(parentStop, false)[0]).toBe(
			"■ scan repo · stopped by parent (stop_subagent) · 12 tools · 33.8k tokens · ~$0.0042 · 41.2s",
		);
		expect(render(userStop, true)[1]).toContain("stopped by user");
		expect(render(parentStop, true)[1]).toContain("stopped by parent (stop_subagent)");

		// Too narrow for the stopper, wide enough for the whole name: stopper drops whole before the name is cut.
		const narrowUser = stripTerminalSequences(render(userStop, false, true, 20)[0]!);
		expect(narrowUser).toBe("■ scan repo");
		const narrowParent = stripTerminalSequences(render(parentStop, false, true, 30)[0]!);
		expect(narrowParent).toBe("■ scan repo");
		expect(visibleWidth(narrowParent)).toBeLessThanOrEqual(30);
	});

	it("drops cost unless asked, and zero parts always", () => {
		expect(render(details(), false, false)[0]).not.toContain("$");
		expect(render(details({ toolUses: 0, totalTokens: 0, durationMs: 0, totalCost: 0 }), false)[0]).toBe(
			"✓ audit the RPC path",
		);
	});

	it("singularises one tool", () => {
		expect(render(details({ toolUses: 1 }), false)[0]).toContain("1 tool ·");
	});

	it("drops optional stats whole and keeps the resume action ahead of long titles", () => {
		const d = details();
		const fields = ["✓ audit the RPC path", "12 tools", "33.8k tokens", "~$0.0042", "41.2s"];
		for (let width = 20; width <= 75; width++) {
			const line = stripTerminalSequences(render(d, false, true, width)[0]!);
			const largest = fields
				.map((_, i) => fields.slice(0, i + 1).join(" · "))
				.filter((s) => visibleWidth(s) <= width)
				.at(-1);
			expect(line).toBe(largest);
		}
		const failure = details({ description: "Check the layout ".repeat(10), resumeHint: "retry", status: "error" });
		expect(render(failure, false, true, 54)[0]).toContain("resume a1 to continue");
	});

	it("draws no disclosure marker of its own", () => {
		expect(render(details(), false).join("")).not.toMatch(/[▸▾]/);
		expect(render(details(), true).join("")).not.toMatch(/[▸▾]/);
	});

	it("truncates a long first line instead of wrapping it, so core can fold on it", () => {
		const lines = render(details({ description: "x".repeat(300) }), false, true, 60);
		expect(lines).toHaveLength(1);
		expect(lines[0]!.length).toBeLessThanOrEqual(60 + 20); // allows for the ellipsis reset codes
	});
});

describe("resumable failure (#456)", () => {
	const resumeHint = "transcript intact; resume agent a1 to continue";

	it("leads the collapsed line with the agent to resume, ahead of stats truncation can cut", () => {
		const [line] = render(details({ status: "error", resumeHint }), false);
		expect(line).toBe("✗ audit the RPC path · resume a1 to continue · 12 tools · 33.8k tokens · ~$0.0042 · 41.2s");
	});

	it("spells the hint out under the error when expanded", () => {
		const lines = render(details({ status: "error", error: "API key auth failed", resumeHint }), true);
		expect(lines.slice(1, 4)).toEqual([
			"  error · ↻5 · 12 tools · 33.8k tokens · ~$0.0042 · 41.2s",
			"  API key auth failed",
			`  ${resumeHint}`,
		]);
	});

	it("is absent without a hint", () => {
		expect(render(details({ status: "error" }), false)[0]).not.toContain("resume");
		expect(render(details({ status: "error" }), true).join("\n")).not.toContain("resume");
	});
});

describe("model fallback", () => {
	const modelNote = 'Note: configured model "ghost" did not resolve; running on parent model anthropic/x.';

	const long = "x".repeat(300);

	it("is spelled out when expanded, and a LEADING flag survives a long description when collapsed", () => {
		expect(render(details({ modelNote }), true).join("\n")).toContain(modelNote);
		for (const width of [80, 120]) {
			const [line] = render(details({ modelNote, description: long }), false, true, width);
			expect(line).toContain("[fallback]");
		}
		expect(render(details(), false).join("")).not.toContain("fallback");
		expect(render(details(), true).join("\n")).not.toContain("did not resolve");
	});

	it("counts fallback members in the group heading even when the fallback member is listed last", () => {
		const members = [
			details({ id: "a", description: long }),
			details({ id: "b", description: long }),
			details({ id: "c", description: "last", modelNote }),
			details({ id: "d", description: "also", modelNote }),
		];
		for (const width of [80, 120]) {
			const [line] = renderNotification({ ...members[0]!, others: members.slice(1) }, false, theme, true).render(width);
			expect(line).toContain("[fallback x2]");
		}
		expect(groupSummary([details(), details({ id: "z" })], theme)).not.toContain("fallback");
	});
});

describe("grouped notice", () => {
	const group = {
		...details({ description: "a" }),
		others: [details({ id: "b", description: "b" }), details({ id: "c", description: "c", status: "error" })],
	};

	it("collapses to N agents finished · ✓ a, ✓ b, ✗ c", () => {
		expect(render(group, false)).toEqual(["3 agents finished · ✓ a, ✓ b, ✗ c"]);
		expect(groupSummary([group, ...group.others], theme)).toBe("3 agents finished · ✓ a, ✓ b, ✗ c");
	});

	it("expands to a block per agent, then the total when cost is on", () => {
		const lines = render(group, true);
		expect(lines[0]).toBe("3 agents finished · ✓ a, ✓ b, ✗ c");
		expect(lines).toContain("✓ a");
		expect(lines.filter((line) => line.includes("12 tools"))).toHaveLength(3);
		expect(lines.filter((l) => l.startsWith("✓ b") || l.startsWith("✗ c"))).toHaveLength(2);
		expect(lines.at(-1)).toMatch(/in total$/);
	});

	it("shows no total with cost off", () => {
		expect(render(group, true, false).join("\n")).not.toContain("in total");
	});

	it("totals the priced members when one carries no cost", () => {
		const unpriced = {
			...details({ description: "a", totalCost: undefined }),
			others: [details({ id: "b", description: "b" })],
		};
		expect(render(unpriced, true).at(-1)).toBe("67.6k tokens · ~$0.0042 in total");
	});
});

describe("expanded notice", () => {
	it("shows stats once under the description, then the preview without a transcript", () => {
		const lines = render(details(), true);
		expect(lines[0]).toBe("✓ audit the RPC path");
		expect(lines[1]).toBe("  ↻5 · 12 tools · 33.8k tokens · ~$0.0042 · 41.2s");
		expect(lines.slice(2)).toEqual(["  line one", "  line two"]);
	});

	it("says what a non-completed status was", () => {
		expect(render(details({ status: "steered" }), true)[1]).toContain("completed (steered)");
		expect(render(details({ status: "error", error: "boom" }), true).join("\n")).toContain("boom");
	});

	it("links the transcript as an OSC 8 hyperlink labelled transcript ↗", () => {
		const lines = render(details({ outputFile: "/tmp/pi/agent 1.output" }), true);
		const link = lines.at(-1)!;
		expect(link).toContain("\x1b]8;;file:///tmp/pi/agent%201.output");
		expect(link).toContain("transcript ↗");
		expect(link).toContain("/tmp/pi/agent 1.output");
	});

	it("caps the preview", () => {
		const preview = Array.from({ length: 100 }, (_, i) => `row ${i}`).join("\n");
		const lines = render(details({ resultPreview: preview }), true);
		expect(lines.some((l) => l.includes("row 29"))).toBe(true);
		expect(lines.some((l) => l.includes("row 30"))).toBe(false);
	});
});

describe("child-deferred todos (#1475)", () => {
	const deferredTodos = [
		{ id: 1, subject: "Finish tests", reason: "blocked on missing fixture" },
		{ id: 2, subject: "Check edge case" },
	];

	it("leads collapsed individual notices with [deferred-by-child] ahead of long descriptions and expands items", () => {
		const [collapsed] = render(details({ deferredTodos, description: "x".repeat(300) }), false, true, 80);
		expect(collapsed).toContain("[deferred-by-child]");

		const expanded = render(details({ deferredTodos }), true).join("\n");
		expect(expanded).toContain("deferred-by-child");
		expect(expanded).toContain("- #1 Finish tests: blocked on missing fixture");
		expect(expanded).toContain("- #2 Check edge case");
	});

	it("counts child-deferred members in grouped notices ahead of member names", () => {
		const first = details({ id: "a", description: "a", deferredTodos: [deferredTodos[0]!] });
		const second = details({ id: "b", description: "b", deferredTodos: [deferredTodos[1]!] });
		const line = groupSummary([first, second], theme);
		expect(line).toContain("[deferred-by-child x2]");

		const singleLine = groupSummary([first, details({ id: "c", description: "c" })], theme);
		expect(singleLine).toContain("[deferred-by-child]");
		expect(singleLine).not.toContain("[deferred-by-child x");
	});

	it("omits deferred-by-child when none are deferred", () => {
		expect(render(details(), false).join("\n")).not.toContain("deferred-by-child");
		expect(render(details(), true).join("\n")).not.toContain("deferred-by-child");
	});
});
