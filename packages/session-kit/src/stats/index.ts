/**
 * `/stats`: Claude Code's usage stats pane over every pi session on this machine. A command, not a
 * tool, so Plan mode allows it. Outside the TUI it prints a per-model table instead.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type AgentDirOptions, resolveAgentDir } from "../agent-dir.ts";
import { type Clock, realClock } from "../clock.ts";
import type { KitConfig } from "../config.ts";
import { inspectorCloseReason } from "../inspector/index.ts";
import { report } from "../report.ts";
import { StatsView, summary } from "./component.ts";
import { freshnessLines } from "./freshness.ts";
import { EXTERNAL_HARNESSES } from "./harness/index.ts";
import type { Loaded } from "./load.ts";
import { createValuer } from "./pricing.ts";
import type { QuotaRow } from "./quota.ts";
import { readRouterQuota } from "./router-quota.ts";
import { type Combined, coverageLabel, loadCombined } from "./snapshot.ts";

const STATUS_KEY = "session-kit:stats";

/**
 * Other harnesses are read from the native home, or an explicit `homeDir`. An explicit `agentDir` alone is an
 * isolated root (SDK embedders, tests): it must not pick up whatever tools the real home holds.
 */
const readsOtherHarnesses = (options: AgentDirOptions): boolean =>
	options.agentDir === undefined || options.homeDir !== undefined;

/** What could not be read, so partial totals never pass for complete ones. */
function problems({ errors, badLines }: Pick<Loaded, "errors" | "badLines">): string[] {
	return [
		...(errors > 0 ? [`/stats: ${errors} local session/cache errors`] : []),
		...(badLines > 0 ? [`/stats: ! ${badLines} unreadable lines`] : []),
	];
}

export function register(pi: ExtensionAPI, _config: KitConfig, options: AgentDirOptions & { clock?: Clock }): void {
	const clock = options.clock ?? realClock;
	pi.registerCommand("stats", {
		description:
			"Usage stats: activity heatmap, tokens per day, per-model breakdown and local quota across pi, Claude Code, Codex and OpenCode",
		async handler(args: string, ctx: ExtensionCommandContext) {
			if (args.trim()) {
				report(pi, ctx, "/stats", "usage: /stats", "warning");
				return;
			}
			const tui = ctx.mode === "tui";
			if (tui) ctx.ui.setStatus(STATUS_KEY, "stats: loading...");
			let loaded: Combined;
			let routerQuota: readonly QuotaRow[];
			let now: number;
			try {
				const agentDir = resolveAgentDir(options);
				loaded = await loadCombined(
					agentDir,
					tui ? (done, total) => ctx.ui.setStatus(STATUS_KEY, `stats: loading ${done}/${total}...`) : undefined,
					clock.now(),
					{
						harnesses: readsOtherHarnesses(options) ? EXTERNAL_HARNESSES : [],
						home: options.homeDir,
						onHarnessProgress: tui ? (status) => ctx.ui.setStatus(STATUS_KEY, `stats: ${status}...`) : undefined,
					},
				);
				now = clock.now();
				routerQuota = await readRouterQuota(agentDir, now);
			} catch (error) {
				const message = `/stats: ${(error as Error).message}`;
				report(pi, ctx, "/stats", message, "error", { headless: "stderr" });
				return;
			} finally {
				if (tui) ctx.ui.setStatus(STATUS_KEY, undefined);
			}

			const valueCall = createValuer(ctx.modelRegistry.getAll());
			const damage = [
				...problems(loaded),
				...loaded.coverage.problems.map((p) => `/stats: ${p}`),
				...loaded.harnessProblems.map((p) => `/stats: ${p}`),
			];
			const coverage = coverageLabel(loaded.coverage);
			const freshness = freshnessLines(loaded.coverage, now);
			if (!tui) {
				report(
					pi,
					ctx,
					"/stats",
					[
						summary(
							loaded.calls.filter((c) => c.ms <= now),
							loaded.quota,
							now,
							valueCall,
							routerQuota,
						),
						coverage,
						...freshness,
						...damage,
					].join("\n"),
					"info",
					{ headless: "stderr" },
				);
				return;
			}
			const nothing = loaded.calls.length === 0 && loaded.quota.length === 0 && routerQuota.length === 0;
			if (nothing) {
				const empty = `/stats: no usage recorded yet\n${coverage}\n${freshness.join("\n")}`;
				report(pi, ctx, "/stats", [...damage, empty].join("\n"), damage.length > 0 ? "warning" : "info", {
					tuiFallback: damage.length > 0 ? "notify" : undefined,
					fallback: [...damage.map((line) => [line, "warning"] as const), [empty, "info"]],
				});
				return;
			}
			if (damage.length > 0) {
				// Read the warnings first; open Stats only after the user dismisses the inspector.
				const handle = report(pi, ctx, "/stats warnings", damage.join("\n"), "warning", {
					tuiFallback: "notify",
					fallback: damage.map((line) => [line, "warning"] as const),
				});
				if (handle) {
					await handle.closed;
					const reason = inspectorCloseReason(handle);
					if (reason === "closed" || reason === "replaced" || reason === "shutdown") return;
				}
			}
			const { calls, sessions, badLines, quota } = loaded;
			await ctx.ui.custom<void>(
				(tuiHost, theme, _kb, done) =>
					new StatsView({
						calls,
						sessions,
						badLines,
						coverage,
						freshness,
						valueCall,
						quota,
						routerQuota,
						now,
						theme,
						rows: () => tuiHost.terminal.rows,
						requestRender: () => tuiHost.requestRender(),
						onClose: () => done(),
					}),
				{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } },
			);
		},
	});
}
