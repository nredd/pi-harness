import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { compactToolsResolver } from "../../packages/compact-tools/src/render/compact.ts";
import { createRuntime, withRuntime } from "../../packages/compact-tools/src/runtime.ts";
import { withBlockedUi } from "../../packages/plan-mode/src/blocked-ui.ts";
import { getLifetimeTotal, type LifetimeUsage, subtractUsage } from "../../packages/subagents/src/usage.ts";
import { recordBench } from "./bench-record.ts";

const PLAIN_THEME = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
	dim: (text: string) => text,
} as never;

describe("ui compression, usage delta, and blocked-ui deterministic benchmarks", () => {
	it("compresses bulky tool output, computes exact non-overlapping usage deltas, and propagates OSC 7501 blocked metadata", async () => {
		const start = performance.now();

		// 1. compact-tools transcript compression on a 500-line bash output with toolSummary.
		const rawLines = Array.from({ length: 500 }, (_, i) => `build step ${i}: compiled module-${i}.ts`);
		const rawText = rawLines.join("\n");
		const runtime = createRuntime();
		const renderers = withRuntime(runtime, () => compactToolsResolver("bash", () => undefined));
		expect(renderers?.renderCall).toBeDefined();
		expect(renderers?.renderResult).toBeDefined();

		const context = {
			expanded: false,
			isPartial: false,
			isError: false,
			state: {},
			argsComplete: true,
			executionStarted: true,
			invalidate: () => {},
			lastComponent: undefined,
			outputPad: 0,
		} as never;

		const callComponent = renderers?.renderCall?.(
			{ command: "npm run build", toolSummary: "Workspace package build" },
			PLAIN_THEME,
			context,
		);
		const resultComponent = renderers?.renderResult?.(
			{
				content: [{ type: "text", text: rawText }],
				details: { command: "npm run build", exitCode: 0, toolSummary: "Workspace package build" },
			},
			{ expanded: false, isPartial: false },
			PLAIN_THEME,
			context,
		);

		const renderedCallLines = callComponent?.render(120) ?? [];
		const renderedCall = renderedCallLines.join("\n");
		const renderedResultLines = resultComponent?.render(120) ?? [];
		const totalCompactLines = renderedCallLines.length + renderedResultLines.length;
		const lineReductionPct = Math.round(((rawLines.length - totalCompactLines) / rawLines.length) * 1000) / 10;

		expect(renderedCall).toContain("Workspace package build");
		expect(totalCompactLines).toBeGreaterThan(0);
		expect(lineReductionPct).toBeGreaterThanOrEqual(80);

		// 2. subagents delta usage subtraction (zero double-counting across foreground -> ctrl+b background handoff).
		const fgReported: LifetimeUsage = {
			input: 1_000,
			output: 200,
			cacheRead: 500,
			cacheWrite: 100,
			cost: 0.0057,
		};
		const totalAfterBg: LifetimeUsage = {
			input: 2_500,
			output: 650,
			cacheRead: 900,
			cacheWrite: 100,
			cost: 0.0151,
		};
		const bgDelta = subtractUsage(totalAfterBg, fgReported);
		expect(bgDelta).toBeDefined();
		expect(bgDelta?.input).toBe(1_500);
		expect(bgDelta?.output).toBe(450);
		expect(bgDelta?.cacheRead).toBe(400);
		const bgDeltaTokens = (bgDelta?.input ?? 0) + (bgDelta?.output ?? 0) + (bgDelta?.cacheWrite ?? 0);
		const doubleCounted = getLifetimeTotal(fgReported) + bgDeltaTokens - getLifetimeTotal(totalAfterBg);
		expect(doubleCounted).toBe(0);

		// 3. plan-mode OSC 7501 blocked-UI propagation.
		const confirmSpy = vi.fn(async () => true);
		const customSpy = vi.fn(async () => "ok");
		const wrappedUi = withBlockedUi(
			{
				confirm: confirmSpy,
				custom: customSpy,
			} as unknown as ExtensionUIContext,
			"permission",
			"Plan action required",
		);
		await wrappedUi.confirm("Apply plan?", "Confirm edits");
		await wrappedUi.custom((() => ({})) as never, { overlay: true });

		expect(confirmSpy).toHaveBeenCalledWith("Apply plan?", "Confirm edits", { blockedKind: "permission" });
		expect(customSpy).toHaveBeenCalledWith(expect.any(Function), {
			overlay: true,
			blocked: { kind: "permission", message: "Plan action required" },
		});

		recordBench({
			suite: "ui-and-accounting",
			case: "compact-usage-and-blocked-ui",
			metrics: {
				rawLines: rawLines.length,
				compactLines: totalCompactLines,
				lineReductionPct,
				subagentDoubleCounted: doubleCounted,
				blockedUiVerified: true,
			},
			elapsedMs: performance.now() - start,
		});
	});
});
