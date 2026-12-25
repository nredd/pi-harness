/**
 * Expanded Footer Extension
 *
 * Replaces the stock footer's cryptic stats line (`↑138 ↓42k R8.7M W400k CH99.8%
 * $3.933 21.5%/1.0M (auto)`) with clear word labels (`in 138 out 42k read 8.7M
 * write 400k hit 99.8% cost $3.933 ctx 21.5%/1.0M (auto)`) whenever the terminal
 * is wide enough to show them without truncating anything, and falls back
 * automatically to the original compact abbreviations otherwise -- so it never
 * wraps or overflows on a narrower terminal (e.g. a work laptop) while still
 * reading clearly on a roomy one (e.g. an ultrawide monitor).
 *
 * Always on: registers ctx.ui.setFooter() from session_start, no toggle command.
 * Row layout and crowding rules: README, "Footer behavior and configuration".
 *
 * By default one row carries the location, statuses, context and route. The usage row returns
 * while context is above `CONTEXT_LIMIT_AT`, the quota row while a quota needs attention, and
 * `piHarness.footer: "full"` in Pi's settings keeps both.
 *
 * Quota comes from the subscription router's `router:rpc:usage` reply (polled in the
 * background, see src/footer-quota.ts). Without the router the row stays hidden.
 *
 * `hit N%` carries a prompt-cache marker (`warm`/`cold`, compact `w`/`c`) and, after a hit-rate
 * drop, a cause tag (see src/footer-cache.ts). A one-shot timer repaints when the cache goes cold.
 */

import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	keyText,
	type MessageStartEvent,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { analyzeCache, cacheTtlSeconds, formatCacheMarker } from "./footer-cache.ts";
import { createQuotaPoller, fitQuotaRows, quotaNeedsAttention } from "./footer-quota.ts";

/** Format token counts for compact footer display. Mirrors the stock footer's formatTokens. */
function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

/** Replace home directory with ~. Mirrors the stock footer's formatCwdForFooter. */
export function formatCwd(cwd: string, home?: string, environment: NodeJS.ProcessEnv = process.env): string {
	const resolvedHomeInput = home === undefined ? environment.HOME || environment.USERPROFILE || homedir() : home;
	if (!resolvedHomeInput) return cwd;
	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(resolvedHomeInput);
	const relativeToHome = relative(resolvedHome, resolvedCwd);
	const isInsideHome =
		relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));
	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

const COLUMN_GAP = 2;
/** Context use strictly above these percentages is painted as a warning, then as an error. */
const CONTEXT_WARNING_AT = 70;
/** The error level also brings the usage row back to the one-row footer. */
const CONTEXT_LIMIT_AT = 90;

/** Separate whole fields with at least two cells. ANSI paint does not consume width. */
function aligned(left: string, right: string, width: number): string | undefined {
	const space = width - visibleWidth(left) - visibleWidth(right);
	return space >= COLUMN_GAP ? left + " ".repeat(space) + right : undefined;
}

/** Shortcut hints for the empty, focused stock prompt. Render only: never install an editor or read input. */
function promptHints(ctx: ExtensionContext, tui: TUI, theme: Theme): string[] {
	// Both stock renderers expose the focus, but the `TUI` interface does not declare it.
	const editor = (tui as TUI & { getFocusedComponent?: () => unknown }).getFocusedComponent?.();
	// A dialog takes the focus, a replacement editor owns its own hints, and autocomplete only opens on typed text.
	if (!(editor instanceof CustomEditor) || ctx.ui.getEditorComponent() || !ctx.isIdle() || editor.getText()) return [];
	const hint = (key: string, label: string) => theme.fg("text", key) + theme.fg("dim", ` ${label}`);
	const tools = keyText("app.tools.expand");
	return [hint("/", "commands"), hint("@", "files"), ...(tools ? [hint(tools, "tools")] : [])];
}

