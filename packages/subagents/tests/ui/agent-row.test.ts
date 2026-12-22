import { stripTerminalSequences, Text, visibleWidth } from "@earendil-works/pi-tui";
import { indentedRow } from "@nredd/pi-compact-tools/row";
import { paintRows, stockTheme } from "@nredd/pi-test-lib/terminal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCallState } from "../../src/model-call.ts";
import type { AgentRecord, NotificationDetails } from "../../src/types.ts";
import {
	AgentCallView,
	AgentResultView,
	type AgentRowLive,
	AgentRowShell,
	agentRowBgToken,
	agentRowBullet,
	agentRowStateWidth,
	agentRowSummary,
	deferredRow,
	formatInteractionIdentity,
	isFailedAgentStatus,
	isQuietAgentRow,
	isRowLive,
	keepRowTicking,
	keepTicking,
} from "../../src/ui/agent-row.ts";
import type { AgentActivity, AgentDetails } from "../../src/ui/agent-widget.ts";

const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
const NOW = 10_000_000;

function makeRecord(over: Partial<AgentRecord> = {}): AgentRecord {
	return {
		id: "a1",
		type: "Plan",
		description: "plan the thing",
		status: "running",
		toolUses: 0,
		startedAt: NOW - 12_000,
		lifetimeUsage: { input: 3_200, output: 0, cacheWrite: 0 },
		compactionCount: 0,
		...over,
	} as AgentRecord;
}

function makeDetails(over: Partial<AgentDetails> = {}): AgentDetails {
	return {
		displayName: "Plan",
		description: "plan the thing",
		subagentType: "Plan",
		toolUses: 0,
		tokens: "",
		durationMs: 0,
		status: "background",
		agentId: "a1",
		modelName: "opus 4.6",
		tags: ["thinking: high"],
		...over,
	};
}

function live(record: AgentRecord | undefined, activity?: AgentActivity, showCost = false): AgentRowLive {
	return { getRecord: () => record, getActivity: () => activity, showCost: () => showCost };
}

function activityWith(modelCall?: ModelCallState): AgentActivity {
	return { activeTools: new Map(), toolUses: 0, responseText: "", turnCount: 1, modelCall };
}

