import { describe, expect, it, vi } from "vitest";
import subagentsExtension from "../src/index.ts";
import { bootPi, ctx, hermeticDir } from "./fixtures/boot-extension.ts";

function agentTool() {
	return registeredTool("Agent");
}

function registeredTool(name: string) {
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

function render(tool: any, result: any): string {
	return tool
		.renderResult({ content: result.content, details: result.details }, { expanded: false, isPartial: false }, theme, {
			isError: result.isError,
		})
		.render(120)
		.join("\n");
}

describe("Agent tool invocation error rendering", () => {
	it("shows a Pi tool error instead of structured terminal status", () => {
		const output = render(agentTool(), {
			content: [{ type: "text", text: 'Cannot run with isolation: "worktree" — Git probe failed.' }],
			isError: true,
			details: { status: "aborted" },
		});

		expect(output).toContain('Cannot run with isolation: "worktree" — Git probe failed.');
		expect(output).not.toContain("Aborted (max turns exceeded)");
	});

	it("renders an empty row for an error result that carries no text content", () => {
		expect(render(agentTool(), { content: [], isError: true, details: {} }).trim()).toBe("");
	});

	it("renders a workflow error with no text and no task as an empty row, not a card", () => {
		expect(render(registeredTool("SubagentWorkflow"), { content: [], isError: true, details: undefined }).trim()).toBe(
			"",
		);
	});

	it.each([
		["missing details", undefined],
		["empty details", {}],
		["unknown status", { status: "unknown" }],
		["a status with no rendering of its own", { status: "queued" }],
	])("shows the real result text for %s", (_name, details) => {
		const output = render(agentTool(), {
			content: [{ type: "text", text: "Unstructured Agent result." }],
			isError: false,
			details,
		});

		expect(output).toContain("Unstructured Agent result.");
		expect(output).not.toContain("Aborted (max turns exceeded)");
	});
});

describe("Agent row bullet for a rejected dispatch", () => {
	const inked = {
		fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as any;

	/** The collapsed row stock Pi draws: the call line, sharing its state with the result. */
	function row(tool: any, args: Record<string, unknown>, result?: any): string {
		const state = {};
		if (result) tool.renderResult(result, { expanded: false, isPartial: false }, inked, { isError: false, state });
		return tool.renderCall(args, inked, { isPartial: !result, isError: false, state }).render(120)[0].trimEnd();
	}

	it("draws the failure bullet, where a refusal looked like a run that was still going", async () => {
		const hermetic = hermeticDir();
		try {
			const { pi, tools, lifecycle } = bootPi();
			subagentsExtension(pi);
			const c = ctx({ sessionManager: { getSessionId: vi.fn(() => "rejected-row"), getBranch: vi.fn(() => []) } });
			await lifecycle.get("session_start")?.({}, c);
			const tool = tools.get("Agent");
			const args = { prompt: "sweep", description: "nightly sweep", subagent_type: "general-purpose" };
			const call = (extra: Record<string, unknown>) =>
				tool.execute("tc", { ...args, schedule: "0 3 * * * *", ...extra }, undefined, undefined, c);

			// Refused before anything was registered or spawned.
			const refused = await call({ inherit_context: true });
			expect(refused.content[0].text).toContain("Cannot combine `schedule` with `inherit_context`");
			expect(row(tool, args, refused)).toContain("<error>●</error> ");
			expect(row(tool, args, refused)).not.toContain("○");
			// No run to describe: the row ends at the description, with no live wording and no timer.
			expect(row(tool, args, refused)).toMatch(/nightly sweep(<\/muted>)?$/);
			expect(row(tool, args, refused)).not.toMatch(/thinking|NaN| · /);

			// A call still running, and a schedule that was accepted, keep the pending bullet.
			expect(row(tool, args)).toContain("<muted>○</muted> ");
			const accepted = await call({});
			expect(accepted.content[0].text).toContain("Scheduled");
			expect(row(tool, args, accepted)).toContain("<muted>○</muted> ");
			await lifecycle.get("session_shutdown")?.();
		} finally {
			hermetic.restore();
		}
	});

	it.each([
		["empty details", {}],
		["an unknown status", { status: "unknown" }],
		["a status with no rendering of its own", { status: "queued" }],
	])("summarizes no run for %s", (_name, details) => {
		const args = { prompt: "sweep", description: "nightly sweep", subagent_type: "general-purpose" };
		const line = row(agentTool(), args, { content: [{ type: "text", text: "Unstructured." }], details });
		expect(line).toMatch(/^ *<muted>○<\/muted> .*nightly sweep(<\/muted>)?$/);
		expect(line).not.toMatch(/thinking|queued|NaN| · /);
	});

	it("still shows the refusal text under the row", () => {
		const output = render(agentTool(), {
			content: [{ type: "text", text: "Cannot combine `schedule` with `required_tools`." }],
			isError: false,
			details: { rejected: true },
		});
		expect(output).toContain("Cannot combine `schedule` with `required_tools`.");
	});
});

describe("Agent row for a run that failed or hit its turn limit without a host error", () => {
	const inked = {
		fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
		bg: (color: string, text: string) => `[${color}]${text}`,
		bold: (text: string) => text,
	} as any;
	const args = { prompt: "sweep", description: "nightly sweep", subagent_type: "general-purpose" };
	const run = (status: string, extra: Record<string, unknown> = {}) => ({
		content: [{ type: "text", text: "partial report" }],
		details: {
			displayName: "Agent",
			description: "nightly sweep",
			subagentType: "general-purpose",
			toolUses: 2,
			tokens: "1.2k tokens",
			durationMs: 4_000,
			modelName: "opus 4.6",
			status,
			...extra,
		},
	});

	/**
	 * One stock pass over a settled row: the call is rendered first, then the result it shares state with.
	 * Wide, because the color tags of this theme count as columns.
	 */
	function pass(tool: any, result: any, expanded = false) {
		const state = {};
		const context = { expanded, isPartial: false, isError: false, state };
		const call = tool.renderCall(args, inked, context);
		const body = tool.renderResult(result, { expanded, isPartial: false }, inked, context);
		return { call: call.render(400) as string[], body: body.render(400) as string[] };
	}

	it.each([
		["error", { error: "provider unavailable" }, "error: provider unavailable"],
		["aborted", {}, "aborted (max turns exceeded)"],
	])("draws a child that ended in %s without a block until it is expanded", (status, extra, wording) => {
		const tool = agentTool();
		const { call, body } = pass(tool, run(status, extra));
		expect(call).toHaveLength(1);
		expect(call[0]).toMatch(/^ {2}▸ Interacted with /);
		expect(call[0]).not.toContain("toolErrorBg");
		expect(call[0]).toContain(`<error>✗</error> <error>${wording}</error>`);
		expect(call[0]).not.toMatch(/●|○/);
		// The summary sits on the call line, so the collapsed result adds no row of its own.
		expect(body).toEqual([]);
		// Expanded, the card has its error block.
		const open = pass(tool, run(status, extra), true);
		expect(open.call[0]).toMatch(/^\[toolErrorBg\]▾ Interacted with /);
		expect(open.body).toEqual([expect.stringMatching(/^\[toolErrorBg\]<dim>↳<\/dim> <dim>opus 4\.6<\/dim>/)]);
	});

	it("leads the quiet row of a turn-limited run with its one warning mark, not a success bullet", () => {
		const { call } = pass(agentTool(), run("steered"));
		expect(call[0]).toMatch(/^ *<warning>◐<\/warning> /);
		expect(call[0]).toContain("<dim>wrapped up (turn limit)</dim>");
		expect(call[0]).not.toMatch(/●|toolErrorBg|toolSuccessBg/);
		expect(call[0]?.match(/◐/g)).toHaveLength(1);
	});

	it("keeps finished and stopped runs quiet", () => {
		expect(pass(agentTool(), run("completed")).call[0]).toMatch(/^ *<success>●<\/success> /);
		expect(pass(agentTool(), run("stopped")).call[0]).toMatch(/^ *<dim>●<\/dim> /);
	});
});