/** Put as many whole hints as fit between the location and the statuses. Neither of those moves. */
function guided(location: string, statuses: string, hints: string[], separator: string, width: number) {
	for (let count = hints.length; count > 0; count--) {
		const guide = hints.slice(0, count).join(separator);
		const row = aligned(location, statuses ? guide + " ".repeat(COLUMN_GAP) + statuses : guide, width);
		if (row) return row;
	}
	return undefined;
}

/** Drop parent directories before the project, branch and session name. */
function locationLabel(
	cwd: string,
	branch: string | null,
	name: string | undefined,
	width: number,
	statuses: string,
): string {
	const reserved = statuses ? visibleWidth(statuses) + COLUMN_GAP : 0;
	const ref = branch ? ` (${branch})` : "";
	const session = name ? ` • ${name}` : "";
	const full = cwd + ref + session;
	const fullWidth = visibleWidth(full);
	if (fullWidth + reserved <= width) return full;
	const project = basename(cwd) || cwd;
	const short = project + ref + session;
	if (fullWidth <= width && visibleWidth(short) + reserved > width) return full;
	if (visibleWidth(short) <= width) return short;
	const space = width - visibleWidth(project + session) - 3;
	// The helper wraps its ellipsis in resets, which would end the caller's paint early.
	const clip = (text: string, cells: number) => stripTerminalSequences(truncateToWidth(text, cells, "…"));
	if (branch && space > 1) return `${project} (${clip(branch, space)})${session}`;
	// Budget the two names apart so a long project cannot push the session out.
	const sessionCells = Math.min(visibleWidth(session), Math.max(Math.ceil(width / 2), width - visibleWidth(project)));
	return clip(project, width - sessionCells) + clip(session, sessionCells);
}

type UsageTotals = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	pricedCount: number;
	unpricedCount: number;
};

function emptyTotals(): UsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, pricedCount: 0, unpricedCount: 0 };
}

function addUsage(
	totals: UsageTotals,
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: { total: number; unpriced?: true; unpricedCalls?: number; pricedCalls?: number };
	},
) {
	totals.input += usage.input;
	totals.output += usage.output;
	totals.cacheRead += usage.cacheRead;
	totals.cacheWrite += usage.cacheWrite;
	totals.cost += usage.cost.total;
	// Core's aggregate marker makes total a priced subtotal, not a free request.
	if (usage.cost.unpriced) {
		totals.unpricedCount += usage.cost.unpricedCalls ?? 1;
		totals.pricedCount += usage.cost.pricedCalls ?? (usage.cost.total > 0 ? 1 : 0);
	} else if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0 || usage.cost.total > 0) {
		totals.pricedCount++;
	}
}

/** Request boundaries contain no identity/payload data; ordering establishes selection ownership. */
const REQUEST_ENTRY = "preset:footer-request";

/** A selection epoch, not a model name: switching away and back must invalidate old requests. */
function selectionKey(ctx: ExtensionContext): string | null {
	for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
		if (entry.type === "model_change") return entry.id;
	}
	return null;
}

/** Latest request owned by this selection/branch, never a late reply from an older selection. */
function routedResponse(ctx: ExtensionContext, live: MessageStartEvent["message"] | undefined) {
	if (live?.role === "assistant") return live;
	let response: Extract<MessageStartEvent["message"], { role: "assistant" }> | undefined;
	for (const entry of ctx.sessionManager.getBranch().slice().reverse()) {
		if (entry.type === "model_change") return undefined;
		if (entry.type === "message" && entry.message.role === "assistant" && !response) response = entry.message;
		// A model change between request start and completion means the response belongs elsewhere.
		// Unmarked legacy history cannot prove ownership, so remains unresolved until a new request.
		if (entry.type === "custom" && entry.customType === REQUEST_ENTRY) return response;
	}
	return undefined;
}