describe("agentRowSummary", () => {
	it("reads the live status, elapsed and tokens from the record, not the launch details", () => {
		const record = makeRecord();
		const call: ModelCallState = {
			startedAt: NOW - 161_000,
			lastEventAt: NOW - 1_000,
			kind: "thinking",
			writtenChars: 0,
		};
		const line = agentRowSummary(makeDetails(), live(record, activityWith(call)), theme, NOW);
		expect(line).toMatch(/ thinking · 12s · 3\.2k tokens$/);
	});

	it.each([
		["thinking", { kind: "thinking", lastEventAt: NOW - 1_000 }, new Map<string, string>(), "thinking"],
		["writing", { kind: "writing", lastEventAt: NOW - 1_000 }, new Map<string, string>(), "writing · 1.6k tok"],
		["stalled", { kind: "thinking", lastEventAt: NOW - 161_000 }, new Map<string, string>(), "stalled?"],
		["tool", { kind: "thinking", lastEventAt: NOW - 1_000 }, new Map([["t1", "read"]]), "reading…"],
	] as const)("shows exactly one duration on a running %s row, at 140 and 80 columns", (_name, call, tools, text) => {
		const activity: AgentActivity = {
			...activityWith({ startedAt: NOW - 161_000, writtenChars: 6_400, ...call }),
			activeTools: tools,
		};
		for (const status of ["running", "background"] as const) {
			const details = makeDetails({ status, backgroundHint: status === "running", activity: "thinking · 9s" });
			for (const width of [undefined, 140, 80]) {
				const line = agentRowSummary(details, live(makeRecord(), activity), theme, NOW, width);
				const hint = status === "running" ? " · (ctrl+b to run in background)" : "";
				expect(line.slice(2)).toBe(`${text} · 12s · 3.2k tokens${hint}`);
			}
		}
	});

	it("changes as the record changes, with no new result", () => {
		const record = makeRecord();
		const view = live(record, activityWith());
		expect(agentRowSummary(makeDetails(), view, theme, NOW)).toContain("thinking…");
		record.status = "completed";
		record.completedAt = NOW - 2_000;
		expect(agentRowSummary(makeDetails(), view, theme, NOW)).toBe("✓ done · 10s · 3.2k tokens");
	});

	it("does not claim a launch is still running without a live record", () => {
		const line = agentRowSummary(makeDetails({ status: "background", durationMs: 4_000 }), live(undefined), theme, NOW);
		expect(line).toBe("↗ launched in background");
		expect(isRowLive(makeDetails(), live(undefined))).toBe(false);
	});

	it("prefers a live run over its saved status and never animates a saved launch", () => {
		const getSaved = vi.fn(() => ({ status: "running" as const }));
		const details = makeDetails();
		expect(agentRowSummary(details, { ...live(makeRecord()), getSaved }, theme, NOW)).toContain(
			"running in background",
		);
		expect(getSaved).not.toHaveBeenCalled();
		expect(agentRowSummary(details, { ...live(undefined), getSaved }, theme, NOW)).toBe("↗ launched in background");
		expect(getSaved).toHaveBeenCalledWith("a1");
		expect(
			agentRowSummary(
				details,
				{ ...live(undefined), getSaved: () => ({ status: "error", error: "lost output" }) },
				theme,
				NOW,
			),
		).toBe("✗ error: lost output");
	});

	it("flags a route that switched after launch the same live and on replay", () => {
		const tagged = { fg: (color: string, text: string) => `<${color}>${text}</>`, bold: (text: string) => text };
		const launched = { kind: "routed", tier: "cheap", admitted: "fixture/fast", answered: "fixture/fast" };
		const switched = { ...launched, answered: "fixture/safer" };
		const details = makeDetails({ modelTier: launched as AgentDetails["modelTier"] });
		const settled = makeRecord({
			status: "completed",
			completedAt: NOW - 2_000,
			modelTier: switched as AgentRecord["modelTier"],
		});
		const replayed = (saved: AgentRecord | undefined): AgentRowLive => ({ ...live(undefined), getSaved: () => saved });
		// Live, the record carries the route the run ended on.
		expect(agentRowSummary(details, live(settled), tagged, NOW)).toContain("<warning>[@cheap]</> <dim>done</>");
		// After a reload the record is gone: the saved terminal record carries the same route.
		expect(agentRowSummary(details, replayed(settled), tagged, NOW)).toBe(
			"<success>✓</> <warning>[@cheap]</> <dim>done</>",
		);
		for (const view of [live(settled), replayed(settled)]) {
			expect(agentRowStateWidth(details, view, theme, NOW)).toBe("✓ [@cheap] done".length);
			const expanded = new AgentResultView(details, "", true, view, tagged).render(200).join("\n");
			expect(expanded).toContain("<warning>");
			expect(expanded).toContain("fixture/safer");
		}
		// A saved fallback is disclosed the same way.
		const fallback = makeRecord({ status: "error", error: "boom", modelFallback: { input: "ghost" } as never });
		expect(agentRowSummary(makeDetails(), replayed(fallback), tagged, NOW)).toContain("<warning>[fallback]</>");
		// Without a saved outcome, or with one that never settled, the launch is all there is.
		for (const saved of [undefined, makeRecord({ modelTier: switched as AgentRecord["modelTier"] })]) {
			expect(agentRowSummary(details, replayed(saved), tagged, NOW)).toBe(
				"<dim>↗</> <dim>[@cheap]</> <dim>launched in background</>",
			);
		}
	});

	it("trusts a terminal result over a stale record", () => {
		const record = makeRecord({ status: "running" });
		const details = makeDetails({ status: "steered", durationMs: 9_000, tokens: "5.0k tokens" });
		expect(agentRowSummary(details, live(record), theme, NOW)).toMatch(/^◐ wrapped up \(turn limit\)/);
	});

	it.each([
		["stopped", "■ stopped"],
		["aborted", "✗ aborted (max turns exceeded)"],
		["error", "✗ error: boom"],
	] as const)("renders %s", (status, expected) => {
		const line = agentRowSummary(
			makeDetails({ status, error: "boom", durationMs: 1_000 }),
			live(undefined),
			theme,
			NOW,
		);
		expect(line.startsWith(expected)).toBe(true);
	});

	it("appends cost only when asked", () => {
		const record = makeRecord({
			lifetimeUsage: { input: 3_200, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0.0123 } as any,
		});
		expect(agentRowSummary(makeDetails(), live(record, undefined, true), theme, NOW)).toContain("~$0.0123");
		expect(agentRowSummary(makeDetails(), live(record, undefined, false), theme, NOW)).not.toContain("$");
	});
});

describe("AgentCallView", () => {
	it("retains the fallback marker on narrow bars without an agent description", () => {
		const details = makeDetails({ status: "completed", modelNote: "Using another model", durationMs: 12_000 });
		const row = new AgentCallView(
			() => ({ marker: "▸", target: "Plan @reader", description: "" }),
			undefined,
			theme,
			(width) => agentRowSummary(details, live(undefined), theme, NOW, width),
		);
		for (let width = 0; width <= 90; width++) {
			const line = row.render(width)[0]!;
			expect(visibleWidth(line), line).toBeLessThanOrEqual(width);
			if (width > 0) expect(line).toMatch(/\[fallback\]|\[fb\]|!/);
			if (width >= 40) {
				expect(line).toContain("@reader");
				expect(line).toContain("done");
			}
		}
	});

	it("re-reads the shared identity and status on repaint", () => {
		let name = "pending";
		let status = "running";
		const view = new AgentCallView(
			() => `Interacted with ${name}`,
			undefined,
			theme,
			() => status,
		);
		expect(view.render(80)).toEqual(["Interacted with pending · running"]);
		name = "@reviewer";
		status = "done";
		view.invalidate();
		expect(view.render(80)).toEqual(["Interacted with @reviewer · done"]);
	});
	it("is one line collapsed, with no disclosure marker of its own", () => {
		const lines = new AgentCallView("Plan  plan the thing", undefined, theme).render(80);
		expect(lines).toEqual(["Plan  plan the thing"]);
		expect(lines.join("")).not.toMatch(/[▸▾]/);
	});

	it("adds the prompt when expanded", () => {
		const lines = new AgentCallView("Plan  plan the thing", "line one\nline two", theme).render(80);
		expect(lines).toEqual(["Plan  plan the thing", "  line one", "  line two"]);
	});

	it("elides a prompt longer than the expanded cap", () => {
		const prompt = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
		const lines = new AgentCallView("Plan  plan the thing", prompt, theme).render(80);
		expect(lines).toHaveLength(32);
		expect(lines.at(-1)).toContain("…");
	});
});

