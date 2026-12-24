import { initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import subagentsExtension from "../src/index.ts";

function agentTool(name = "Agent") {
	const tools = new Map<string, any>();
	const pi = {
		registerMessageRenderer: vi.fn(),
		registerTool: vi.fn((tool: any) => tools.set(tool.name, tool)),
		registerCommand: vi.fn(),
		registerEntryRenderer: vi.fn(),
		registerFlag: vi.fn(),
		getFlag: vi.fn(),
		on: vi.fn(),
		events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
		appendEntry: vi.fn(),
		sendMessage: vi.fn(),
	} as any;
	subagentsExtension(pi);
	return tools.get(name);
}

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as any;

const HINT = "(ctrl+b to run in background)";

/** A running foreground row, as `streamUpdate` reports it. */
function renderRunning(details: Record<string, unknown>): string {
	return agentTool()
		.renderResult(
			{
				content: [{ type: "text", text: "3 tool uses..." }],
				details: {
					displayName: "Agent",
					description: "job",
					subagentType: "general-purpose",
					toolUses: 3,
					tokens: "",
					status: "running",
					spinnerFrame: 0,
					...details,
				},
			},
			{ expanded: false, isPartial: true },
			theme,
			{ isError: false },
		)
		.render(120)
		.join("\n");
}

describe("Agent interaction rendering", () => {
	it("shows a result's status and preserves the expanded report", () => {
		initTheme("dark", false);
		const component = new ToolExecutionComponent(
			"get_subagent_result",
			"get-row",
			{ agent_id: "reviewer" },
			{},
			agentTool("get_subagent_result"),
			{ requestRender: () => {} } as never,
			process.cwd(),
		);
		component.setArgsComplete();
		component.updateResult(
			{
				isError: false,
				content: [{ type: "text", text: "Agent: reviewer\nType: Reviewer | Status: completed\nFull report" }],
				details: {},
			},
			false,
		);
		const collapsed = component.render(120).map(stripTerminalSequences).join("\n");
		expect(collapsed).toContain("Status: completed");
		expect(collapsed).not.toContain("Full report");
		component.setExpanded(true);
		expect(component.render(120).map(stripTerminalSequences).join("\n")).toContain("Full report");
	});
	it.each(["get_subagent_result", "steer_subagent", "stop_subagent"])(
		"keeps %s errors visible and output expandable",
		(name) => {
			initTheme("dark", false);
			const component = new ToolExecutionComponent(
				name,
				`row-${name}`,
				{ agent_id: "reviewer", message: "Please continue" },
				{},
				agentTool(name),
				{ requestRender: () => {} } as never,
				process.cwd(),
			);
			component.setArgsComplete();
			component.updateResult(
				{
					isError: true,
					content: [{ type: "text", text: "Agent is unavailable\nDetailed failure" }],
					details: {},
				},
				false,
			);
			const collapsed = component.render(120).map(stripTerminalSequences).join("\n");
			expect(collapsed).toContain("Interacted with reviewer");
			expect(collapsed).toContain("error: Agent is unavailable");
			component.setExpanded(true);
			expect(component.render(120).map(stripTerminalSequences).join("\n")).toContain("Detailed failure");
		},
	);
	it("handles invalid references, @handles, empty results, and stateless renders for interaction tools", () => {
		const getTool = agentTool("get_subagent_result");
		const invalid = getTool.renderCall({ agent_id: "bad\nref" }, theme, { isPartial: false, isError: false });
		expect(invalid.render(120).join("\n")).toContain("(invalid agent reference)");

		const atRef = getTool.renderCall({ agent_id: "@reviewer" }, theme, {
			isPartial: false,
			isError: false,
			state: {},
		});
		expect(atRef.render(120).join("\n")).toContain("Interacted with @reviewer");

		const sharedState: Record<string, unknown> = {};
		const emptyRes = getTool.renderResult(
			{ content: [{ type: "text", text: "   \n  " }], details: {} },
			{ expanded: false, isPartial: false },
			theme,
			{ isError: false, state: sharedState },
		);
		expect(emptyRes.render(120).join("\n")).toBe("");
		expect(sharedState.summary).toBe("");

		const statelessRes = getTool.renderResult(
			{ content: [{ type: "text", text: "Full text" }], details: {} },
			{ expanded: false, isPartial: false },
			theme,
			{ isError: false },
		);
		expect(statelessRes.render(120).join("\n").trim()).toBe("Full text");

		const emptyStreaming = getTool.renderCall({}, theme, { isPartial: true, isError: false, state: {} });
		expect(emptyStreaming.render(120)).toEqual(["▸ Interacted with"]);

		// Reload ordering through ToolExecutionComponent: renderCall runs before renderResult sets agentHandle.
		initTheme("dark", false);
		const reloadRow = new ToolExecutionComponent(
			"get_subagent_result",
			"reload-interaction",
			{ agent_id: "a1", message: "keep going" },
			{},
			getTool,
			{ requestRender: () => {} } as never,
			process.cwd(),
		);
		reloadRow.setArgsComplete();
		reloadRow.updateResult(
			{
				isError: false,
				content: [{ type: "text", text: "Status: running" }],
				details: { agentHandle: "reviewer" },
			},
			false,
		);
		const reloadCollapsed = reloadRow.render(120).map(stripTerminalSequences).join("\n");
		expect(reloadCollapsed).toContain("▸ Interacted with @reviewer");
		expect(reloadCollapsed).toContain("Status: running");

		// /export HTML snapshots call renderCall().render() BEFORE renderResult().render();
		// collapsed renderResult must retain the summary line instead of returning empty text.
		const exportState: Record<string, unknown> = {};
		const exportCall = getTool.renderCall({ agent_id: "a1" }, theme, {
			isPartial: true,
			isError: false,
			state: exportState,
		});
		exportCall.render(120);
		const exportCollapsed = getTool
			.renderResult(
				{
					isError: true,
					content: [{ type: "text", text: "Agent crashed\nFull trace" }],
					details: { agentHandle: "reviewer" },
				},
				{ expanded: false, isPartial: false },
				theme,
				{ isError: true, state: exportState },
			)
			.render(120)
			.map(stripTerminalSequences)
			.join("\n");
		expect(exportCollapsed).toContain("error: Agent crashed");

		// Agent /export snapshot order: renderCall().render() before renderResult().render() retains collapsed summary.
		const agent = agentTool();
		const agentExportState: Record<string, unknown> = {};
		const agentExportCall = agent.renderCall({ subagent_type: "general-purpose", description: "Exported" }, theme, {
			isPartial: true,
			isError: false,
			state: agentExportState,
		});
		agentExportCall.render(120);
		const agentExportRes = agent
			.renderResult(
				{
					isError: false,
					content: [{ type: "text", text: "done report" }],
					details: {
						displayName: "Agent",
						description: "Exported",
						subagentType: "general-purpose",
						toolUses: 2,
						tokens: "1.0k tokens",
						durationMs: 3000,
						status: "completed",
						agentId: "ag-1",
						agentHandle: "explore",
					},
				},
				{ expanded: false, isPartial: false },
				theme,
				{ isError: false, state: agentExportState },
			)
			.render(120)
			.map(stripTerminalSequences)
			.join("\n");
		expect(agentExportRes).toContain("done");
	});
});

describe("Agent tool — ctrl+b hint on a running foreground call", () => {
	it("renders a 1-line quiet collapsed row through stock Pi keeps the block for expanded output, and draws none for errors", () => {
		initTheme("dark", false);
		const tool = agentTool();
		expect(tool.renderShell).toBe("self");
		// The theme stock Pi hands the renderer, to name the colors the row is expected to use.
		let stock = theme;
		const renderCall = tool.renderCall;
		tool.renderCall = (args: unknown, hostTheme: typeof theme, context: unknown) => {
			stock = hostTheme;
			return renderCall.call(tool, args, hostTheme, context);
		};

		const component = new ToolExecutionComponent(
			"Agent",
			"row",
			{
				subagent_type: "general-purpose",
				description: "Review change",
				name: "reviewer",
				prompt: "inspect the diff",
			},
			{},
			tool,
			{ requestRender: () => {} } as never,
			process.cwd(),
		);
		component.setArgsComplete();
		component.updateResult(
			{
				isError: false,
				content: [{ type: "text", text: "the full report" }],
				details: {
					displayName: "Agent",
					description: "Review change",
					subagentType: "general-purpose",
					modelName: "opus 4.6",
					tags: ["thinking: high"],
					outputFile: "/tmp/t/agent-row.output",
					toolUses: 0,
					tokens: "",
					status: "completed",
					spinnerFrame: 0,
					durationMs: 2000,
				},
			},
			false,
		);
		// Host adds 1 transparent spacer above the tool row; the self-shelled Agent row itself is 1 line tall.
		// It is a quiet line like collapsed tool activity: the padding column, a two-column indent,
		// no background, the settled bullet in place of an arrow, `Interacted with` and a status icon,
		// then the accented agent name among muted words.
		const tinted = (line: string) => line.includes("\u001b[48;");
		const collapsedRaw = component.render(120);
		expect(collapsedRaw).toHaveLength(2);
		expect(collapsedRaw[0]).toBe("");
		expect(tinted(collapsedRaw[1]!)).toBe(false);
		expect(
			collapsedRaw[1]!.startsWith(
				`   ${stock.fg("success", "●")} ${stock.fg("accent", stock.bold("Agent"))}${stock.fg("muted", " @reviewer")}  ${stock.fg("muted", "Review change")}${stock.fg("muted", " · ")}${stock.fg("dim", "done")}`,
			),
		).toBe(true);
		for (const [width, row] of [
			[140, "   ● Agent @reviewer  Review change · done · 2s"],
			[80, "   ● Agent @reviewer  Review change · done · 2s"],
			[54, "   ● Agent @reviewer  Review change · done · 2s"],
			[40, "   ● Agent @reviewer  Revi… · done · 2s"],
			// Below 32 inner columns the indent goes back to the text.
			[30, " ● Agent @reviewer  R… · done"],
		] as const) {
			const [, line = ""] = component.render(width);
			expect(stripTerminalSequences(line).trimEnd(), String(width)).toBe(row);
			expect(tinted(line), String(width)).toBe(false);
		}

		// Horizontal outputPad changes indentation without adding vertical padding lines.
		component.setOutputPad(3);
		const paddedRaw = component.render(120);
		expect(paddedRaw).toHaveLength(2);
		expect(stripTerminalSequences(paddedRaw[1]!).startsWith("     ● Agent @reviewer")).toBe(true);
		component.setOutputPad(1);

		// Expanded view shows prompt, metadata tags, transcript link, and result without blank padding rows.
		component.setExpanded(true);
		expect(component.render(120).slice(1).every(tinted)).toBe(true);
		const expandedLines = component.render(120).slice(1).map(stripTerminalSequences);
		expect(expandedLines.every((line) => line.trim().length > 0)).toBe(true);
		const expandedText = expandedLines.join("\n");
		expect(expandedText).toContain("inspect the diff");
		expect(expandedText).toContain("opus 4.6");
		expect(expandedText).toContain("transcript ↗");
		expect(expandedText).toContain("the full report");

		// Error and queued results render cleanly with the same horizontal outputPad and zero blank padding rows.
		component.setExpanded(false);
		component.updateResult(
			{
				isError: true,
				content: [{ type: "text", text: "pre-execution failure" }],
				details: {},
			},
			false,
		);
		const errorRaw = component.render(120).slice(1);
		expect(errorRaw.some(tinted)).toBe(false);
		expect(errorRaw[0]).toContain(stock.fg("error", "✗"));
		expect(errorRaw[1]).toContain(stock.fg("error", "pre-execution failure"));
		const errorLines = errorRaw.map(stripTerminalSequences);
		expect(errorLines).toHaveLength(2);
		expect(errorLines[0]!.startsWith("   ✗ Interacted with")).toBe(true);
		expect(errorLines[1]!.startsWith("   pre-execution failure")).toBe(true);

		component.updateResult(
			{
				isError: false,
				content: [{ type: "text", text: "queued behind limit" }],
				details: { status: "queued" },
			},
			false,
		);
		expect(component.render(120).slice(1).some(tinted)).toBe(false);
		const queuedLines = component.render(120).slice(1).map(stripTerminalSequences);
		expect(queuedLines).toHaveLength(2);
		expect(queuedLines[0]!.startsWith("   ○ Agent @reviewer")).toBe(true);
		expect(queuedLines[1]!.startsWith("   queued behind limit")).toBe(true);
	});
	it("normalizes @resume handles, rejects invalid references, and clears shared summary on error", () => {
		const tool = agentTool();
		const sharedState: Record<string, unknown> = {};
		const atResume = tool.renderCall({ subagent_type: "general-purpose", resume: "@reviewer" }, theme, {
			isPartial: false,
			isError: false,
			state: sharedState,
		});
		expect(atResume.render(120).join("\n")).toMatch(/^ {2}○ (?:Agent|general-purpose) @reviewer/);

		const plainResume = tool.renderCall({ subagent_type: "general-purpose", resume: "agent-1" }, theme, {
			isPartial: false,
			isError: false,
		});
		expect(plainResume.render(120).join("\n")).toMatch(/^ {2}○ (?:Agent|general-purpose) agent-1/);

		const invalidRef = tool.renderCall({ subagent_type: "general-purpose", resume: "bad ref!" }, theme, {
			isPartial: false,
			isError: false,
		});
		expect(invalidRef.render(120).join("\n")).toContain("(invalid agent reference)");

		const errRes = tool.renderResult(
			{ content: [{ type: "text", text: "boom" }], details: {} },
			{ expanded: false, isPartial: false },
			theme,
			{ isError: true, state: sharedState },
		);
		expect(errRes.render(120).join("\n").trim()).toBe("boom");
		expect(sharedState.agentRowDetails).toBeUndefined();

		const emptyAgentCall = tool.renderCall({ subagent_type: 123, description: 456, prompt: 789 }, theme, {
			isPartial: true,
			isError: false,
			expanded: true,
			state: {},
		});
		expect(emptyAgentCall.render(120)[0]).toContain("Interacted with Agent");
	});
	it("appears on the hinted row once its call has run for 2s, as in Claude Code", () => {
		expect(renderRunning({ backgroundHint: true, durationMs: 2000 })).toContain(HINT);
	});

	it("does not flash on a call that finishes quickly", () => {
		expect(renderRunning({ backgroundHint: true, durationMs: 1999 })).not.toContain(HINT);
	});

	it("is not shown on a row without the hint", () => {
		// Still queued, already handed off, or a later call in the same batch.
		expect(renderRunning({ backgroundHint: false, durationMs: 60_000 })).not.toContain(HINT);
	});
});
