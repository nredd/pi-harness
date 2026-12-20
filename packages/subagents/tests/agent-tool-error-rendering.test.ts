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
		return tool.renderCall(args, inked, { isPartial: !result, isError: false, state }).render(120)[0];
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

	it("still shows the refusal text under the row", () => {
		const output = render(agentTool(), {
			content: [{ type: "text", text: "Cannot combine `schedule` with `required_tools`." }],
			isError: false,
			details: { rejected: true },
		});
		expect(output).toContain("Cannot combine `schedule` with `required_tools`.");
	});
});