describe("AgentResultView", () => {
	it("shows the model fallback note when expanded, not in the collapsed row", () => {
		const note = 'Note: configured model "ghost" did not resolve; running on parent model anthropic/x.';
		const record = makeRecord({ status: "running" });
		const details = makeDetails({ modelNote: note });
		expect(new AgentResultView(details, "", true, live(record), theme).render(200)).toContain(note);
		expect(new AgentResultView(details, "", false, live(record), theme).render(200).join("\n")).not.toContain(
			"did not resolve",
		);
	});

	it("flags the model fallback on the collapsed summary, from the record or the details", () => {
		const fallback = { input: "ghost", used: "anthropic/x" };
		const fromRecord = new AgentResultView(
			makeDetails(),
			"",
			false,
			live(makeRecord({ status: "running", modelFallback: fallback })),
			theme,
		).render(200);
		expect(fromRecord.join("\n")).toContain("[fallback]");
		const fromDetails = new AgentResultView(
			makeDetails({ modelFallback: fallback }),
			"",
			false,
			live(undefined),
			theme,
		).render(200);
		expect(fromDetails.join("\n")).toContain("[fallback]");
	});

	const record = makeRecord({ status: "completed", completedAt: NOW - 1, outputFile: "/tmp/t/a1.output" });
	const details = makeDetails({ status: "completed", durationMs: 12_000, tokens: "3.2k tokens" });

	it("collapses to the summary alone", () => {
		const lines = new AgentResultView(details, "the full report", false, live(record), theme).render(120);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^✓ done · /);
	});

	it("expands to tags, an OSC 8 transcript link, then the result", () => {
		const lines = new AgentResultView(details, "the full report\nsecond line", true, live(record), theme).render(120);
		expect(lines[1]).toBe("↳ opus 4.6 · thinking: high");
		expect(lines[2]).toContain("\x1b]8;;file:///tmp/t/a1.output");
		expect(lines[2]).toContain("transcript ↗");
		expect(lines.slice(3)).toEqual(["  the full report", "  second line"]);
	});

	it("omits the link when no transcript was written", () => {
		const lines = new AgentResultView(
			details,
			"r",
			true,
			live(makeRecord({ status: "completed", completedAt: NOW })),
			theme,
		).render(120);
		expect(lines.join("\n")).not.toContain("transcript");
	});

	it("never exceeds the width", () => {
		const lines = new AgentResultView(details, "x".repeat(500), false, live(record), theme).render(40);
		expect(lines.every((l) => l.length <= 60)).toBe(true);
	});
});

describe("keepRowTicking", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("repaints while the run is live, then stops by itself after one last repaint", () => {
		const record = makeRecord();
		const invalidate = vi.fn();
		const context = { state: {} as object, invalidate };
		const view = live(record);
		const running = makeDetails({ status: "running" });

		keepRowTicking(context, running, view);
		vi.advanceTimersByTime(3_000);
		expect(invalidate).toHaveBeenCalledTimes(3);

		record.status = "completed";
		vi.advanceTimersByTime(1_000);
		expect(invalidate).toHaveBeenCalledTimes(4); // the final repaint
		vi.advanceTimersByTime(5_000);
		expect(invalidate).toHaveBeenCalledTimes(4);
	});

	it("starts at most one ticker per row, and none for a finished run", () => {
		const invalidate = vi.fn();
		const context = { state: {} as object, invalidate };
		const view = live(makeRecord());
		keepRowTicking(context, makeDetails({ status: "running" }), view);
		keepRowTicking(context, makeDetails({ status: "running" }), view);
		vi.advanceTimersByTime(1_000);
		expect(invalidate).toHaveBeenCalledTimes(1);

		const idle = { state: {} as object, invalidate: vi.fn() };
		keepRowTicking(idle, makeDetails({ status: "completed" }), live(undefined));
		vi.advanceTimersByTime(5_000);
		expect(idle.invalidate).not.toHaveBeenCalled();
	});

	it("keepTicking follows the newest liveness check for a non-agent row", () => {
		let status = "running";
		const invalidate = vi.fn();
		const context = { state: {} as object, invalidate };
		keepTicking(context, () => status === "running");
		vi.advanceTimersByTime(2_000);
		expect(invalidate).toHaveBeenCalledTimes(2);
		status = "completed";
		vi.advanceTimersByTime(3_000);
		expect(invalidate).toHaveBeenCalledTimes(3); // one final repaint, then stop
	});

	it("starts no ticker for a host probe render", () => {
		const invalidate = vi.fn();
		keepTicking({ state: {} as object, invalidate, probe: true }, () => true);
		vi.advanceTimersByTime(3_000);
		expect(invalidate).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does nothing without a shared state or invalidate", () => {
		expect(() => keepRowTicking({}, makeDetails(), live(makeRecord()))).not.toThrow();
	});

	it("isRowLive prefers the record over the details", () => {
		expect(isRowLive(makeDetails({ status: "background" }), live(makeRecord()))).toBe(true);
		expect(isRowLive(makeDetails({ status: "running" }), live(makeRecord({ status: "completed" })))).toBe(false);
		expect(isRowLive(makeDetails({ status: "running" }), live(undefined))).toBe(true);
		expect(isRowLive(makeDetails({ status: "background" }), live(undefined))).toBe(false);
	});

	it("isRowLive reads only the details when the run has no agent id yet", () => {
		// A lookup by an absent id must not borrow some other run's settled record.
		const settled = live(makeRecord({ status: "completed" }));
		expect(isRowLive(makeDetails({ agentId: undefined, status: "running" }), settled)).toBe(true);
		expect(isRowLive(makeDetails({ agentId: undefined, status: "completed" }), settled)).toBe(false);
	});
});