/** Mirrors packages/session-kit/src/clock.ts: handles own cancellation, not Node timer methods. */
export interface TimerHandle {
	cancel(): void;
}

/** Same structural boundary as session-kit's Clock, without a cross-package dependency. */
export interface FooterClock {
	now(): number;
	setTimeout(callback: () => void, ms: number): TimerHandle;
	setInterval(callback: () => void, ms: number): TimerHandle;
}

const realClock: FooterClock = {
	now: () => Date.now(),
	setTimeout(callback, ms) {
		const timer = setTimeout(callback, ms);
		timer.unref();
		return { cancel: () => clearTimeout(timer) };
	},
	setInterval(callback, ms) {
		const timer = setInterval(callback, ms);
		timer.unref();
		return { cancel: () => clearInterval(timer) };
	},
};

/**
 * pi-ai's lifetime, which ignores `compat`: a model that opts out of long retention writes the short tier.
 * The preset, session-kit and the subscription router each have this, they share no runtime code.
 */
function promptCacheTtlMs(model: NonNullable<ExtensionContext["model"]>): number | undefined {
	const { compat } = model;
	const optsOut = compat && "supportsLongCacheRetention" in compat && compat.supportsLongCacheRetention === false;
	return getPromptCacheTtlMs(model, optsOut ? { cacheRetention: "short" } : undefined);
}

/**
 * Mount the expanded footer; omitted options preserve the real clock and timers.
 * `timeZone` (IANA) only pins the quota reset labels; default is the process-local zone.
 * `homeDir` pins cwd presentation for SDK hosts without mutating process environment.
 */