describe("agentRowSummary without a record", () => {
	it("names an error with no message as unknown rather than printing undefined", () => {
		const line = agentRowSummary(makeDetails({ status: "error", error: undefined }), live(undefined), theme, NOW);
		expect(line).toContain("error: unknown");
	});

	it("prices an evicted run from the details, and shows nothing when they carry no cost", () => {
		expect(
			agentRowSummary(makeDetails({ status: "completed", cost: 0.5 }), live(undefined, undefined, true), theme, NOW),
		).toContain("~$0.50");
		expect(
			agentRowSummary(
				makeDetails({ status: "completed", cost: undefined }),
				live(undefined, undefined, true),
				theme,
				NOW,
			),
		).not.toContain("$");
	});

	it("leads the unclamped summary with the fallback flag", () => {
		const details = makeDetails({ status: "completed", modelFallback: { input: "ghost", used: "anthropic/x" } });
		expect(agentRowSummary(details, live(undefined), theme, NOW)).toMatch(/^✓ \[fallback\] done/);
	});

	it("shows no time for saved details that carry no duration, where it printed NaN", () => {
		const saved = makeDetails({ status: "completed", durationMs: undefined, tokens: "3.2k tokens" });
		expect(agentRowSummary(saved, live(undefined), theme, NOW)).toBe("✓ done · 3.2k tokens");
	});
});

describe("a crowded row with a fallback", () => {
	const tier = { kind: "unavailable", tier: "cheap" } as AgentDetails["modelTier"];
	const identity = "Explore @a-reader-with-a-long-handle";
	it.each([
		["a short verdict", { status: "completed", modelNote: "Using another model" }, "[fallback]", "done"],
		["a long verdict", { status: "steered", modelTier: tier }, "[@cheap unavailable]", "wrapp…"],
		["a failure", { status: "error", error: "timeout", modelNote: "Using another model" }, "[fallback]", "error…"],
	] as const)("keeps the agent, the flag and the state for %s at every narrow width", (_name, over, flag, verdict) => {
		const details = makeDetails({ ...over, durationMs: 12_000, tokens: "3.2k tokens" });
		for (const icon of [true, false]) {
			const state = agentRowStateWidth(details, live(undefined), theme, NOW, icon);
			// The mark when the row draws one, the whole flag, then up to six columns of wording.
			expect(state).toBe((icon ? 2 : 0) + flag.length + 1 + verdict.length);
			const row = new AgentCallView(
				() => ({ marker: "●", target: identity, description: "Count test files", stateWidth: state }),
				undefined,
				theme,
				(width) => agentRowSummary(details, live(undefined), theme, NOW, width, icon),
			);
			for (let width = state; width <= 90; width++) {
				const line = row.render(width)[0]!;
				expect(visibleWidth(line), line).toBeLessThanOrEqual(width);
				expect(line, `${width}: ${line}`).toContain(`${flag} ${verdict.replace("…", "")}`);
				// Four columns hold the bullet and the start of the name; three more the separator.
				if (width >= state + 7) expect(line, `${width}: ${line}`).toMatch(/^● E/);
			}
			// With the whole identity and its statistics shown, the state is whole too.
			expect(row.render(140)[0]).toContain(`${identity}  Count test files · `);
		}
	});

	it("drops a healthy tier flag before it costs the row its state", () => {
		const healthy = { kind: "static", tier: "cheap" } as AgentDetails["modelTier"];
		const details = makeDetails({ status: "completed", modelTier: healthy, durationMs: 12_000 });
		const at = (width: number, icon = true) => agentRowSummary(details, live(undefined), theme, NOW, width, icon);
		expect(at(21)).toBe("✓ [@cheap] done · 12s");
		expect(at(15)).toBe("✓ [@cheap] done");
		// One column short of the whole verdict: the flag goes, the verdict and its time stay.
		expect(at(14)).toBe("✓ done · 12s");
		expect(at(13, false)).toBe("[@cheap] done");
		expect(at(12, false)).toBe("done · 12s");
		// A long status keeps the columns `agentRowStateWidth` reserves, clipped after the flag.
		const failed = makeDetails({ status: "error", error: "timeout", modelTier: healthy });
		const failedAt = (width: number) =>
			stripTerminalSequences(agentRowSummary(failed, live(undefined), theme, NOW, width));
		expect(failedAt(17)).toBe("✗ [@cheap] error…");
		expect(failedAt(16)).toBe("✗ error: timeout");
	});

	it("reserves the flag only when it warns, and reads it from the record first", () => {
		const healthy = { kind: "static", tier: "cheap" } as AgentDetails["modelTier"];
		const details = makeDetails({ status: "completed", modelTier: healthy });
		expect(agentRowStateWidth(details, live(undefined), theme, NOW, false)).toBe("done".length);
		const record = makeRecord({ status: "completed", modelFallback: { input: "ghost", used: "anthropic/x" } as never });
		expect(agentRowStateWidth(details, live(record), theme, NOW)).toBe("✓ [fallback] done".length);
		expect(agentRowStateWidth(makeDetails({ status: "stopped" }), live(undefined), theme)).toBe("■ stoppe".length);
	});
});

describe("formatInteractionIdentity and AgentCallView streaming guards", () => {
	it("formats resolved handles, raw references, invalid inputs, and empty streaming args", () => {
		expect(formatInteractionIdentity("reviewer", "a1")).toBe(" @reviewer");
		expect(formatInteractionIdentity(undefined, "@reviewer")).toBe(" @reviewer");
		expect(formatInteractionIdentity(undefined, "a1")).toBe(" a1");
		expect(formatInteractionIdentity(undefined, "bad ref")).toBe(" (invalid agent reference)");
		expect(formatInteractionIdentity(undefined, {})).toBe("");
		expect(formatInteractionIdentity(undefined, "")).toBe("");
	});

	it("ignores non-string prompts on AgentCallView", () => {
		const view = new AgentCallView("▸ Interacted with Agent", 123 as never, theme);
		expect(view.render(80)).toEqual(["▸ Interacted with Agent"]);
	});
});

describe("AgentRowShell and agentRowBgToken", () => {
	it("selects the Pi row background token for partial, error, and success states", () => {
		expect(agentRowBgToken({ isPartial: true, isError: true })).toBe("toolPendingBg");
		expect(agentRowBgToken({ isPartial: false, isError: true })).toBe("toolErrorBg");
		expect(agentRowBgToken({ isPartial: false, isError: false })).toBe("toolSuccessBg");
		expect(agentRowBgToken({})).toBe("toolSuccessBg");
	});

	it("paints full-width horizontal outputPad bars with zero vertical padding rows", () => {
		const inner = new AgentCallView("▸ Interacted with Agent", undefined, theme);
		const shell = new AgentRowShell(inner, 2, (line) => `<bg>${line}</bg>`);
		const lines = shell.render(30);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toBe(`<bg>  ▸ Interacted with Agent     </bg>`);
	});

	it("supports unpainted shells, empty children, negative outputPad, and narrow viewports", () => {
		const empty = new AgentRowShell({ render: () => [], invalidate: () => {} }, 1, (line) => `<bg>${line}</bg>`);
		expect(empty.render(40)).toEqual([]);

		const unpainted = new AgentRowShell(new AgentCallView("hi", undefined, theme), -2);
		expect(unpainted.render(5)).toEqual(["hi   "]);

		const narrow = new AgentRowShell(new AgentCallView("abcdef", undefined, theme), 1, (line) => line);
		expect(narrow.render(2)).toHaveLength(1);
		expect(visibleWidth(narrow.render(1)[0]!)).toBeLessThanOrEqual(1);
	});
});