export function createExpandedFooter(
	options: { clock?: FooterClock; timeZone?: string; homeDir?: string } = {},
): ExtensionFactory {
	const clock = options.clock ?? realClock;
	return (pi: ExtensionAPI) => {
		let live: MessageStartEvent["message"] | undefined;
		let running = false;
		let requestSelection: string | null | undefined;
		let repaint: (() => void) | undefined;
		const resetRoute = () => {
			live = undefined;
			running = false;
			requestSelection = undefined;
			repaint?.();
		};
		pi.on("model_select", resetRoute);
		pi.on("turn_start", (_event, ctx) => {
			if (ctx.mode !== "tui") return;
			live = undefined;
			running = true;
			requestSelection = selectionKey(ctx);
			pi.appendEntry(REQUEST_ENTRY);
			repaint?.();
		});
		const observeMessage = (event: Pick<MessageStartEvent, "message">, ctx: ExtensionContext) => {
			if (event.message.role !== "assistant" || requestSelection !== selectionKey(ctx)) return;
			live = event.message;
			repaint?.();
		};
		pi.on("message_start", observeMessage);
		pi.on("message_update", observeMessage);
		pi.on("message_end", observeMessage);
		pi.on("agent_end", resetRoute);
		let stopQuota: (() => void) | undefined;
		const stopPoller = () => {
			stopQuota?.();
			stopQuota = undefined;
		};

		pi.on("session_shutdown", async () => {
			repaint = undefined;
			resetRoute();
			stopPoller();
		});

		pi.on("session_start", async (_event, ctx) => {
			resetRoute();
			if (ctx.mode !== "tui") return;
			stopPoller();

			ctx.ui.setFooter((tui, theme, footerData) => {
				repaint = () => tui.requestRender();
				const unsub = footerData.onBranchChange(() => tui.requestRender());
				stopPoller();
				const quota = createQuotaPoller({
					events: pi.events,
					onChange: () => tui.requestRender(),
					now: () => clock.now(),
					setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
					clearTimeout: (handle) => (handle as TimerHandle | undefined)?.cancel(),
					setInterval: (fn, ms) => clock.setInterval(fn, ms),
					clearInterval: (handle) => (handle as TimerHandle | undefined)?.cancel(),
				});
				// Local extensions can mount before package session_start handlers run.
				// Wait one event-loop tick so the router has its session context before refreshing.
				const startTimer = clock.setTimeout(() => quota.start(), 0);
				const disposeQuota = () => {
					startTimer.cancel();
					quota.dispose();
				};
				stopQuota = disposeQuota;
				let coldTimer: TimerHandle | undefined;
				let coldTimerAt: number | undefined;
				const scheduleCold = (coldAt: number | undefined) => {
					if (coldAt === coldTimerAt) return;
					coldTimer?.cancel();
					coldTimerAt = coldAt;
					coldTimer = undefined;
					if (coldAt === undefined) return;
					// Idle footers never repaint on their own; wake once when the cache expires.
					coldTimer = clock.setTimeout(() => tui.requestRender(), Math.max(0, coldAt - clock.now()) + 50);
				};

				return {
					dispose() {
						repaint = undefined;
						unsub();
						coldTimer?.cancel();
						disposeQuota();
						if (stopQuota === disposeQuota) stopQuota = undefined;
					},
					invalidate() {},
					render(width: number): string[] {
						let autoSuffix: string;
						let everyRow: boolean;
						try {
							// `piHarness` is this harness's own key in Pi's settings, so stock types do not declare it.
							const settings: { compaction?: { enabled?: boolean }; piHarness?: { footer?: unknown } } =
								pi.getSettings();
							autoSuffix = settings.compaction?.enabled === false ? "" : " (auto)";
							everyRow = settings.piHarness?.footer === "full";
						} catch (error) {
							// Pi can drain a queued frame after invalidating this footer's extension.
							// subagents (`STALE_CTX_RE`) and plan-mode match the same Pi message.
							if (
								error instanceof Error &&
								/extension ctx is stale after session replacement or reload/i.test(error.message)
							)
								return [];
							throw error;
						}
						const statuses = Array.from(footerData.getExtensionStatuses())
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([, text]) => text.replace(/[\r\n\t ]+/g, " ").trim())
							.filter(Boolean)
							.join(" ");
						const dim = (text: string) => theme.fg("dim", text);
						// Everything that shares the project row sits to the right of the location.
						const located = (beside: string) =>
							dim(
								locationLabel(
									formatCwd(ctx.cwd, options.homeDir),
									footerData.getGitBranch(),
									ctx.sessionManager.getSessionName(),
									width,
									beside,
								),
							);
						const pwdLine = located(statuses);
						const combined = statuses && aligned(pwdLine, statuses, width);

						// --- Usage totals across the whole session (unchanged from stock) ---
						const totals = emptyTotals();
						for (const entry of ctx.sessionManager.getEntries()) {
							if (entry.type === "usage") {
								addUsage(totals, entry.usage);
							} else if (entry.type === "message" && entry.message.role === "assistant") {
								addUsage(totals, entry.message.usage);
							} else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
								addUsage(totals, entry.message.usage);
							} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
								addUsage(totals, entry.usage);
							}
						}

						const cache = analyzeCache(ctx.sessionManager.getBranch(), clock.now(), (provider, model) => {
							// The selection as it is, with any override it carries; another model from the registry.
							const wrote =
								ctx.model?.provider === provider && ctx.model?.id === model
									? ctx.model
									: provider && model
										? ctx.modelRegistry.find(provider, model)
										: undefined;
							return cacheTtlSeconds(wrote && promptCacheTtlMs(wrote));
						});
						scheduleCold(cache.coldAt);
						const latestCacheHitRate = cache.hitRate;

						const contextUsage = ctx.getContextUsage();
						const contextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
						const contextPercentValue = contextUsage?.percent ?? 0;
						const contextPercent = contextUsage?.percent != null ? contextPercentValue.toFixed(1) : "?";

						// Subscription detection: kimi-coding is subscription-backed despite using
						// API-key auth (per stock footer); everything else uses OAuth as the proxy
						// for "subscription", since ExtensionContext has no direct equivalent of
						// ModelRuntime.isUsingSubscription().
						const usingSubscription = ctx.model
							? ctx.model.provider === "kimi-coding" || ctx.modelRegistry.isUsingOAuth(ctx.model)
							: false;

						const contextDisplayRaw =
							contextPercent === "?"
								? `?/${formatTokens(contextWindow)}${autoSuffix}`
								: `${contextPercent}%/${formatTokens(contextWindow)}${autoSuffix}`;
						let contextSegmentPlain = contextDisplayRaw;
						let contextSegmentFull = `ctx ${contextDisplayRaw}`;
						if (contextPercentValue > CONTEXT_LIMIT_AT) {
							contextSegmentPlain = theme.fg("error", contextSegmentPlain);
							contextSegmentFull = theme.fg("error", contextSegmentFull);
						} else if (contextPercentValue > CONTEXT_WARNING_AT) {
							contextSegmentPlain = theme.fg("warning", contextSegmentPlain);
							contextSegmentFull = theme.fg("warning", contextSegmentFull);
						}

						function buildParts(tier: "full" | "compact"): string[] {
							const full = tier === "full";
							const parts: string[] = [];
							if (totals.input)
								parts.push(full ? `in ${formatTokens(totals.input)}` : `↑${formatTokens(totals.input)}`);
							if (totals.output)
								parts.push(full ? `out ${formatTokens(totals.output)}` : `↓${formatTokens(totals.output)}`);
							if (totals.cacheRead)
								parts.push(full ? `read ${formatTokens(totals.cacheRead)}` : `R${formatTokens(totals.cacheRead)}`);
							if (totals.cacheWrite)
								parts.push(full ? `write ${formatTokens(totals.cacheWrite)}` : `W${formatTokens(totals.cacheWrite)}`);
							if ((totals.cacheRead > 0 || totals.cacheWrite > 0) && latestCacheHitRate !== undefined) {
								const marker = formatCacheMarker(cache, tier);
								parts.push(
									full
										? `hit ${latestCacheHitRate.toFixed(1)}%${marker}`
										: `CH${latestCacheHitRate.toFixed(1)}%${marker}`,
								);
							}
							if (totals.cost || totals.unpricedCount || usingSubscription) {
								const priced = `$${totals.cost.toFixed(3)}`;
								const cost = totals.unpricedCount
									? totals.pricedCount
										? `${priced} + ${totals.unpricedCount} unpriced`
										: "unknown"
									: priced;
								const costStr = `${cost}${usingSubscription ? " (sub)" : ""}`;
								parts.push(full ? `cost ${costStr}` : costStr);
							}
							parts.push(full ? contextSegmentFull : contextSegmentPlain);
							return parts;
						}

						const modelName = ctx.model?.id || "no-model";
						const level = ctx.thinkingLevel || "off";
						const thinking = ctx.model?.reasoning ? ` • ${level === "off" ? "thinking off" : level}` : "";
						const selection = modelName + thinking;
						const virtual = ctx.model?.api === "pi-virtual";
						const ownsRequest = virtual && requestSelection === selectionKey(ctx);
						const pending = running && ownsRequest;
						const response =
							!virtual || (pending && !live) ? undefined : routedResponse(ctx, ownsRequest ? live : undefined);
						const physical = response?.api === "pi-virtual" ? undefined : response;
						// Only the actual response owns the physical model, level and outcome.
						let status = "";
						let route = "";
						if (physical) {
							if (physical.stopReason === "error" || physical.stopReason === "aborted") {
								status = ` (${physical.stopReason})`;
							}
							const budget = physical.thinkingLevel === undefined ? "" : ` • ${physical.thinkingLevel}`;
							route = ` -> (${physical.provider}) ${physical.model}${budget}`;
						} else if (virtual) status = pending ? " (routing)" : " (unresolved)";

						const right = selection + route + status;
						const provider =
							!virtual && ctx.model && footerData.getAvailableProviderCount() > 1 ? `(${ctx.model.provider}) ` : "";
						const full = buildParts("full").join(" ");
						const brief = modelName + (physical ? ` -> ${physical.model}` : "") + status;
						// The usage row is a detail: always under `full`, else only near the context limit.
						const detailed = everyRow || contextPercentValue > CONTEXT_LIMIT_AT;
						// Context warnings end in a foreground reset. Start the model column in its own color.
						function statsRow(usage: string, model: string): string | undefined {
							return aligned(dim(usage), dim(model), width);
						}
						function fit(usage: string): string | undefined {
							return (provider && statsRow(usage, provider + right)) || statsRow(usage, right);
						}

						function compactLine(): string {
							const parts = detailed ? buildParts("compact") : [contextSegmentPlain];
							// Drop whole counters from the left, context last, before shortening the route.
							// Never leave half a provider or a dangling arrow.
							const tiers = parts.map((_, index) => parts.slice(index).join(" "));
							for (const tier of tiers) {
								const row = fit(tier);
								if (row) return row;
							}
							const line = statsRow(contextSegmentPlain, brief);
							if (line) return line;

							// On the smallest displays preserve the outcome even if the model cannot fit.
							const outcome = status.trim();
							const space = width - visibleWidth(contextSegmentPlain + status) - COLUMN_GAP;
							const clip = (text: string, cells: number) => stripTerminalSequences(truncateToWidth(text, cells, "…"));
							// Keep a prefix of the dispatched model while two of its cells still fit.
							const lead = `${modelName} -> `;
							const room = space - visibleWidth(lead);
							const names = () => (physical && room > 1 ? lead + clip(physical.model, room) : clip(modelName, space));
							const clipped =
								(space > 0 ? statsRow(contextSegmentPlain, names() + status) : undefined) ??
								(outcome ? statsRow(contextSegmentPlain, outcome) : undefined);
							const label = outcome || contextSegmentPlain;
							return clipped ?? dim(visibleWidth(label) <= width ? label : truncateToWidth("…", width, ""));
						}

						const hints = promptHints(ctx, tui, theme);
						const hinted = (location: string, beside: string, plain: string) =>
							guided(location, beside, hints, dim(" · "), width) ?? plain;
						// One row: statuses, context and the route share the project row whole. The path gives up
						// its parents before the route shortens, and nothing is clipped: a crowded row stacks instead.
						let joined: string | undefined;
						for (const route of detailed ? [] : [provider + right, right, brief]) {
							const beside = [statuses, dim(contextSegmentPlain), dim(route)]
								.filter(Boolean)
								.join(" ".repeat(COLUMN_GAP));
							const location = located(beside);
							const row = aligned(location, beside, width);
							if (!row) continue;
							joined = hinted(location, beside, row);
							break;
						}
						const lines = joined
							? [joined]
							: [
									hinted(pwdLine, combined ? statuses : "", combined || pwdLine),
									(detailed ? fit(full) : undefined) ?? compactLine(),
								];

						// --- Quota row: once the router has answered, and by default only while it needs attention ---
						const quotaState = quota.getState();
						const model = virtual ? physical && { provider: physical.provider, id: physical.model } : ctx.model;
						const quotaOptions = { model, now: clock.now(), timeZone: options.timeZone };
						if (quotaState && (everyRow || quotaNeedsAttention(quotaState, quotaOptions))) {
							const colorize = (color: "warning" | "error" | "dim", text: string) => theme.fg(color, text);
							for (const row of fitQuotaRows(quotaState, width, colorize, quotaOptions))
								lines.push(truncateToWidth(row, width, theme.fg("dim", "…")));
						}

						if (statuses && !combined) lines.push(truncateToWidth(statuses, width, theme.fg("dim", "…")));

						return lines;
					},
				};
			});
		});
	};
}

export default createExpandedFooter();