describe("quiet Agent rows", () => {
	// Real escape codes, so widths are measured as a terminal would; `show` names them afterwards.
	const tones = ["muted", "accent", "dim", "success", "error", "warning"];
	const tagged = {
		fg: (color: string, text: string) => `\u001b[38;5;${tones.indexOf(color)}m${text}\u001b[39m`,
		bold: (s: string) => s,
	};
	// A cut ends its styles in its own way; only the tones and the text are asserted here.
	const show = (line: string | undefined) =>
		stripTerminalSequences(
			tones
				.reduce((text, tone, index) => text.replaceAll(`\u001b[38;5;${index}m`, `<${tone}>`), line ?? "")
				.replaceAll("\u001b[39m", "</>"),
		).trimEnd();
	const muted = (text: string) => `<muted>${text}</>`;
	/** A quiet row as the `Agent` tool builds it: the status bullet, the name as the accent, muted words. */
	function quietRow(details: AgentDetails, record: AgentRecord | undefined, identity = " @reader") {
		return new AgentRowShell(
			indentedRow(
				new AgentCallView(
					() => ({
						marker: agentRowBullet(details, live(record), tagged),
						target: tagged.fg("accent", "Explore") + tagged.fg("muted", identity),
						description: tagged.fg("muted", "Count test files"),
						quiet: (text: string) => tagged.fg("muted", text),
					}),
					undefined,
					tagged,
					(width) => agentRowSummary(details, live(record), tagged, NOW, width, false),
				),
			),
			1,
		);
	}
	const plain = (line: string | undefined) => show(line).replace(/<\/?\w*>/g, "");

	it("is quiet only while collapsed and not failed", () => {
		expect(isQuietAgentRow({})).toBe(true);
		expect(isQuietAgentRow({ expanded: false, isError: false })).toBe(true);
		expect(isQuietAgentRow({ expanded: true })).toBe(false);
		expect(isQuietAgentRow({ isError: true })).toBe(false);
	});

	it("leads with the bullet of collapsed tool activity for each state", () => {
		const bullet = (details: AgentDetails | undefined, record?: AgentRecord, saved?: AgentRecord) =>
			show(agentRowBullet(details, { ...live(record), getSaved: () => saved }, tagged));
		// No result yet, queued or running: still working.
		expect(bullet(undefined)).toBe("<muted>○</>");
		expect(bullet(makeDetails({ status: "running" }))).toBe("<muted>○</>");
		expect(bullet(makeDetails({ status: "queued" }))).toBe("<muted>○</>");
		expect(bullet(makeDetails({ status: "background" }), makeRecord({ status: "running" }))).toBe("<muted>○</>");
		// Finished.
		expect(bullet(makeDetails({ status: "completed" }))).toBe("<success>●</>");
		expect(bullet(makeDetails({ status: "background" }), makeRecord({ status: "completed" }))).toBe("<success>●</>");
		// Wrapped up at its turn limit: the one mark of that state, never the bullet of a clean finish.
		expect(bullet(makeDetails({ status: "steered" }))).toBe("<warning>◐</>");
		expect(bullet(makeDetails({ status: "background" }), makeRecord({ status: "steered" }))).toBe("<warning>◐</>");
		expect(bullet(makeDetails({ status: "background" }), undefined, makeRecord({ status: "steered" }))).toBe(
			"<warning>◐</>",
		);
		// Failed, which the tool draws as a block. The tool's own terminal verdict wins over a later record.
		expect(bullet(makeDetails({ status: "error" }), makeRecord({ status: "completed" }))).toBe("<error>●</>");
		expect(bullet(makeDetails({ status: "aborted" }))).toBe("<error>●</>");
		expect(bullet(makeDetails({ status: "background" }), undefined, makeRecord({ status: "error" }))).toBe(
			"<error>●</>",
		);
		// Stopped, or a launch whose outcome is unknown after replay.
		expect(bullet(makeDetails({ status: "stopped" }))).toBe("<dim>●</>");
		expect(bullet(makeDetails({ status: "background" }))).toBe("<dim>●</>");
		expect(bullet(makeDetails({ status: "background" }), undefined, makeRecord({ status: "running" }))).toBe(
			"<dim>●</>",
		);
		expect(bullet(makeDetails({ status: "background", agentId: undefined }))).toBe("<dim>●</>");
	});

	it("keeps the block for a run that failed, by the tool's verdict, the live record or the saved outcome", () => {
		const failed = (details: AgentDetails | undefined, record?: AgentRecord, saved?: AgentRecord) =>
			isFailedAgentStatus(details, { ...live(record), getSaved: () => saved });
		expect(failed(makeDetails({ status: "error" }))).toBe(true);
		expect(failed(makeDetails({ status: "aborted" }))).toBe(true);
		expect(failed(makeDetails({ status: "background" }), makeRecord({ status: "error" }))).toBe(true);
		expect(failed(makeDetails({ status: "background" }), undefined, makeRecord({ status: "aborted" }))).toBe(true);
		// The tool's own terminal verdict wins over a later record, both ways.
		expect(failed(makeDetails({ status: "error" }), makeRecord({ status: "completed" }))).toBe(true);
		expect(failed(makeDetails({ status: "completed" }), makeRecord({ status: "error" }))).toBe(false);
		// No result yet, live, finished, turn-limited, stopped and unknown runs stay quiet.
		expect(failed(undefined)).toBe(false);
		for (const status of ["running", "queued", "completed", "steered", "stopped", "background"] as const) {
			expect([status, failed(makeDetails({ status }))]).toEqual([status, false]);
		}
		expect(failed(makeDetails({ status: "background" }), makeRecord({ status: "running" }))).toBe(false);
	});

	it("builds a deferred row again on every draw", () => {
		let text = "before";
		const row = deferredRow(() => new Text(text, 0, 0));
		expect(row.render(20).map((line) => line.trimEnd())).toEqual(["before"]);
		text = "after";
		row.invalidate();
		expect(row.render(20).map((line) => line.trimEnd())).toEqual(["after"]);
	});

	it("draws running, settled, turn-limited and resumed rows muted with one accent at 140, 80 and 54 columns", () => {
		const settled = makeDetails({ status: "completed", durationMs: 3_000, tokens: "13.8k tokens" });
		const failed = makeDetails({ status: "error", error: "timeout", durationMs: 4_000, tokens: "" });
		// The bullet carries the state, so the row has no `Interacted with` and no status icon.
		const head = `<accent>Explore</>${muted(" @reader")}  ${muted("Count test files")}${muted(" · ")}`;
		const stats = "<dim>done</> <dim>·</> <dim>3s</> <dim>·</> <dim>13.8k tokens</>";
		for (const width of [140, 80]) {
			expect(show(quietRow(settled, undefined).render(width)[0])).toBe(`   <success>●</> ${head}${stats}`);
			expect(show(quietRow(failed, undefined).render(width)[0])).toBe(
				`   <error>●</> ${head}<error>error: timeout</> <dim>·</> <dim>4s</>`,
			);
		}
		// A run that wrapped up at its turn limit leads with that state's own mark.
		const steered = makeDetails({ status: "steered", durationMs: 4_000, tokens: "" });
		expect(show(quietRow(steered, undefined).render(140)[0])).toBe(
			`   <warning>◐</> ${head}<dim>wrapped up (turn limit)</> <dim>·</> <dim>4s</>`,
		);
		// A run cut off at its turn limit failed too; a stopped one did not.
		const aborted = makeDetails({ status: "aborted", durationMs: 4_000, tokens: "" });
		expect(show(quietRow(aborted, undefined).render(140)[0])).toBe(
			`   <error>●</> ${head}<error>aborted (max turns exceeded)</> <dim>·</> <dim>4s</>`,
		);
		const stopped = makeDetails({ status: "stopped", durationMs: 4_000, tokens: "" });
		expect(show(quietRow(stopped, undefined).render(140)[0])).toBe(
			`   <dim>●</> ${head}<dim>stopped</> <dim>·</> <dim>4s</>`,
		);
		// Crowded, the description gives way before the state and its statistics.
		expect(show(quietRow(settled, undefined).render(54)[0])).toBe(
			`   <success>●</> <accent>Explore</>${muted(" @reader")}  <muted>Cou…${muted(" · ")}${stats}`,
		);
		const running = quietRow(makeDetails({ status: "running" }), makeRecord());
		const resumed = quietRow(settled, undefined, " agent-1");
		const rows = (row: AgentRowShell) =>
			[140, 80, 54].map((width) => {
				const [line = ""] = row.render(width);
				expect(visibleWidth(line)).toBe(width);
				return plain(line);
			});
		expect(rows(running)).toEqual([
			"   ○ Explore @reader  Count test files · thinking… · 12s · 3.2k tokens",
			"   ○ Explore @reader  Count test files · thinking… · 12s · 3.2k tokens",
			"   ○ Explore @reader · thinking… · 12s · 3.2k tokens",
		]);
		expect(show(running.render(140)[0])).toContain(`${muted(" · ")}<dim>thinking…</>`);
		expect(rows(resumed)).toEqual([
			"   ● Explore agent-1  Count test files · done · 3s · 13.8k tokens",
			"   ● Explore agent-1  Count test files · done · 3s · 13.8k tokens",
			"   ● Explore agent-1  Cou… · done · 3s · 13.8k tokens",
		]);
	});

	it("shades a failed or expanded row through every clipped ellipsis and the right edge", async () => {
		const real = stockTheme();
		const tint = real.getBgAnsi("toolErrorBg");
		// A badge has its own background. A cut inside it returns to the row's.
		const badge = `\u001b[48;5;21m Explore-the-whole-repository \u001b[39m${tint}`;
		const failed = makeDetails({
			status: "error",
			error: "timeout ".repeat(40),
			durationMs: 4_000,
			tokens: "9k tokens",
		});
		const settled = makeDetails({ status: "completed", durationMs: 3_000, tokens: "" });
		const describe = real.fg("muted", "Count the test files of every package in the repository");
		const call = (target: string, details = failed) =>
			new AgentRowShell(
				new AgentCallView(
					() => ({ marker: "▸", target, description: describe, background: tint }),
					"Count every test file in the repository and report the total",
					real,
					(width) => agentRowSummary(details, live(undefined), real, NOW, width),
				),
				1,
				(line) => real.bg("toolErrorBg", line),
			);
		const result = new AgentRowShell(
			new AgentResultView(
				makeDetails({ status: "completed", outputFile: "/tmp/agents/transcripts/a-long-transcript-name.jsonl" }),
				"The result text of the run",
				true,
				live(undefined),
				real,
			),
			1,
			(line) => real.bg("toolErrorBg", line),
		);
		for (const [row, width] of [
			[call(real.fg("toolTitle", "Explore")), 54],
			// A settled run leaves room for the description, which is cut.
			[call(real.fg("toolTitle", "Explore"), settled), 54],
			[call(badge), 54],
			[call(badge), 24],
			[result, 24],
		] as const) {
			const lines = row.render(width);
			expect(lines.some((line) => /…|\.\.\./u.test(stripTerminalSequences(line)))).toBe(true);
			expect(lines.map(visibleWidth)).toEqual(lines.map(() => width));
			for (const cells of await paintRows(lines, width)) {
				const text = cells.map((cell) => cell.text).join("");
				const cut = Math.max(text.indexOf("…"), text.indexOf("..."));
				const rowTint = cells[0]?.background;
				expect(rowTint).not.toBe(undefined);
				// Only a badge may differ, and only before a cut: the ellipsis and everything after it are on the row tint.
				const from = cut < 0 || !text.includes("Explore-") ? 0 : cut;
				expect(cells.slice(from).map((cell) => cell.background)).toEqual(cells.slice(from).map(() => rowTint));
				expect(cells.every((cell) => cell.background !== undefined)).toBe(true);
			}
		}
	});

	it("renders forwarded completion details on background Agent rows identically on replay and when expanded", () => {
		const completion: NotificationDetails = {
			id: "a1",
			description: "plan the thing",
			status: "completed",
			toolUses: 3,
			turnCount: 2,
			totalTokens: 3_200,
			totalCost: 0.04,
			durationMs: 12_000,
			outputFile: "/tmp/agents/a1.jsonl",
			resumeHint: "resume agent a1 to continue",
			deferredTodos: [{ id: 1, subject: "follow up" }],
			modelNote: "fell back to sonnet",
			resultPreview: "first line\nsecond line",
		};
		const details = makeDetails({ status: "background", agentId: "a1" });
		const liveRecord = makeRecord({
			status: "completed",
			startedAt: NOW - 12_000,
			completedAt: NOW,
			lifetimeUsage: { input: 3_200, output: 0, cacheWrite: 0, cost: 0.04 },
		});
		const liveView: AgentRowLive = {
			getRecord: () => liveRecord,
			getCompletion: () => completion,
			getActivity: () => undefined,
			showCost: () => true,
		};
		const replayView: AgentRowLive = {
			getRecord: () => undefined,
			getCompletion: () => completion,
			getActivity: () => undefined,
			showCost: () => true,
		};
		// Live collapsed summary and replayed collapsed summary match verbatim.
		expect(agentRowSummary(details, replayView, theme, NOW)).toBe(agentRowSummary(details, liveView, theme, NOW));
		expect(agentRowSummary(details, replayView, theme, NOW)).toContain("done · 12s · 3.2k tokens · ~$0.04");
		expect(agentRowBullet(details, replayView, theme)).toBe("●");
		expect(isFailedAgentStatus(details, replayView)).toBe(false);

		// Failed forwarded completion marks the row as failed on replay.
		const failedReplay: AgentRowLive = {
			...replayView,
			getCompletion: () => ({ ...completion, status: "error", error: "boom", totalTokens: 0, totalCost: 0 }),
		};
		expect(isFailedAgentStatus(details, failedReplay)).toBe(true);
		expect(agentRowSummary(details, failedReplay, theme, NOW)).toContain("error: boom · 12s");

		// Expanded view surfaces completion details (note, transcript, resumeHint, deferredTodos, preview).
		const expanded = new AgentResultView(details, "", true, replayView, theme).render(100).join("\n");
		expect(expanded).toContain("fell back to sonnet");
		expect(expanded).toContain("a1.jsonl");
		expect(expanded).toContain("resume agent a1 to continue");
		expect(expanded).toContain("follow up");
		expect(expanded).toContain("first line");
		expect(expanded).toContain("second line");

		// Steered forwarded completion also surfaces its result preview when expanded.
		const steeredReplay: AgentRowLive = {
			...replayView,
			getCompletion: () => ({ ...completion, status: "steered", resultPreview: "steered output" }),
		};
		expect(new AgentResultView(details, "", true, steeredReplay, theme).render(100).join("\n")).toContain(
			"steered output",
		);

		for (const status of ["stopped", "aborted", "error"]) {
			const failedView: AgentRowLive = {
				...replayView,
				getCompletion: () => ({ ...completion, status, error: "full failure detail", resultPreview: "partial output" }),
			};
			expect(new AgentResultView(details, "", true, failedView, theme).render(100).join("\n")).toContain(
				"partial output",
			);
			expect(new AgentResultView(details, "", true, failedView, theme).render(100).join("\n")).toContain(
				"full failure detail",
			);
		}

		// A resumed run must not replace the original completion's metrics or preview.
		const resumed = makeRecord({ status: "running", lifetimeUsage: { input: 9_000, output: 0, cacheWrite: 0 } });
		const resumedView: AgentRowLive = {
			getRecord: () => resumed,
			getCompletion: () => completion,
			getActivity: () => undefined,
			showCost: () => true,
		};
		for (const status of ["running", "error"] as const) {
			resumed.status = status;
			expect(agentRowSummary(details, resumedView, theme, NOW)).toBe(agentRowSummary(details, replayView, theme, NOW));
			expect(isFailedAgentStatus(details, resumedView)).toBe(false);
			expect(new AgentResultView(details, "", true, resumedView, theme).render(100).join("\n")).toContain("first line");
		}
	});

	it("colours the expanded flag line from the terminal record and never clips a warning flag below 12 columns (#1887)", () => {
		const colored = {
			fg: (color: string, text: string) => `<${color}>${text}</>`,
			bold: (text: string) => `<b>${text}</b>`,
		};
		const details = makeDetails({
			status: "background",
			agentId: "a1",
			modelName: "opus 4.6",
			modelTier: {
				kind: "static",
				tier: "cheap",
				model: { provider: "p", id: "m", name: "m", api: "openai-responses" },
				member: "p/m",
				answered: "p/m",
				skipped: [],
				quotaSignal: false,
			},
		});
		const failedRecord = makeRecord({
			status: "completed",
			modelTier: {
				kind: "unavailable",
				tier: "cheap",
				tried: [],
			},
		});
		const view = new AgentResultView(details, "", true, live(failedRecord), colored);
		// Terminal record fell back, so the expanded flag line is coloured warning (not dim from launch details).
		expect(view.render(80)[1]).toContain("<warning>[@cheap unavailable]</>");

		// Warning flag degrades whole below ~12 columns rather than clipping to a fragment.
		const fallbackDetails = makeDetails({
			status: "completed",
			modelName: "opus 4.6",
			modelFallback: { input: "ghost", used: "anthropic/x" },
		});
		const fallbackView = new AgentResultView(fallbackDetails, "", true, live(undefined), theme);
		expect(stripTerminalSequences(fallbackView.render(14)[1]!)).toBe("↳ [fallback] …");
		expect(fallbackView.render(11)[1]).toBe("[fallback]");
		expect(fallbackView.render(9)[1]).toBe("[fb]");
		expect(fallbackView.render(3)[1]).toBe("!");

		// Flag-only expanded line (no modelName or tags) still renders cleanly.
		const flagOnly = new AgentResultView(
			makeDetails({
				status: "completed",
				modelName: undefined,
				tags: undefined,
				modelFallback: { input: "ghost", used: "anthropic/x" },
			}),
			"",
			true,
			live(undefined),
			theme,
		);
		expect(flagOnly.render(40)[1]).toBe("↳ [fallback]");
	});
});
